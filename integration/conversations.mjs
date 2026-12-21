import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { transcribeChannels, twilioRecordings } from '../src/media.js';
import { mailbox, caller, parseInvite, sid, stack, verifiedEmail } from '../test-utils/stack.js';

const exec = promisify(execFile);
const host = '127.0.0.1';

async function container(t, ports, ...args) {
  const run = await exec('docker', ['run', '--detach', '--rm', ...ports.flatMap((p) => ['-p', host + '::' + p]), ...args]);
  const id = run.stdout.trim();
  t.after(() => exec('docker', ['stop', '--time', '2', id]));
  const output = await exec('docker', ['inspect', '--format', '{{json .NetworkSettings.Ports}}', id]);
  const published = JSON.parse(output.stdout);
  return ports.map((port) => Number(published[port + '/tcp'][0].HostPort));
}

async function ready(probe) {
  for (let attempt = 0; ; attempt++) {
    try { return await probe(); } catch (error) {
      if (attempt >= 60) throw error;
      await delay(500);
    }
  }
}

test('Signed Resend webhook, web form, Firestore, returning call, FFmpeg, comment and agent reply', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'simplesupport-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    const [port] = await container(t, [8080], 'gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators',
      'gcloud', 'emulators', 'firestore', 'start', '--host-port=0.0.0.0:8080', '--project=demo-simplesupport', '--quiet');
    process.env.FIRESTORE_EMULATOR_HOST = host + ':' + port;
    await ready(() => fetch('http://' + process.env.FIRESTORE_EMULATOR_HOST, { signal: AbortSignal.timeout(1500) }));
  }

  const audio = join(dir, 'recording.wav');
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'aevalsrc=sin(440*2*PI*t)|sin(220*2*PI*t):s=8000:d=1', audio]);
  const media = [];
  const twilio = twilioRecordings({ accountSid: sid('AC'), keySid: 'test', keySecret: 'test' }, async (url, opts) => {
    media.push(opts.method ?? 'GET');
    if (opts.method === 'DELETE') return new Response(null, { status: 204 });
    assert.ok(url.endsWith('.wav?RequestedChannels=2'));
    return new Response(await readFile(audio));
  });
  let parts = 0;
  const s = await stack(t, { providers: {
    twilio,
    storage: {
      async storeAudio(id, download) { this.wav = await download(id); return { generation: '1' }; },
      async readAudio() { return this.wav; },
      async readTranscript() { return this.transcript; },
      async storeTranscript(_id, transcript) { this.transcript = transcript; return transcript; },
    },
    split: (wav) => transcribeChannels(wav, async (mp3) => {
      assert.ok(mp3.length > 1000);
      parts++;
      return 'Synthetic test audio.';
    }),
  } });
  const deliver = (fields = {}) => s.receive({
    from: verifiedEmail, to: mailbox, subject: 'New support request',
    messageId: '<' + randomUUID() + '@example.test>', references: [], text: 'Question', ...fields,
  });
  await s.run('set_support_contact', { userId: 'account', contact: { phone: caller, verifiedEmail } });
  assert.deepEqual(await (await deliver({ to: 'other@example.test' })).json(), { accepted: false });
  assert.deepEqual(await (await deliver()).json(), { accepted: true });
  const [invitation] = s.outbox;
  const link = parseInvite(invitation);
  assert.equal(s.repo.items.size, 0);
  assert.equal((await s.submit({ ...link, productId: 'first', subject: 'Preview', details: 'Blank screen' })).status, 200);
  assert.equal(s.repo.items.size, 1);

  const call = sid('CA');
  const menu = await s.respond(await s.start(call), call, '1');
  const verify = await s.respond(menu, call, '1');
  const pin = s.outbox.at(-1).text.match(/\b\d{8}\b/)[0];
  const options = await s.respond(verify, call, pin);
  assert.match(options, /Preview problem/);
  const talk = await s.respond(options, call, '1');
  assert.match(talk, /<Recording channels="dual"/);
  const answer = await s.respond(talk, call, '', { SpeechResult: 'The window is blank.' });
  assert.match(answer, /Did the preview improve/);
  await s.respond(answer, call, '0');
  const recording = sid('RE');
  await s.recording(call, recording);
  assert.equal((await s.process(recording)).status, 204);
  assert.equal(parts, 2);
  assert.deepEqual(media, ['GET', 'DELETE']);
  assert.equal(s.repo.comments.length, 1);
  assert.match(s.repo.comments[0].body, /storage.cloud.google.com/);
  const body = 'Please send the app version.';
  await s.run('reply_by_email', { number: 1000, requestId: randomUUID(), body });
  const sent = s.outbox.at(-1);
  assert.equal(sent.text, body);
  assert.deepEqual(await (await deliver({ references: [sent.messageId], text: 'The latest build' })).json(), { accepted: true });
  assert.equal(s.repo.items.size, 1);
  assert.equal(s.repo.comments.length, 2);
  assert.equal(s.repo.comments[1].number, 1000);
});
