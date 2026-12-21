import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import { mailbox, parseInvite, post, stack, verifiedEmail } from '../test-utils/stack.js';
import { sendgridSender } from '../src/sendgrid.js';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const forwarding = 'support@parse.example.test';
const env = {
  SUPPORT_MAIL_PROVIDER: 'sendgrid',
  SUPPORT_SENDGRID_RECEIVING: 'true',
  SUPPORT_RESEND_RECEIVING: 'false',
  SUPPORT_SENDGRID_API_KEY: 'fixture',
  SUPPORT_SENDGRID_WEBHOOK_PUBLIC_KEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  SUPPORT_SENDGRID_FORWARD_TO: forwarding,
  SUPPORT_MAILBOX: mailbox,
};

function inbound(fields = {}) {
  const {
    id = '<' + randomUUID() + '@example.test>', sender = verifiedEmail, to = mailbox, destination = forwarding,
    references, dkim = '{@example.test : pass}', spf = 'fail', auto = false,
  } = fields;
  const form = new FormData();
  form.set('envelope', JSON.stringify({ from: 'bounce@relay.example.test', to: [destination] }));
  form.set('dkim', dkim);
  form.set('SPF', spf);
  form.set('email', [
    'From: ' + sender, 'To: ' + to, 'Message-ID: ' + id, 'Subject: Blank preview',
    ...(references ? ['References: ' + references] : []),
    ...(auto ? ['Auto-Submitted: auto-replied'] : []),
    'Content-Type: multipart/mixed; boundary="mail"', '', '--mail',
    'Content-Type: text/plain', '', 'The preview went blank.', '--mail',
    'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="ignored.txt"',
    '', 'private attachment', '--mail--', '',
  ].join('\r\n'));
  return { form, id };
}

async function webhook(url, form, { unverified = false, tamper = false, stale = false } = {}) {
  const response = new Response(form);
  const type = response.headers.get('content-type');
  const bytes = Buffer.from(await response.arrayBuffer());
  const timestamp = String(Math.floor(Date.now() / 1000) - (stale ? 600 : 0));
  const signature = sign('sha256', Buffer.concat([Buffer.from(timestamp), bytes]), privateKey).toString('base64');
  return fetch(url + '/support/email/sendgrid', {
    method: 'POST',
    headers: {
      'content-type': type,
      'x-twilio-email-event-webhook-timestamp': timestamp,
      ...(unverified ? {} : { 'x-twilio-email-event-webhook-signature': signature }),
    },
    body: tamper ? Buffer.concat([bytes, Buffer.from(' ')]) : bytes,
  });
}

test('SendGrid signs raw multipart and queues only mail for the configured recipient from an authenticated domain', async (t) => {
  const queued = [];
  const s = await stack(t, { env, providers: { enqueueMail: (id, data) => queued.push({ id, data }) } });
  for (const options of [{ unverified: true }, { stale: true }, { tamper: true }]) {
    assert.equal((await webhook(s.intake, inbound().form, options)).status, 403);
  }
  for (const fields of [
    { to: forwarding }, { destination: mailbox }, { to: 'other@example.test' },
    { sender: mailbox }, { sender: 'spoof@elsewhere.example.test' }, { dkim: '{@elsewhere.example.test : pass}' },
    { dkim: 'none', spf: 'pass' }, { auto: true },
  ]) {
    assert.deepEqual(await (await webhook(s.intake, inbound(fields).form)).json(), { accepted: false });
  }
  assert.equal(queued.length, 0);
  const missingRaw = inbound().form;
  missingRaw.delete('email');
  assert.equal((await webhook(s.intake, missingRaw)).status, 400);

  const { form, id } = inbound();
  assert.deepEqual(await (await webhook(s.intake, form)).json(), { accepted: true });
  assert.match(queued[0].id, /^[a-f0-9]{64}$/);
  assert.deepEqual(queued[0].data, {
    to: mailbox, from: verifiedEmail, text: 'The preview went blank.',
    subject: 'Blank preview', references: [], messageId: id,
  });
  assert.equal((await post(s.worker + '/support/internal/sendgrid', queued[0].data)).status, 401);
  assert.equal((await s.privatePost(s.worker, 'resend', {})).status, 404);
});

test('SendGrid delivers invitations and threaded staff replies using the normal worker and agent', async (t) => {
  const queued = [];
  const sent = [];
  const s = await stack(t, { env, providers: {
    sendMail: undefined,
    enqueueMail: (id, data) => queued.push({ id, data }),
    async sendgridFetch(url, init) {
      assert.equal(url, 'https://api.sendgrid.com/v3/mail/send');
      assert.equal(init.headers.authorization, 'Bearer fixture');
      assert.equal(init.redirect, 'error');
      sent.push(JSON.parse(init.body));
      return new Response(null, { status: 202 });
    },
  } });
  const deliver = async (form) => {
    assert.deepEqual(await (await webhook(s.intake, form)).json(), { accepted: true });
    assert.equal((await s.privatePost(s.worker, 'sendgrid', queued.at(-1).data)).status, 200);
  };
  const root = inbound();
  await deliver(root.form);
  await deliver(root.form);
  assert.equal(queued[0].id, queued[1].id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers['In-Reply-To'], root.id);
  assert.equal(sent[0].tracking_settings.click_tracking.enable, false);
  const link = parseInvite({ text: sent[0].content[0].value });
  assert.equal((await s.submit({ ...link, productId: 'first', subject: 'Preview', details: 'Blank preview.' })).status, 200);
  const followUp = inbound({ references: root.id + ' <provider-id@sendgrid.example>' });
  await deliver(followUp.form);
  await deliver(followUp.form);
  assert.equal(s.repo.items.size, 1);
  assert.deepEqual(s.repo.comments.map(({ number }) => number), [1000]);
  const reply = { number: 1000, requestId: randomUUID(), body: 'Please try again.' };
  assert.deepEqual(await s.run('reply_by_email', reply), { sent: true });
  assert.deepEqual(await s.run('reply_by_email', reply), { sent: true });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].reply_to, { email: mailbox });
  assert.deepEqual(sent[1].personalizations, [{ to: [{ email: verifiedEmail }] }]);
  assert.equal(sent[1].headers.References, followUp.id);
});

test('direct receiving accepts aligned SPF and SendGrid sends once when delivery is uncertain', async (t) => {
  const s = await stack(t, {
    env: { ...env, SUPPORT_SENDGRID_FORWARD_TO: undefined },
    providers: { enqueueMail: () => {} },
  });
  const direct = inbound({ destination: mailbox, spf: 'pass', dkim: 'none' });
  direct.form.set('envelope', JSON.stringify({ from: verifiedEmail, to: [mailbox] }));
  assert.deepEqual(await (await webhook(s.intake, direct.form)).json(), { accepted: true });

  let sends = 0;
  const send = sendgridSender(env, async () => {
    sends++;
    throw new Error('Connection lost');
  });
  await assert.rejects(send({ to: verifiedEmail, subject: 'Support', text: 'Hello' }), /Connection lost/);
  assert.equal(sends, 1);
});
