import { z } from 'zod';

export const recordingSid = /^RE[0-9a-f]{32}$/i;
export const callSid = /^CA[0-9a-f]{32}$/i;
export const phone = /^\+[1-9]\d{7,14}$/;
const productId = /^[a-z0-9][a-z0-9-]{0,62}$/;
const actionId = /^[a-z][a-z0-9_-]{0,63}$/;
export const githubRepository = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const product = z.object({
  id: z.string().regex(productId),
  name: z.string().min(1).max(100),
  aliases: z.array(z.string()).default([]),
  supportEmail: z.email(),
  forwardingRef: z.string().min(1).optional(),
  voice: z.strictObject({
    mode: z.enum(['operator', 'ai']),
    instructions: z.string().max(4000).optional(),
  }).default({ mode: 'operator' }),
  ticket: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('github'), repository: z.string().regex(githubRepository), label: z.string().min(1).max(50),
      additionalLabels: z.array(z.string().min(1).max(50)).max(9).optional(),
    }),
    z.object({ type: z.literal('custom'), destination: z.string().min(1), label: z.string().min(1) }),
  ]),
  actions: z.array(z.string().regex(actionId)).default([]),
  isOpen: z.custom((value) => typeof value === 'function').optional(),
}).refine((item) => item.voice.mode === 'ai' || item.forwardingRef, 'Operator calls need a forwardingRef');

export function registry(config) {
  const products = z.array(product).min(1).parse(config.products);
  const byId = new Map(products.map((item) => [item.id, Object.freeze(item)]));
  if (products.length !== byId.size) throw new Error('Duplicate product ID');
  const byNumber = new Map(Object.entries(config.numbers ?? {}).map(([number, ids]) => {
    const valid = phone.test(number) && Array.isArray(ids) && ids.length > 0 && ids.length <= 9 &&
      new Set(ids).size === ids.length && ids.every((id) => byId.has(id));
    if (!valid) throw new Error('Invalid product number mapping');
    return [number, ids.map((id) => byId.get(id))];
  }));
  for (const hook of ['lookupSupportUser', 'lookupSupportUserByEmail', 'replyToCaller']) {
    if (config[hook] !== undefined && typeof config[hook] !== 'function') throw new Error(`${hook} must be a function`);
  }
  const mailProducts = new Map();
  for (const id of z.array(z.string()).max(100).default([]).parse(config.mailProductIds)) {
    const item = byId.get(id);
    if (item?.ticket.type !== 'github' || mailProducts.has(id)) {
      throw new Error('mailProductIds must list unique GitHub products');
    }
    mailProducts.set(id, item);
  }
  return { byId, byNumber, mailProducts };
}

export function requireSetting(env, name) {
  if (!env[name]) throw new Error(`Missing ${name}`);
  return env[name];
}

export function forwardingNumbers(env, products) {
  const operators = [...products.byId.values()].filter((item) => item.voice.mode === 'operator');
  if (!operators.length) return {};
  const numbers = z.record(z.string(), z.string().regex(phone)).parse(
    JSON.parse(requireSetting(env, 'SUPPORT_FORWARDING')),
  );
  for (const item of operators) {
    if (!Object.hasOwn(numbers, item.forwardingRef)) throw new Error('Missing product forwarding destination');
  }
  return numbers;
}
