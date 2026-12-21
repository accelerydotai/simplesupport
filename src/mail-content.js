import { incoming, messageId } from './resend.js';

export const sizeLimit = 10 * 1024 * 1024;
export const headers = [
  'to', 'from', 'message-id', 'subject', 'cc', 'bcc', 'in-reply-to', 'references', 'delivered-to',
  'x-original-to', 'x-envelope-to', 'auto-submitted', 'list-id', 'precedence', 'return-path', 'content-type',
];

export function single(addresses) {
  return addresses?.length === 1 && !addresses[0].group ? addresses[0].address : null;
}

function direct(parsed, recipient, forwardingAddress) {
  if (single(parsed.to?.value)?.toLowerCase() !== recipient) return false;
  const lines = (key) => parsed.headerLines.filter((entry) => entry.key === key);
  if (['to', 'from', 'message-id'].some((key) => lines(key).length !== 1)) return false;
  for (const key of ['x-original-to', 'delivered-to', 'x-envelope-to']) {
    if (lines(key).some(({ line }) => ![recipient, forwardingAddress].includes(
      line.slice(line.indexOf(':') + 1).trim().toLowerCase(),
    ))) return false;
  }
  if (lines('auto-submitted').some(({ line }) => !/^auto-submitted:\s*no\s*$/i.test(line))) return false;
  if (lines('list-id').length || /^(bulk|list|junk|auto_reply)$/i.test(parsed.headers.get('precedence') ?? '')) return false;
  if (lines('return-path').some(({ line }) => /<\s*>/.test(line))) return false;
  if (parsed.headers.get('content-type')?.value === 'multipart/report') return false;
  return true;
}

export function extract(parsed, recipient, forwardingAddress) {
  if (!direct(parsed, recipient, forwardingAddress)) return null;
  const refs = [parsed.inReplyTo, ...[parsed.references ?? []].flat().reverse()];
  const references = [...new Set(refs.filter((id) => messageId.safeParse(id).success))].slice(0, 12);
  const result = incoming.safeParse({
    to: recipient, from: single(parsed.from?.value), messageId: parsed.messageId, references,
    subject: (parsed.subject ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 250),
    text: (parsed.text ?? '').split(/\r?\n(?:>|On .+ wrote:|-----Original Message-----)/i)[0].trim().slice(0, 12_000),
  });
  return result.success ? result.data : null;
}
