import { createPublicKey, verify } from 'node:crypto';
import { simpleParser } from 'mailparser';
import { z } from 'zod';
import { requireSetting } from './config.js';
import { address, automationHeaders, mailboxFor, messageId } from './email.js';
import { HttpError, prefix, readRawBody, reply } from './http.js';
import { extract, sizeLimit } from './mail-content.js';

export function sendgridSender(env, fetcher = fetch) {
  const key = requireSetting(env, 'SUPPORT_SENDGRID_API_KEY');
  const mailbox = mailboxFor(env);
  return async ({ to, subject, text, inReplyTo }) => {
    const headers = { ...automationHeaders };
    if (inReplyTo) headers['In-Reply-To'] = headers.References = messageId.parse(inReplyTo);
    const response = await fetcher('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7500),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: { email: mailbox }, reply_to: { email: mailbox },
        personalizations: [{ to: [{ email: address.parse(to) }] }],
        subject: subject.replace(/[\r\n]/g, ' '), content: [{ type: 'text/plain', value: text }], headers,
        tracking_settings: { click_tracking: { enable: false, enable_text: false } },
      }),
    });
    await response.body?.cancel();
    if (response.status !== 202) {
      const error = new Error('SendGrid did not accept delivery');
      if (response.status >= 400 && response.status < 500 && response.status !== 409) {
        error.responseCode = response.status;
      }
      throw error;
    }
  };
}

function signatureVerifier(env) {
  const encoded = requireSetting(env, 'SUPPORT_SENDGRID_WEBHOOK_PUBLIC_KEY').trim();
  const key = encoded.startsWith('-----BEGIN PUBLIC KEY-----')
    ? createPublicKey(encoded)
    : createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec') throw new Error('Expected a SendGrid EC public key');
  return (headers, body) => {
    const timestamp = headers['x-twilio-email-event-webhook-timestamp'];
    const signature = headers['x-twilio-email-event-webhook-signature'];
    if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      typeof signature !== 'string' || !/^[A-Za-z0-9+/]{1,256}={0,2}$/.test(signature)) return false;
    return verify('sha256', Buffer.concat([Buffer.from(timestamp), body]), key, Buffer.from(signature, 'base64'));
  };
}

const envelope = z.object({ to: z.tuple([address]), from: z.string().max(254) });
const domain = (email) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

function authenticatedSender(form, sender, returnPath) {
  const senderDomain = domain(sender);
  if (form.get('SPF') === 'pass' && address.safeParse(returnPath).success && domain(returnPath) === senderDomain) return true;
  const dkim = form.get('dkim');
  return typeof dkim === 'string' && [...dkim.matchAll(/\{@([\w.-]+)\s*:\s*pass\s*\}/gi)]
    .some((entry) => entry[1].toLowerCase() === senderDomain);
}

export function sendgridWebhook(env, enqueue) {
  const verifies = signatureVerifier(env);
  const mailbox = mailboxFor(env);
  const forwardTo = env.SUPPORT_SENDGRID_FORWARD_TO === undefined
    ? undefined : address.parse(env.SUPPORT_SENDGRID_FORWARD_TO).toLowerCase();
  if (forwardTo === mailbox) throw new Error('SendGrid forwarding destination must differ from SUPPORT_MAILBOX');
  const destination = forwardTo ?? mailbox;

  return {
    ['POST ' + prefix + '/email/sendgrid']: async (req, res) => {
      const body = await readRawBody(req, 'multipart/form-data', sizeLimit);
      if (!verifies(req.headers, body)) throw new HttpError(403, 'invalid_sendgrid_signature');
      let form;
      let smtp;
      try {
        form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
        const fields = form.getAll('envelope');
        if (fields.length !== 1 || typeof fields[0] !== 'string') throw new Error('Invalid envelope');
        smtp = envelope.parse(JSON.parse(fields[0]));
      } catch {
        throw new HttpError(400, 'invalid_sendgrid_event');
      }
      if (smtp.to[0].toLowerCase() !== destination || !smtp.from) return reply(res, 200, { accepted: false });

      // The Send Raw option delivers the original MIME and its thread headers.
      const fields = form.getAll('email');
      if (fields.length !== 1 || typeof fields[0] !== 'string') throw new HttpError(400, 'sendgrid_raw_email_required');
      const parsed = await simpleParser(fields[0], {
        skipImageLinks: true, skipTextToHtml: true, maxHtmlLengthToParse: 100_000,
      });
      const mail = extract(parsed, mailbox, destination);
      if (!mail || [mailbox, destination].includes(mail.from.toLowerCase()) || !authenticatedSender(form, mail.from, smtp.from)) {
        return reply(res, 200, { accepted: false });
      }
      await enqueue(mail);
      reply(res, 200, { accepted: true });
    },
  };
}
