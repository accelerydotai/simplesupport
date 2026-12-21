import { z } from 'zod';
import { requireSetting } from './config.js';

export const automationHeaders = { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' };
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
