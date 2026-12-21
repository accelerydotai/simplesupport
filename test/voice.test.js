import assert from 'node:assert/strict';
import { test } from 'node:test';
import { caller, post, product, sid, stack, verifiedEmail } from '../test-utils/stack.js';

const register = (s, userId = 'app-user') =>
  s.run('set_support_contact', { userId, contact: { phone: caller, verifiedEmail } });
const link = (s, number, userId = 'app-user') => s.run('link_issue', { userId, number });
const code = (s) => s.outbox.at(-1).text.match(/\d{8}/)[0];

async function menu(s, call) {
  const consent = await s.start(call);
  assert.match(consent, /agree/);
  assert.doesNotMatch(consent, /existing|<Start|<Dial/);
  const request = await s.respond(consent, call, '1');
  assert.match(request, /existing support request/);
  assert.doesNotMatch(request, /<Start|<Dial/);
  return request;
}

test('signed returning call verifies the account, chooses an open title, talks and reconciles a lost comment response', async (t) => {
  const s = await stack(t);
  const call = sid('CA');
  const recording = sid('RE');
  await register(s);
  for (const number of [41, 42, 43, 44, 45, 46, 47]) {
    s.repo.add(number, number === 42 ? 'Preview & resize' : 'Case ' + number);
    await link(s, number, number === 41 ? 'other-user' : 'app-user');
  }
  s.repo.items.get(43).state = 'closed';
  s.repo.items.get(44).labels = [{ name: 'second' }];
  s.repo.items.get(45).pull_request = {};
  s.repo.items.get(46).id += 100;
  s.repo.reads.length = 0;
  assert.equal((await post(s.worker + '/support/internal/voice', {})).status, 401);
  const request = await menu(s, call);
  const verify = await s.respond(request, call, '1');
  assert.match(verify, /numDigits="8"/);
  assert.doesNotMatch(verify, /<Recording|<Dial|Preview|@example/);
  assert.equal(s.outbox[0].to, verifiedEmail);
  assert.doesNotMatch(await s.respond(request, call, '1'), /<Gather|<Start|Preview/);
  assert.equal(s.outbox.length, 1);
  assert.deepEqual(s.repo.reads, []);
  assert.equal(await s.state.attachRecording(call, recording), false);
  const pin = code(s);
  const choices = await s.respond(verify, call, pin);
  assert.match(choices, /Press 1 for Preview &amp; resize/);
  assert.match(choices, /Press 2 for Case 47/);
  assert.doesNotMatch(choices, /Case 4[13456]|<Recording|Internal details/);
  assert.ok(!s.repo.reads.includes(41));
  assert.doesNotMatch(await s.respond(verify, call, pin), /Case 47|Preview/);
  assert.equal((await s.state.call(call)).challenge, null);
  const talk = await s.respond(choices, call, '1');
  assert.match(talk, /<Start><Recording channels="dual"/);
  assert.match(talk, /input="speech dtmf"/);
  const next = await s.respond(talk, call, '', { SpeechResult: 'My preview is empty.' });
  assert.match(next, /Did the preview improve/);
  assert.doesNotMatch(next, /<Recording/);
  assert.equal(s.turns[0].issueTitle, 'Preview & resize');
  assert.doesNotMatch(JSON.stringify(s.turns), /case@example|Internal details|Case 47/);
  const end = await s.respond(next, call, '', { SpeechResult: 'done' });
  assert.doesNotMatch(end, /<Gather/);
  assert.equal(s.turns[1].history[0].caller, 'My preview is empty.');
  assert.equal((await s.db.collection('supportVoiceSessions').doc(call).get()).exists, false);
  const consent = (await s.db.collection('supportCalls').doc(call).get()).data();
  assert.ok(!('history' in consent || 'challenge' in consent || 'callerKey' in consent));
  await s.recording(call, recording);
  assert.deepEqual(s.queued, [recording]);
  s.repo.loseNextResponse();
  assert.equal((await s.process(recording)).status, 503);
  assert.equal((await s.process(recording)).status, 204);
  assert.equal((await s.process(recording)).status, 204);
  assert.equal(s.repo.comments.length, 1);
  assert.equal(s.repo.items.size, 7);
  const [comment] = s.repo.comments;
  assert.equal(comment.number, 42);
  assert.ok(comment.body.includes('https://storage.cloud.google.com/transcripts-test/transcripts/' + recording + '.json'));
  assert.doesNotMatch(comment.body, /raw transcription|test@example|X-Goog-|Signature=/);
  assert.equal(s.transcripts.get(recording).channels.caller[0].text, 'Private raw transcription');
  const comments = await s.run('list_issue_comments', { number: 42 });
  assert.equal(comments.length, 1);
});

test('a verified new call creates and links exactly one issue, a guest cannot inherit an account', async (t) => {
  const s = await stack(t);
  await register(s);
  const first = sid('CA');
  const verify = await s.respond(await menu(s, first), first, '2');
  const recording = sid('RE');
  assert.match(await s.respond(verify, first, code(s)), /<Recording/);
  await s.recording(first, recording);
  assert.equal((await s.process(recording)).status, 204);
  assert.equal((await s.process(recording)).status, 204);
  const second = sid('CA');
  const prompt = await s.respond(await menu(s, second), second, '3');
  assert.match(prompt, /<Recording/);
  assert.equal(s.outbox.length, 1);
  assert.doesNotMatch(await s.respond(prompt, second, '0'), /<Gather/);
  const other = sid('RE');
  await s.recording(second, other);
  assert.equal((await s.process(other)).status, 204);
  assert.equal(s.repo.items.size, 2);
  assert.equal(s.repo.comments.length, 0);
  assert.equal((await s.db.collection('supportIssues').doc('11000').get()).exists, true);
  assert.equal((await s.db.collection('supportIssues').doc('11001').get()).exists, false);
});

test('no caller ID alone, expired code, guessing, changed account, or wrong product reveals issue titles', async (t) => {
  const s = await stack(t);
  s.repo.add(1, 'Secret title');
  await link(s, 1);
  await register(s);
  const call = sid('CA');
  const verify = await s.respond(await menu(s, call), call, '1');
  const pin = code(s);
  const wrong = pin === '00000000' ? '11111111' : '00000000';
  const changed = await s.respond(verify, call, pin, { From: '+15550100201' });
  assert.doesNotMatch(changed, /Secret title|<Gather|<Recording/);
  const first = await s.respond(verify, call, wrong);
  const second = await s.respond(first, call, wrong);
  const last = await s.respond(second, call, wrong);
  assert.doesNotMatch(last, /<Gather|<Recording/);
  assert.doesNotMatch(await s.respond(second, call, pin), /Secret title/);
  const next = sid('CA');
  const throttled = await s.respond(await menu(s, next), next, '1');
  assert.equal(s.outbox.length, 1);
  assert.doesNotMatch(await s.respond(throttled, next, pin), /Secret title/);
  assert.equal((await s.action('link_issue', { userId: 'someone-else', number: 1 })).status, 409);
  assert.equal((await s.action('link_issue', { userId: 'app-user', number: 1 }, 'second')).status, 404);
  assert.equal((await s.action('set_support_contact', {
    userId: 'other-user', contact: { phone: caller, verifiedEmail },
  })).status, 409);
  for (const [index, reason] of ['expired', 'revoked'].entries()) {
    await s.run('set_support_contact', {
      userId: 'app-user', contact: { phone: caller, verifiedEmail: 'new' + index + '@example.test' },
    });
    const id = sid('CA');
    const prompt = await s.respond(await menu(s, id), id, '1');
    if (reason === 'expired') await s.state.changeCall(id, () => ({ update: { expiresAt: 1 } }));
    else await s.run('set_support_contact', { userId: 'app-user', contact: null });
    assert.doesNotMatch(await s.respond(prompt, id, code(s)), /Secret title|<Recording/);
  }
  assert.equal(s.repo.reads.length, 3);
});

test('pagination rechecks the selected issue and fails closed when it closes before transcription', async (t) => {
  const s = await stack(t, { config: { lookupSupportUser: async () => ({ userId: 'app-user', verifiedEmail }) } });
  for (let i = 1; i <= 8; i++) {
    s.repo.add(i, 'Open ' + i);
    await link(s, i);
  }
  const call = sid('CA');
  const verify = await s.respond(await menu(s, call), call, '1');
  const page = await s.respond(verify, call, code(s));
  assert.match(page, /Press 9/);
  const last = await s.respond(page, call, '9');
  assert.match(last, /Open 7/);
  s.repo.items.get(7).state = 'closed';
  const next = await s.respond(last, call, '1');
  assert.match(next, /no longer available/);
  assert.doesNotMatch(next, /Open 7|<Recording/);
  assert.match(await s.respond(next, call, '1'), /<Recording/);
  s.repo.items.get(8).state = 'closed';
  const recording = sid('RE');
  await s.recording(call, recording);
  assert.equal((await s.process(recording)).status, 409);
  assert.equal(s.repo.comments.length, 0);
  assert.equal(s.repo.items.size, 8);
});

test('verified callers can still reach screened operators, model failure finishes a call safely', async (t) => {
  const operator = { ...product(), forwardingRef: 'desk', voice: { mode: 'operator' } };
  const s = await stack(t, {
    config: { products: [operator, product('second')] }, env: { SUPPORT_FORWARDING: '{"desk":"+15550100888"}' },
  });
  const call = sid('CA');
  await register(s);
  const verify = await s.respond(await menu(s, call), call, '2');
  const dial = await s.respond(verify, call, code(s));
  assert.match(dial, /<Dial.*record-from-answer-dual/);
  const screen = new URL(dial.match(/<Number url="([^"]+)"/)[1].replaceAll('&amp;', '&'));
  const child = sid('CA');
  const answer = await s.call(screen.pathname + screen.search, child);
  await s.respond(answer, child, '1');
  assert.equal((await s.state.call(call)).operatorAccepted, true);
  const b = await stack(t, { config: { replyToCaller: async () => { throw new Error('private error'); } } });
  const id = sid('CA');
  const talk = await b.respond(await menu(b, id), id, '3');
  const end = await b.respond(talk, id, '', { SpeechResult: 'Hello' });
  assert.match(end, /trouble responding/);
  assert.doesNotMatch(end, /private error|<Gather/);
});

test('a duplicate webhook consumes a code once and every menu page enforces all required labels', async (t) => {
  const dev = product();
  dev.ticket.additionalLabels = ['SUPP'];
  const s = await stack(t, { config: { products: [dev, product('second')] } });
  await register(s);
  const labels = [{ name: 'first' }, { name: 'SUPP' }];
  for (const n of [11, 12]) {
    s.repo.add(n, 'Label check ' + n, { labels });
    await link(s, n);
  }
  s.repo.items.get(11).labels = [{ name: 'first' }];
  const call = sid('CA');
  const prompt = await menu(s, call);
  const duplicates = (xml, digit) => Promise.all([s.respond(xml, call, digit), s.respond(xml, call, digit)]);
  const prompts = await duplicates(prompt, '1');
  assert.equal(s.outbox.length, 1);
  const valid = prompts.filter((xml) => xml.includes('eight digit'));
  assert.equal(valid.length, 1);
  const pages = await duplicates(valid[0], code(s));
  assert.equal(pages.filter((xml) => xml.includes('Label check 12')).length, 1);
  assert.doesNotMatch(pages.join(' '), /Label check 11/);
  const choices = pages.find((xml) => xml.includes('Label check 12'));
  s.repo.items.get(12).labels = [{ name: 'SUPP' }];
  const unavailable = await s.respond(choices, call, '1');
  assert.match(unavailable, /no longer available/);
  assert.doesNotMatch(unavailable, /Label check|<Recording/);
  assert.match(await s.respond(unavailable, call, '0'), /<Recording/);
  const recording = sid('RE');
  await s.recording(call, recording);
  assert.equal((await s.process(recording)).status, 204);
  const created = s.repo.items.get(1002);
  assert.deepEqual(created.labels, labels);
  assert.equal((await s.db.collection('supportIssues').doc(String(created.id)).get()).exists, true);
  assert.equal(s.repo.comments.length, 0);
});

test('AI-only support runs without a directory, keeps bounded context and stops after silence', async (t) => {
  const item = { ...product(), actions: [] };
  const s = await stack(t, { config: { products: [item], mailProductIds: [] } });
  const call = sid('CA');
  let talk = await s.respond(await s.start(call), call, '1');
  assert.match(talk, /<Recording channels="dual"/);
  assert.doesNotMatch(talk, /existing support request|eight digit|<Dial/);
  for (let i = 1; i <= 8; i++) {
    talk = await s.respond(talk, call, '', { SpeechResult: 'Turn ' + i });
    assert.doesNotMatch(talk, /<Recording/);
  }
  assert.equal(s.turns.at(-1).history.length, 6);
  assert.equal(s.turns.at(-1).history[0].caller, 'Turn 2');
  const silent = await s.respond(talk, call, '');
  assert.match(silent, /speak again/);
  const end = await s.respond(silent, call, '');
  assert.match(end, /Goodbye/);
  assert.doesNotMatch(end, /<Gather/);
  assert.equal(s.outbox.length, 0);
  assert.equal((await s.db.collection('supportVoiceSessions').doc(call).get()).exists, false);
});
