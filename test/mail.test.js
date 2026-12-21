import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { mailboxFor } from '../src/email.js';
import { resendSender } from '../src/resend.js';
import { mailbox, caller, parseInvite, post, sid, stack, verifiedEmail } from '../test-utils/stack.js';

const email = (fields = {}) => ({
  from: verifiedEmail, to: mailbox, messageId: '<' + randomUUID() + '@example.test>',
  subject: 'Request about #123', text: 'Original message stays in the inbox.', references: [], ...fields,
});
const fields = { productId: 'second', subject: 'Preview', details: 'The preview is blank.', outcome: 'Show the image.' };

test('a private thread link waits for product selection, files once and keeps replies on the same issue', async (t) => {
  const s = await stack(t);
  await s.run('set_support_contact', { userId: 'account', contact: { phone: caller, verifiedEmail } }, 'second');
  const root = email();
  assert.equal((await post(s.worker + '/support/internal/resend', root)).status, 401);
  assert.deepEqual(await (await s.receive({ ...root, to: 'other@example.test' })).json(), { accepted: false });
  assert.deepEqual(await (await s.receive({ ...root, from: mailbox })).json(), { accepted: false });
  assert.equal((await s.receive(root)).status, 200);
  assert.equal((await s.receive(root)).status, 200);
  assert.equal(s.repo.items.size, 0);
  assert.equal(s.outbox.length, 1);
  const invitation = s.outbox[0];
  assert.equal(invitation.to, verifiedEmail);
  assert.equal(invitation.inReplyTo, root.messageId);
  assert.match(invitation.text, /https:\/\/intake.example.test\/support\/request#/);
  const link = parseInvite(invitation);
  assert.ok(!JSON.stringify(await s.state.mail('thread-' + link.threadId)).includes(link.token));
  const page = await fetch(s.intake + '/support/request');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await page.text(), /<select name="productId"/);
  const result = await (await s.open(link)).json();
  assert.deepEqual(result.products, [{ id: 'first', name: 'Vizumode' }, { id: 'second', name: 'Second product' }]);
  assert.equal((await s.open({ ...link, token: 'z'.repeat(43) })).status, 410);
  assert.equal((await s.submit({ ...fields, ...link, productId: 'unknown' })).status, 400);
  assert.equal((await s.submit({ ...fields, ...link, number: 123 })).status, 400);
  assert.equal((await s.submit({ ...fields, ...link, details: '  ' })).status, 400);
  assert.equal(s.repo.items.size, 0);
  assert.deepEqual(await (await s.submit({ ...link, ...fields })).json(), { submitted: true });
  assert.deepEqual(await (await s.open(link)).json(), { submitted: true });
  assert.equal((await s.submit({ ...link, ...fields })).status, 200);
  assert.equal(s.repo.items.size, 1);
  const [issue] = s.repo.items.values();
  assert.deepEqual(issue.labels, [{ name: 'second' }]);
  assert.doesNotMatch(issue.body, /case@example|Original message|intake\.example/);
  assert.equal((await s.db.collection('supportIssues').doc(String(issue.id)).get()).exists, true);
  const followup = email({ references: [invitation.messageId, root.messageId], text: 'Additional information.' });
  assert.equal((await s.receive(followup)).status, 200);
  assert.equal((await s.receive(followup)).status, 200);
  assert.equal(s.repo.items.size, 1);
  assert.equal(s.repo.comments.length, 1);
  assert.equal(s.repo.comments[0].number, issue.number);
  const agentInput = { number: issue.number, requestId: randomUUID(), body: 'Please try the new build.' };
  assert.equal((await s.action('reply_by_email', agentInput)).status, 404);
  assert.equal((await s.action('reply_by_email', { ...agentInput, to: 'other@example.test' }, 'second')).status, 400);
  for (let count = 0; count < 2; count++) {
    assert.deepEqual(await s.run('reply_by_email', agentInput, 'second'), { sent: true });
  }
  assert.equal(s.outbox.length, 2);
  assert.equal(s.outbox[1].to, verifiedEmail);
  assert.equal(s.outbox[1].inReplyTo, followup.messageId);
  assert.equal(s.outbox[1].text, agentInput.body);
  const response = email({ references: [s.outbox[1].messageId] });
  s.repo.loseNextResponse();
  assert.equal((await s.receive(response)).status, 503);
  assert.equal((await s.receive(response)).status, 200);
  assert.equal(s.repo.comments.length, 2);
  const unrelated = email({ from: 'mallory@example.test', references: [root.messageId] });
  assert.equal((await s.receive(unrelated)).status, 200);
  assert.equal(s.repo.comments.length, 2);
  assert.equal(s.outbox.length, 3);
  assert.notEqual(parseInvite(s.outbox[2]).threadId, link.threadId);
  issue.state = 'closed';
  assert.equal((await s.action('reply_by_email', { ...agentInput, requestId: randomUUID() }, 'second')).status, 409);
});

test('only the verified mailbox links a form to an account for subsequent phone support', async (t) => {
  const s = await stack(t);
  await s.run('set_support_contact', { userId: 'owner', contact: { phone: caller, verifiedEmail } });
  const root = email();
  await s.receive(root);
  const link = parseInvite(s.outbox[0]);
  await s.state.changeMail('thread-' + link.threadId, () => ({ update: { expiresAt: 1 } }));
  assert.equal((await s.submit({ ...link, ...fields })).status, 410);
  assert.equal((await s.receive(email({ references: [root.messageId] }))).status, 200);
  const renewed = parseInvite(s.outbox[1]);
  assert.equal(renewed.threadId, link.threadId);
  assert.notEqual(renewed.token, link.token);
  assert.equal((await s.open(link)).status, 410);
  assert.equal((await s.submit({ ...renewed, ...fields, productId: 'first' })).status, 200);
  const call = sid('CA');
  const request = await s.respond(await s.start(call), call, '1');
  const verify = await s.respond(request, call, '1');
  const pin = s.outbox.at(-1).text.match(/\d{8}/)[0];
  const selection = await s.respond(verify, call, pin);
  assert.match(selection, /Preview problem/);
  assert.match(await s.respond(selection, call, '1'), /<Recording/);
  const recording = sid('RE');
  await s.recording(call, recording);
  assert.equal((await s.process(recording)).status, 204);
  assert.equal(s.repo.comments.length, 1);
  assert.equal(s.repo.comments[0].number, 1000);
  assert.equal(s.repo.items.size, 1);
});

test('shared email addresses require explicit account linking and simultaneous submissions create only one issue', async (t) => {
  const s = await stack(t);
  for (const [index, phone] of [caller, '+15550100201'].entries()) {
    await s.run('set_support_contact', { userId: 'owner-' + index, contact: { phone, verifiedEmail } });
  }
  const root = email();
  await s.receive(root);
  const link = parseInvite(s.outbox[0]);
  const submit = () => s.submit({ ...link, ...fields, productId: 'first' });
  const results = await Promise.all([submit(), submit()]);
  assert.ok(results.some((response) => response.status === 200));
  assert.ok(results.every((response) => [200, 503].includes(response.status)));
  assert.deepEqual(await (await s.open(link)).json(), { submitted: true });
  assert.equal(s.repo.items.size, 1);
  const [issue] = s.repo.items.values();
  const binding = s.db.collection('supportIssues').doc(String(issue.id));
  assert.equal((await binding.get()).exists, false);
  await s.run('link_issue', { userId: 'owner-0', number: issue.number });
  assert.equal((await binding.get()).exists, true);
  assert.equal((await s.action('link_issue', { userId: 'owner-1', number: issue.number })).status, 409);
});

test('delivery rejection is retryable, an uncertain delivery is not repeated and a lost submit response reconciles on reopen', async (t) => {
  const outbox = [];
  let sends = 0;
  const s = await stack(t, { providers: { async sendMail(message) {
    sends++;
    if (sends === 1) throw Object.assign(new Error('Message refused'), { responseCode: 451 });
    outbox.push(message);
    if (sends === 3) throw new Error('Provider acknowledgement lost');
  } } });
  const root = email();
  assert.equal((await s.receive(root)).status, 503);
  assert.equal((await s.receive(root)).status, 200);
  assert.equal(outbox.length, 1);
  const link = parseInvite(outbox[0]);
  s.repo.loseNextResponse();
  assert.equal((await s.submit({ ...fields, ...link })).status, 503);
  assert.equal(s.repo.items.size, 1);
  assert.deepEqual(await (await s.open(link)).json(), { submitted: true });
  assert.equal(s.repo.items.size, 1);
  const params = { number: 1000, requestId: randomUUID(), body: 'A reply' };
  assert.equal((await s.action('reply_by_email', params, fields.productId)).status, 503);
  assert.equal((await s.action('reply_by_email', params, fields.productId)).status, 409);
  assert.equal(outbox.length, 2);
});

test('a dev deployment accepts only the dev address and sends Resend replies with the original thread reference', async (t) => {
  const dev = 'help@dev.example.test';
  const env = { SUPPORT_MAILBOX: dev, SUPPORT_RESEND_API_KEY: 'fake-resend-key' };
  assert.throws(() => mailboxFor({}), /Missing SUPPORT_MAILBOX/);
  assert.throws(() => mailboxFor({ SUPPORT_MAILBOX: 'invalid' }));
  const requests = [];
  const sendMail = resendSender(env, async (url, init) => {
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(init.headers.authorization, 'Bearer fake-resend-key');
    requests.push(init);
    if (requests.length === 1) throw new Error('Dropped acknowledgement');
    return Response.json({ id: randomUUID() });
  });
  const s = await stack(t, { env, providers: { sendMail } });
  assert.deepEqual(await (await s.receive(email())).json(), { accepted: false });
  assert.equal(requests.length, 0);
  const inbound = email({ to: dev });
  assert.equal((await s.receive(inbound)).status, 200);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].headers['idempotency-key'], requests[1].headers['idempotency-key']);
  const message = JSON.parse(requests[1].body);
  assert.equal(message.from, dev);
  assert.equal(message.reply_to, dev);
  assert.equal(message.headers.References, inbound.messageId);
  assert.equal(message.headers['In-Reply-To'], inbound.messageId);
  assert.deepEqual(message.to, [verifiedEmail]);
});
