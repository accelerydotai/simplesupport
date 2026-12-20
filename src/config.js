import { z } from 'zod';

export const recordingSid = /^RE[0-9a-f]{32}$/i;
export const callSid = /^CA[0-9a-f]{32}$/i;
const phone = /^\+[1-9]\d{7,14}$/;
const productId = /^[a-z0-9][a-z0-9-]{0,62}$/;
const actionId = /^[a-z][a-z0-9_-]{0,63}$/;
export const githubRepository = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const product = z.object({
  id: z.string().regex(productId),
  name: z.string().min(1).max(100),
  aliases: z.array(z.string()).default([]),
  supportEmail: z.email(),
  forwardingRef: z.string().min(1),
  ticket: z.discriminatedUnion('type', [
    z.object({ type: z.literal('github'), repository: z.string().regex(githubRepository), label: z.string().min(1).max(50) }),
    z.object({ type: z.literal('custom'), destination: z.string().min(1), label: z.string().min(1) }),
  ]),
  actions: z.array(z.string().regex(actionId)).default([]),
  isOpen: z.custom((value) => typeof value === 'function').optional(),
});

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
  return { byId, byNumber };
}

export function requireSetting(env, name) {
  if (!env[name]) throw new Error(`Missing ${name}`);
  return env[name];
}

export function forwardingNumbers(env, products) {
  const numbers = z.record(z.string(), z.string().regex(phone)).parse(
    JSON.parse(requireSetting(env, 'SUPPORT_FORWARDING')),
  );
  for (const item of products.byId.values()) {
    if (!Object.hasOwn(numbers, item.forwardingRef)) throw new Error('Missing product forwarding destination');
  }
  return numbers;
}
