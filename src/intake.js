import { randomUUID } from 'node:crypto';
import twilio from 'twilio';
import { callSid, recordingSid } from './config.js';
import { handler, HttpError, prefix, readBody, reply } from './http.js';

const promptVersion = '1';
const voice = () => new twilio.twiml.VoiceResponse();
const spokenEmail = (address) => address.replace('@', ' at ').replaceAll('.', ' dot ');
const consentPrompt = (item) => 'To speak with support, press 1 to agree to have this call recorded and transcribed for your support case. ' +
  `To decline, press 2. You can also email us at ${spokenEmail(item.supportEmail)}.`;

export function createIntake({ state, products, numbers, enqueue, publicBaseUrl, accountSid, authToken, ringTimeout = 15, maxCallSeconds = 3600 }) {
  const origin = new URL(publicBaseUrl);
  if (origin.protocol !== 'https:' || origin.href !== `${origin.origin}/`) throw new Error('SUPPORT_PUBLIC_URL must be an HTTPS origin');
  const url = (route, params = {}) => {
    const endpoint = new URL(`${prefix}/voice/${route}`, origin);
    endpoint.search = new URLSearchParams(params).toString();
    return endpoint.href;
  };
  const send = (res, twiml) => reply(res, 200, twiml.toString(), 'text/xml; charset=utf-8');
  const fallback = (allowed = []) => {
    const response = voice();
    if (!allowed.length) response.say('Phone support is unavailable. Please use your product’s support email.');
    for (const item of allowed) response.say(`For ${item.name} support, email ${spokenEmail(item.supportEmail)}.`);
    response.hangup();
    return response;
  };
  const gather = (route, params, wording) => {
    const response = voice();
    response.gather({ input: 'dtmf', numDigits: 1, timeout: 6, actionOnEmptyResult: true, action: url(route, params) }).say(wording);
    response.hangup();
    return response;
  };
  const select = (item) => {
    if (item.isOpen && !item.isOpen(new Date())) {
      return { productId: item.id, outcome: 'closed' };
    }
    return {
      productId: item.id, outcome: 'consent', nonce: randomUUID(), attempt: 1,
      promptVersion, wording: consentPrompt(item),
    };
  };
  const menu = () => ({ outcome: 'menu', nonce: randomUUID(), attempt: 1 });

  function render(call, allowed) {
    if (call?.outcome === 'menu') {
      return gather('product', { nonce: call.nonce }, allowed.map((item, index) => `For ${item.name}, press ${index + 1}.`).join(' '));
    }
    if (call?.outcome === 'consent') {
      return gather('consent', { nonce: call.nonce }, call.wording);
    }
    const item = products.byId.get(call?.productId);
    return fallback(item ? [item] : allowed);
  }

  const post = (route) => `POST ${prefix}/voice/${route}`;
  const verified = (callback) => async (req, res, target) => {
    const fields = await readBody(req, 'application/x-www-form-urlencoded');
    const signedURL = `${origin.origin}${target.pathname}${target.search}`;
    if (!twilio.validateRequest(authToken, req.headers['x-twilio-signature'] ?? '', signedURL, fields)
      || fields.AccountSid !== accountSid || !callSid.test(fields.CallSid)) {
      throw new HttpError(403, 'invalid_twilio_request');
    }
    await callback(fields, res, target.searchParams);
  };

  return handler({
    [post('inbound')]: verified(async (fields, res) => {
      const allowed = products.byNumber.get(fields.To) ?? [];
      if (allowed.length === 0) return send(res, fallback());
      try {
        const first = allowed.length === 1 ? select(allowed[0]) : menu();
        const initial = { callId: fields.CallSid, allowed: allowed.map((item) => item.id), ...first };
        const current = await state.changeCall(fields.CallSid, (call) => ({
          update: call ? undefined : initial, result: call ?? initial,
        }));
        send(res, render(current, allowed));
      } catch {
        send(res, fallback(allowed));
      }
    }),
    [post('product')]: verified(async (fields, res, query) => {
      const allowed = products.byNumber.get(fields.To) ?? [];
      const choice = /^[1-9]$/.test(fields.Digits) ? allowed[Number(fields.Digits) - 1] : undefined;
      try {
        const current = await state.changeCall(fields.CallSid, (call) => {
          if (call?.outcome !== 'menu' || call.nonce !== query.get('nonce') || call.allowed.join() !== allowed.map((item) => item.id).join()) {
            return { result: call };
          }
          const update = choice ? select(choice) : call.attempt === 1
            ? { ...menu(), attempt: 2 }
            : { outcome: fields.Digits ? 'invalid_product' : 'product_timeout' };
          return { update, result: { ...call, ...update } };
        });
        send(res, render(current, allowed));
      } catch {
        send(res, fallback(allowed));
      }
    }),
    [post('consent')]: verified(async (fields, res, query) => {
      const allowed = products.byNumber.get(fields.To) ?? [];
      const nonce = query.get('nonce');
      let current;
      try {
        current = await state.changeCall(fields.CallSid, (call) => {
          if (!call || call.nonce !== nonce || !allowed.some((item) => item.id === call.productId)) return { result: null };
          if (call.outcome !== 'consent') return { result: call };
          const digit = fields.Digits;
          const choice = digit === '1' ? 'accepted' : digit === '2' ? 'declined' : digit ? 'invalid' : 'timeout';
          const update = ['invalid', 'timeout'].includes(choice) && call.attempt === 1
            ? { attempt: 2, nonce: randomUUID() }
            : { choice, outcome: choice, decidedAt: new Date().toISOString() };
          return { update, result: { ...call, ...update } };
        });
      } catch {
        console.error(JSON.stringify({ severity: 'ERROR', event: 'support_consent_write_failed' }));
        return send(res, fallback(allowed));
      }
      if (current?.choice !== 'accepted' || fields.Digits !== '1' || current.dialFinished) return send(res, render(current, allowed));
      const item = products.byId.get(current.productId);
      const response = voice();
      const dial = response.dial({
        action: url('dial-complete'), answerOnBridge: true, timeout: ringTimeout, timeLimit: maxCallSeconds,
        record: 'record-from-answer-dual', recordingStatusCallback: `${url('recording')}#rc=3&rp=ct,rt,5xx`,
        recordingStatusCallbackEvent: ['completed', 'absent'],
      });
      dial.number({ url: url('screen', { parent: fields.CallSid, nonce }) }, numbers[item.forwardingRef]);
      send(res, response);
    }),
    [post('screen')]: verified(async (fields, res, query) => {
      const parent = query.get('parent');
      const nonce = query.get('nonce');
      const response = voice();
      if (!callSid.test(parent) || parent === fields.CallSid) {
        response.hangup();
        return send(res, response);
      }
      const allowed = await state.changeCall(parent, (call) => {
        if (call?.choice !== 'accepted' || call.nonce !== nonce || call.dialFinished ||
          (call.operatorCallId && call.operatorCallId !== fields.CallSid)) return { result: false };
        return { update: { operatorCallId: fields.CallSid }, result: true };
      }).catch(() => false);
      if (!allowed) {
        response.hangup();
        return send(res, response);
      }
      send(res, gather('operator', { parent, nonce }, 'Recorded support call. Press 1 to accept.'));
    }),
    [post('operator')]: verified(async (fields, res, query) => {
      const response = voice();
      const parent = query.get('parent');
      const accepted = fields.Digits === '1' && callSid.test(parent) &&
        await state.changeCall(parent, (call) => {
          if (call?.choice !== 'accepted' || call.nonce !== query.get('nonce') || call.dialFinished ||
            call.operatorCallId !== fields.CallSid) return { result: false };
          return { update: { operatorAccepted: true }, result: true };
        }).catch(() => false);
      if (!accepted) response.hangup();
      send(res, response);
    }),
    [post('dial-complete')]: verified(async (fields, res) => {
      const call = await state.changeCall(fields.CallSid, (current) => {
        if (current?.choice !== 'accepted') return {};
        const connected = Boolean(current.operatorAccepted && fields.DialCallStatus === 'completed' && fields.DialBridged !== 'false');
        const update = { dialFinished: true, dialOutcome: connected ? 'connected' : 'no_operator' };
        return { update, result: { ...current, ...update } };
      }).catch(() => null);
      const item = products.byId.get(call?.productId ?? (products.byNumber.get(fields.To)?.length === 1
        ? products.byNumber.get(fields.To)[0].id : undefined));
      if (call?.dialOutcome !== 'connected') return send(res, fallback(item ? [item] : products.byNumber.get(fields.To)));
      const response = voice();
      response.hangup();
      send(res, response);
    }),
    [post('recording')]: verified(async (fields, res) => {
      if (fields.RecordingStatus === 'absent') {
        const call = await state.call(fields.CallSid);
        if (call?.operatorAccepted) console.error(JSON.stringify({
          severity: 'ERROR', event: 'support_recording_absent', callId: fields.CallSid,
        }));
        return reply(res, 204);
      }
      if (fields.RecordingStatus === 'completed' && recordingSid.test(fields.RecordingSid) &&
        await state.attachRecording(fields.CallSid, fields.RecordingSid)) {
        await enqueue(fields.RecordingSid);
      }
      reply(res, 204);
    }),
  });
}
