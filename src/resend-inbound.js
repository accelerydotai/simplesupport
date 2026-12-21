import { simpleParser } from 'mailparser';
import { Webhook } from 'svix';
import { z } from 'zod';
import { requireSetting } from './config.js';
import { HttpError, prefix, readRawBody, reply } from './http.js';
import { extract, headers, sizeLimit } from './mail-content.js';
import { address, incoming, mailboxFor, messageId } from './resend.js';

const metadata = z.object({
  to: z.array(address).length(1),
  received_for: z.array(address).nullish(),
  from: incoming.shape.from,
});
const job = z.strictObject({ emailId: z.uuid() });

// A Resend-managed subdomain is unique to the team signing the webhook.
// A local alias matches only that team's *.resend.app address. A custom
// receiving domain must be configured with its full forwarding address.
export function forwardingRoute(env) {
  const recipient = mailboxFor(env);
  const target = env.SUPPORT_RESEND_FORWARD_TO?.toLowerCase();
  const alias = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(target);
  if (target !== undefined && (!target || target === recipient || (!alias && !address.safeParse(target).success))) {
    throw new Error('Use a dedicated Resend forwarding address or a managed receiving alias');
  }
  const matches = (value) => alias
    ? value.split('@')[0] === target && /@[a-z0-9-]+\.resend\.app$/.test(value)
    : value === target;
  return {
    recipient,
    destination(input) {
      const parsed = metadata.safeParse(input);
      if (!parsed.success) return null;
      const { to, received_for: forwarded, from } = parsed.data;
      const visible = to[0].toLowerCase();
      const sender = from.toLowerCase();
      if (sender === recipient) return null;
      if (!target) return visible === recipient ? recipient : null;
      if (matches(sender) || (visible !== recipient && !matches(visible))) return null;
      // A forward may preserve the original To in the event. Always require
      // evidence of this deployment's Resend destination as well.
      return [visible, ...(forwarded ?? []).map((item) => item.toLowerCase())].find(matches) ?? null;
    },
  };
}

export function resendWebhook(env, enqueue) {
  const signingSecret = requireSetting(env, 'SUPPORT_RESEND_WEBHOOK_SECRET');
  if (!signingSecret.startsWith('whsec_')) throw new Error('Invalid Resend webhook signing secret');
  const verifier = new Webhook(signingSecret);
  const route = forwardingRoute(env);
  return {
    ['POST ' + prefix + '/email/resend']: async (req, res) => {
      const bytes = await readRawBody(req, 'application/json', 256 * 1024);
      try {
        verifier.verify(bytes, {
          'svix-id': req.headers['svix-id'],
          'svix-timestamp': req.headers['svix-timestamp'],
          'svix-signature': req.headers['svix-signature'],
        });
      } catch {
        throw new HttpError(403, 'invalid_resend_signature');
      }
      let event;
      try {
        event = JSON.parse(bytes.toString('utf8'));
      } catch {
        throw new HttpError(400, 'invalid_resend_event');
      }
      if (event?.type !== 'email.received' || !route.destination(event.data)) return reply(res, 200, { accepted: false });
      const id = z.uuid().safeParse(event.data.email_id);
      if (!id.success) throw new HttpError(400, 'invalid_resend_email_id');
      await enqueue(id.data);
      reply(res, 200, { accepted: true });
    },
  };
}

// Multiple IDs can arrive as a JSON-encoded list in Resend's References
// field. Restore the wire format before mailparser extracts the thread IDs.
function references(value) {
  if (typeof value === 'string') {
    if (!value.trimStart().startsWith('[')) return value;
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(value) || !value.every((id) => messageId.safeParse(id).success)) return null;
  return value.slice(-12).join(' ');
}

// Resend returns the full headers as a JSON object. Preserve only fields
// needed by the shared MIME checks and never fetch remote images or attachments.
async function parseMail(email, recipient, destination) {
  if (!email.headers || typeof email.headers !== 'object' || Array.isArray(email.headers)) return null;
  const lines = [];
  for (const [name, raw] of Object.entries(email.headers)) {
    const key = name.toLowerCase();
    if (!headers.includes(key)) continue;
    const value = key === 'references' ? references(raw) : raw;
    if (typeof value !== 'string') return null;
    const unfolded = value.replace(/\r?\n[ \t]+/g, ' ');
    if (/[\r\n\x00]/.test(unfolded)) return null;
    lines.push(name + ': ' + unfolded);
  }
  const parsed = await simpleParser(lines.join('\r\n') + '\r\n\r\n');
  if (parsed.messageId !== email.message_id || typeof email.text !== 'string' && email.text != null) return null;
  if (email.text) parsed.text = email.text;
  else if (typeof email.html === 'string' && email.html.length <= 100_000) {
    const html = await simpleParser('Content-Type: text/html; charset=utf-8\r\n\r\n' + email.html, {
      skipImageLinks: true, maxHtmlLengthToParse: 100_000,
    });
    parsed.text = html.text;
  }
  const mail = extract(parsed, recipient, destination);
  if (!mail || mail.from !== email.from) return null;
  return mail;
}

export function resendReceiver(env, fetcher = fetch) {
  const key = requireSetting(env, 'SUPPORT_RESEND_API_KEY');
  const route = forwardingRoute(env);
  async function retrieve(emailId, kind) {
    z.uuid().parse(emailId);
    const path = kind === 'sent' ? emailId : 'receiving/' + emailId + '?html_format=cid';
    const response = await fetcher('https://api.resend.com/emails/' + path, {
      headers: { authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (response.status === 404 && kind === 'sent') return null;
      throw new Error('Resend could not retrieve the email');
    }
    let length = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > sizeLimit) return null;
      chunks.push(chunk);
    }
    const email = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (email?.id !== emailId) throw new Error('Unexpected Resend email ID');
    return email;
  }
  async function received(input) {
    const task = job.safeParse(input);
    if (!task.success) throw new HttpError(400, 'invalid_resend_task');
    const email = await retrieve(task.data.emailId, 'received');
    if (!email) return null;
    const destination = route.destination(email);
    if (!destination || email.authentication?.dmarc === 'fail') return null;
    return parseMail(email, route.recipient, destination);
  }
  async function sentMessageId(id, customer) {
    const email = await retrieve(id, 'sent');
    if (!email || email.from !== route.recipient || !Array.isArray(email.to) ||
      email.to.length !== 1 || email.to[0] !== customer) return null;
    return messageId.safeParse(email.message_id).data ?? null;
  }
  return { received, sentMessageId };
}
