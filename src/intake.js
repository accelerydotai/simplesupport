import { randomUUID } from 'node:crypto';
import twilio from 'twilio';
import { callSid, recordingSid } from './config.js';
import { handler, HttpError, prefix, readBody, reply } from './http.js';
import { keyFor } from './requests.js';
import { firstVoiceStep } from './voice.js';
import { formRoutes } from './form.js';

const promptVersion = '1';
const voice = () => new twilio.twiml.VoiceResponse();
const spokenEmail = (address) => address.replace('@', ' at ').replaceAll('.', ' dot ');
const consentPrompt = (item) => 'To speak with support, press 1 to agree to have this call recorded and transcribed for your support case. ' +
  `To decline, press 2. You can also email us at ${spokenEmail(item.supportEmail)}.`;

export function createIntake({ config, state, products, numbers, enqueue, emailRoutes, worker, publicBaseUrl, accountSid, verifyWebhook, ringTimeout = 15, maxCallSeconds = 3600 }) {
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
  const recording = {
    recordingStatusCallback: `${url('recording')}#rc=3&rp=ct,rt,5xx`,
    recordingStatusCallbackEvent: ['completed', 'absent'],
  };

  function instruction({ voiceStep, nonce, prompt, record }, callId, item) {
    const response = voice();
    if (voiceStep === 'dial') {
      const dial = response.dial({
        action: url('dial-complete'), answerOnBridge: true, timeout: ringTimeout, timeLimit: maxCallSeconds,
        record: 'record-from-answer-dual', ...recording,
      });
      dial.number({ url: url('screen', { parent: callId, nonce }) }, numbers[item.forwardingRef]);
      return response;
    }
    if (voiceStep === 'end') {
      response.say(prompt);
    } else {
      const talk = voiceStep === 'talk';
      if (record && talk) response.start().recording({ channels: 'dual', ...recording });
      response.gather({
        input: talk ? 'speech dtmf' : 'dtmf', action: url('respond', { nonce }),
        numDigits: voiceStep === 'code' ? 8 : 1, actionOnEmptyResult: true,
        timeout: voiceStep === 'code' ? 45 : 8, ...(talk && { speechTimeout: 2 }),
      }).say(prompt);
    }
    response.hangup();
    return response;
  }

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
    if (!verifyWebhook(req.headers, signedURL, fields)
      || fields.AccountSid !== accountSid || typeof fields.CallSid !== 'string' || !callSid.test(fields.CallSid)) {
      throw new HttpError(403, 'invalid_twilio_request');
    }
    await callback(fields, res, target.searchParams);
  };

  return handler({
    ...emailRoutes,
    ...(products.mailProducts.size > 0 && formRoutes(worker)),
    [post('inbound')]: verified(async (fields, res) => {
      const allowed = products.byNumber.get(fields.To) ?? [];
      if (allowed.length === 0) return send(res, fallback());
      try {
        const first = allowed.length === 1 ? select(allowed[0]) : menu();
        const initial = {
          callId: fields.CallSid, callerKey: keyFor(fields.From ?? '', fields.To),
          allowed: allowed.map((item) => item.id), ...first,
        };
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
          const item = allowed.find((item) => item.id === call?.productId);
          if (!item || call.nonce !== nonce || call.callerKey !== keyFor(fields.From ?? '', fields.To)) return { result: null };
          if (call.outcome !== 'consent') return { result: call };
          const digit = fields.Digits;
          const choice = digit === '1' ? 'accepted' : digit === '2' ? 'declined' : digit ? 'invalid' : 'timeout';
          const update = ['invalid', 'timeout'].includes(choice) && call.attempt === 1
            ? { attempt: 2, nonce: randomUUID() }
            : { choice, outcome: choice, decidedAt: new Date().toISOString() };
          if (choice === 'accepted') {
            const first = firstVoiceStep(item, config);
            return {
              update: { ...update, ...first.update, destination: JSON.stringify(item.ticket) },
              result: { productId: item.id, instruction: first.result },
            };
          }
          return { update, result: { ...call, ...update } };
        });
      } catch {
        console.error(JSON.stringify({ severity: 'ERROR', event: 'support_consent_write_failed' }));
        return send(res, fallback(allowed));
      }
      if (!current?.instruction) return send(res, render(current, allowed));
      send(res, instruction(current.instruction, fields.CallSid, products.byId.get(current.productId)));
    }),
    [post('respond')]: verified(async (fields, res, query) => {
      const allowed = products.byNumber.get(fields.To) ?? [];
      try {
        const result = await worker('voice', {
          callId: fields.CallSid, nonce: query.get('nonce'), from: fields.From ?? '', to: fields.To,
          digits: fields.Digits ?? '', speech: fields.SpeechResult ?? '',
        });
        const item = allowed.find((item) => item.id === result.productId);
        if (!item) return send(res, fallback(allowed));
        send(res, instruction(result, fields.CallSid, item));
      } catch {
        send(res, fallback(allowed));
      }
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
        if (call?.choice !== 'accepted' || call.voiceStep !== 'dial' || call.nonce !== nonce || call.dialFinished ||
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
          if (call?.choice !== 'accepted' || call.voiceStep !== 'dial' || call.nonce !== query.get('nonce') || call.dialFinished ||
            call.operatorCallId !== fields.CallSid) return { result: false };
          return { update: { operatorAccepted: true }, result: true };
        }).catch(() => false);
      if (!accepted) response.hangup();
      send(res, response);
    }),
    [post('dial-complete')]: verified(async (fields, res) => {
      const call = await state.changeCall(fields.CallSid, (current) => {
        if (current?.choice !== 'accepted' || current.voiceStep !== 'dial') return {};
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
        if (call?.operatorAccepted || call?.automated) console.error(JSON.stringify({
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
