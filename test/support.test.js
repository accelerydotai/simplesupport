import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import twilio from 'twilio';
import { z } from 'zod';
import { createSupportHandler, defineSupportAction } from '../src/index.js';
import { createGitHub } from '../src/github.js';

const call = `CA${'1'.repeat(32)}`;
const child = `CA${'2'.repeat(32)}`;
const account = `AC${'3'.repeat(32)}`;
const recording = `RE${'4'.repeat(32)}`;
const phone = '+15550100100';
const origin = 'https://support.example.com';
const token = 'twilio-test-token';
const products = ['first', 'second'].map((id) => ({
  id, name: id, supportEmail: `help@${id}.example`, forwardingRef: id,
  ticket: { type: 'github', repository: 'owner/support', label: id },
}));
const config = { products, numbers: { [phone]: ['first', 'second'] } };
const env = {
  SUPPORT_PUBLIC_URL: origin, SUPPORT_TWILIO_ACCOUNT: account, SUPPORT_TWILIO_AUTH_TOKEN: token,
  SUPPORT_FORWARDING: JSON.stringify({ first: '+15550100101', second: '+15550100102' }),
  SUPPORT_PROJECT: 'support-test', SUPPORT_AUDIO_BUCKET: 'raw', SUPPORT_TRANSCRIPTS_BUCKET: 'transcripts',
  SUPPORT_INTERNAL_TOKEN: 'internal-test-token',
};

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  return `http://127.0.0.1:${server.address().port}`;
}

function signed(base, path, fields = {}, valid = true) {
  const body = { CallSid: call, AccountSid: account, To: phone, ...fields };
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': valid ? twilio.getExpectedTwilioSignature(token, `${origin}${path}`, body) : 'incorrect',
    },
    body: new URLSearchParams(body),
  });
}

function callback(xml, name) {
  const url = xml.match(new RegExp(`https://support\\.example\\.com(/support/voice/${name}(?:\\?[^"]*)?)"`))[1];
  return url.replaceAll('&amp;', '&');
}

test('only a signed current prompt with a durable yes returns recording instructions', async (t) => {
  let current;
  let unavailable = false;
  const queued = [];
  const state = {
    async changeCall(_id, change) {
      if (unavailable) throw new Error('Firestore unavailable');
      const { update, result } = change(current);
      if (update) current = { ...current, ...update };
      return result;
    },
    async attachRecording(callId, id) {
      return current.choice === 'accepted' && current.callId === callId && id === recording;
    },
  };
  const base = await serve(t, createSupportHandler(config, {
    role: 'intake', env, state, enqueue: async (id) => queued.push(id),
  }));
  assert.equal((await signed(base, '/support/voice/inbound', {}, false)).status, 403);
  const menu = await (await signed(base, '/support/voice/inbound')).text();
  const selected = await (await signed(base, callback(menu, 'product'), { Digits: '2' })).text();
  assert.match(selected, /help at second dot example/);
  const firstPrompt = callback(selected, 'consent');
  const repeated = await (await signed(base, firstPrompt)).text();
  const secondPrompt = callback(repeated, 'consent');
  assert.notEqual(firstPrompt, secondPrompt);
  assert.doesNotMatch(await (await signed(base, firstPrompt, { Digits: '1' })).text(), /<Dial/);
  unavailable = true;
  assert.doesNotMatch(await (await signed(base, secondPrompt, { Digits: '1' })).text(), /<Dial/);
  unavailable = false;
  const dial = await (await signed(base, secondPrompt, { Digits: '1' })).text();
  assert.match(dial, /record="record-from-answer-dual"/);
  assert.match(dial, /\+15550100102/);
  assert.equal(current.choice, 'accepted');
  assert.match(current.wording, /second/);
  const screen = await (await signed(base, callback(dial, 'screen'), { CallSid: child })).text();
  const operator = callback(screen, 'operator');
  assert.match(await (await signed(base, operator, { CallSid: child })).text(), /<Hangup/);
  assert.equal(current.operatorAccepted, undefined);
  assert.doesNotMatch(await (await signed(base, operator, { CallSid: child, Digits: '1' })).text(), /<Hangup/);
  assert.equal(current.operatorAccepted, true);
  const event = { RecordingSid: recording, RecordingStatus: 'completed' };
  assert.equal((await signed(base, '/support/voice/recording', event)).status, 204);
  assert.deepEqual(queued, [recording]);
});

test('an explicit refusal and two silent prompts end without recording', async (t) => {
  const calls = new Map();
  const state = { async changeCall(id, change) {
    const { update, result } = change(calls.get(id));
    if (update) calls.set(id, { ...calls.get(id), ...update });
    return result;
  } };
  const base = await serve(t, createSupportHandler({ ...config, numbers: { [phone]: ['first'] } }, {
    role: 'intake', env, state, enqueue: async () => assert.fail('Should never enqueue'),
  }));
  const initial = await (await signed(base, '/support/voice/inbound')).text();
  const refused = await (await signed(base, callback(initial, 'consent'), { Digits: '2' })).text();
  assert.match(refused, /help at first dot example/);
  assert.doesNotMatch(refused, /<Dial/);
  assert.equal(calls.get(call).choice, 'declined');
  const other = { CallSid: child };
  const second = await (await signed(base, '/support/voice/inbound', other)).text();
  const repeated = await (await signed(base, callback(second, 'consent'), other)).text();
  const expired = await (await signed(base, callback(repeated, 'consent'), other)).text();
  assert.match(expired, /<Hangup/);
  assert.doesNotMatch(expired, /<Gather|<Dial/);
  assert.equal(calls.get(child).choice, 'timeout');
});

function privatePost(base, route, input, headers = {}) {
  return fetch(`${base}/support/internal/${route}`, {
    method: 'POST', body: JSON.stringify(input),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.SUPPORT_INTERNAL_TOKEN}`, ...headers },
  });
}

test('a lost issue creation response reconciles by marker and records one ticket', async (t) => {
  const record = { productId: 'first', operatorAccepted: true, stage: 'queued' };
  const order = [];
  let ticket;
  let writes = 0;
  let storedTranscript;
  const state = {
    withRecording: (_id, step) => step(record, async (patch) => Object.assign(record, patch)),
  };
  const base = await serve(t, createSupportHandler(config, {
    role: 'worker', state, env,
    storage: {
      async storeAudio(_id, download) {
        await download();
        order.push('verified');
        return { generation: '42', sha256: 'digest' };
      },
      readAudio: async () => Buffer.from('example'),
      readTranscript: async () => storedTranscript,
      storeTranscript: async (_id, value) => (storedTranscript = value),
    },
    twilio: { download: async () => order.push('downloaded'), remove: async () => order.push('deleted') },
    split: async () => ({ caller: [{ startSeconds: 0, text: 'Only in the transcript' }], operator: [] }),
    model: {
      summarize: async () => ({ title: 'Feature fails', issue: 'Email caller@example.com. Feature fails.', requestedOutcome: 'Repair', commitments: 'None stated' }),
    },
    github: { forProduct: async () => ({
      prepareCreate: async () => async ({ body }) => {
        writes++;
        assert.doesNotMatch(body, /caller@example\.com|Only in the transcript/);
        ticket = { url: 'https://github.com/owner/support/issues/21', number: 21, body };
        throw new Error('Connection closed after creation');
      },
      find: async (marker) => ticket?.body.includes(marker) ? ticket : null,
    }) },
  }));
  assert.equal((await privatePost(base, 'download', { recordingId: recording })).status, 204);
  assert.equal((await privatePost(base, 'download', { recordingId: recording })).status, 204);
  assert.deepEqual(order, ['downloaded', 'verified', 'deleted']);
  const object = { bucket: 'raw', name: `recordings/${recording}.wav`, generation: '42' };
  const ce = { 'ce-type': 'google.cloud.storage.object.v1.finalized' };
  assert.equal((await privatePost(base, 'audio-finalized', object, ce)).status, 503);
  assert.equal((await privatePost(base, 'audio-finalized', object, ce)).status, 204);
  assert.equal((await privatePost(base, 'audio-finalized', object, ce)).status, 204);
  assert.equal(record.ticket.number, 21);
  assert.equal(writes, 1);
});

test('agent actions are opt-in, validate input and receive a product-scoped client', async (t) => {
  const actions = [defineSupportAction({
    name: 'follow_up', description: 'Request follow-up.',
    input: z.strictObject({ issue: z.number().positive().int() }),
    run: ({ issue }, { issues }) => issues.comment({ number: issue, body: 'Follow up requested.' }),
  })];
  const base = await serve(t, createSupportHandler({
    ...config, actions, products: [{ ...products[0], actions: ['follow_up'] }, products[1]],
  }, {
    role: 'agent', env,
    github: { forProduct: async (product) => ({
      comment: async (input) => ({ repo: product.ticket.repository, label: product.ticket.label, ...input }),
    }) },
  }));
  const list = `${base}/support/internal/capabilities?productId=first`;
  assert.equal((await fetch(list)).status, 401);
  const capabilities = await (await fetch(list, { headers: { authorization: `Bearer ${env.SUPPORT_INTERNAL_TOKEN}` } })).json();
  assert.equal(capabilities.capabilities[0].name, 'follow_up');
  assert.deepEqual(capabilities.capabilities[0].inputSchema.required, ['issue']);
  const action = { productId: 'first', action: 'follow_up', input: { issue: 12 } };
  assert.equal((await privatePost(base, 'actions', { ...action, productId: 'second' })).status, 404);
  assert.equal((await privatePost(base, 'actions', { ...action, input: { issue: 12, repository: 'other/repo' } })).status, 400);
  const response = await privatePost(base, 'actions', action);
  assert.deepEqual(await response.json(), { result: { repo: 'owner/support', label: 'first', number: 12, body: 'Follow up requested.' } });
});

test('GitHub issues write tokens and mutations remain scoped to the configured product', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const marker = `<!-- simplesupport:${recording} -->`;
  const issue = {
    number: 12, title: 'Support case', state: 'open',
    body: marker, html_url: 'https://github.com/owner/support/issues/12', labels: [{ name: 'first' }],
  };
  const calls = [];
  const github = createGitHub({
    appId: 123, privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    installations: { 'owner/support': 456 },
  }, async (url, options) => {
    assert.equal(new URL(url).origin, 'https://api.github.com');
    const path = new URL(url).pathname;
    const request = options.body && JSON.parse(options.body);
    calls.push([options.method, path]);
    if (path === '/app/installations/456/access_tokens') {
      assert.deepEqual(request, { repositories: ['support'], permissions: { issues: 'write' } });
      assert.equal(options.headers.authorization.split('.').length, 3);
      return Response.json({ token: 'installation', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(options.headers.authorization, 'Bearer installation');
    if (path === '/repos/owner/support') return Response.json({ private: true, full_name: 'owner/support' });
    if (path === '/repos/owner/support/labels/first') return Response.json({ name: 'first' });
    if (path === '/repos/owner/support/issues/13') return Response.json({ ...issue, number: 13, labels: [{ name: 'second' }] });
    if (options.method === 'POST' && path === '/repos/owner/support/issues') {
      assert.deepEqual(request.labels, ['first']);
      return Response.json({ ...issue, ...request, labels: issue.labels });
    }
    if (path === '/repos/owner/support/issues/12') {
      if (options.method === 'PATCH') {
        assert.equal(request.body, `Resolved.\n\n${marker}`);
        return Response.json({ ...issue, ...request });
      }
      return Response.json(issue);
    }
    assert.fail(`Unexpected API request ${options.method} ${path}`);
  });
  const issues = await github.forProduct(products[0]);
  await issues.create({ title: 'Support case', body: marker });
  await assert.rejects(issues.comment({ number: 13, body: 'Follow up' }), { status: 404 });
  assert.equal((await issues.update({ number: 12, state: 'closed', body: 'Resolved.' })).state, 'closed');
  assert.equal(calls.filter(([method]) => method === 'POST').length, 2);
});
