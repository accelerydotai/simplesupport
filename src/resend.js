import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireSetting } from './config.js';

const automationHeaders = { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' };
export const address = z.email().max(254);
export const messageId = z.string().max(255).regex(/^<[^<>\s\x00-\x1f\x7f]+@[^<>\s\x00-\x1f\x7f]+>$/);
export const mailboxFor = (env) => address.parse(requireSetting(env, 'SUPPORT_MAILBOX')).toLowerCase();
export const incoming = z.strictObject({
  to: address,
  from: address,
  messageId, references: z.array(messageId).max(12),
  subject: z.string().max(250).regex(/^[^\u0000-\u001f\u007f]*$/),
  text: z.string().max(12_000),
});

export function resendSender(env, fetcher = fetch) {
  const apiKey = requireSetting(env, 'SUPPORT_RESEND_API_KEY');
  const sender = mailboxFor(env);
  return async ({ to, subject, text, inReplyTo }) => {
    const headers = { ...automationHeaders };
    // Preserve a known ID in the reply chain. Some clients keep only the
    // provider-assigned Message-ID, which the worker can look up by send ID.
    if (inReplyTo) headers['In-Reply-To'] = headers.References = messageId.parse(inReplyTo);
    const options = {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7500),
      headers: {
        authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        from: sender, to: [address.parse(to)], reply_to: sender, text,
        subject: subject.replace(/[\r\n]/g, ' '), headers,
      }),
    };
    // Retry a lost acknowledgement with the very same provider idempotency key.
    const send = () => fetcher('https://api.resend.com/emails', options);
    const response = await send().catch(() => send());
    if (!response.ok) {
      const error = new Error('Resend rejected delivery');
      if (response.status >= 400 && response.status < 500 && response.status !== 409) error.responseCode = response.status;
      throw error;
    }
    if (inReplyTo) {
      const data = await response.json().catch(() => null);
      if (z.uuid().safeParse(data?.id).success) return { resendId: data.id };
    } else {
      await response.body?.cancel();
    }
  };
}
