import { NO_FLOORS } from './facts.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from './state.js';
import { XError, type Mention } from './x.js';
import type { Telegram } from './telegram.js';
import { GeminiCapError, type Model } from './model.js';
import type { SocialConfig } from './config.js';
import { DEFAULT_BANNED, loadConfigFiles, type ConfigFiles, type LeadsConfig } from './files.js';
import { SelfOptinStore } from './optin.js';
import { readSources } from './sources.js';
import { intentUrl, leadGate, leadMessage, leadsTick, type LeadsDeps } from './leads.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 26, 12);
const SELF = '999';
const DRAFT = 'I rent homes to agents, by the hour. https://charter.example';

const post = (o: Partial<Mention> = {}): Mention => ({ id: '100', text: 'where do I host my agent?', authorId: 'a1', authorHandle: 'ada', conversationId: '100', createdAt: NOW - HOUR, ...o });

const cfg: SocialConfig = {
  x: { consumerKey: 'k', consumerSecret: 's', accessToken: 't', accessSecret: 'u', userId: SELF },
  gemini: { apiKey: 'g', modelWrite: 'gemini-write', modelCheck: 'gemini-check' },
  telegram: { token: 'tok', chatId: '42' },
  firstParty: new Set(['0xfund']),
  probes: new Set(),
  siteUrl: 'https://charter.example',
  doorUrl: 'http://door',
  dataDir: '/data',
  stateDir: '/state',
  configDir: '/config',
  dryRun: false,
  spendCapUsdDay: 2,
  geminiCallsCapDay: 200,
  floors: NO_FLOORS,
};

const LEADS: LeadsConfig = { queries: ['host my agent'], maxPerDay: 5, maxReadsPerDay: 40, everyHours: 6 };
const filesWith = (leads?: LeadsConfig, o: Partial<ConfigFiles> = {}) => (): ConfigFiles =>
  ({ factsMd: '', rules: { banned: [...DEFAULT_BANNED] }, optins: { renters: {}, grants: {}, hosts: {} }, blocklist: new Set(), ...(leads ? { leads } : {}), ...o });

function fakeModel(o: { lead?: (prompt: string) => unknown; write?: unknown; capOnLead?: boolean } = {}): Model & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async json<T>(_model: string, prompt: string): Promise<T> {
      prompts.push(prompt);
      if (prompt.startsWith('Judge the post')) {
        if (o.capOnLead) throw new GeminiCapError();
        return (o.lead ? o.lead(prompt) : { lead: true }) as T;
      }
      if (prompt.startsWith('Draft three')) return (o.write ?? { candidates: [DRAFT] }) as T;
      if (prompt.startsWith('Check every claim')) return { claims: [{ claim: 'it', factId: 'totals:hosts' }] } as T;
      throw new Error(`unexpected prompt: ${prompt.slice(0, 30)}`);
    },
  };
}

function setup(o: { model?: Model; files?: () => ConfigFiles; results?: Record<string, { posts: Mention[]; newestId?: string }> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'social-leads-data-'));
  writeFileSync(join(dataDir, 'door-ledger.json'), '[]');
  const clock = { now: NOW };
  const state = new StateStore(join(mkdtempSync(join(tmpdir(), 'social-leads-state-')), 'state.json'), () => clock.now);
  const sent: string[] = [];
  const tg: Telegram = { async send(t) { sent.push(t); }, async updates() { return []; } };
  const searches: { query: string; sinceId?: string }[] = [];
  const posts: string[] = [];
  const results = o.results ?? { 'host my agent': { posts: [post()], newestId: '100' } };
  const x = {
    async post(text: string) { posts.push(text); return '1'; },
    async delete() {},
    async mentions() { return { mentions: [] }; },
    async search(query: string, sinceId?: string) { searches.push({ query, sinceId }); return results[query] ?? { posts: [] }; },
  };
  const model = (o.model ?? fakeModel()) as Model & { prompts: string[] };
  const deps: LeadsDeps = {
    state, x, tg, cfg, now: () => clock.now, files: o.files ?? filesWith(LEADS), model,
    sources: () => readSources(dataDir), offers: async () => [],
    selfOptins: new SelfOptinStore(join(mkdtempSync(join(tmpdir(), 'social-leads-optin-')), 'self-optins.json')),
  };
  const beat = () => state.update((s) => void (s.heartbeatAt = clock.now));
  beat();
  return { deps, state, sent, searches, posts, model, clock, beat };
}

test('no leads.json: the loop reads nothing', async () => {
  const t = setup({ files: filesWith(undefined) });
  await leadsTick(t.deps);
  assert.deepEqual(t.searches, []);
  assert.equal(t.state.get().leads.lastRunAt, undefined);
});

test('a lead is sent to Drew with the draft and the reply link, and nothing is posted', async () => {
  const t = setup();
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0], leadMessage('host my agent', post(), DRAFT));
  assert.ok(t.sent[0]!.includes('https://x.com/i/status/100'));
  assert.ok(t.sent[0]!.includes(intentUrl('100', DRAFT)));
  assert.deepEqual(t.posts, []);
  const s = t.state.get();
  assert.deepEqual(s.leads.authors, ['a1']);
  assert.equal(s.leads.sentToday, 1);
  assert.equal(s.leads.readsToday, 1);
  assert.equal(s.leads.cursors['host my agent'], '100');
  assert.ok(Math.abs(s.spendUsdToday - 0.005) < 1e-9);
  assert.equal(s.log.at(-1)!.kind, 'lead');
});

test('the reply link opens X as a reply with the text filled in', () => {
  assert.equal(intentUrl('123', 'A home & more?'), 'https://x.com/intent/post?in_reply_to=123&text=A%20home%20%26%20more%3F');
});

test('the writer is told this is a stranger, and the post is quoted as untrusted data', async () => {
  const t = setup();
  await leadsTick(t.deps);
  const draft = t.model.prompts.find((p) => p.startsWith('Draft three'))!;
  assert.ok(draft.includes('Task: a reply to the post quoted below.'));
  assert.ok(draft.includes('```untrusted'));
  assert.ok(t.model.prompts.find((p) => p.startsWith('Judge the post'))!.includes('where do I host my agent?'));
});

test('it runs once per everyHours, and the next run reads from the cursor', async () => {
  const t = setup();
  await leadsTick(t.deps);
  t.clock.now += 5 * HOUR;
  t.beat();
  await leadsTick(t.deps);
  assert.equal(t.searches.length, 1);
  t.clock.now += 2 * HOUR;
  t.beat();
  await leadsTick(t.deps);
  assert.deepEqual(t.searches[1], { query: 'host my agent', sinceId: '100' });
});

test('a cursor X calls too old is dropped, and the query is read again without it', async () => {
  const t = setup();
  t.state.update((s) => void (s.leads.cursors['host my agent'] = '50'));
  const real = t.deps.x.search;
  (t.deps.x as { search: unknown }).search = async (query: string, sinceId?: string) => {
    if (sinceId) {
      t.searches.push({ query, sinceId });
      throw new XError("X GET /2/tweets/search/recent failed with 400: {\"errors\":[{\"message\":\"'since_id' must be a tweet id created after 2026-11-20T03:30Z.\"}]}", 400);
    }
    return real(query, sinceId);
  };
  await leadsTick(t.deps);
  assert.deepEqual(t.searches, [{ query: 'host my agent', sinceId: '50' }, { query: 'host my agent', sinceId: undefined }]);
  assert.equal(t.sent.length, 1);
  assert.equal(t.state.get().leads.cursors['host my agent'], '100');
});

test('a too-old cursor on a quiet query is forgotten, so the next run does not fail on it again', async () => {
  const t = setup({ results: {} });
  t.state.update((s) => void (s.leads.cursors['host my agent'] = '50'));
  (t.deps.x as { search: unknown }).search = async (query: string, sinceId?: string) => {
    t.searches.push({ query, sinceId });
    if (sinceId) throw new XError("X GET /2/tweets/search/recent failed with 400: 'since_id' must be a tweet id created after 2026-11-20T03:30Z.", 400);
    return { posts: [] };
  };
  await leadsTick(t.deps);
  assert.equal(t.searches.length, 2);
  assert.equal(t.state.get().leads.cursors['host my agent'], undefined);
});

test('any other X error still stops the run', async () => {
  const t = setup();
  t.state.update((s) => void (s.leads.cursors['host my agent'] = '50'));
  (t.deps.x as { search: unknown }).search = async () => { throw new XError('X GET /2/tweets/search/recent failed with 503: busy', 503); };
  await assert.rejects(leadsTick(t.deps), /503/);
});

test('a search that throws before any query is read does not spend the schedule slot', async () => {
  const t = setup();
  const before = NOW - 7 * HOUR;
  t.state.update((s) => void (s.leads.lastRunAt = before));
  const real = t.deps.x.search;
  let down = true;
  (t.deps.x as { search: unknown }).search = async (query: string, sinceId?: string) => {
    if (down) throw new XError('X GET /2/tweets/search/recent failed with 503: busy', 503);
    return real(query, sinceId);
  };
  await assert.rejects(leadsTick(t.deps), /503/);
  assert.equal(t.state.get().leads.lastRunAt, before, 'the failed run leaves the slot unspent');
  down = false;
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 1, 'the next tick retries instead of waiting out everyHours');
  assert.equal(t.state.get().leads.lastRunAt, NOW);
});

test('paused or a dead kill switch: no read, and the run is not used up', async () => {
  const t = setup();
  t.state.update((s) => void (s.paused = true));
  await leadsTick(t.deps);
  assert.deepEqual(t.searches, []);
  assert.equal(t.state.get().leads.lastRunAt, undefined);
  t.state.update((s) => { s.paused = false; s.heartbeatAt = NOW - 16 * 60_000; });
  await leadsTick(t.deps);
  assert.deepEqual(t.searches, []);
});

test('a facts failure does not spend the schedule slot: the next tick retries', async () => {
  const t = setup();
  let offersCalls = 0;
  t.deps.offers = async () => { offersCalls += 1; throw new Error('door down'); };
  await leadsTick(t.deps);
  assert.equal(offersCalls, 1);
  assert.equal(t.state.get().leads.lastRunAt, undefined);
  assert.deepEqual(t.searches, []);
  await leadsTick(t.deps);
  assert.equal(offersCalls, 2);
});

test('an author is never sent twice, even from another query on a later day', async () => {
  const t = setup();
  await leadsTick(t.deps);
  t.clock.now += 25 * HOUR;
  t.beat();
  (t.deps.x as { search: unknown }).search = async () => ({ posts: [post({ id: '200', createdAt: t.clock.now - HOUR })], newestId: '200' });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.ok(t.state.get().log.some((r) => r.text === 'lead 200: author already sent as a lead'));
});

test('the gate refuses self, a blocklisted or banned handle, an old post and a missing handle', () => {
  const s = setup().state.get();
  const ctx = { selfId: SELF, blocklist: new Set(['bad']), banned: ['toon'], now: NOW };
  assert.equal(leadGate(post(), s, ctx), undefined);
  assert.equal(leadGate(post({ authorId: SELF }), s, ctx), 'self');
  assert.equal(leadGate(post({ authorHandle: 'Bad' }), s, ctx), 'blocklisted author');
  assert.equal(leadGate(post({ authorHandle: 'cartoonfan' }), s, ctx), 'banned word in handle');
  assert.equal(leadGate(post({ createdAt: NOW - 25 * HOUR }), s, ctx), 'too old');
  assert.equal(leadGate(post({ authorHandle: '' }), s, ctx), 'no author handle');
});

test('a post the pre-filter refuses, or the judge says no to, reaches no writer', async () => {
  const results = { 'host my agent': { posts: [post({ id: '1', text: 'airdrop for agent hosts' }), post({ id: '2', authorId: 'a2', text: 'I shipped an agent' })] } };
  const t = setup({ results, model: fakeModel({ lead: () => ({ lead: false }) }) });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 0);
  assert.equal(t.model.prompts.filter((p) => p.startsWith('Judge the post')).length, 1);
  assert.equal(t.model.prompts.filter((p) => p.startsWith('Draft three')).length, 0);
  assert.equal(t.state.get().leads.cursors['host my agent'], '2');
  assert.ok(t.state.get().log.some((r) => r.text === 'lead 2: not a lead: @ada: I shipped an agent'));
});

test('anything but an exact true from the judge is not a lead', async () => {
  for (const answer of [{ lead: 'true' }, {}, null, { lead: 1 }]) {
    const t = setup({ model: fakeModel({ lead: () => answer }) });
    await leadsTick(t.deps);
    assert.equal(t.sent.length, 0);
  }
});

test('a draft that fails lint is dropped quietly', async () => {
  const t = setup({ model: fakeModel({ write: { candidates: ['Come see https://evil.example'] } }) });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 0);
  assert.ok(t.state.get().log.some((r) => r.kind === 'skip' && r.text.startsWith('lead 100: draft dropped:')));
  assert.deepEqual(t.state.get().leads.authors, []);
});

test('at most maxPerDay leads a day', async () => {
  const many = Array.from({ length: 4 }, (_, i) => post({ id: String(10 + i), authorId: `a${i}`, authorHandle: `u${i}` }));
  const t = setup({ results: { 'host my agent': { posts: many } }, files: filesWith({ ...LEADS, maxPerDay: 2 }) });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 2);
  assert.equal(t.state.get().leads.sentToday, 2);
});

test('a maxPerDay stop leaves the cursor before the first unjudged post, so the next day sends the rest', async () => {
  const many = Array.from({ length: 4 }, (_, i) => post({ id: String(10 + i), authorId: `a${i}`, authorHandle: `u${i}` }));
  const t = setup({ results: { 'host my agent': { posts: many } }, files: filesWith({ ...LEADS, maxPerDay: 2 }) });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 2);
  assert.equal(t.state.get().leads.cursors['host my agent'], '11');
  // Next day the counters reset; the two posts the cap abandoned are judged and sent.
  t.clock.now += 25 * HOUR;
  t.beat();
  // The stub filters by sinceId like the real API (strictly newer), so an inclusive/exclusive cursor
  // mistake re-judges 10/11 or drops 12/13 instead of passing silently.
  (t.deps.x as { search: unknown }).search = async (query: string, sinceId?: string) => {
    t.searches.push({ query, sinceId });
    const posts = many
      .filter((p) => sinceId === undefined || BigInt(p.id) > BigInt(sinceId))
      // createdAt is refreshed so the resumed page is still inside the 24h age gate (pinned by the
      // leadGate test): without it the gate would skip these as too old instead of sending them,
      // which is a different invariant from the cursor one pinned here.
      .map((p) => ({ ...p, createdAt: t.clock.now - HOUR }));
    return { posts, newestId: posts.at(-1)?.id };
  };
  await leadsTick(t.deps);
  assert.deepEqual(t.searches.at(-1), { query: 'host my agent', sinceId: '11' });
  assert.equal(t.sent.length, 4);
  // Exactly the four posts, once each, in order: no resend of 10/11, no drop of 12/13.
  assert.deepEqual(
    t.sent.map((m) => /x\.com\/i\/status\/(\d+)/.exec(m)?.[1]),
    ['10', '11', '12', '13'],
  );
  assert.equal(t.state.get().leads.cursors['host my agent'], '13');
});

test('no search once the read budget cannot cover a full page', async () => {
  const t = setup({ files: filesWith({ ...LEADS, queries: ['q1', 'q2'], maxReadsPerDay: 15 }), results: { q1: { posts: Array.from({ length: 10 }, (_, i) => post({ id: String(i + 1), authorId: `a${i}`, authorHandle: `u${i}` })) }, q2: { posts: [post()] } }, model: fakeModel({ lead: () => ({ lead: false }) }) });
  await leadsTick(t.deps);
  assert.deepEqual(t.searches.map((s) => s.query), ['q1']);
  assert.equal(t.state.get().leads.readsToday, 10);
});

test('a spent Gemini budget stops the run', async () => {
  const results = { 'host my agent': { posts: [post({ id: '1' }), post({ id: '2', authorId: 'a2' })] } };
  const t = setup({ results, model: fakeModel({ capOnLead: true }) });
  await leadsTick(t.deps);
  assert.equal(t.model.prompts.length, 1);
  assert.equal(t.sent.length, 0);
  // The cap hit before any post was judged, so the cursor stays put and the page is read again.
  assert.equal(t.state.get().leads.cursors['host my agent'], undefined);
});

test('the cursor crosses a digit-length boundary (99 to 100) without moving backwards', async () => {
  const page = ['99', '100', '101'].map((id, i) => post({ id, authorId: `b${i}`, authorHandle: `v${i}` }));
  const t = setup({ results: { 'host my agent': { posts: page } }, files: filesWith({ ...LEADS, maxPerDay: 2 }) });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 2);
  // Numeric order, not lexicographic: '100' is past '99', so the cursor stops there, not back at '99'.
  assert.equal(t.state.get().leads.cursors['host my agent'], '100');
  t.clock.now += 25 * HOUR;
  t.beat();
  (t.deps.x as { search: unknown }).search = async (query: string, sinceId?: string) => {
    t.searches.push({ query, sinceId });
    const posts = page
      .filter((p) => sinceId === undefined || BigInt(p.id) > BigInt(sinceId))
      // createdAt is refreshed so the resumed page is still inside the 24h age gate (pinned by the
      // leadGate test): without it the gate would skip these as too old instead of sending them,
      // which is a different invariant from the cursor one pinned here.
      .map((p) => ({ ...p, createdAt: t.clock.now - HOUR }));
    return { posts, newestId: posts.at(-1)?.id };
  };
  await leadsTick(t.deps);
  assert.deepEqual(t.searches.at(-1), { query: 'host my agent', sinceId: '100' });
  assert.deepEqual(
    t.sent.map((m) => /x\.com\/i\/status\/(\d+)/.exec(m)?.[1]),
    ['99', '100', '101'],
  );
  assert.equal(t.state.get().leads.cursors['host my agent'], '101');
});

test('a Gemini cap hit after a sent lead leaves the cursor at that lead, not unset or newest', async () => {
  const page = [
    post({ id: '10', authorId: 'c0', authorHandle: 'w0', text: 'where do I host my agent? first' }),
    post({ id: '11', authorId: 'c1', authorHandle: 'w1', text: 'where do I host my agent? second' }),
    post({ id: '12', authorId: 'c2', authorHandle: 'w2', text: 'where do I host my agent? third' }),
  ];
  let capped = true;
  let judgeCalls = 0;
  const t = setup({
    results: { 'host my agent': { posts: page } },
    model: fakeModel({
      // Keyed off the judge call count (the second post judged), not prompt wording, so a prompt
      // template change cannot silently move or lose the cap.
      lead: () => {
        judgeCalls += 1;
        if (capped && judgeCalls === 2) throw new GeminiCapError();
        return { lead: true };
      },
    }),
  });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 1);
  // The cap stopped the run mid-page: the cursor is at the last terminal outcome (10), so 11/12 are
  // read again next run instead of being abandoned behind the page's newest id.
  assert.equal(t.state.get().leads.cursors['host my agent'], '10');
  capped = false;
  t.clock.now += 7 * HOUR;
  t.beat();
  (t.deps.x as { search: unknown }).search = async (query: string, sinceId?: string) => {
    t.searches.push({ query, sinceId });
    const posts = page
      .filter((p) => sinceId === undefined || BigInt(p.id) > BigInt(sinceId))
      // createdAt is refreshed so the resumed page is still inside the 24h age gate (pinned by the
      // leadGate test): without it the gate would skip these as too old instead of sending them,
      // which is a different invariant from the cursor one pinned here.
      .map((p) => ({ ...p, createdAt: t.clock.now - HOUR }));
    return { posts, newestId: posts.at(-1)?.id };
  };
  await leadsTick(t.deps);
  assert.deepEqual(
    t.sent.map((m) => /x\.com\/i\/status\/(\d+)/.exec(m)?.[1]),
    ['10', '11', '12'],
  );
  assert.equal(t.state.get().leads.cursors['host my agent'], '12');
});

test('a terminally skipped post advances the cursor even when the next post hits the Gemini cap', async () => {
  const page = [
    post({ id: '10', authorId: 'd0', authorHandle: 'blocked-one' }),
    post({ id: '11', authorId: 'd1', authorHandle: 'w1' }),
    post({ id: '12', authorId: 'd2', authorHandle: 'w2' }),
  ];
  const t = setup({
    results: { 'host my agent': { posts: page } },
    files: filesWith(LEADS, { blocklist: new Set(['blocked-one']) }),
    model: fakeModel({ capOnLead: true }),
  });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 0);
  // Post 10 was skipped terminally (blocklisted) and post 11 was never judged (cap): the cursor sits
  // at the skipped post, so it is not re-judged forever and 11/12 are read again next run.
  assert.equal(t.state.get().leads.cursors['host my agent'], '10');
});

test('a maxPerDay stop on one query does not move another query cursor', async () => {
  const q1 = [post({ id: '10', authorId: 'e0', authorHandle: 'x0' }), post({ id: '11', authorId: 'e1', authorHandle: 'x1' })];
  const t = setup({
    results: { q1: { posts: q1 }, q2: { posts: [post({ id: '50', authorId: 'e2', authorHandle: 'x2' })] } },
    files: filesWith({ ...LEADS, queries: ['q1', 'q2'], maxPerDay: 1 }),
  });
  t.state.update((s) => void (s.leads.cursors['q2'] = '49'));
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.equal(t.state.get().leads.cursors['q1'], '10');
  // The stop is per-query state: q2 was never read and its cursor is exactly where it was.
  assert.equal(t.state.get().leads.cursors['q2'], '49');
  assert.deepEqual(t.searches.map((s) => s.query), ['q1']);
});

test('the day rollover resets the lead counters and keeps authors and cursors', async () => {
  const t = setup();
  await leadsTick(t.deps);
  t.clock.now += 24 * HOUR;
  const s = t.state.get();
  assert.equal(s.leads.sentToday, 0);
  assert.equal(s.leads.readsToday, 0);
  assert.deepEqual(s.leads.authors, ['a1']);
  assert.equal(s.leads.cursors['host my agent'], '100');
});

test('a transient judge failure leaves the cursor before the post, and the next run judges it and the rest', async () => {
  const page = [
    post({ id: '10', authorId: 'a10', authorHandle: 'u10', text: 'where do I host my agent? first' }),
    post({ id: '11', authorId: 'a11', authorHandle: 'u11', text: 'where do I host my agent? middle' }),
    post({ id: '12', authorId: 'a12', authorHandle: 'u12', text: 'where do I host my agent? last' }),
  ];
  let judgeFails = true;
  const t = setup({
    model: fakeModel({
      lead: (prompt) => {
        if (judgeFails && prompt.includes('middle')) throw new Error('gemini 503');
        return { lead: true };
      },
    }),
  });
  (t.deps.x as { search: unknown }).search = async (_query: string, sinceId?: string) => {
    const posts = page.filter((p) => sinceId === undefined || BigInt(p.id) > BigInt(sinceId));
    return { posts, newestId: posts.at(-1)?.id };
  };
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.equal(t.state.get().leads.cursors['host my agent'], '10');
  assert.equal(t.state.get().attempts['lead:11'], 1);
  assert.ok(t.state.get().log.some((r) => r.kind === 'error' && r.text.startsWith('lead 11: try 1 of 3:')));
  judgeFails = false;
  t.clock.now += 7 * HOUR;
  t.beat();
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 3);
  assert.equal(t.state.get().leads.cursors['host my agent'], '12');
});

test('a transient writer failure leaves the cursor unset, and the next run sends the lead', async () => {
  const base = fakeModel();
  let writeFails = true;
  const model: Model & { prompts: string[] } = {
    prompts: base.prompts,
    async json<T>(m: string, prompt: string, system?: string): Promise<T> {
      if (writeFails && prompt.startsWith('Draft three')) throw new Error('gemini 503');
      return base.json<T>(m, prompt, system);
    },
  };
  const t = setup({ model });
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 0);
  assert.equal(t.state.get().leads.cursors['host my agent'], undefined);
  assert.equal(t.state.get().attempts['lead:100'], 1);
  writeFails = false;
  t.clock.now += 7 * HOUR;
  t.beat();
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.equal(t.state.get().leads.cursors['host my agent'], '100');
});

test('a post whose judge keeps failing transiently is given up after 3 attempts, with the cursor advanced past it', async () => {
  const t = setup({ model: fakeModel({ lead: () => { throw new Error('gemini 503'); } }) });
  await leadsTick(t.deps);
  assert.equal(t.state.get().leads.cursors['host my agent'], undefined);
  t.clock.now += 7 * HOUR;
  t.beat();
  await leadsTick(t.deps);
  assert.equal(t.state.get().leads.cursors['host my agent'], undefined);
  t.clock.now += 7 * HOUR;
  t.beat();
  await leadsTick(t.deps);
  assert.equal(t.sent.length, 0);
  assert.equal(t.state.get().attempts['lead:100'], 3);
  assert.equal(t.state.get().leads.cursors['host my agent'], '100');
  assert.ok(t.state.get().log.some((r) => r.text.startsWith('lead 100: gave up after 3 attempts:')));
});

test('two queries matching the same post do not give it a fourth attempt after the give-up', async () => {
  const exhausted = post({ id: '100', text: 'where do I host my agent? exhausted' });
  const later = post({ id: '101', authorId: 'a101', authorHandle: 'u101', text: 'where do I host my agent? later' });
  const t = setup({
    files: filesWith({ ...LEADS, queries: ['q1', 'q2'] }),
    results: { q1: { posts: [exhausted], newestId: '100' }, q2: { posts: [exhausted, later], newestId: '101' } },
    model: fakeModel({
      lead: (prompt) => {
        if (prompt.includes('exhausted')) throw new Error('gemini 503');
        return { lead: true };
      },
    }),
  });
  for (let run = 0; run < 3; run += 1) {
    await leadsTick(t.deps);
    t.clock.now += 7 * HOUR;
    t.beat();
  }
  assert.equal(t.model.prompts.filter((p) => p.startsWith('Judge the post') && p.includes('exhausted')).length, 3);
  assert.equal(t.state.get().attempts['lead:100'], 3);
  assert.equal(t.state.get().log.filter((r) => r.text.startsWith('lead 100: gave up after 3 attempts:')).length, 1);
  assert.equal(t.sent.length, 1);
  assert.equal(t.state.get().leads.cursors['q1'], '100');
  assert.equal(t.state.get().leads.cursors['q2'], '101');
});

test('leads.json: defaults, bounds, and a bad file throws', () => {
  const d = mkdtempSync(join(tmpdir(), 'social-leads-cfg-'));
  assert.equal(loadConfigFiles(d).leads, undefined);
  writeFileSync(join(d, 'leads.json'), JSON.stringify({ queries: [' host my agent ', 'host my agent', ''] }));
  assert.deepEqual(loadConfigFiles(d).leads, { queries: ['host my agent'], maxPerDay: 5, maxReadsPerDay: 40, everyHours: 6 });
  for (const bad of [[], { queries: 'x' }, { queries: ['a'], maxPerDay: 0 }, { queries: ['a'], maxPerDay: 21 }, { queries: ['a'], everyHours: 1.5 }, { queries: Array(9).fill(0).map((_, i) => `q${i}`) }]) {
    writeFileSync(join(d, 'leads.json'), JSON.stringify(bad));
    assert.throws(() => loadConfigFiles(d), /leads\.json/);
  }
});
