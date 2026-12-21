import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import twilio from 'twilio';
import { Webhook } from 'svix';
import { createSupportHandler } from '../src/index.js';
import { createGitHubClient, githubRequester } from '../src/github.js';
import { createState } from '../src/state.js';
import { testDatabase } from './database.js';

const origin = 'https://intake.example.test';
const account = 'AC' + '1'.repeat(32);
const secret = 'fixture';
const key = 'webhooks_sharedkey_' + '1'.repeat(26);
export const sid = (prefix) => prefix + randomBytes(16).toString('hex');
export const caller = '+15550100200';
export const mailbox = 'support@help.example.test';
export const verifiedEmail = 'case@example.test';
const number = '+15550100100';
const auth = 'integration-test-token';

export function repository() {
  const items = new Map();
  const comments = [];
  const reads = [];
  let lost = false;
  function add(number, title, fields = {}) {
    const item = {
      id: 10_000 + number, number, title, body: 'Internal details', state: 'open',
      labels: [{ name: 'first' }], html_url: 'https://github.com/example/support/issues/' + number, ...fields,
    };
    items.set(number, item);
    return item;
  }
  const request = githubRequester(async (url, { method, headers, body }) => {
    assert.equal(headers.authorization, 'Bearer fixture');
    const path = new URL(url).pathname;
    const root = '/repos/example/support';
    if (path === root) return Response.json({ private: true, id: 125, full_name: 'example/support' });
    if (path.startsWith(root + '/labels/')) return Response.json({});
    if (path === root + '/issues') {
      if (method === 'GET') return Response.json([...items.values()]);
      const data = JSON.parse(body);
      const issue = add(1000 + items.size, data.title, { body: data.body, labels: data.labels.map((name) => ({ name })) });
      if (lost) {
        lost = false;
        throw new Error('Lost response after create');
      }
      return Response.json(issue);
    }
    const number = Number(path.split('/')[5]);
    const issue = items.get(number);
    if (!issue) return Response.json({}, { status: 404 });
    if (path.endsWith('/comments')) {
      if (method === 'GET') return Response.json(comments.filter((item) => item.number === number));
      const id = comments.length + 1;
      const item = { id, number, body: JSON.parse(body).body, html_url: issue.html_url + '#issuecomment-' + id };
      comments.push(item);
      if (lost) {
        lost = false;
        throw new Error('Lost response after write');
      }
      return Response.json(item);
    }
    reads.push(number);
    return Response.json(issue);
  });
  return {
    github: createGitHubClient(() => ({ token: 'fixture', repositoryId: 125 }), request),
    add, items, comments, reads, loseNextResponse() { lost = true; },
  };
}

async function listen(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

export function product(id = 'first') {
  return {
    id, name: id === 'first' ? 'Vizumode' : 'Second product', supportEmail: mailbox,
    ticket: { type: 'github', repository: 'example/support', label: id },
    voice: { mode: 'ai', instructions: 'Help diagnose preview issues.' },
    actions: ['get_issue', 'link_issue', 'set_support_contact', 'list_issue_comments', 'reply_by_email'],
  };
}

export function post(url, input, headers = {}) {
  return fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input),
  });
}

export async function stack(t, options = {}) {
  const repo = repository();
  const db = options.db ?? testDatabase(t);
  const state = createState(db);
  const outbox = [];
  const queued = [];
  const turns = [];
  const transcripts = new Map();
  const config = {
    products: [product(), product('second')], numbers: { [number]: ['first'] }, mailProductIds: ['first', 'second'],
    ...options.config,
  };
  const incoming = new Map();
  const emailJobs = [];
  const env = {
    SUPPORT_MAILBOX: mailbox, SUPPORT_RESEND_RECEIVING: String(Boolean(config.mailProductIds.length)), SUPPORT_RESEND_API_KEY: 'test-resend',
    SUPPORT_RESEND_WEBHOOK_SECRET: 'whsec_' + randomBytes(32).toString('base64'),
    SUPPORT_PROJECT: 'demo-simplesupport', SUPPORT_PUBLIC_URL: origin, SUPPORT_TWILIO_ACCOUNT: account,
    SUPPORT_AUDIO_BUCKET: 'audio-test', SUPPORT_TRANSCRIPTS_BUCKET: 'transcripts-test', SUPPORT_INTERNAL_TOKEN: auth,
    SUPPORT_TWILIO_WEBHOOK_KEYS: JSON.stringify({ [key]: { secret } }), ...options.env,
  };
  const settings = {
    env, state, github: repo.github, enqueue: async (id) => queued.push(id),
    enqueueMail: async (id) => emailJobs.push(id),
    resendFetch: async (url) => Response.json(incoming.get(new URL(url).pathname.split('/').at(-1))),
    sendMail: async (message) => outbox.push(message),
    twilio: { download: async () => Buffer.from('audio'), remove: async () => {} },
    storage: {
      storeAudio: async (id, download) => { await download(id); return { generation: '1', sha256: 'digest' }; },
      readAudio: async () => Buffer.from('audio'),
      readTranscript: async (id) => transcripts.get(id),
      storeTranscript: async (id, value) => { transcripts.set(id, value); return value; },
    },
    split: async () => ({ caller: [{ text: 'Private raw transcription' }], operator: [] }),
    model: {
      async reply(input) {
        turns.push(input);
        return { text: 'Did the preview improve?', endCall: input.speech === 'done' };
      },
      async summarize() {
        return { title: 'Preview problem', issue: 'Resize fails for test@example.test', requestedOutcome: 'Fix it', commitments: 'None' };
      },
    },
    ...options.providers,
  };
  const role = (name) => listen(t, createSupportHandler(config, { ...settings, role: name }));
  const worker = await role('worker');
  env.SUPPORT_WORKER_URL = worker;
  const intake = await role('intake');
  const agent = await role('agent');
  const privatePost = (role, route, input, headers) => post(role + '/support/internal/' + route, input,
    { authorization: 'Bearer ' + auth, ...headers });
  const action = (action, input, productId = config.products[0].id) =>
    privatePost(agent, 'actions', { action, productId, input });
  const run = async (...args) => {
    const response = await action(...args);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.result;
  };
  async function call(path, callId, input = {}) {
    const body = { AccountSid: account, CallSid: callId, From: caller, To: number, ...input };
    const signed = twilio.getExpectedTwilioSignature(secret, origin + path, body, 'HMAC_SHA256');
    const response = await fetch(intake + path, {
      method: 'POST', headers: {
        'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signed,
        'x-twilio-webhooks-signature-settings': 'key=' + key + ',algorithm=HMAC_SHA256',
      }, body: new URLSearchParams(body),
    });
    assert.ok(response.ok, 'Twilio response ' + response.status);
    return response.text();
  }
  async function respond(xml, callId, digits = '', extra = {}) {
    const action = xml.match(/action="([^"]+)"/)?.[1].replaceAll('&amp;', '&');
    assert.ok(action?.startsWith(origin), 'No action in ' + xml);
    return call(action.slice(origin.length), callId, { Digits: digits, ...extra });
  }
  const start = (callId) => call('/support/voice/inbound', callId);
  const receive = async (mail) => {
    const id = randomUUID();
    const delivery = {
      id, from: mail.from, to: [mail.to], message_id: mail.messageId, text: mail.text,
      headers: {
        from: mail.from, to: mail.to, 'message-id': mail.messageId, subject: mail.subject,
        references: mail.references.join(' '),
      },
    };
    incoming.set(id, delivery);
    const body = JSON.stringify({ type: 'email.received', data: { ...delivery, email_id: id } });
    const now = new Date();
    const eventId = 'msg_' + randomUUID();
    const signer = new Webhook(env.SUPPORT_RESEND_WEBHOOK_SECRET);
    const response = await fetch(intake + '/support/email/resend', {
      method: 'POST', body, headers: {
        'content-type': 'application/json', 'svix-id': eventId,
        'svix-timestamp': String(Math.floor(now.valueOf() / 1000)),
        'svix-signature': signer.sign(eventId, now, body),
      },
    });
    if (!response.ok || !(await response.clone().json()).accepted) return response;
    assert.equal(emailJobs.pop(), id);
    return privatePost(worker, 'resend', { emailId: id });
  };
  const open = (link) => post(intake + '/support/request/open', link);
  const submit = (data) => post(intake + '/support/request', data);
  const recording = (callId, recordingId) => call('/support/voice/recording', callId,
    { RecordingSid: recordingId, RecordingStatus: 'completed' });
  const process = async (id) => {
    const download = await privatePost(worker, 'download', { recordingId: id });
    assert.equal(download.status, 204);
    const doc = (await db.collection('supportRecordings').doc(id).get()).data();
    return privatePost(worker, 'audio-finalized', {
      name: 'recordings/' + id + '.wav', generation: doc.audio.generation, bucket: env.SUPPORT_AUDIO_BUCKET,
    }, { 'ce-type': 'google.cloud.storage.object.v1.finalized' });
  };
  return {
    db, state, repo, outbox, queued, turns, transcripts, worker, agent, intake, run, action, start, respond, call,
    receive, submit, open, recording, process, privatePost,
  };
}

export function parseInvite(message) {
  const url = new URL(message.text.match(/https:\/\/\S+/)[0]);
  const [threadId, token] = url.hash.slice(1).split('.');
  return { threadId, token };
}
