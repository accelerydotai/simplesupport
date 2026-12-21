import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Webhook } from 'svix';
import { forwardingRoute, resendReceiver, resendWebhook } from '../src/resend-inbound.js';
import { resendSender } from '../src/resend.js';
import { mailbox, stack, parseInvite, post, verifiedEmail } from '../test-utils/stack.js';

const inbox = 'help@dev.example.test';
const receiving = 'ss-dev@team.resend.app';
const forwarding = {
  SUPPORT_MAILBOX: inbox,
  SUPPORT_RESEND_FORWARD_TO: receiving,
  SUPPORT_RESEND_API_KEY: 'test-resend',
  SUPPORT_RESEND_WEBHOOK_SECRET: 'whsec_' + randomBytes(32).toString('base64'),
};
const signer = new Webhook(forwarding.SUPPORT_RESEND_WEBHOOK_SECRET);
const route = '/support/email/resend';

function message(input = {}) {
  const id = randomUUID();
  const messageId = '<' + id + '@example.test>';
  const headers = {
    from: 'User <' + verifiedEmail + '>', to: 'Support <' + inbox + '>', 'message-id': messageId,
    subject: 'Question about preview', 'delivered-to': receiving, 'x-original-to': inbox,
    ...input.headers,
  };
  return {
    id, from: verifiedEmail, to: [inbox], received_for: [receiving], subject: headers.subject,
    message_id: messageId, text: 'The original message.', authentication: { dmarc: 'pass' }, ...input, headers,
  };
}

function event(mail) {
  return {
    type: 'email.received', created_at: new Date().toISOString(),
    data: {
      email_id: mail.id, to: mail.to, from: mail.from, subject: mail.subject,
      message_id: mail.message_id, received_for: mail.received_for,
    },
  };
}

function sign(body, timestamp = new Date()) {
  const id = 'msg_' + randomUUID();
  return {
    'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': String(Math.floor(timestamp.valueOf() / 1000)),
    'svix-signature': signer.sign(id, timestamp, body),
  };
}

async function cloud(t, { enqueueMail, fetcher, sendMail, ...env } = {}) {
  const queue = [];
  const emails = new Map();
  const loads = [];
  const s = await stack(t, { env: { ...forwarding, ...env }, providers: {
    ...(sendMail && { sendMail }),
    enqueueMail: enqueueMail ?? (async (id) => queue.push(id)),
    resendFetch: fetcher ?? (async (url, options) => {
      const u = new URL(url);
      assert.equal(u.origin, 'https://api.resend.com');
      assert.equal(u.search, '?html_format=cid');
      assert.equal(options.headers.authorization, 'Bearer test-resend');
      assert.equal(options.redirect, 'error');
      const id = u.pathname.split('/').at(-1);
      loads.push(id);
      return Response.json(emails.get(id));
    }),
  } });
  const send = (body, headers = sign(body)) => fetch(s.intake + route, { method: 'POST', headers, body });
  const notify = (email) => {
    emails.set(email.id, email);
    return send(JSON.stringify(event(email), null, 2));
  };
  const process = (emailId) => s.privatePost(s.worker, 'resend', { emailId });
  return { ...s, queue, loads, send, notify, process };
}

test('Resend verifies the exact raw body, rejects stale signatures and queues only a UUID', async (t) => {
  const s = await cloud(t);
  const email = message();
  const payload = JSON.stringify(event(email), null, 2);
  const headers = sign(payload);
  assert.equal((await s.send(payload, { 'content-type': 'application/json' })).status, 403);
  assert.equal((await s.send(payload + ' ', headers)).status, 403);
  assert.equal((await s.send(payload, sign(payload, new Date(Date.now() - 600_000)))).status, 403);
  assert.equal((await s.send(payload, sign(payload, new Date(Date.now() + 600_000)))).status, 403);
  assert.equal((await s.send('invalid')).status, 400);
  assert.equal((await s.notify({ ...email, id: '../emails' })).status, 400);
  assert.equal((await s.send(' '.repeat(257 * 1024))).status, 413);
  assert.equal((await s.send(JSON.stringify({ ...event(email), type: 'email.sent' }))).status, 200);
  assert.deepEqual(s.queue, []);
  assert.equal((await s.send(payload, headers)).status, 200);
  assert.deepEqual(s.queue, [email.id]);
  assert.deepEqual(s.loads, []);
  assert.equal((await s.privatePost(s.worker, 'email', email)).status, 404);
  assert.equal((await post(s.worker + '/support/internal/resend', { emailId: email.id })).status, 401);
  assert.equal((await s.process('bad/id')).status, 400);
  assert.deepEqual(s.loads, []);
  const receiver = resendWebhook(forwarding, (id) => s.queue.push(id))['POST ' + route];
  await assert.rejects(receiver({ headers, body: JSON.parse(payload) }, {}), { code: 'raw_body_required' });
  await receiver({ headers, body: JSON.parse(payload), rawBody: Buffer.from(payload) }, {
    writeHead(status) { assert.equal(status, 200); }, end() {},
  });
  assert.equal(s.queue.length, 2);
});

test('only a signed dev delivery to the configured alias with the original support To qualifies', async (t) => {
  const s = await cloud(t);
  for (const input of [
    { to: [mailbox] }, { to: ['somebody@example.test'] }, { to: [] }, { to: [inbox, mailbox] },
    { to: [inbox], received_for: ['wrong@team.resend.app'] }, { received_for: [] },
    { received_for: ['ss-dev@other.resend.app'] }, { from: inbox }, { from: receiving },
  ]) {
    assert.deepEqual(await (await s.notify(message(input))).json(), { accepted: false });
  }
  assert.deepEqual(s.queue, []);
  assert.deepEqual(s.loads, []);
  for (const input of [
    { to: [receiving], headers: { to: receiving } }, { headers: { to: mailbox } },
    { headers: { to: 'Wrong <other@example.test>', cc: inbox } },
    { headers: { to: inbox + ', ' + mailbox } }, { headers: { 'x-original-to': mailbox } },
    { headers: { 'auto-submitted': 'auto-replied' } }, { headers: { 'list-id': 'mailing list' } },
    { headers: { 'return-path': '<>' } }, { headers: { 'message-id': '<different@example.test>' } },
    { headers: { To: inbox } }, { headers: { From: 'spoof@example.test' } },
    { headers: { 'in-reply-to': 'prefix\r\nTo: ' + inbox } },
    { headers: { references: JSON.stringify(['<ok@example.test>', 'bad\r\nTo: ' + inbox]) } },
    { headers: { references: '["<truncated@example.test>"' } }, { headers: { references: [null] } },
    { headers: { from: 'somebody@example.test' } }, { authentication: { dmarc: 'fail' } },
  ]) {
    const email = message(input);
    await s.notify(email);
    assert.deepEqual(await (await s.process(email.id)).json(), { accepted: false });
  }
  assert.equal(s.outbox.length, 0);
  assert.equal(s.repo.items.size, 0);
  const managed = forwardingRoute({ SUPPORT_MAILBOX: mailbox, SUPPORT_RESEND_FORWARD_TO: 'ss-prod' });
  assert.equal(managed.recipient, mailbox);
  assert.equal(managed.destination(message({ to: ['ss-prod@team.resend.app'] })), 'ss-prod@team.resend.app');
  assert.equal(managed.destination(message({ to: ['ss-prod@team.resend.app.example.com'] })), null);
  assert.throws(() => forwardingRoute({ SUPPORT_MAILBOX: mailbox, SUPPORT_RESEND_FORWARD_TO: mailbox }));
});

test('Resend forwarding supports private form submission and threaded replies with duplicate delivery', async (t) => {
  const s = await cloud(t);
  const root = message({ headers: { 'reply-to': 'other@example.test' } });
  assert.deepEqual(await (await s.notify(root)).json(), { accepted: true });
  assert.equal(s.outbox.length, 0);
  assert.deepEqual(await (await s.process(s.queue[0])).json(), { accepted: true });
  await s.notify(root);
  assert.equal((await s.process(s.queue[1])).status, 200);
  assert.equal(s.outbox.length, 1);
  const [invite] = s.outbox;
  assert.equal(invite.to, verifiedEmail);
  assert.equal(invite.inReplyTo, root.message_id);
  assert.equal(s.repo.items.size, 0);
  const link = parseInvite(invite);
  assert.equal((await s.submit({ ...link, productId: 'first', subject: 'Blank preview', details: 'Fails when resized.' })).status, 200);
  const response = message({
    to: [receiving], received_for: [inbox], text: null, html: '<p>Follow-up in <b>HTML</b>.</p>',
    headers: { 'in-reply-to': '<new-id@resend.example>', references: root.message_id + '\r\n <new-id@resend.example>' },
  });
  await s.notify(response);
  assert.equal((await s.process(response.id)).status, 200);
  assert.equal((await s.process(response.id)).status, 200);
  assert.equal(s.repo.items.size, 1);
  assert.equal(s.repo.comments.length, 1);
  assert.equal(s.repo.comments[0].number, 1000);
  await s.run('reply_by_email', { number: 1000, body: 'Thanks for following up.', requestId: randomUUID() });
  assert.equal(s.outbox.length, 2);
  assert.equal(s.outbox[1].to, verifiedEmail);
  assert.equal(s.outbox[1].inReplyTo, response.message_id);
});

test('Proton forwards a Resend reply with the original message ID inside a JSON References list', async (t) => {
  const s = await cloud(t);
  const delivery = { to: [receiving], received_for: [receiving] };
  const root = message(delivery);
  await s.notify(root);
  assert.equal((await s.process(root.id)).status, 200);
  const form = parseInvite(s.outbox[0]);
  const data = { ...form, productId: 'first', subject: 'Test', details: 'Steps to reproduce.' };
  assert.equal((await s.submit(data)).status, 200);
  const providerId = '<provider-assigned@resend.example>';
  for (const references of [JSON.stringify([root.message_id, providerId]), [root.message_id, providerId]]) {
    const followUp = message({ ...delivery, headers: { references, 'in-reply-to': providerId } });
    await s.notify(followUp);
    assert.deepEqual(await (await s.process(followUp.id)).json(), { accepted: true });
    assert.equal(s.outbox.length, 1);
    assert.equal(s.repo.items.size, 1);
    assert.equal(s.repo.comments.at(-1).number, 1000);
  }
  assert.equal(s.repo.comments.length, 2);
});

test('In-Reply-To alone resolves the actual invitation and staff Message-IDs without browsing other mail', async (t) => {
  const sent = [];
  const sentReads = [];
  const received = new Map();
  const sendMail = resendSender(forwarding, async (url, init) => {
    assert.equal(url, 'https://api.resend.com/emails');
    const id = randomUUID();
    sent.push({ ...JSON.parse(init.body), id, message_id: '<' + randomUUID() + '@resend.example>' });
    return Response.json({ id });
  });
  let retry = true;
  const s = await cloud(t, { sendMail, async fetcher(url) {
    const path = new URL(url).pathname;
    const id = path.split('/').at(-1);
    if (path === '/emails/receiving/' + id) return Response.json(received.get(id));
    assert.equal(path, '/emails/' + id);
    const delivery = sent.find((item) => item.id === id);
    assert.ok(delivery);
    sentReads.push(id);
    if (retry) {
      retry = false;
      return new Response(null, { status: 429 });
    }
    return Response.json(delivery);
  } });
  async function process(email, status = 200) {
    received.set(email.id, email);
    await s.notify(email);
    assert.equal((await s.process(email.id)).status, status);
  }
  await process(message());
  const invite = sent[0];
  const fields = { ...parseInvite(invite), productId: 'first', subject: 'Preview', details: 'Blank preview.' };
  assert.equal((await s.submit(fields)).status, 200);
  const reply = (mail, from = verifiedEmail) => message({ from, headers: { from, 'in-reply-to': mail.message_id } });
  const followUp = reply(invite);
  await process(followUp, 503);
  assert.equal(sent.length, 1);
  await process(followUp);
  assert.equal(s.repo.comments.length, 1);
  await s.run('reply_by_email', { number: 1000, requestId: randomUUID(), body: 'Please retry.' });
  assert.equal(sent.length, 2);
  const staff = sent[1];
  await process(reply(staff));
  await process(reply(staff));
  assert.deepEqual(sentReads, [invite.id, invite.id, staff.id]);
  assert.deepEqual(s.repo.comments.map((item) => item.number), [1000, 1000, 1000]);
  await process(reply(staff, 'another@example.test'));
  assert.equal(s.repo.comments.length, 3);
  assert.equal(sent.length, 3);
  assert.equal(sentReads.length, 3);
});

test('Resend sent-ID lookups reject mismatched recipients, senders and unsafe provider IDs', async () => {
  const id = randomUUID();
  const delivery = { id, to: [verifiedEmail], from: inbox, message_id: '<id@example.test>' };
  let calls = 0;
  const reader = resendReceiver(forwarding, async () => {
    calls++;
    return Response.json(delivery);
  });
  await assert.rejects(reader.sentMessageId('../another-resource', verifiedEmail));
  assert.equal(calls, 0);
  assert.equal(await reader.sentMessageId(id, 'other@example.test'), null);
  delivery.from = mailbox;
  assert.equal(await reader.sentMessageId(id, verifiedEmail), null);
  delivery.from = inbox;
  delivery.message_id += '\r\nBcc: another@example.test';
  assert.equal(await reader.sentMessageId(id, verifiedEmail), null);
});

test('queue and provider failures are retryable and provider data is checked again before delivery', async (t) => {
  let calls = 0;
  const mail = message();
  const s = await cloud(t, {
    enqueueMail: async () => { throw new Error('queue down'); },
    fetcher: async () => {
      calls++;
      if (calls === 1) return new Response(null, { status: 429 });
      if (calls === 2) return Response.json(message());
      if (calls === 3) return Response.json({ ...mail, received_for: ['unrelated@example.test'] });
      return Response.json(mail);
    },
  });
  assert.equal((await s.notify(mail)).status, 503);
  assert.equal(calls, 0);
  assert.equal((await s.process(mail.id)).status, 503);
  assert.equal((await s.process(mail.id)).status, 503);
  assert.deepEqual(await (await s.process(mail.id)).json(), { accepted: false });
  assert.equal(s.outbox.length, 0);
  assert.equal((await s.process(mail.id)).status, 200);
  assert.equal(s.outbox.length, 1);
  const load = resendReceiver(forwarding, async () => new Response('a'.repeat(10 * 1024 * 1024 + 1)));
  assert.equal(await load.received({ emailId: mail.id }), null);
});
