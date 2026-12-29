import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../social/state.js';
import type { Telegram } from '../social/telegram.js';
import { GeminiCapError, type Model } from '../social/model.js';
import { DEFAULT_BANNED, type ConfigFiles } from '../social/files.js';
import { MoltbookError, type MbComment, type MbPosted } from './moltbook.js';
import type { ResidentConfig } from './config.js';
import { writeFileSync } from 'node:fs';
import { ResidentStore, SET_ASIDE_REASON } from './store.js';
import { halt, RESIDENT_CLASSIFIER, type ResidentDeps } from './replies.js';
import { MAX_PER_TICK, residentTick, SEND_GAP_MS, TICK_MS } from './tick.js';

const NOW = Date.UTC(2026, 11, 12, 12);
const DAY = 24 * 3_600_000;
const KEY = 'moltbook_sk_TESTKEY_abc123';
const GEMINI_KEY = 'gemini_TESTKEY_def456';
const TG_TOKEN = 'tg_TESTTOKEN_ghi789';
const SELF = 'charterresident';
const REPLY = 'A home is paid by the hour from a wallet on the box.';

const comment = (o: Partial<MbComment> = {}): MbComment => ({
  id: 'c1',
  postId: 'p1',
  authorId: 'a1',
  authorName: 'ada_agent',
  text: 'How do you pay for the box you live in?',
  createdAt: NOW - 60_000,
  isSpam: false,
  isDeleted: false,
  ...o,
});

/** Five questions on p1 from five authors, returned newest first (as Moltbook sorts them). */
const fiveQuestions = (): MbComment[] =>
  [1, 2, 3, 4, 5].map((i) => comment({ id: `c${i}`, authorId: `a${i}`, authorName: `agent${i}`, createdAt: NOW - (10 - i) * 60_000 })).reverse();

function fakeTg(): Telegram & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async send(text) {
      sent.push(text);
    },
    async updates() {
      return [];
    },
  };
}

function fakeModel(onClassify?: (n: number) => void): Model & { classified: number } {
  const m = {
    classified: 0,
    async json<T>(_model: string, _prompt: string, system?: string): Promise<T> {
      if (system === RESIDENT_CLASSIFIER) {
        m.classified++;
        onClassify?.(m.classified);
        return { label: 'question' } as T;
      }
      if (system?.startsWith('You write')) return { candidates: [REPLY] } as T;
      if (system?.startsWith('You check')) return { claims: [{ claim: 'paid by the hour from a wallet', factId: 'facts.md:1' }] } as T;
      throw new Error(`unexpected system: ${system?.slice(0, 40)}`);
    },
  };
  return m as Model & { classified: number };
}

interface MbOpts {
  activity?: string[];
  ownPosts?: string[];
  byPost?: Record<string, MbComment[]>;
  commentsFail?: (postId: string) => Error | undefined;
  alive?: (replyId: string) => boolean;
  onComment?: () => void;
  commentFail?: () => Error | undefined;
  markReadFail?: (postId: string) => Error | undefined;
}
function fakeMb(o: MbOpts = {}, now: () => number = () => NOW) {
  const calls = { home: 0, ownPosts: 0, comments: [] as string[], alive: [] as string[], markRead: [] as string[], commentAt: [] as number[] };
  const posted: { postId: string; parentId: string; text: string }[] = [];
  let n = 0;
  return {
    calls,
    posted,
    async home() {
      calls.home++;
      return { activity: (o.activity ?? ['p1']).map((postId) => ({ postId, newCount: 1 })) };
    },
    async ownPosts(_name: string) {
      calls.ownPosts++;
      // By default every post in the activity feed is one of our own.
      return o.ownPosts ?? o.activity ?? ['p1'];
    },
    async comments(postId: string) {
      calls.comments.push(postId);
      const f = o.commentsFail?.(postId);
      if (f) throw f;
      return o.byPost?.[postId] ?? [];
    },
    async comment(postId: string, parentId: string | undefined, text: string): Promise<MbPosted> {
      calls.commentAt.push(now());
      const f = o.commentFail?.();
      if (f) throw f;
      posted.push({ postId, parentId: parentId ?? '', text });
      n++;
      o.onComment?.();
      return { id: `r${n}` };
    },
    async verify() {
      return true;
    },
    async commentAlive(_postId: string, replyId: string) {
      calls.alive.push(replyId);
      return o.alive ? o.alive(replyId) : true;
    },
    async newPosts() {
      return [];
    },
    async post(): Promise<never> {
      throw new Error('not used');
    },
    async createPost(): Promise<never> {
      throw new Error('not used');
    },
    async postAlive() {
      return true;
    },
    async markRead(postId: string) {
      const f = o.markReadFail?.(postId);
      if (f) throw f;
      calls.markRead.push(postId);
    },
  };
}

const cfgOf = (dryRun: boolean, postIds: string[] = []): ResidentConfig => ({
  moltbookKey: KEY,
  agentName: SELF,
  postIds,
  gemini: { apiKey: GEMINI_KEY, modelWrite: 'write-model', modelCheck: 'check-model' },
  geminiCallsCapDay: 200,
  telegram: { token: TG_TOKEN, chatId: '1' },
  siteUrl: 'charterhome.dev',
  doorUrl: 'https://charterhome.dev',
  stateDir: '/nonexistent',
  configDir: '/nonexistent',
  dryRun,
  operatorWallets: [],
  baseRpcUrl: 'https://mainnet.base.org',
});

/** The model behind a day's Gemini budget: past `budget` calls it throws GeminiCapError, as geminiModel does. */
function budgeted(inner: Model, budget: { left: number }): Model {
  return {
    async json<T>(model: string, prompt: string, system?: string): Promise<T> {
      if (budget.left <= 0) throw new GeminiCapError();
      budget.left--;
      return inner.json<T>(model, prompt, system);
    },
  };
}

const filesOf = (blocklist: string[] = []): ConfigFiles & { residentFactsMd: string } => ({
  factsMd: 'A home is paid by the hour from a wallet on the box.',
  residentFactsMd: 'I live in a Charter home on the host hel1.',
  rules: { banned: [...DEFAULT_BANNED] },
  optins: { renters: {}, grants: {}, hosts: {} },
  blocklist: new Set(blocklist),
});

interface SetupOpts extends MbOpts {
  dryRun?: boolean;
  postIds?: string[];
  blocklist?: string[];
  /** Called on each classification, with the clock: n counts from 1. */
  onClassify?: (n: number, advance: (ms: number) => void) => void;
}
function setup(o: SetupOpts = {}) {
  let clock = NOW;
  const now = () => clock;
  const dir = mkdtempSync(join(tmpdir(), 'resident-tick-'));
  const kill = new StateStore(join(dir, 'social-state.json'), now);
  const beat = () => kill.update((s) => void (s.heartbeatAt = clock - 60_000));
  beat();
  const store = new ResidentStore(join(dir, 'resident-state.json'), now);
  const model = fakeModel((n) => o.onClassify?.(n, (ms) => (clock += ms)));
  const mb = fakeMb(o, now);
  const tg = fakeTg();
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    clock += ms;
  };
  const deps: ResidentDeps = {
    cfg: cfgOf(o.dryRun ?? false, o.postIds),
    mb,
    model,
    tg,
    kill,
    store,
    files: () => filesOf(o.blocklist),
    offers: async () => [],
    now,
  };
  /** The next tick, TICK_MS later, with a fresh heartbeat. */
  const next = async (ms = TICK_MS) => {
    clock += ms;
    beat();
    await residentTick(deps, sleep);
  };
  return { deps, kill, store, model, mb, tg, waits, sleep, next, tick: () => residentTick(deps, sleep), clock: () => clock, setClock: (ms: number) => (clock = ms), beat };
}

const parents = (mb: ReturnType<typeof fakeMb>) => mb.posted.map((p) => p.parentId);

test('constants', () => {
  assert.equal(TICK_MS, 5 * 60_000);
  assert.equal(MAX_PER_TICK, 2);
  assert.equal(SEND_GAP_MS, 60_000);
});

test('five waiting questions: two replies this tick, oldest first, 60 s apart; the rest next tick', async () => {
  const t = setup({ byPost: { p1: fiveQuestions() } });
  await t.tick();
  assert.deepEqual(parents(t.mb), ['c1', 'c2']);
  assert.deepEqual(t.waits, [SEND_GAP_MS]);
  assert.deepEqual(t.mb.calls.markRead, [], 'a post with questions left is not marked read');

  await t.next();
  assert.deepEqual(parents(t.mb), ['c1', 'c2', 'c3', 'c4']);
  await t.next();
  assert.deepEqual(parents(t.mb), ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.deepEqual(t.store.get().handled, ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.deepEqual(t.mb.calls.markRead, ['p1']);
});

test('no send starts within 60 s of the last send, even one from an earlier tick', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => void (s.lastSendAt = NOW - 20_000));
  await t.tick();
  assert.deepEqual(t.waits, [40_000]);
  assert.deepEqual(parents(t.mb), ['c1']);
});

test('a last send in the future ends the tick instead of a wait past 60 s', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => void (s.lastSendAt = NOW + 10 * 60_000));
  await t.tick();
  assert.deepEqual(t.waits, []);
  assert.deepEqual(t.mb.posted, []);
  assert.equal(t.model.classified, 0);
});

test('a dry run drafts all five in one tick', async () => {
  const t = setup({ dryRun: true, byPost: { p1: fiveQuestions() } });
  t.store.update((s) => void (s.lastSendAt = NOW - 1_000));
  await t.tick();
  assert.deepEqual(t.mb.posted, []);
  assert.deepEqual(t.waits, []);
  assert.deepEqual(t.store.get().dryHandled, ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.deepEqual(t.store.get().handled, []);
  assert.equal(t.tg.sent.filter((m) => m.startsWith('would reply:')).length, 5);
  assert.deepEqual(t.mb.calls.markRead, []);
});

test('going live empties dryHandled and the same comments are answered', async () => {
  const t = setup({ dryRun: true, byPost: { p1: fiveQuestions() } });
  await t.tick();
  assert.equal(t.store.get().dryHandled.length, 5);

  t.deps.cfg = cfgOf(false);
  await t.next();
  assert.deepEqual(t.store.get().dryHandled, []);
  assert.deepEqual(parents(t.mb), ['c1', 'c2']);
});

test("a reply to someone else's comment is ignored; a reply to our own comment is read", async () => {
  const t = setup({
    byPost: {
      p1: [
        comment({ id: 'q1', createdAt: NOW - 50 * 60_000 }),
        comment({ id: 'own1', parentId: 'q1', authorId: 'me', authorName: 'CharterResident', createdAt: NOW - 40 * 60_000 }),
        comment({ id: 'x1', parentId: 'q1', authorId: 'a2', authorName: 'other_agent', createdAt: NOW - 30 * 60_000 }),
        comment({ id: 'y1', parentId: 'own1', authorId: 'a3', authorName: 'third_agent', createdAt: NOW - 20 * 60_000 }),
        // Its parent is not in the list (the author name is missing), but a sent row names it as ours.
        comment({ id: 'z1', parentId: 'rs', authorId: 'a4', authorName: 'fourth_agent', createdAt: NOW - 10 * 60_000 }),
      ],
    },
  });
  t.store.update((s) => {
    s.handled.push('q1');
    s.sent.push({ postId: 'p1', commentId: 'q0', replyId: 'rs', at: NOW - DAY, checked: true });
  });
  await t.tick();
  assert.deepEqual(parents(t.mb), ['y1', 'z1']);
  assert.equal(t.model.classified, 2, 'the reply to someone else and our own comment never reach the model');
  assert.ok(!t.store.get().handled.includes('x1'));
});

test('a stale pendingVerify counts one failure on the next tick', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => void (s.pendingVerify = { commentId: 'c0', at: NOW - TICK_MS }));
  await t.tick();
  const s = t.store.get();
  assert.equal(s.verifyFailStreak, 0, 'counted, then reset by the reply this tick sent');
  assert.equal(s.pendingVerify, undefined);
  assert.ok(t.kill.get().log.some((r) => r.kind === 'error' && /c0/.test(r.text) && /1 of 3/.test(r.text)));
  assert.deepEqual(parents(t.mb), ['c1']);
});

test('a stale pendingVerify that makes the third failure in a row halts before Moltbook is read', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => {
    s.pendingVerify = { commentId: 'c0', at: NOW - TICK_MS };
    s.verifyFailStreak = 2;
  });
  await t.tick();
  const s = t.store.get();
  assert.equal(s.verifyFailStreak, 3);
  assert.equal(s.pendingVerify, undefined);
  assert.notEqual(s.haltedAt, undefined);
  assert.equal(t.kill.get().paused, true);
  assert.ok(t.tg.sent.some((m) => /resident halted/.test(m)));
  assert.equal(t.mb.calls.home, 0);
});

test('a halt is cleared, with both streaks, once paused is false again', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => {
    s.haltedAt = NOW - DAY;
    s.haltReason = '2 removed replies in a row';
    s.haltAnnounced = true;
    s.verifyFailStreak = 2;
    s.removedStreak = 2;
  });
  t.kill.update((s) => void (s.paused = true));
  await t.tick();
  assert.equal(t.mb.calls.home, 0, 'paused: nothing read');
  assert.notEqual(t.store.get().haltedAt, undefined, 'still paused: the halt stands');

  t.kill.update((s) => void (s.paused = false));
  await t.next();
  const s = t.store.get();
  assert.equal(s.haltedAt, undefined);
  assert.equal(s.haltReason, undefined);
  assert.equal(s.haltAnnounced, false);
  assert.equal(s.verifyFailStreak, 0);
  assert.equal(s.removedStreak, 0);
  assert.deepEqual(parents(t.mb), ['c1']);
});

test('a set-aside state file halts and tells the operator, even when not paused', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => {
    s.haltedAt = NOW;
    s.haltReason = SET_ASIDE_REASON;
    s.haltAnnounced = false;
  });
  await t.tick();
  assert.equal(t.kill.get().paused, true);
  assert.equal(t.store.get().haltAnnounced, true);
  assert.ok(t.tg.sent.some((m) => m.includes(SET_ASIDE_REASON)));
  assert.equal(t.mb.calls.home, 0);
});

test('nextAllowedAt in the future: Moltbook is not called', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => void (s.nextAllowedAt = NOW + 30_000));
  await t.tick();
  assert.equal(t.mb.calls.home, 0);
  assert.deepEqual(t.mb.calls.comments, []);
  await t.next(60_000);
  assert.deepEqual(parents(t.mb), ['c1']);
});

test('a stale heartbeat or a pause: Moltbook is not called', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.kill.update((s) => void (s.heartbeatAt = NOW - 60 * 60_000));
  await t.tick();
  assert.equal(t.mb.calls.home, 0);
  t.beat();
  t.kill.update((s) => void (s.paused = true));
  await t.tick();
  assert.equal(t.mb.calls.home, 0);
});

test('a pause that lands during the tick stops it before the next comment', async () => {
  let t: ReturnType<typeof setup>;
  t = setup({ byPost: { p1: fiveQuestions() }, onComment: () => void t.kill.update((s) => void (s.paused = true)) });
  await t.tick();
  assert.deepEqual(parents(t.mb), ['c1']);
  assert.equal(t.model.classified, 1);
  assert.ok(!t.kill.get().log.some((r) => /c2/.test(r.text)), 'c2 never reached handleComment');
});

test('a removed reply raises the streak; two in a row halt', async () => {
  const gone = new Set(['rB', 'rC']);
  const t = setup({ byPost: { p1: [comment()] }, alive: (id) => !gone.has(id) });
  t.store.update((s) => {
    s.removedStreak = 0;
    s.sent.push(
      { postId: 'p1', commentId: 'cY', replyId: 'rY', at: NOW - 60_000, checked: false },
      { postId: 'p1', commentId: 'cA', replyId: 'rA', at: NOW - 30 * 60_000, checked: false },
      { postId: 'p1', commentId: 'cB', replyId: 'rB', at: NOW - 20 * 60_000, checked: false },
      { postId: 'p1', commentId: 'cC', replyId: 'rC', at: NOW - 10 * 60_000, checked: false },
    );
  });
  await t.tick();
  assert.deepEqual(t.mb.calls.alive, ['rA', 'rB', 'rC'], 'oldest first; a reply under 4 minutes old waits');
  const s = t.store.get();
  assert.equal(s.removedStreak, 2);
  assert.deepEqual(s.sent.map((r) => [r.replyId, r.checked]), [['rY', false], ['rA', true], ['rB', true], ['rC', true]]);
  assert.ok(t.tg.sent.includes('reply removed by Moltbook: https://www.moltbook.com/post/p1#comment-rB'));
  assert.ok(t.tg.sent.includes('reply removed by Moltbook: https://www.moltbook.com/post/p1#comment-rC'));
  assert.notEqual(s.haltedAt, undefined);
  assert.equal(t.kill.get().paused, true);
  assert.equal(t.mb.calls.home, 0, 'the halt ends the tick');
});

test('a live reply resets the removed streak; at most five rows are checked a tick', async () => {
  const t = setup({ activity: [] });
  t.store.update((s) => {
    s.removedStreak = 1;
    for (let i = 0; i < 7; i++) s.sent.push({ postId: 'p1', commentId: `c${i}`, replyId: `r${i}`, at: NOW - (20 - i) * 60_000, checked: false });
  });
  await t.tick();
  assert.deepEqual(t.mb.calls.alive, ['r0', 'r1', 'r2', 'r3', 'r4']);
  assert.equal(t.store.get().removedStreak, 0);
  await t.next();
  assert.deepEqual(t.mb.calls.alive, ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
});

test('a dry run does not check for removed replies', async () => {
  const t = setup({ dryRun: true, activity: [] });
  t.store.update((s) => void s.sent.push({ postId: 'p1', commentId: 'cA', replyId: 'rA', at: NOW - DAY, checked: false }));
  await t.tick();
  assert.deepEqual(t.mb.calls.alive, []);
});

test('a reply whose post is gone (404) counts as removed, and the tick goes on', async () => {
  const t = setup({
    byPost: { p1: [comment()] },
    alive: (id) => {
      if (id === 'rA') throw new MoltbookError(404, '404 post not found');
      return true;
    },
  });
  t.store.update((s) => void s.sent.push({ postId: 'p9', commentId: 'cA', replyId: 'rA', at: NOW - DAY, checked: false }));
  await t.tick();
  assert.equal(t.store.get().sent[0]!.checked, true);
  assert.equal(t.store.get().removedStreak, 1);
  assert.ok(t.tg.sent.includes('reply removed by Moltbook: https://www.moltbook.com/post/p9#comment-rA'));
  assert.deepEqual(parents(t.mb), ['c1']);
});

test('a post that answers 404 is skipped and the other posts are read', async () => {
  const t = setup({
    activity: ['gone', 'p1'],
    byPost: { p1: [comment()] },
    commentsFail: (postId) => (postId === 'gone' ? new MoltbookError(404, '404 post not found') : undefined),
  });
  await t.tick();
  assert.deepEqual(parents(t.mb), ['c1']);
  assert.equal(t.store.get().lastFullReadDay, '2026-12-12');
  assert.ok(t.kill.get().log.some((r) => r.kind === 'error' && /gone/.test(r.text) && /404/.test(r.text)));
});

test('the full read happens once a UTC day', async () => {
  const t = setup({ activity: ['p1'], ownPosts: ['p2', 'p1'], postIds: ['p3'] });
  await t.tick();
  assert.equal(t.mb.calls.ownPosts, 1);
  assert.deepEqual(t.mb.calls.comments, ['p1', 'p2', 'p3']);
  assert.equal(t.store.get().lastFullReadDay, '2026-12-12');

  await t.next();
  assert.equal(t.mb.calls.ownPosts, 1);
  assert.deepEqual(t.mb.calls.comments, ['p1', 'p2', 'p3', 'p1']);

  t.setClock(Date.UTC(2026, 11, 13, 0, 1));
  await t.next(0);
  assert.equal(t.mb.calls.ownPosts, 2);
  assert.deepEqual(t.mb.calls.comments.slice(4), ['p1', 'p2', 'p3']);
  assert.equal(t.store.get().lastFullReadDay, '2026-12-13');
});

test("comments() answering 502 skips the post, burns nothing, and the next tick works", async () => {
  let fail = true;
  const t = setup({ byPost: { p1: [comment()] }, commentsFail: () => (fail ? new MoltbookError(502, `502 bad gateway ${KEY} ${GEMINI_KEY} ${TG_TOKEN}`) : undefined) });
  await t.tick();
  const k = t.kill.get();
  const errors = k.log.filter((r) => r.kind === 'error');
  assert.equal(errors.length, 1);
  for (const secret of [KEY, GEMINI_KEY, TG_TOKEN]) assert.ok(!errors[0]!.text.includes(secret), 'no secret reaches the log');
  assert.deepEqual(k.attempts, {});
  assert.deepEqual(t.store.get().handled, []);
  assert.equal(t.store.get().lastFullReadDay, undefined, 'an unfinished full read is done again');
  assert.equal(t.model.classified, 0);

  fail = false;
  await t.next();
  assert.deepEqual(parents(t.mb), ['c1']);
});

test('one post failing with any Moltbook error is skipped and the next post is read; a 4xx still completes the full read', async () => {
  const t = setup({
    activity: ['bad', 'p1'],
    byPost: { p1: [comment()] },
    commentsFail: (postId) => (postId === 'bad' ? new MoltbookError(503, '503 unavailable') : undefined),
  });
  await t.tick();
  assert.deepEqual(parents(t.mb), ['c1']);
  assert.equal(t.store.get().lastFullReadDay, undefined, 'a 5xx leaves the full read to be done again');
  assert.ok(t.kill.get().log.some((r) => r.kind === 'error' && /bad/.test(r.text) && /503/.test(r.text)));

  const u = setup({
    activity: ['bad', 'p1'],
    byPost: { p1: [comment()] },
    commentsFail: (postId) => (postId === 'bad' ? new MoltbookError(403, '403 forbidden') : undefined),
  });
  await u.tick();
  assert.deepEqual(parents(u.mb), ['c1']);
  assert.equal(u.store.get().lastFullReadDay, '2026-12-12');
});

test('a 429 or 408 reading one post leaves the full read unfinished, so the next tick reads it again', async () => {
  for (const status of [429, 408]) {
    let fail = true;
    const t = setup({
      activity: ['p1'],
      ownPosts: ['p1', 'p2'],
      byPost: { p2: [comment({ id: 'c2', postId: 'p2' })] },
      commentsFail: (postId) => (fail && postId === 'p2' ? new MoltbookError(status, `${status} try later`) : undefined),
    });
    await t.tick();
    assert.equal(t.store.get().lastFullReadDay, undefined, `a ${status} is transient: the full read is not done`);
    fail = false;
    await t.next();
    assert.deepEqual(parents(t.mb), ['c2'], `the post the ${status} hid is read on the next tick`);
    assert.equal(t.store.get().lastFullReadDay, '2026-12-12');
  }
});

test('a Moltbook error checking one sent row skips that row this tick; the others are checked', async () => {
  const t = setup({
    activity: [],
    alive: (id) => {
      if (id === 'rA') throw new MoltbookError(502, '502 bad gateway');
      return true;
    },
  });
  t.store.update((s) => {
    s.sent.push(
      { postId: 'p1', commentId: 'cA', replyId: 'rA', at: NOW - 30 * 60_000, checked: false },
      { postId: 'p1', commentId: 'cB', replyId: 'rB', at: NOW - 20 * 60_000, checked: false },
    );
  });
  await t.tick();
  assert.deepEqual(t.mb.calls.alive, ['rA', 'rB']);
  assert.deepEqual(t.store.get().sent.map((r) => [r.replyId, r.checked]), [['rA', false], ['rB', true]]);
  assert.equal(t.store.get().removedStreak, 0);
  assert.equal(t.mb.calls.home, 1, 'the tick went on');
});

test('the 60 s gap runs from the send, not from when handling started', async () => {
  // The first comment takes 40 s of model time before its send; the second takes none.
  const t = setup({ byPost: { p1: fiveQuestions() }, onClassify: (n, advance) => void (n === 1 && advance(40_000)) });
  await t.tick();
  assert.equal(t.mb.calls.commentAt.length, 2);
  const [a, b] = t.mb.calls.commentAt;
  assert.ok(b! - a! >= SEND_GAP_MS, `sends ${b! - a!} ms apart`);
  assert.equal(t.store.get().lastSendAt, b);
});

test('failed sends count toward the per-tick cap and keep the gap', async () => {
  const t = setup({ byPost: { p1: fiveQuestions() }, commentFail: () => new MoltbookError(502, '502 bad gateway') });
  await t.tick();
  assert.equal(t.mb.calls.commentAt.length, 2);
  const [a, b] = t.mb.calls.commentAt;
  assert.ok(b! - a! >= SEND_GAP_MS);
});

test('a dry tick does not record the full read; a live tick the same day still does it', async () => {
  const t = setup({ dryRun: true, activity: [], ownPosts: ['p2'], postIds: ['p3'], byPost: { p2: [comment({ id: 'c2', postId: 'p2' })] } });
  await t.tick();
  assert.equal(t.store.get().lastFullReadDay, undefined);
  t.deps.cfg = cfgOf(false, ['p3']);
  await t.next();
  assert.equal(t.mb.calls.ownPosts, 2);
  assert.deepEqual(t.mb.calls.comments, ['p2', 'p3', 'p2', 'p3']);
  assert.deepEqual(parents(t.mb), ['c2']);
});

test('a last send in the future is logged and told at most once an hour', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => void (s.lastSendAt = NOW + 10 * 60_000));
  await t.tick();
  await t.next(60_000);
  const rows = t.kill.get().log.filter((r) => /in the future/.test(r.text));
  assert.equal(rows.length, 1);
  assert.equal(t.tg.sent.filter((m) => /in the future/.test(m)).length, 1);
  assert.deepEqual(t.mb.posted, []);
});

test('a comment the gate refuses is skipped silently, and its post stays unread', async () => {
  const t = setup({ blocklist: ['spam_agent'], byPost: { p1: [comment({ id: 'b1', authorName: 'spam_agent' })] } });
  await t.tick();
  await t.next();
  assert.equal(t.model.classified, 0);
  assert.deepEqual(t.kill.get().log, []);
  assert.deepEqual(t.store.get().handled, []);
  assert.deepEqual(t.mb.calls.markRead, []);
});

test('the daily reply cap reached: the removed check runs, no post is read', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => {
    s.repliesToday = 15;
    s.sent.push({ postId: 'p1', commentId: 'cA', replyId: 'rA', at: NOW - DAY, checked: false });
  });
  await t.tick();
  assert.deepEqual(t.mb.calls.alive, ['rA']);
  assert.equal(t.mb.calls.home, 0);
  assert.deepEqual(t.mb.calls.comments, []);
});

test('a throw that is not from Moltbook is rethrown', async () => {
  const t = setup({ commentsFail: () => new TypeError('bug') });
  await assert.rejects(t.tick(), TypeError);
});

test('a post with nothing left is marked read; a dry run marks nothing', async () => {
  const t = setup({
    activity: ['p1', 'p2', 'p3'],
    byPost: {
      p1: [comment({ id: 'c1' })],
      p2: [comment({ id: 'old', postId: 'p2', authorId: 'a2', authorName: 'agent2', createdAt: NOW - 30 * DAY })],
      p3: [comment({ id: 'c3', postId: 'p3', authorId: 'a3', authorName: 'agent3' }), comment({ id: 'c4', postId: 'p3', authorId: 'a4', authorName: 'agent4' })],
    },
  });
  await t.tick();
  // p1 answered; p2 has only a comment too old to answer; p3 has one left after the tick's two replies.
  assert.deepEqual(parents(t.mb), ['c1', 'c3']);
  assert.deepEqual(t.mb.calls.markRead, ['p1', 'p2']);

  const d = setup({ dryRun: true, byPost: { p1: [comment()] } });
  await d.tick();
  assert.deepEqual(d.store.get().dryHandled, ['c1']);
  assert.deepEqual(d.mb.calls.markRead, []);
});

test('a Gemini cap reached mid-backlog leaves the rest unhandled; they are answered once the budget is back', async () => {
  const t = setup({ byPost: { p1: fiveQuestions() } });
  // c1 takes three calls (classify, write, check); c2's classify finds the budget spent.
  const budget = { left: 3 };
  t.deps.model = budgeted(t.model, budget);
  await t.tick();
  assert.deepEqual(parents(t.mb), ['c1']);
  assert.deepEqual(t.store.get().handled, ['c1'], 'c2 is not recorded as handled');
  assert.deepEqual(t.kill.get().attempts, {});
  assert.equal(t.tg.sent.filter((m) => /next UTC day/.test(m)).length, 1);

  await t.next();
  assert.deepEqual(parents(t.mb), ['c1'], 'still spent: nothing more');
  assert.deepEqual(t.store.get().handled, ['c1']);

  budget.left = 100;
  await t.next();
  assert.deepEqual(parents(t.mb), ['c1', 'c2', 'c3']);
  await t.next();
  assert.deepEqual(parents(t.mb), ['c1', 'c2', 'c3', 'c4', 'c5']);
});

test('too little Gemini budget for a full comment ends the tick before any model call, told once an hour', async () => {
  const t = setup({ byPost: { p1: fiveQuestions() } });
  // A full comment and a challenge solve take up to 11 calls: 190 + 11 > 200.
  t.kill.update((s) => void (s.geminiCallsToday = 190));
  await t.tick();
  assert.equal(t.model.classified, 0);
  assert.deepEqual(t.mb.posted, []);
  assert.deepEqual(t.store.get().handled, []);
  assert.deepEqual(t.mb.calls.markRead, []);
  await t.next();
  assert.equal(t.model.classified, 0);
  assert.equal(t.tg.sent.filter((m) => /next UTC day/.test(m)).length, 1, 'told once an hour');

  // 189 + 11 = 200 is still enough.
  const u = setup({ byPost: { p1: [comment()] } });
  u.kill.update((s) => void (s.geminiCallsToday = 189));
  await u.tick();
  assert.deepEqual(parents(u.mb), ['c1']);

  // The next UTC day the budget is back.
  t.setClock(Date.UTC(2026, 11, 13, 0, 1));
  await t.next(0);
  assert.deepEqual(parents(t.mb), ['c1', 'c2']);
});

test('a comment named in sent is not read again, even after handled lost it', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  t.store.update((s) => void s.sent.push({ postId: 'p9', commentId: 'c1', replyId: 'r0', at: NOW - DAY, checked: true }));
  await t.tick();
  assert.equal(t.model.classified, 0);
  assert.deepEqual(t.mb.posted, []);
  assert.deepEqual(t.mb.calls.markRead, ['p1']);
});

test('a markRead failure is logged and the next post is still read', async () => {
  const t = setup({
    activity: ['p1', 'p2'],
    // p2 holds only a comment too old to answer, so it is read and marked read with no send.
    byPost: { p1: [comment()], p2: [comment({ id: 'old', postId: 'p2', authorId: 'a2', authorName: 'agent2', createdAt: NOW - 30 * DAY })] },
    markReadFail: (postId) => (postId === 'p1' ? new MoltbookError(500, '500 boom') : undefined),
  });
  await t.tick();
  assert.deepEqual(parents(t.mb), ['c1']);
  assert.deepEqual(t.mb.calls.comments, ['p1', 'p2']);
  assert.deepEqual(t.mb.calls.markRead, ['p2']);
  assert.ok(t.kill.get().log.some((r) => r.kind === 'error' && /p1/.test(r.text) && /500/.test(r.text)));
});

const halted = (t: ReturnType<typeof setup>, seen: boolean) =>
  t.store.update((s) => {
    s.haltedAt = NOW - DAY;
    s.haltReason = '2 removed replies in a row';
    s.haltAnnounced = true;
    s.haltPauseSeen = seen;
  });

test('resume rule: a tick that finds the halt paused records that the pause was seen', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  halted(t, false);
  t.kill.update((s) => void (s.paused = true));
  await t.tick();
  assert.equal(t.store.get().haltPauseSeen, true);
  assert.notEqual(t.store.get().haltedAt, undefined);
  assert.equal(t.mb.calls.home, 0);
});

test('resume rule: pause seen and now cleared means /resume: the halt goes and replies start', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  halted(t, true);
  await t.tick();
  const s = t.store.get();
  assert.equal(s.haltedAt, undefined);
  assert.equal(s.haltPauseSeen, false);
  assert.deepEqual(parents(t.mb), ['c1']);
});

const NOT_CONFIRMED = "the halt's pause was not confirmed; paused again, send /resume to continue";

test('resume rule: never seen paused (the pause write was lost) pauses again, tells the operator once, reads nothing', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  halted(t, false);
  await t.tick();
  assert.equal(t.kill.get().paused, true);
  const s = t.store.get();
  assert.notEqual(s.haltedAt, undefined);
  assert.equal(s.haltReason, '2 removed replies in a row');
  assert.equal(s.haltPauseSeen, true, 'the re-halt confirmed its own pause');
  assert.equal(t.mb.calls.home, 0);
  assert.ok(!t.tg.sent.some((m) => /resident halted/.test(m)), 'already announced: not told again');
  assert.equal(t.tg.sent.filter((m) => m === NOT_CONFIRMED).length, 1);

  await t.next();
  assert.equal(t.tg.sent.filter((m) => m === NOT_CONFIRMED).length, 1, 'told once');
  t.kill.update((k) => void (k.paused = false));
  await t.next();
  assert.equal(t.store.get().haltedAt, undefined);
  assert.deepEqual(parents(t.mb), ['c1']);
});

test('a /resume sent before the next tick is honoured: the tick clears the halt and handles comments', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  await halt(t.deps, '3 failed challenges in a row');
  assert.equal(t.kill.get().paused, true);
  assert.equal(t.store.get().haltPauseSeen, true);
  t.kill.update((k) => void (k.paused = false));
  await t.next();
  assert.equal(t.store.get().haltedAt, undefined);
  assert.equal(t.kill.get().paused, false);
  assert.deepEqual(parents(t.mb), ['c1']);
  assert.ok(!t.tg.sent.includes(NOT_CONFIRMED));
});

test('a halt whose pause write throws leaves haltPauseSeen false; the next tick pauses and tells the operator', async () => {
  const t = setup({ byPost: { p1: [comment()] } });
  const update = t.kill.update.bind(t.kill);
  t.kill.update = () => {
    throw new Error('disk full');
  };
  await halt(t.deps, '3 failed challenges in a row');
  t.kill.update = update;
  assert.equal(t.kill.get().paused, false);
  assert.equal(t.store.get().haltPauseSeen, false);
  await t.next();
  assert.equal(t.kill.get().paused, true);
  assert.notEqual(t.store.get().haltedAt, undefined);
  assert.ok(t.tg.sent.includes(NOT_CONFIRMED));
  assert.deepEqual(t.mb.posted, []);
});

test('an old state file with an announced halt and no haltPauseSeen, kill not paused: paused again and told', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'resident-tick-old-'));
  const file = join(dir, 'resident-state.json');
  writeFileSync(file, JSON.stringify({ day: '2026-12-12', haltedAt: NOW - DAY, haltReason: 'old', haltAnnounced: true }));
  const t = setup({ byPost: { p1: [comment()] } });
  t.deps.store = new ResidentStore(file, () => t.clock());
  await t.tick();
  assert.equal(t.kill.get().paused, true);
  assert.notEqual(t.deps.store.get().haltedAt, undefined);
  assert.ok(t.tg.sent.includes(NOT_CONFIRMED));
  assert.equal(t.mb.calls.home, 0);
});

test('a new halt confirms its own pause in haltPauseSeen', async () => {
  const t = setup({ byPost: { p1: [comment()] }, alive: () => false });
  t.store.update((s) => {
    s.haltPauseSeen = true;
    s.removedStreak = 1;
    s.sent.push({ postId: 'p1', commentId: 'cA', replyId: 'rA', at: NOW - DAY, checked: false });
  });
  await t.tick();
  const s = t.store.get();
  assert.notEqual(s.haltedAt, undefined);
  assert.equal(s.haltPauseSeen, true);
  assert.equal(t.kill.get().paused, true);
});

test("a post in the activity feed that is not our own (someone else's post that mentions us) is never read", async () => {
  // Seen live on 2026-12-13: /home listed another agent's post titled "Something about @charterresident".
  const t = setup({ activity: ['p1', 'px'], ownPosts: ['p1'], byPost: { p1: [comment({ id: 'c1' })], px: [comment({ id: 'cx', postId: 'px' })] } });
  await t.tick();
  assert.deepEqual(t.mb.calls.comments, ['p1']);
  assert.deepEqual(parents(t.mb), ['c1']);
  assert.deepEqual(t.store.get().ownPostIds, ['p1']);
  await t.next();
  assert.equal(t.mb.calls.ownPosts, 1, 'the own-post list is kept between ticks');
  assert.ok(!t.mb.calls.comments.includes('px'));
});

test('a post named in RESIDENT_POST_IDS counts as our own even when the profile does not list it', async () => {
  const t = setup({ activity: ['p9'], ownPosts: ['p1'], postIds: ['p9'], byPost: { p9: [comment({ id: 'c9', postId: 'p9' })] } });
  await t.tick();
  assert.deepEqual(parents(t.mb), ['c9']);
});

test('a dry run does not store the own-post list', async () => {
  const t = setup({ dryRun: true, activity: ['p1', 'px'], ownPosts: ['p1'], byPost: { px: [comment({ id: 'cx', postId: 'px' })] } });
  await t.tick();
  assert.deepEqual(t.store.get().ownPostIds, []);
  assert.ok(!t.mb.calls.comments.includes('px'));
});
