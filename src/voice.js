import { randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { callSid } from './config.js';
import { HttpError } from './http.js';
import { keyFor } from './requests.js';

const derive = promisify(scrypt);
const menu = 'Are you calling about an existing support request? Press 1 for an existing request. ' +
  'Press 2 for a new request on your account, or 3 to start a new request as a guest.';
const verification = 'If this phone number matches your account, enter the eight digit code sent to your verified email. ' +
  'Use the keypad. Never read this code out loud.';
const goodbye = 'Thanks for calling. Goodbye.';
const failed = 'We could not verify your account. Please contact support by email.';
const command = z.strictObject({
  callId: z.string().regex(callSid), nonce: z.uuid(),
  from: z.string().max(100), to: z.string().max(100),
  digits: z.string().max(32), speech: z.string().max(4000),
});

export const voiceReply = z.strictObject({ text: z.string().trim().min(1).max(600), endCall: z.boolean() });

export function hasDirectory(product, config) {
  const registered = product.actions.includes('set_support_contact') &&
    !config.actions?.some((action) => action.name === 'set_support_contact');
  return product.ticket.type === 'github' && Boolean(config.lookupSupportUser || registered);
}

function step(voiceStep, prompt, extra = {}, record = false) {
  const nonce = randomUUID();
  return { update: { voiceStep, nonce, ...extra }, result: { voiceStep, nonce, prompt, record } };
}

function finish(prompt) {
  return step('end', prompt, { challenge: null, choices: null, history: null, issueTitle: null });
}

function connect(product, extra = {}) {
  const update = { ...extra, challenge: null, choices: null };
  if (product.voice.mode === 'operator') return step('dial', '', update);
  const prompt = 'I’m the automated support assistant for ' + product.name + '. ' +
    'Recording starts now. Please leave out passwords, codes and payment details. Press zero to finish. ' +
    (extra.target ? 'What would you like to add to your request?' : 'How can I help you today?');
  return step('talk', prompt, { ...update, automated: true, startedAt: Date.now(), history: [], turns: 0 }, true);
}

export function firstVoiceStep(product, config) {
  return hasDirectory(product, config) ? step('request', menu) : connect(product);
}

export function createVoiceSupport({ config, state, products, github, sendMail, model }) {
  const { requests } = state;
  async function list(product, owner, cursor, prefix = '') {
    const issues = await github.forProduct(product);
    const page = await requests.listOpen(owner, issues, cursor);
    const options = page.choices.map(({ title }, i) => 'Press ' + (i + 1) + ' for ' + title + '.');
    if (!options.length) options.push('No open requests found' + (cursor || page.cursor ? ' on this page.' : '.'));
    if (page.cursor) options.push('Press 9 to check more requests.');
    options.push('Press 0 for a new request, or 8 to finish.');
    return step('select', prefix + options.join(' '), {
      owner, challenge: null, cursor: page.cursor, pageStart: cursor ?? null,
      choices: page.choices.map(({ number, issueId }) => ({ number, issueId })),
    });
  }

  async function talk(call, product, { digits, speech }) {
    if (digits === '0' || Date.now() - call.startedAt >= (config.maxCallSeconds ?? 3600) * 1000 || call.turns >= 20) {
      return finish(goodbye);
    }
    if (!speech.trim()) return call.silent ? finish(goodbye) :
      step('talk', 'I didn’t catch that. Please speak again, or press zero to finish.', { silent: true });
    const history = call.history;
    const input = {
      product: { id: product.id, name: product.name }, instructions: product.voice.instructions ?? '',
      issueTitle: call.issueTitle ?? null, history, speech: speech.trim().slice(0, 2000),
    };
    try {
      const signal = AbortSignal.timeout(8000);
      const response = await Promise.race([
        config.replyToCaller ? config.replyToCaller({ ...input, signal }) : model.reply(input),
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      ]);
      const { text, endCall } = voiceReply.parse(response);
      if (endCall) return finish(text);
      return step('talk', text, {
        turns: call.turns + 1, silent: false, history: [...history, { caller: input.speech, assistant: text }].slice(-6),
      });
    } catch {
      console.error(JSON.stringify({ severity: 'ERROR', event: 'support_voice_reply_failed' }));
      return finish('I’m having trouble responding. We will process the recording for support. ' + goodbye);
    }
  }

  return async function respond(input) {
    const parsed = command.safeParse(input);
    if (!parsed.success) throw new HttpError(400, 'invalid_voice_input');
    const { callId, nonce, from, to, digits } = parsed.data;
    const call = await state.call(callId);
    const product = products.byId.get(call?.productId);
    function check(current, expected) {
      if (!product || current?.choice !== 'accepted' || current.recordingId || current.nonce !== expected.nonce ||
        current.callerKey !== keyFor(from, to) || current.productId !== product.id ||
        current.destination !== JSON.stringify(product.ticket) || current.voiceStep !== expected.voiceStep ||
        !products.byNumber.get(to)?.includes(product)) throw new HttpError(409, 'voice_step_unavailable');
    }
    const original = { nonce, voiceStep: call?.voiceStep };
    check(call, original);
    const advance = (next, expected = original) => state.changeCall(callId, async (current, tx) => {
      check(current, expected);
      const change = typeof next === 'function' ? await next(tx) : next;
      return { update: change.update, result: { ...change.result, productId: product.id } };
    });
    if (call.voiceStep === 'talk' && call.automated && product.voice.mode === 'ai') {
      return advance(await talk(call, product, parsed.data));
    }
    if (!hasDirectory(product, config) || Date.now() - Date.parse(call.decidedAt) > 15 * 60_000) {
      return advance(finish(failed));
    }
    if (call.voiceStep === 'request') {
      if (digits === '3') return advance(connect(product));
      if (!['1', '2'].includes(digits)) return advance(call.retried ? finish(goodbye) : step('request', menu, { retried: true }));
      const account = await requests.lookup(product, from, config.lookupSupportUser);
      const code = String(randomInt(100_000_000)).padStart(8, '0');
      const salt = randomUUID();
      const hash = (await derive(code, salt, 32)).toString('hex');
      const result = await advance(async (tx) => {
        const send = account && await requests.reserveCode(tx, account.verifiedEmail);
        const challenge = send ? { salt, hash, accountKey: keyFor(account.owner, account.verifiedEmail) } : null;
        const next = step('code', verification, {
          challenge, existing: digits === '1', attempts: 0, expiresAt: Date.now() + 300_000,
        });
        next.result.send = send;
        return next;
      });
      const { send, ...instruction } = result;
      if (send) await sendMail({
        to: account.verifiedEmail, subject: 'Your support call verification code',
        text: `Your code for the ${product.name} support call is ${code}. It expires in five minutes. ` +
          'Enter it on your phone keypad. Never share it with anyone. If you did not call, ignore this email.',
      });
      return instruction;
    }
    if (call.voiceStep === 'code') {
      const { challenge } = call;
      if (Date.now() >= call.expiresAt) return advance(finish(failed));
      const candidate = await derive(digits, challenge?.salt ?? randomUUID(), 32);
      const matches = challenge && /^\d{8}$/.test(digits) && timingSafeEqual(candidate, Buffer.from(challenge.hash, 'hex'));
      const account = matches && await requests.lookup(product, from, config.lookupSupportUser);
      if (!account || keyFor(account.owner, account.verifiedEmail) !== challenge.accountKey) {
        return advance(call.attempts >= 2 ? finish(failed) :
          step('code', 'That code was not accepted. ' + verification, { attempts: call.attempts + 1 }));
      }
      // Consume the code before querying GitHub, even on concurrent webhook delivery.
      const verified = await advance(() => Date.now() >= call.expiresAt ? finish(failed) :
        step('verified', '', { challenge: null, owner: account.owner }));
      if (verified.voiceStep === 'end') return verified;
      const next = call.existing ? await list(product, account.owner) : connect(product, { owner: account.owner });
      return advance(next, verified);
    }
    if (call.voiceStep === 'select' && call.owner) {
      if (digits === '8') return advance(finish(goodbye));
      if (digits === '0') return advance(connect(product));
      if (digits === '9' && call.cursor) return advance(await list(product, call.owner, call.cursor));
      const target = /^[1-6]$/.test(digits) && call.choices[Number(digits) - 1];
      if (!target) {
        if (call.selectionRetried) return advance(finish(goodbye));
        const again = await list(product, call.owner, call.pageStart, 'Please choose an option. ');
        again.update.selectionRetried = true;
        return advance(again);
      }
      await requests.assertLinked(call.owner, target);
      const issues = await github.forProduct(product);
      const issue = await issues.get(target.number).catch((error) => {
        if (error.status === 404) return null;
        throw error;
      });
      if (issue?.id !== target.issueId || issue.state !== 'open') {
        return advance(await list(product, call.owner, call.pageStart, 'That request is no longer available. '));
      }
      return advance(connect(product, { target, issueTitle: issue.title.slice(0, 150) }));
    }
    throw new HttpError(409, 'voice_step_unavailable');
  };
}
