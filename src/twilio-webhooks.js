import twilio from 'twilio';
import { z } from 'zod';
import { requireSetting } from './config.js';

const sharedKeysSchema = z.record(
  z.string().regex(/^webhooks_sharedkey_[a-z0-9]{26}$/i),
  z.strictObject({
    secret: z.string().min(1),
    algorithm: z.enum([twilio.HMAC_SHA256, twilio.HMAC_SHA1]).default(twilio.HMAC_SHA256),
  }),
);

export function twilioWebhookVerifier(env) {
  const sharedKeys = sharedKeysSchema.parse(JSON.parse(requireSetting(env, 'SUPPORT_TWILIO_WEBHOOK_KEYS')));
  if (!Object.keys(sharedKeys).length) {
    throw new Error('Configure at least one Twilio SharedKey in SUPPORT_TWILIO_WEBHOOK_KEYS');
  }

  return (headers, url, fields) => {
    const signature = headers['x-twilio-signature'];
    if (typeof signature !== 'string' || !signature) return false;
    const settings = headers['x-twilio-webhooks-signature-settings'];
    if (typeof settings !== 'string') return false;
    const entries = settings.split(',').map((field) => field.trim().split('='));
    if (entries.length !== 2 || entries.some((entry) => entry.length !== 2)) return false;
    const { key, algorithm } = Object.fromEntries(entries);
    const configured = Object.hasOwn(sharedKeys, key) && sharedKeys[key];
    return Boolean(configured && algorithm === configured.algorithm &&
      twilio.validateRequest(configured.secret, signature, url, fields, configured.algorithm));
  };
}
