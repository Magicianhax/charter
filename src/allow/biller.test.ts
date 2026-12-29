import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { CORE_PROGRAM } from '../core/client.js';
import { ServiceCore } from '../core/service.js';
import { coreRunsHere, FAKE_CORE, nodeProgram, seeded } from '../door/test-core.js';
import { PULL } from './pull-rule.js';
import { REFUND } from './refund-rule.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ALLOWED_MOVES, LIVE_STATES, type AllowanceState, type SignedPermission } from '../door/allowances.js';
import type { Answer, DoorClient } from '../fund/door-client.js';
import { billablePrice, cycle, IN_FLIGHT_GIVE_UP_MS, IN_FLIGHT_LAND_MS, LAPSE_END_MS, pullNeed, SHORT_RETRY_MS, type BillerDeps } from './biller.js';
import { checkEncodable, inForce, judgeRevert, NotSent, Unencodable, type Chain } from './chain.js';
import { loadState, saveState, type AllowState } from './state.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 24, 12, 0);
const hex = () => randomBytes(16).toString('hex');
const SPENDER = '0x3333333333333333333333333333333333333333';
const ACCOUNT = '0x4444444444444444444444444444444444444444';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const KEYS = ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly0000000000000000000000 a@b'];
const OFFER = 'hostpub:offer1';

function signed(): SignedPermission {
  return {
    signature: '0xabcdef',
    chainId: 8453,
    permission: { account: ACCOUNT, spender: SPENDER, token: USDC, allowance: '5208000', period: 2592000, start: 1, end: 281474976710655, salt: '0x01', extraData: '0x' },
  };
}

interface FakeLease { state: string; paidIntervals: number; paidThrough: number }

/** The door as the biller sees it: allowances, homes and leases in memory, answering as server.ts does. */
class FakeDoor implements DoorClient {
  payTo = '0x1111111111111111111111111111111111111111';
  allowances = new Map<string, Record<string, any>>();
  homes = new Map<string, { leaseId: string | null; offerId: string | null; hostKnown: boolean; grantLive: boolean }>();
  leases = new Map<string, FakeLease>();
  offer = { offerId: OFFER, intervalSeconds: 3600, tickPrice: '7000', images: ['charter-home', 'charter-hermes'] };
  pays: Array<{ path: string; json: any; status: number; maxMicro?: bigint }> = [];
  posts: Array<{ id: string; json: any; status: number }> = [];
  gets: string[] = [];
  onPay?: (path: string, json: any, maxMicro?: bigint) => Answer | undefined;
  onFund?: (method: string, path: string, json: any) => Answer | undefined;
  /** What the saved state looked like when each pay was sent. */
  savedAtPay: string[] = [];
  /** The spender the door's list names (the address people approve). */
  listSpender: unknown = SPENDER;
  onGet?: (path: string) => Answer | undefined;
  private salts = 0;

  constructor(readonly clock: { t: number }, readonly saved: { s: string }) {}

  /** An allowance for a home with a running lease whose next tick is due. */
  home(over: Record<string, unknown> = {}, lease: Partial<FakeLease> = {}): { id: string; homeId: string; leaseId: string } {
    const id = hex();
    const homeId = randomBytes(8).toString('hex');
    const leaseId = hex();
    this.leases.set(leaseId, { state: 'running', paidIntervals: 3, paidThrough: this.clock.t + 10 * 60_000, ...lease });
    this.homes.set(homeId, { leaseId, offerId: OFFER, hostKnown: true, grantLive: false });
    this.allowances.set(id, {
      allowanceId: id,
      state: 'active',
      homeId,
      sshKeys: KEYS,
      image: 'charter-home',
      tickMicro: '7000',
      createdAt: this.clock.t - DAY,
      updatedAt: this.clock.t - DAY,
      // Each allowance its own permission (salt), as the door's permission_in_use check keeps them.
      signed: { ...signed(), permission: { ...signed().permission, salt: '0x' + (++this.salts).toString(16) } },
      account: ACCOUNT,
      hoursPaid: 0,
      ...over,
    });
    return { id, homeId, leaseId };
  }

  a(id: string) {
    return this.allowances.get(id)!;
  }

  stateOf(id: string): string {
    return this.a(id).state;
  }

  tickPays() {
    return this.pays.filter((p) => p.path.endsWith('/ticks'));
  }

  async get(path: string): Promise<Answer> {
    this.gets.push(path);
    const o = this.onGet?.(path);
    if (o) return o;
    if (path === '/v1/offers') return { status: 200, body: [this.offer] };
    const m = /^\/v1\/leases\/([0-9a-f]{32})$/.exec(path);
    if (m && this.leases.has(m[1]!)) return { status: 200, body: { lease: { id: m[1], ...this.leases.get(m[1]!) }, stopped: false, offer: this.offer } };
    return { status: 404, body: { error: 'not_found' } };
  }

  async post(): Promise<Answer> {
    throw new Error('the biller sends no free POST');
  }

  async pay(path: string, json: any, maxMicro?: bigint): Promise<Answer> {
    this.savedAtPay.push(this.saved.s);
    let a: Answer | undefined;
    try {
      a = this.onPay?.(path, json, maxMicro);
    } catch (e) {
      this.pays.push({ path, json, status: 0, maxMicro });
      throw e;
    }
    a ??= this.answerPay(path, json);
    this.pays.push({ path, json, status: a.status, maxMicro });
    return a;
  }

  private answerPay(path: string, json: any): Answer {
    if (path === '/v1/rent') {
      if (json.offerId !== OFFER) return { status: 404, body: { error: 'not_found' } };
      const leaseId = hex();
      const paidThrough = this.clock.t + HOUR;
      this.leases.set(leaseId, { state: 'running', paidIntervals: 1, paidThrough });
      for (const h of this.homes.values()) if (h.offerId === json.offerId) h.leaseId = leaseId;
      return { status: 200, body: { leaseId, state: 'running', paidIntervals: 1, paidThrough }, paid: 7000n };
    }
    const m = /^\/v1\/leases\/([0-9a-f]{32})\/ticks$/.exec(path);
    const l = m ? this.leases.get(m[1]!) : undefined;
    if (!m || !l) return { status: 404, body: { error: 'not_found' } };
    if (l.state !== 'running') return { status: 409, body: { error: 'not_running' } };
    if (json.index < l.paidIntervals) return { status: 409, body: { error: 'duplicate' } };
    if (json.index !== l.paidIntervals) return { status: 409, body: { error: 'out_of_order', expected: l.paidIntervals } };
    l.paidIntervals++;
    l.paidThrough += HOUR;
    return { status: 200, body: { paidIntervals: l.paidIntervals, paidThrough: l.paidThrough }, paid: 7000n };
  }

  async fund(method: 'GET' | 'POST' | 'PUT', path: string, json?: any): Promise<Answer> {
    const o = this.onFund?.(method, path, json);
    if (o) return o;
    if (method === 'GET' && path === '/v1/biller/allowances') {
      return { status: 200, body: { spender: this.listSpender, allowances: [...this.allowances.values()].filter((a) => LIVE_STATES.includes(a.state)).map((a) => structuredClone(a)) } };
    }
    const one = /^\/v1\/biller\/allowances\/([0-9a-f]{32})$/.exec(path);
    if (method === 'POST' && one) {
      const a = this.allowances.get(one[1]!);
      if (!a) return { status: 404, body: { error: 'not_found' } };
      if (json.state !== undefined && json.state !== a.state && !ALLOWED_MOVES[a.state as AllowanceState].includes(json.state)) {
        this.posts.push({ id: one[1]!, json, status: 409 });
        return { status: 409, body: { error: 'bad_move' } };
      }
      this.posts.push({ id: one[1]!, json, status: 200 });
      Object.assign(a, json);
      return { status: 200, body: structuredClone(a) };
    }
    const h = /^\/v1\/biller\/homes\/([0-9a-f]{16})$/.exec(path);
    if (method === 'GET' && h) {
      const home = this.homes.get(h[1]!);
      return { status: 200, body: home ?? { leaseId: null, offerId: null, hostKnown: false, grantLive: false } };
    }
    return { status: 404, body: { error: 'not_found' } };
  }
}

/** The chain as the biller sees it: one permission's period, a revoke flag, and every call in order. */
class FakeChain implements Chain {
  spender = SPENDER;
  calls: string[] = [];
  revoked = false;
  allowance = 5_208_000n;
  spent = 0n;
  periodEndsAt = T0 + 20 * DAY;
  canPullAnswer?: Awaited<ReturnType<Chain['canPull']>>;
  /** The pull lands on chain but its answer is lost. */
  pullLostAnswer = false;
  /** The pull is broadcast but still pending: nothing on chain yet, and its answer is lost. */
  pullPending = false;
  expired = false;
  /** The permission's start is still ahead of the box clock. */
  notYet = false;
  /** status() throws Unencodable with this text. */
  unencodable?: string;
  savedAtSend: string[] = [];

  constructor(readonly saved: { s: string }) {}

  async status(_p: SignedPermission) {
    this.calls.push('status');
    if (this.unencodable) throw new Unencodable(this.unencodable);
    if (this.notYet) return { isRevoked: this.revoked, isExpired: false, notYet: true, remainingMicro: 0n, periodSpentMicro: 0n, periodEndsAt: T0 + HOUR };
    const left = this.allowance > this.spent ? this.allowance - this.spent : 0n;
    return { isRevoked: this.revoked, isExpired: this.expired, notYet: false, remainingMicro: left, periodSpentMicro: this.spent, periodEndsAt: this.periodEndsAt };
  }

  onCanPull?: () => void;
  onRevoke?: () => void;

  async canPull(_p: SignedPermission, micro: bigint) {
    this.calls.push(`canPull:${micro}`);
    this.onCanPull?.();
    return this.canPullAnswer ?? { ok: true as const };
  }

  async pull(_p: SignedPermission, micro: bigint) {
    this.calls.push(`pull:${micro}`);
    this.savedAtSend.push(this.saved.s);
    if (this.pullPending) throw new Error('receipt wait timed out');
    this.spent += micro;
    if (this.pullLostAnswer) throw new Error('receipt wait timed out');
    return { tx: '0xpull' };
  }

  async revoke(_p: SignedPermission) {
    this.calls.push('revoke');
    this.onRevoke?.();
    this.revoked = true;
    return { tx: '0xrevoke' };
  }

  async refund(to: string, micro: bigint) {
    this.calls.push(`refund:${to}:${micro}`);
    this.savedAtSend.push(this.saved.s);
    return { tx: '0xrefund' };
  }

  async usdc() {
    return 10_000_000n;
  }

  async eth() {
    return 10n ** 15n;
  }

  sends(): string[] {
    return this.calls.filter((c) => /^(pull|revoke|refund)/.test(c));
  }
}

function rig() {
  const clock = { t: T0 };
  const saved = { s: '' };
  const door = new FakeDoor(clock, saved);
  const chain = new FakeChain(saved);
  const state: AllowState = { version: 1, entries: {} };
  const problems: Array<{ key: string; msg: string }> = [];
  const stops = new Set<string>();
  const deps: BillerDeps = {
    door,
    chain,
    state,
    save: () => void (saved.s = JSON.stringify(state)),
    now: () => clock.t,
    problem: (key, msg) => void problems.push({ key, msg }),
    stops,
  };
  const run = () => cycle(deps);
  const credit = (id: string) => state.entries[id]?.creditMicro;
  return { clock, door, chain, state, problems, stops, run, credit, saved };
}

// ---- pullNeed ----

test('pullNeed', () => {
  assert.equal(pullNeed(0n, 7000n, 5208000n), 168000n);
  assert.equal(pullNeed(7000n, 7000n, 5208000n), 0n);
  assert.equal(pullNeed(7000n, 7000n, 0n), 0n);
  assert.equal(pullNeed(3000n, 7000n, 5208000n), 165000n);
  assert.equal(pullNeed(0n, 7000n, 50000n), 50000n);
  assert.equal(pullNeed(0n, 7000n, 6999n), 0n);
});

// ---- approval ----

test('activates an approved allowance it can pull from', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
  assert.equal(r.door.a(id).account, ACCOUNT);
  assert.equal(r.door.a(id).remainingMicro, '5208000');
  assert.equal(r.door.a(id).periodEndsAt, T0 + 20 * DAY);
  assert.deepEqual(r.chain.calls, ['status', 'canPull:7000']);
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.pays.length, 0);
  assert.deepEqual(r.problems, []);
});

test('refuses one the contract will not take', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  r.chain.canPullAnswer = { ok: false, why: 'invalid', detail: 'approveWithSignature reverted 0x1234' };
  await r.run();
  assert.equal(r.door.stateOf(id), 'refused');
  assert.match(r.door.a(id).reason, /approveWithSignature reverted 0x1234/);
  assert.deepEqual(r.chain.sends(), []);
});

test('an approved allowance whose account is short is active then short, and kept', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  r.chain.canPullAnswer = { ok: false, why: 'short', detail: 'account holds 0' };
  await r.run();
  assert.deepEqual(r.door.posts.map((p) => p.json.state).filter(Boolean), ['active', 'short']);
  assert.equal(r.door.stateOf(id), 'short');
  assert.equal(r.state.entries[id]?.nextTryAt, T0 + SHORT_RETRY_MS);
});

test('a revoke seen on an approved allowance refuses it as cancelled before activation', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  r.chain.revoked = true;
  await r.run();
  assert.equal(r.door.stateOf(id), 'refused');
  assert.equal(r.door.a(id).reason, 'cancelled before activation');
  assert.equal(r.door.a(id).endReason, undefined);
  assert.deepEqual(r.chain.sends(), []);
});

test('an operator stop on an approved allowance goes stopping then ended', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  r.stops.add(id);
  await r.run();
  assert.deepEqual(r.door.posts.map((p) => [p.json.state, p.status]), [['stopping', 200], ['ended', 200]]);
  assert.equal(r.door.a(id).endReason, 'operator');
  assert.deepEqual(r.chain.sends(), ['revoke']);
});

test('ignores a waiting allowance', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'waiting', signed: undefined });
  r.stops.add(id);
  await r.run();
  assert.deepEqual(r.chain.calls, []);
  assert.equal(r.door.posts.length, 0);
  assert.equal(r.door.pays.length, 0);
});

// ---- paying ----

test('goes short without sending', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.chain.canPullAnswer = { ok: false, why: 'short', detail: 'account holds 100' };
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.door.stateOf(id), 'short');
  assert.equal(r.state.entries[id]?.nextTryAt, T0 + SHORT_RETRY_MS);
  // Within the hour nothing is tried again; after it, the pull is checked again.
  r.clock.t += 60_000;
  await r.run();
  assert.equal(r.chain.calls.filter((c) => c.startsWith('canPull')).length, 1);
  r.chain.canPullAnswer = undefined;
  r.clock.t = T0 + SHORT_RETRY_MS + 1;
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
  assert.equal(r.door.tickPays().length, 1);
});

test('pulls a day of ticks then pays the due tick', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  await r.run();
  assert.deepEqual(r.chain.sends(), ['pull:168000']);
  assert.deepEqual(r.door.tickPays().map((p) => [p.path, p.json.index, p.status]), [[`/v1/leases/${leaseId}/ticks`, 3, 200]]);
  assert.equal(r.credit(id), '161000');
  const a = r.door.a(id);
  assert.equal(a.state, 'active');
  assert.equal(a.lastPullTx, '0xpull');
  assert.equal(a.remainingMicro, '5040000');
  assert.equal(a.hoursPaid, 1);
  assert.equal(a.creditMicro, '161000');
  // The pull and the tick were each sent only after the state that records them was saved.
  assert.equal(JSON.parse(r.chain.savedAtSend[0]!).entries[id].pullInFlight.micro, '168000');
  assert.deepEqual(JSON.parse(r.door.savedAtPay[0]!).entries[id].tickInFlight, { leaseId, index: 3, micro: '7000', at: T0 });
  assert.equal(r.state.entries[id]?.pullInFlight, undefined);
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
});

test('pays from credit without pulling', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.credit(id), '7000');
});

test('does not pay a tick that is not due', async () => {
  const r = rig();
  const { id } = r.door.home({}, { paidThrough: T0 + 50 * 60_000 });
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.credit(id), '0');
});

test('a lease read that fails is backed off, not retried every cycle', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  const reads = () => r.door.gets.filter((g) => g.includes(leaseId)).length;
  r.door.onGet = (path) => (path.includes(leaseId) ? { status: 502, body: { error: 'bad_gateway' } } : undefined);
  await r.run();
  assert.equal(reads(), 1);
  assert.equal(r.state.entries[id]?.nextReadAt, r.clock.t + 5 * 60_000, 'a failed read backs off for five minutes');
  for (let m = 1; m <= 10; m++) {
    r.clock.t += 60_000;
    await r.run();
  }
  assert.ok(reads() <= 3, `read ${reads()} times in ten cycles`);
  assert.equal(r.door.tickPays().length, 0, 'no tick paid without a lease read');
});

test('a lapsed-out lease read that fails is backed off, not retried every cycle', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  const reads = () => r.door.gets.filter((g) => g.includes(leaseId)).length;
  r.door.onGet = (path) => (path.includes(leaseId) ? { status: 502, body: { error: 'bad_gateway' } } : undefined);
  // The lease was seen closed more than LAPSE_END_MS ago, so the lapsed-out bypass would re-read every cycle.
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000', lapsedSince: T0 - LAPSE_END_MS - 60_000 };
  await r.run();
  assert.equal(reads(), 1);
  assert.equal(r.state.entries[id]?.nextReadAttemptAt, r.clock.t + 5 * 60_000, 'a failed lapsed-out read backs off the next attempt for five minutes');
  for (let m = 1; m <= 10; m++) {
    r.clock.t += 60_000;
    await r.run();
  }
  assert.ok(reads() <= 3, `read ${reads()} times in ten cycles`);
  assert.equal(r.door.tickPays().length, 0, 'no tick paid without a lease read');
});

test('does not pay while a grant is live', async () => {
  const r = rig();
  const { homeId } = r.door.home();
  r.door.homes.get(homeId)!.grantLive = true;
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.door.gets.length, 0);
});

test('keeps credit on out_of_order', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.onPay = (path) => (path.endsWith('/ticks') ? { status: 409, body: { error: 'out_of_order', expected: 4 } } : undefined);
  await r.run();
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.credit(id), '14000');
  assert.equal(r.door.a(id).hoursPaid, 0);
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
});

test('a busy tick is tried again next cycle, with no problem', async () => {
  // 12-17: the home's own renew loop held the door's lock on the lease for half a second as the tick came
  // due; the biller's tick answered 409 busy, backed off 5 minutes and kept an hour-long problem.
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.onPay = (path) => (path.endsWith('/ticks') ? { status: 409, body: { error: 'busy' } } : undefined);
  await r.run();
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.credit(id), '14000');
  assert.deepEqual(r.problems, []);
  r.door.onPay = () => undefined;
  r.clock.t += 60_000;
  await r.run();
  assert.equal(r.door.tickPays().length, 2);
  assert.equal(r.door.a(id).hoursPaid, 1);
  assert.equal(r.state.entries[id]?.busySince, undefined);
  assert.deepEqual(r.problems, []);
});

test('a tick busy for 10 minutes is a problem', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.onPay = (path) => (path.endsWith('/ticks') ? { status: 409, body: { error: 'busy' } } : undefined);
  for (let i = 0; i < 10; i++) {
    await r.run();
    r.clock.t += 60_000;
  }
  assert.deepEqual(r.problems, []);
  await r.run();
  assert.ok(r.problems.some((p) => p.key === 'tick' && /busy/.test(p.msg)));
  assert.equal(r.credit(id), '14000');
});

test('keeps credit on duplicate and on a refused tick', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.onPay = () => ({ status: 409, body: { error: 'duplicate' } });
  await r.run();
  assert.equal(r.credit(id), '14000');
  r.door.onPay = () => ({ status: 402, body: { error: 'settlement_failed' } });
  r.clock.t += 10 * 60_000;
  await r.run();
  assert.equal(r.credit(id), '14000');
  assert.ok(r.problems.some((p) => /402/.test(p.msg)));
});

test('reconciles a pull whose answer was lost', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.chain.pullLostAnswer = true;
  await r.run();
  assert.deepEqual(r.chain.sends(), ['pull:168000']);
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.state.entries[id]?.pullInFlight?.micro, '168000');
  assert.equal(r.credit(id), '0');
  assert.ok(r.problems.length > 0);
  // The pull landed: the next cycle sees the period's spend grown by it, counts it, and pulls nothing more.
  r.chain.pullLostAnswer = false;
  r.clock.t += 60_000;
  await r.run();
  assert.deepEqual(r.chain.sends(), ['pull:168000']);
  assert.equal(r.state.entries[id]?.pullInFlight, undefined);
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.credit(id), '161000');
});

test('a pull that never landed is waited for, then not counted', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '0', pullInFlight: { micro: '168000', at: T0 - 60_000, periodEndsAt: T0 + 20 * DAY }, periodSpentSeen: '0' };
  r.chain.canPullAnswer = { ok: false, why: 'short', detail: 'account holds 0' };
  // It may still be pending: nothing else is tried for this allowance.
  await r.run();
  assert.deepEqual(r.chain.calls, ['status']);
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.state.entries[id]?.pullInFlight?.micro, '168000');
  r.clock.t = T0 + 11 * 60_000;
  await r.run();
  assert.equal(r.credit(id), '0');
  assert.equal(r.state.entries[id]?.pullInFlight, undefined);
  assert.deepEqual(r.chain.sends(), []);
});

test('a pull lost across a period reset is not guessed at', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '0', pullInFlight: { micro: '168000', at: T0 - 60_000, periodEndsAt: T0 - 1 }, periodSpentSeen: '5000000' };
  await r.run();
  assert.ok(r.problems.some((p) => /period has reset/.test(p.msg)));
  assert.equal(r.state.entries[id]?.pullInFlight, undefined);
});

test('a pull lost across the permission end holds the end until Drew resolves it', async () => {
  // Real-contract values: in the final period the live status reports periodEndsAt (end + 1) * 1000
  // (the contract truncates the last period's end to the permission end, and the SDK adds a second),
  // while chain.ts status() after the end reports periodEndsAt end * 1000 and periodSpentMicro 0,
  // landed or not. Here the end was a minute ago and the lost pull had landed before it.
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000', pullInFlight: { micro: '168000', at: T0 - 6 * 60_000, periodEndsAt: T0 - 59_000 }, periodSpentSeen: '0' };
  r.chain.expired = true;
  r.chain.spent = 0n;
  r.chain.periodEndsAt = T0 - 60_000;
  await r.run();
  // Not guessed at and not ended short: nothing refunded, the record kept, Drew told how to resolve it.
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.stateOf(id), 'active');
  assert.equal(r.state.entries[id]?.pullInFlight?.micro, '168000');
  assert.equal(r.credit(id), '7000');
  assert.ok(r.problems.some((p) => /expired/.test(p.msg) && /168000/.test(p.msg)));
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.stateOf(id), 'active');
  // Drew checks the chain, finds the pull landed, adds it to the credit and drops the record:
  // the end then finishes and refunds the whole amount.
  r.state.entries[id]!.creditMicro = '175000';
  delete r.state.entries[id]!.pullInFlight;
  delete r.state.entries[id]!.periodSpentSeen;
  await r.run();
  assert.deepEqual(r.chain.sends(), [`refund:${ACCOUNT}:175000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'cancelled');
});

test('a pull that certainly sent nothing is dropped at once', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.chain.pull = async () => {
    throw new NotSent('not enough ETH for gas');
  };
  await r.run();
  assert.equal(r.state.entries[id]?.pullInFlight, undefined);
  assert.equal(r.credit(id), '0');
  assert.equal(r.door.pays.length, 0);
});

test('a tick whose answer was lost is counted once the host shows it', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.onPay = (path) => {
    if (!path.endsWith('/ticks')) return undefined;
    const l = r.door.leases.get(leaseId)!;
    l.paidIntervals++;
    l.paidThrough += HOUR;
    throw new Error('timeout');
  };
  await r.run();
  assert.equal(r.credit(id), '14000');
  assert.deepEqual(r.state.entries[id]?.tickInFlight, { leaseId, index: 3, micro: '7000', at: T0 });
  r.door.onPay = undefined;
  r.clock.t += 10 * 60_000;
  await r.run();
  assert.equal(r.credit(id), '7000');
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
  assert.equal(r.door.a(id).hoursPaid, 1);
  // That hour is paid through T0 + 70 min, so nothing more is due yet.
  assert.equal(r.door.tickPays().length, 1);
});

test('a readable lease that has not counted a young tick in flight keeps the record and pays nothing more', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId, index: 3, micro: '7000', at: T0 - 60_000 } };
  // The lease reads fine but still shows paidIntervals 3: the tick was sent through the door's per-host
  // queue and this unqueued read overtook it, so it may still land.
  await r.run();
  assert.ok(r.state.entries[id]?.tickInFlight, 'kept while young');
  assert.equal(r.credit(id), '21000');
  assert.equal(r.door.pays.length, 0);
  assert.ok(r.problems.some((p) => p.key === 'tick' && /has not counted/.test(p.msg)));
  // The tick lands: the next cycle counts it, and nothing more is due yet.
  r.door.leases.get(leaseId)!.paidIntervals = 4;
  r.door.leases.get(leaseId)!.paidThrough = T0 + HOUR + 10 * 60_000;
  r.clock.t += 60_000;
  await r.run();
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
  assert.equal(r.credit(id), '14000');
  assert.equal(r.door.a(id).hoursPaid, 1);
  assert.equal(r.door.tickPays().length, 0);
});

test('a tick in flight that can no longer land and was never counted is dropped, not charged', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId, index: 3, micro: '7000', at: T0 - IN_FLIGHT_LAND_MS } };
  await r.run();
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
  assert.ok(!r.problems.some((p) => /booked as spent/.test(p.msg)));
  // Nothing was paid, so only the tick still due is, in the same cycle.
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.credit(id), '14000');
});

test('a five-minute-old tick in flight is still kept', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId, index: 3, micro: '7000', at: T0 - 5 * 60_000 } };
  await r.run();
  assert.ok(r.state.entries[id]?.tickInFlight, 'kept while the payment can still land');
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.credit(id), '21000');
});

test('a tick in flight written without at is stamped on first sight instead of waiting forever', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  // A legacy record: `at` was never written (still valid per state.ts), so it has no age to judge by.
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId, index: 3, micro: '7000' } };
  await r.run();
  assert.deepEqual(r.state.entries[id]?.tickInFlight, { leaseId, index: 3, micro: '7000', at: T0 });
  assert.equal(r.credit(id), '21000');
  assert.equal(r.door.pays.length, 0);
  // The wait runs from the stamp.
  r.clock.t += IN_FLIGHT_LAND_MS;
  await r.run();
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
  assert.ok(!r.problems.some((p) => /booked as spent/.test(p.msg)));
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.credit(id), '14000');
});

test('a tick in flight with a future at is clamped to first sight instead of wedging the allowance', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  // Clock skew or a hand-edited state file: judged as written, this record would stay young for a day.
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId, index: 3, micro: '7000', at: T0 + 86_400_000 } };
  await r.run();
  assert.deepEqual(r.state.entries[id]?.tickInFlight, { leaseId, index: 3, micro: '7000', at: T0 });
  assert.equal(r.credit(id), '21000');
  assert.equal(r.door.pays.length, 0);
  // The wait runs from the clamp.
  r.clock.t += IN_FLIGHT_LAND_MS;
  await r.run();
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
  assert.ok(!r.problems.some((p) => /booked as spent/.test(p.msg)));
});

test('an end waits for a tick that may still land, then refunds exactly what was not paid', async () => {
  for (const lands of [true, false]) {
    const r = rig();
    const { id, leaseId } = r.door.home();
    r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId, index: 3, micro: '7000', at: T0 - 60_000 } };
    r.chain.revoked = true;
    await r.run();
    assert.ok(r.state.entries[id]?.tickInFlight, 'kept while it may still land');
    assert.deepEqual(r.chain.sends(), [], 'no refund is decided yet');
    if (lands) r.door.leases.get(leaseId)!.paidIntervals = 4;
    r.clock.t += IN_FLIGHT_LAND_MS;
    await r.run();
    assert.equal(r.door.stateOf(id), 'ended');
    assert.equal(r.door.a(id).endReason, 'cancelled');
    assert.deepEqual(r.chain.sends(), [`refund:${ACCOUNT}:${lands ? 14000 : 21000}`]);
    assert.equal(r.door.pays.length, 0);
  }
});

test('one lost answer never closes an honest home, and every hour on the lease is charged once', async () => {
  for (const landsAfterMin of [undefined, 3]) {
    const r = rig();
    const { id, leaseId } = r.door.home({}, { paidThrough: T0 + 29 * 60_000 });
    r.state.entries[id] = { allowanceId: id, creditMicro: '70000' };
    const l = r.door.leases.get(leaseId)!;
    const before = l.paidIntervals;
    let sentAt: number | undefined;
    let landed = false;
    r.door.onPay = () => {
      if (sentAt !== undefined) return undefined;
      sentAt = r.clock.t;
      throw new Error('timeout');
    };
    for (let minute = 0; minute < 80; minute++) {
      if (landsAfterMin !== undefined && !landed && sentAt !== undefined && r.clock.t - sentAt >= landsAfterMin * 60_000) {
        landed = true;
        l.paidIntervals++;
        l.paidThrough = l.paidThrough! + HOUR;
      }
      assert.ok(r.clock.t <= l.paidThrough!, `the home would close at minute ${minute}`);
      await r.run();
      r.clock.t += 60_000;
    }
    assert.ok(sentAt !== undefined);
    assert.equal(70_000 - Number(r.credit(id)), 7000 * (l.paidIntervals - before));
  }
});

test('a tick in flight whose record names no usable lease id is booked as spent, not silently dropped', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId: 'not-a-lease-id', index: 3, micro: '7000', at: T0 - 60_000 } };
  await r.run();
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
  assert.ok(r.problems.some((p) => p.key === 'tick' && /no usable lease id/.test(p.msg) && /booked as spent/.test(p.msg)));
  // Booked, so the credit drops by the tick before the cycle pays the tick still due.
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.credit(id), '7000');
});

test('spent_for_period when the permission has less than a tick left', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.chain.spent = 5_208_000n - 6_999n;
  await r.run();
  assert.equal(r.door.stateOf(id), 'spent_for_period');
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.pays.length, 0);
  // Not posted again every cycle.
  const posts = r.door.posts.length;
  r.clock.t += 60_000;
  await r.run();
  assert.equal(r.door.posts.length, posts);
  // A new period: it pulls and is active again.
  r.chain.spent = 0n;
  r.clock.t += 10 * 60_000;
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
  assert.deepEqual(r.chain.sends(), ['pull:168000']);
});

// ---- ending ----

test('stop revokes then refunds credit', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '161000' };
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:161000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'stopped');
  assert.equal(r.door.a(id).creditMicro, '0');
  assert.equal(r.credit(id), '0');
  assert.equal(r.door.pays.length, 0);
  // The refund went out only after the state recorded it as in flight.
  assert.equal(JSON.parse(r.chain.savedAtSend[0]!).entries[id].refundInFlight.micro, '161000');
  // Nothing is sent again on the next cycle.
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:161000`]);
});

test('an operator stop on an active allowance ends it as operator', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000' };
  r.stops.add(id);
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:7000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'operator');
  assert.equal(r.door.pays.length, 0);
});

test('a stop with no credit revokes and refunds nothing', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.chain.revoked = true;
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.stateOf(id), 'ended');
});

test('a refund whose answer was lost is never sent again', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '161000' };
  r.chain.refund = async (to, micro) => {
    r.chain.calls.push(`refund:${to}:${micro}`);
    throw new Error('receipt wait timed out');
  };
  await r.run();
  await r.run();
  assert.equal(r.chain.calls.filter((c) => c.startsWith('refund')).length, 1);
  assert.equal(r.door.stateOf(id), 'stopping');
  assert.ok(r.problems.some((p) => /refund/.test(p.msg) && /161000/.test(p.msg)));
});

test('a refund that was never sent is tried again', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '161000' };
  const real = r.chain.refund.bind(r.chain);
  let first = true;
  r.chain.refund = async (to, micro) => {
    if (first) {
      first = false;
      throw new NotSent('not enough ETH for gas');
    }
    return real(to, micro);
  };
  await r.run();
  assert.equal(r.door.stateOf(id), 'stopping');
  await r.run();
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.chain.calls.filter((c) => c.startsWith('refund')).length, 1);
  assert.equal(r.credit(id), '0');
});

test('a revoke seen on chain ends it as cancelled and refunds', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000' };
  r.chain.revoked = true;
  await r.run();
  assert.deepEqual(r.chain.sends(), [`refund:${ACCOUNT}:21000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'cancelled');
  assert.equal(r.door.pays.length, 0);
});

test('a lost pull is counted before an end refunds', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.chain.spent = 168000n;
  r.state.entries[id] = { allowanceId: id, creditMicro: '0', pullInFlight: { micro: '168000', at: T0 - 60_000 }, periodSpentSeen: '0' };
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:168000`]);
});

test('ends as home_gone when the door no longer knows the host', async () => {
  const r = rig();
  const { id, homeId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000' };
  r.door.homes.get(homeId)!.hostKnown = false;
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:7000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'home_gone');
});

// ---- re-opening ----

test('re-opens a closed home on its own offer only', async () => {
  const r = rig();
  const { id, homeId, leaseId } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  await r.run();
  const rents = r.door.pays.filter((p) => p.path === '/v1/rent');
  assert.deepEqual(rents.map((p) => p.json), [{ offerId: OFFER, home: { sshKeys: KEYS, image: 'charter-home' } }]);
  assert.equal(r.credit(id), '7000');
  const newLease = r.door.homes.get(homeId)!.leaseId!;
  assert.notEqual(newLease, leaseId);
  assert.equal(r.door.a(id).leaseId, newLease);
  assert.equal(r.door.a(id).hoursPaid, 1);
  assert.equal(r.state.entries[id]?.lapsedSince, undefined);
  assert.deepEqual(JSON.parse(r.door.savedAtPay[0]!).entries[id].openInFlight.offerId, OFFER);
});

test('a home that shows no paid lease yet for a young re-open in flight keeps the record and opens nothing more', async () => {
  const r = rig();
  const { id, homeId, leaseId } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', openInFlight: { offerId: OFFER, prevLeaseId: leaseId, micro: '7000', at: T0 - 60_000 } };
  // The home still names the old lease: the re-open was sent through the door's per-host queue and this
  // unqueued read overtook it, so it may still land.
  await r.run();
  assert.ok(r.state.entries[id]?.openInFlight, 'kept while young');
  assert.equal(r.credit(id), '21000');
  assert.equal(r.door.pays.length, 0);
  assert.ok(r.problems.some((p) => p.key === 'open' && /no paid lease yet/.test(p.msg)));
  // The re-open lands: the home names a new lease with a paid interval, and the next cycle counts it.
  const newLease = hex();
  r.door.leases.set(newLease, { state: 'running', paidIntervals: 1, paidThrough: T0 + HOUR + 10 * 60_000 });
  r.door.homes.get(homeId)!.leaseId = newLease;
  r.clock.t += 60_000;
  await r.run();
  assert.equal(r.state.entries[id]?.openInFlight, undefined);
  assert.equal(r.credit(id), '14000');
  assert.equal(r.door.a(id).leaseId, newLease);
  assert.equal(r.door.a(id).hoursPaid, 1);
  assert.equal(r.door.pays.length, 0);
});

test('a re-open in flight with a future at is clamped to first sight, not kept young for a day', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', openInFlight: { offerId: OFFER, prevLeaseId: leaseId, micro: '7000', at: T0 + 86_400_000 } };
  await r.run();
  assert.deepEqual(r.state.entries[id]?.openInFlight, { offerId: OFFER, prevLeaseId: leaseId, micro: '7000', at: T0 });
  assert.equal(r.credit(id), '21000');
  assert.equal(r.door.pays.length, 0);
  assert.ok(r.problems.some((p) => p.key === 'open' && /no paid lease yet/.test(p.msg)));
  r.clock.t += IN_FLIGHT_LAND_MS;
  await r.run();
  assert.equal(r.state.entries[id]?.openInFlight, undefined);
  assert.ok(!r.problems.some((p) => /booked as spent/.test(p.msg)));
});

test('a re-open in flight that can no longer land is dropped, not charged', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', openInFlight: { offerId: OFFER, prevLeaseId: leaseId, micro: '7000', at: T0 - IN_FLIGHT_LAND_MS } };
  await r.run();
  assert.equal(r.state.entries[id]?.openInFlight, undefined);
  assert.ok(!r.problems.some((p) => /booked as spent/.test(p.msg)));
  // Nothing was paid, and the cycle goes on to re-open the closed home.
  assert.equal(r.door.pays.filter((p) => p.path === '/v1/rent').length, 1);
  assert.equal(r.credit(id), '14000');
});

test('a re-open whose offers read throws is backed off, not retried every cycle', async () => {
  const r = rig();
  const { id } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  const reads = () => r.door.gets.filter((g) => g.includes('/v1/leases/')).length;
  r.door.onGet = (path) => {
    if (path === '/v1/offers') throw new Error('door down');
    return undefined;
  };
  await r.run();
  assert.equal(reads(), 1);
  assert.equal(r.state.entries[id]?.nextReadAt, r.clock.t + 5 * 60_000, 'a failed offers read backs off for five minutes');
  for (let m = 1; m <= 10; m++) {
    r.clock.t += 60_000;
    await r.run();
  }
  assert.ok(reads() <= 3, `read the closed lease ${reads()} times in ten cycles`);
  assert.equal(r.door.tickPays().length, 0, 'no tick paid without a re-open');
});

test('a re-open pulls first when credit is short of a tick', async () => {
  const r = rig();
  const { id } = r.door.home({}, { state: 'closed' });
  await r.run();
  assert.deepEqual(r.chain.sends(), ['pull:168000']);
  assert.equal(r.door.pays.filter((p) => p.path === '/v1/rent').length, 1);
  assert.equal(r.credit(id), '161000');
});

test('never re-opens on another offer', async () => {
  const r = rig();
  const { id, homeId } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.homes.get(homeId)!.offerId = null;
  await r.run();
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.credit(id), '14000');
});

test('ends as home_gone on 409 home_host_gone', async () => {
  const r = rig();
  const { id } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.onPay = (path) => (path === '/v1/rent' ? { status: 409, body: { error: 'home_host_gone' } } : undefined);
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:14000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'home_gone');
});

test('ends as home_gone after 7 days lapsed', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'spent_for_period' }, { state: 'closed' });
  r.chain.spent = 5_208_000n;
  r.state.entries[id] = { allowanceId: id, creditMicro: '3000' };
  await r.run();
  assert.equal(r.state.entries[id]?.lapsedSince, T0);
  assert.equal(r.door.stateOf(id), 'spent_for_period');
  r.clock.t = T0 + LAPSE_END_MS;
  await r.run();
  assert.equal(r.door.stateOf(id), 'spent_for_period');
  r.clock.t = T0 + LAPSE_END_MS + 60_000;
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:3000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'home_gone');
  assert.equal(r.door.pays.length, 0);
});

// ---- isolation ----

test('one allowance throwing does not stop the next', async () => {
  const r = rig();
  const first = r.door.home();
  const second = r.door.home();
  r.door.onFund = (method, path) => (method === 'GET' && path === `/v1/biller/homes/${first.homeId}` ? (() => { throw new Error('boom'); })() : undefined);
  await r.run();
  assert.ok(r.problems.some((p) => /boom/.test(p.msg)));
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.door.tickPays()[0]!.path, `/v1/leases/${second.leaseId}/ticks`);
  assert.equal(r.credit(second.id), '161000');
});

test('an allowance whose spender is not this biller is not touched', async () => {
  const r = rig();
  const s = signed();
  s.permission.spender = '0x5555555555555555555555555555555555555555';
  const { id } = r.door.home({ signed: s });
  await r.run();
  assert.deepEqual(r.chain.calls, []);
  assert.equal(r.door.stateOf(id), 'active');
  assert.ok(r.problems.length > 0);
});

// ---- the state file ----

test('the state file is 0600 and an unreadable one throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'allow-state-'));
  const file = join(dir, 'state.json');
  assert.deepEqual(loadState(file), { version: 1, entries: {} });
  const k = hex();
  const s: AllowState = { version: 1, entries: { [k]: { allowanceId: k, creditMicro: '7000' } } };
  saveState(file, s);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(loadState(file), s);
  writeFileSync(file, '{not json');
  assert.throws(() => loadState(file), /refusing to start fresh/);
  writeFileSync(file, JSON.stringify({ version: 1, entries: { a: { allowanceId: 'a', creditMicro: '-5' } } }));
  assert.throws(() => loadState(file), /refusing to start fresh/);
});

// ---- fix round 1 ----

test('a pull that lands after it was given up is still credited', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.chain.pullPending = true;
  await r.run();
  assert.equal(r.state.entries[id]?.pullInFlight?.micro, '168000');
  // Ten minutes on the first pull is still not on chain: it is given up and a second pull goes out.
  r.chain.pullPending = false;
  r.clock.t = T0 + 11 * 60_000;
  await r.run();
  assert.deepEqual(r.chain.sends(), ['pull:168000', 'pull:168000']);
  assert.equal(r.credit(id), '161000');
  // Then the first one lands after all: it left the account, so it is the allowance's credit.
  r.chain.spent += 168000n;
  r.clock.t += 60_000;
  await r.run();
  assert.equal(r.credit(id), '329000');
  assert.deepEqual(r.chain.sends(), ['pull:168000', 'pull:168000']);
  assert.equal(r.door.a(id).creditMicro, '329000');
});

test('pulls nothing in the last minutes of a period', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.chain.periodEndsAt = T0 + 2 * 60_000;
  await r.run();
  assert.deepEqual(r.chain.calls.filter((c) => !c.startsWith('status')), []);
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.credit(id), '0');
});

test('an end decided by home_host_gone is remembered after a lost refund', async () => {
  const r = rig();
  const { id } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.onPay = (path) => (path === '/v1/rent' ? { status: 409, body: { error: 'home_host_gone' } } : undefined);
  r.chain.refund = async (to, micro) => {
    r.chain.calls.push(`refund:${to}:${micro}`);
    throw new Error('receipt wait timed out');
  };
  await r.run();
  // The door would now take a re-open: the biller still opens, pulls and pays nothing more.
  r.door.onPay = undefined;
  for (let i = 0; i < 3; i++) {
    r.clock.t += 10 * 60_000;
    await r.run();
  }
  assert.equal(r.door.pays.length, 1);
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:14000`]);
  assert.equal(r.state.entries[id]?.ending?.endReason, 'home_gone');
  assert.ok(r.problems.some((p) => /refund/.test(p.msg) && /14000/.test(p.msg)));
});

test('an end decided by home_host_gone is remembered after a failed ended post', async () => {
  const r = rig();
  const { id } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.onPay = (path) => (path === '/v1/rent' ? { status: 409, body: { error: 'home_host_gone' } } : undefined);
  r.door.onFund = (method, _path, json) => (method === 'POST' && json?.state === 'ended' ? { status: 503, body: { error: 'down' } } : undefined);
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
  assert.equal(r.credit(id), '0');
  r.door.onPay = undefined;
  r.door.onFund = undefined;
  r.clock.t += 10 * 60_000;
  await r.run();
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'home_gone');
  assert.equal(r.door.pays.length, 1);
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:14000`]);
});

test('an expired permission ends the allowance and refunds', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000' };
  r.chain.expired = true;
  await r.run();
  assert.deepEqual(r.chain.sends(), [`refund:${ACCOUNT}:21000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'cancelled');
  assert.equal(r.door.pays.length, 0);
  const r2 = rig();
  const two = r2.door.home({ state: 'approved' });
  r2.chain.expired = true;
  await r2.run();
  assert.equal(r2.door.stateOf(two.id), 'refused');
  assert.deepEqual(r2.chain.sends(), []);
});

test('inForce: a permission is in force from its start until its end', () => {
  const p = signed();
  p.permission.start = 1000;
  p.permission.end = 2000;
  assert.equal(inForce(p, 999), false);
  assert.equal(inForce(p, 1000), true);
  assert.equal(inForce(p, 1999), true);
  assert.equal(inForce(p, 2000), false);
});

// ---- fix round 2 ----

test('two allowances carrying one permission are both left alone', async () => {
  const r = rig();
  const one = r.door.home();
  const two = r.door.home();
  const s2 = signed();
  s2.permission.account = ACCOUNT.toUpperCase().replace('0X', '0x');
  s2.permission.salt = '0x0001';
  r.door.a(two.id).signed = s2;
  const third = r.door.home();
  const s3 = signed();
  s3.permission.salt = '0x02';
  r.door.a(third.id).signed = s3;
  await r.run();
  assert.deepEqual(r.chain.sends(), ['pull:168000']);
  assert.deepEqual(r.door.tickPays().map((p) => p.path), [`/v1/leases/${third.leaseId}/ticks`]);
  assert.equal(r.state.entries[one.id], undefined);
  assert.equal(r.state.entries[two.id], undefined);
  assert.equal(r.problems.filter((p) => /same permission/.test(p.msg)).length, 2);
});

test('every end revokes a live permission before it refunds', async () => {
  const r = rig();
  const { id, homeId } = r.door.home({ state: 'short' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000' };
  r.door.homes.get(homeId)!.hostKnown = false;
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:7000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'home_gone');
});

test('a pull that lands before the revoke is mined is refunded too', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000' };
  // A pull given up earlier lands just before the revoke does.
  r.chain.onRevoke = () => void (r.chain.spent += 168000n);
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:175000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.credit(id), '0');
});

test('an end whose revoke failed revokes again, then books and refunds', async () => {
  const r = rig();
  const { id, homeId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000' };
  r.door.homes.get(homeId)!.hostKnown = false;
  const real = r.chain.revoke.bind(r.chain);
  r.chain.revoke = async () => {
    r.chain.calls.push('revoke');
    throw new Error('receipt wait timed out');
  };
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
  assert.equal(r.state.entries[id]?.ending?.endReason, 'home_gone');
  r.chain.revoke = real;
  r.door.homes.get(homeId)!.hostKnown = true;
  r.clock.t += 60_000;
  await r.run();
  assert.deepEqual(r.chain.sends(), ['revoke', 'revoke', `refund:${ACCOUNT}:7000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'home_gone');
  assert.equal(r.door.pays.length, 0);
});

test('a pull is not sent when the period edge is reached during the checks', async () => {
  const r = rig();
  const { id } = r.door.home();
  r.chain.periodEndsAt = T0 + 6 * 60_000;
  r.chain.onCanPull = () => void (r.clock.t = T0 + 2 * 60_000);
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.state.entries[id]?.pullInFlight, undefined);
  assert.equal(r.door.pays.length, 0);
});

// ---- final review fixes ----

test('I1: a stopping allowance with a tick in flight and an unreadable lease still revokes and refunds', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home({ state: 'stopping' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId, index: 3, micro: '7000', at: T0 - 60_000 } };
  // The host is dead: every lease read answers 502.
  r.door.onGet = () => ({ status: 502, body: { error: 'host_unreachable' } });
  await r.run();
  // The person bears the one tick that may have been paid; the rest goes back.
  assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:14000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
  assert.ok(r.problems.some((p) => p.key === 'tick' && /booked as spent/.test(p.msg)));
});

test('I1: a revoked allowance with an open in flight and an unreadable home still ends', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000', openInFlight: { offerId: OFFER, prevLeaseId: leaseId, micro: '7000', at: T0 - 60_000 } };
  r.chain.revoked = true;
  r.door.onFund = (m, path) => (m === 'GET' && path.startsWith('/v1/biller/homes/') ? { status: 429, body: { error: 'rate_limited' } } : undefined);
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'cancelled');
  assert.equal(r.credit(id), '0');
});

test('I1: an unreadable lease with a young tick in flight and no end waits; one past the give-up age is dropped as spent', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000', tickInFlight: { leaseId, index: 3, micro: '7000', at: T0 - 60_000 } };
  r.door.onGet = () => ({ status: 502, body: { error: 'host_unreachable' } });
  await r.run();
  assert.ok(r.state.entries[id]?.tickInFlight, 'kept while young');
  assert.equal(r.credit(id), '21000');
  assert.equal(r.door.pays.length, 0);
  r.clock.t += IN_FLIGHT_GIVE_UP_MS + 1;
  await r.run();
  assert.equal(r.state.entries[id]?.tickInFlight, undefined);
  assert.equal(r.credit(id), '14000');
});

test('I2: checkEncodable names a permission viem cannot encode', () => {
  assert.equal(checkEncodable(signed()), undefined);
  const big = signed();
  big.permission.allowance = (2n ** 160n).toString();
  assert.match(checkEncodable(big) ?? '', /cannot be encoded/);
  const late = signed();
  late.permission.end = 2 ** 48;
  assert.match(checkEncodable(late) ?? '', /cannot be encoded/);
  const salty = signed();
  salty.permission.salt = '0x1' + '00'.repeat(32);
  assert.match(checkEncodable(salty) ?? '', /cannot be encoded/);
});

test('I2: an unencodable permission refuses an approved allowance instead of failing every cycle', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  r.chain.unencodable = 'the permission cannot be encoded: allowance out of range';
  await r.run();
  assert.equal(r.door.stateOf(id), 'refused');
  assert.match(r.door.a(id).reason, /cannot be encoded/);
  assert.deepEqual(r.chain.sends(), []);
});

test('I2: an unencodable permission lets a stop finish: no revoke, credit refunded, ended', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000' };
  r.chain.unencodable = 'the permission cannot be encoded: salt out of range';
  await r.run();
  assert.deepEqual(r.chain.sends(), [`refund:${ACCOUNT}:7000`]);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'stopped');
});

test('I4: a permission not yet in force is waited for, not refused', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  r.chain.notYet = true;
  await r.run();
  assert.equal(r.door.stateOf(id), 'approved');
  assert.deepEqual(r.chain.calls, ['status']);
  r.chain.notYet = false;
  r.clock.t += 60_000;
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
});

test('I4: inForce and the not-yet rule: before start is not in force and not expired', () => {
  const p = signed();
  p.permission.start = 1000;
  p.permission.end = 2000;
  assert.equal(inForce(p, 999), false);
  assert.equal(inForce(p, 2000), false);
});

test('T4: a revert with no data keeps an approved allowance approved, with a problem', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  r.chain.canPullAnswer = { ok: false, why: 'unknown', detail: 'the pull reverted with no reason (0x)' };
  await r.run();
  assert.equal(r.door.stateOf(id), 'approved');
  assert.ok(r.problems.some((p) => p.key === 'pull' && /0x/.test(p.msg)));
  r.chain.canPullAnswer = undefined;
  r.clock.t += 60_000;
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
});

test('T4: judgeRevert refuses only on decoded known errors', () => {
  assert.equal((judgeRevert('0x') as { why: string }).why, 'unknown');
  assert.equal((judgeRevert('0xdeadbeef') as { why: string }).why, 'unknown');
  assert.equal((judgeRevert('0xfd1ebc88') as { why: string }).why, 'over_limit');
  assert.equal((judgeRevert('0x282b9f97') as { why: string }).why, 'revoked');
  assert.equal((judgeRevert('0x8baa579f') as { why: string }).why, 'invalid', 'InvalidSignature()');
  assert.equal((judgeRevert('0x8e01c48b') as { why: string }).why, 'invalid', 'ZeroAllowance()');
  // BeforeSpendPermissionStart: wait, do not refuse.
  assert.equal((judgeRevert(('0x00a170cd' + '0'.repeat(63) + '1' + '0'.repeat(63) + '2') as `0x${string}`) as { why: string }).why, 'unknown');
  // Error("ERC20: transfer amount exceeds balance")
  const err = '0x08c379a0' + '0'.repeat(62) + '20' + '0'.repeat(62) + '26' + Buffer.from('ERC20: transfer amount exceeds balance').toString('hex').padEnd(128, '0');
  assert.equal((judgeRevert(err as `0x${string}`) as { why: string }).why, 'short');
  const other = '0x08c379a0' + '0'.repeat(62) + '20' + '0'.repeat(62) + '04' + Buffer.from('nope').toString('hex').padEnd(64, '0');
  assert.equal((judgeRevert(other as `0x${string}`) as { why: string }).why, 'unknown');
});

test('M1: the biller pays only the lease the door names on the home host', async () => {
  // The door's homes route names the newest lease on the home's own host (route test); the biller pays it.
  const r = rig();
  const { leaseId } = r.door.home();
  await r.run();
  assert.deepEqual(r.door.tickPays().map((p) => p.path), [`/v1/leases/${leaseId}/ticks`]);
});

test('M2: a tick price above what the person approved is not paid', async () => {
  const r = rig();
  const { id, homeId } = r.door.home();
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000' };
  r.door.offer = { ...r.door.offer, tickPrice: '7001' };
  await r.run();
  assert.equal(r.door.pays.length, 0);
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.a(id).reason, 'price rose above what was approved');
  assert.ok(r.problems.some((p) => p.key === 'price' && /7001/.test(p.msg)));
  // A closed lease at the higher price is not re-opened either.
  const r2 = rig();
  const two = r2.door.home({}, { state: 'closed' });
  r2.state.entries[two.id] = { allowanceId: two.id, creditMicro: '21000' };
  r2.door.offer = { ...r2.door.offer, tickPrice: '8000' };
  await r2.run();
  assert.equal(r2.door.pays.length, 0);
  // Back at the approved price: paid again and the reason cleared.
  r.door.offer = { ...r.door.offer, tickPrice: '7000' };
  r.clock.t += 6 * 60_000;
  r.door.leases.get(r.door.homes.get(homeId)!.leaseId!)!.paidThrough = r.clock.t + 10 * 60_000;
  await r.run();
  assert.equal(r.door.tickPays().length, 1);
  assert.equal(r.door.a(id).reason, '');
});

test('M7: a door that names another spender gets nothing done but a spender_mismatch problem', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'approved' });
  r.door.home();
  r.door.listSpender = '0x9999999999999999999999999999999999999999';
  await r.run();
  assert.deepEqual(r.chain.calls, []);
  assert.equal(r.door.posts.length, 0);
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.door.stateOf(id), 'approved');
  assert.deepEqual(r.problems.map((p) => p.key), ['spender_mismatch']);
  r.door.listSpender = undefined;
  await r.run();
  assert.deepEqual(r.chain.calls, []);
  r.door.listSpender = SPENDER.toUpperCase().replace('0X', '0x');
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
});

test('I7: operator messages name the command, never a bare state-file edit', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '7000', refundInFlight: { to: ACCOUNT, micro: '7000', at: T0 - HOUR }, ending: { state: 'ended', endReason: 'stopped' } };
  await r.run();
  const m = r.problems.find((p) => p.key === 'refund')!.msg;
  assert.match(m, new RegExp(`resolve-refund ${id} sent\\|unsent\\|abandon`));
  assert.doesNotMatch(m, /clear refundInFlight/);
});

test('I7: an abandoned refund ends the allowance as operator with no refund sent', async () => {
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  // What resolve-refund abandon leaves: credit written off, the end set to operator.
  r.state.entries[id] = { allowanceId: id, creditMicro: '0', abandonedMicro: '7000', ending: { state: 'ended', endReason: 'operator' } };
  r.chain.revoked = true;
  await r.run();
  assert.deepEqual(r.chain.sends(), []);
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'operator');
});

test('billablePrice takes up to 0.02 USDC an hour and no more', () => {
  assert.equal(billablePrice('20000'), 20_000n);
  assert.equal(billablePrice('12000'), 12_000n);
  assert.equal(billablePrice('20001'), undefined);
  assert.equal(billablePrice('0'), undefined);
});

test('a closed home is not re-opened when its offer now asks more than was approved', async () => {
  const r = rig();
  const { id } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000' };
  // The closed lease still shows its open-time price (7000); the offer it would re-open on now asks 12000.
  r.door.onGet = (path) => (path === '/v1/offers' ? { status: 200, body: [{ ...r.door.offer, tickPrice: '12000' }] } : undefined);
  await r.run();
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.door.a(id).reason, 'price rose above what was approved');
  assert.ok(r.problems.some((p) => p.key === 'price' && /12000/.test(p.msg)));
});

test('a closed home re-opens at the offer current price when the offer price dropped below the old lease', async () => {
  const r = rig();
  const { id, homeId } = r.door.home({}, { state: 'closed' });
  // Credit covers the offer's current price (4000), not the closed lease's old open-time price (7000), and the period is spent.
  r.chain.spent = 5_208_000n;
  r.state.entries[id] = { allowanceId: id, creditMicro: '5000' };
  r.door.onGet = (path) => (path === '/v1/offers' ? { status: 200, body: [{ ...r.door.offer, tickPrice: '4000' }] } : undefined);
  r.door.onPay = (path) => {
    if (path !== '/v1/rent') return undefined;
    const leaseId = '99'.repeat(16);
    const paidThrough = r.clock.t + HOUR;
    r.door.leases.set(leaseId, { state: 'running', paidIntervals: 1, paidThrough });
    r.door.homes.get(homeId)!.leaseId = leaseId;
    return { status: 200, body: { leaseId, state: 'running', paidIntervals: 1, paidThrough }, paid: 4000n };
  };
  await r.run();
  assert.equal(r.door.pays.filter((p) => p.path === '/v1/rent').length, 1);
  assert.equal(JSON.parse(r.door.savedAtPay[0]!).entries[id].openInFlight.micro, '4000');
  assert.equal(r.credit(id), '1000');
  assert.equal(r.door.stateOf(id), 'active');
});

test('a closed home re-opens when its old lease price exceeded tickMicro but the live offer is within cap', async () => {
  const r = rig();
  const { id, homeId } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  // Closed lease still shows historical tickPrice 12000 (> approved 7000), while live /v1/offers is 7000.
  r.door.offer = { ...r.door.offer, tickPrice: '12000' };
  r.door.onGet = (path) => (path === '/v1/offers' ? { status: 200, body: [{ ...r.door.offer, tickPrice: '7000' }] } : undefined);
  r.door.onPay = (path) => {
    if (path !== '/v1/rent') return undefined;
    const leaseId = '88'.repeat(16);
    const paidThrough = r.clock.t + HOUR;
    r.door.leases.set(leaseId, { state: 'running', paidIntervals: 1, paidThrough });
    r.door.homes.get(homeId)!.leaseId = leaseId;
    return { status: 200, body: { leaseId, state: 'running', paidIntervals: 1, paidThrough }, paid: 7000n };
  };
  await r.run();
  assert.equal(r.door.pays.filter((p) => p.path === '/v1/rent').length, 1);
  assert.equal(r.credit(id), '7000');
  assert.equal(r.door.stateOf(id), 'active');
});

test('a closed home with a higher historical lease price still tracks lapsedSince and ends after LAPSE_END_MS', async () => {
  const r = rig();
  const { id } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  r.door.offer = { ...r.door.offer, tickPrice: '12000' };
  await r.run();
  assert.equal(r.door.pays.length, 0);
  assert.equal(r.state.entries[id]?.lapsedSince, T0);
  r.clock.t = T0 + LAPSE_END_MS + 60_000;
  await r.run();
  assert.equal(r.door.stateOf(id), 'ended');
  assert.equal(r.door.a(id).endReason, 'home_gone');
});

test('a short or spent_for_period allowance returns to active when paying a tick from credit without pulling', async () => {
  for (const state of ['short', 'spent_for_period'] as const) {
    const r = rig();
    const { id } = r.door.home({ state });
    // A late-landing pull credited the entry (or the tick price dropped to <= credit), so haveCredit does not pull.
    r.chain.spent = 5_208_000n;
    r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
    await r.run();
    assert.equal(r.door.tickPays().length, 1);
    assert.deepEqual(r.chain.sends(), []);
    assert.equal(r.door.stateOf(id), 'active');
    assert.equal(r.credit(id), '7000');
  }
});

test('a short or spent_for_period allowance returns to active when re-opening a closed home from credit', async () => {
  for (const state of ['short', 'spent_for_period'] as const) {
    const r = rig();
    const { id, homeId } = r.door.home({ state }, { state: 'closed' });
    r.chain.spent = 5_208_000n;
    r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
    r.door.onPay = (path) => {
      if (path !== '/v1/rent') return undefined;
      const leaseId = '77'.repeat(16);
      const paidThrough = r.clock.t + HOUR;
      r.door.leases.set(leaseId, { state: 'running', paidIntervals: 1, paidThrough });
      r.door.homes.get(homeId)!.leaseId = leaseId;
      return { status: 200, body: { leaseId, state: 'running', paidIntervals: 1, paidThrough }, paid: 7000n };
    };
    await r.run();
    assert.equal(r.door.pays.filter((p) => p.path === '/v1/rent').length, 1);
    assert.deepEqual(r.chain.sends(), []);
    assert.equal(r.door.stateOf(id), 'active');
    assert.equal(r.credit(id), '7000');
  }
});

test('settling an unanswered tick restores a short allowance to active, unless an end is pending', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home({ state: 'short' }, { paidIntervals: 2, paidThrough: T0 + 50 * 60_000 });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000', tickInFlight: { leaseId, index: 1, micro: '7000', at: T0 - 60_000 } };
  await r.run();
  assert.equal(r.door.stateOf(id), 'active');
  assert.equal(r.credit(id), '7000');

  // When an end is pending (revoked on chain), settling the tick must not flip the allowance back to active.
  const r2 = rig();
  const two = r2.door.home({ state: 'short' }, { paidIntervals: 2, paidThrough: T0 + 50 * 60_000 });
  r2.chain.revoked = true;
  r2.state.entries[two.id] = { allowanceId: two.id, creditMicro: '14000', tickInFlight: { leaseId: two.leaseId, index: 1, micro: '7000', at: T0 - 60_000 } };
  await r2.run();
  assert.equal(r2.door.stateOf(two.id), 'ended');
  assert.ok(!r2.door.posts.some((p) => p.json.state === 'active'));
});

// ---- charter-core: kind 7 (CHARTER_CORE_PULL)

/** charter-core for the biller, by CHARTER_CORE_PULL, run by `program` (the fake by default) in a fresh folder. */
function pullCore(mode: 'shadow' | 'on', o: { program?: string; args?: string[]; waitMs?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'allow-core-'));
  const core = ServiceCore.create({
    service: 'charter-allow', dataDir, rules: [PULL], env: { CHARTER_CORE_PULL: mode }, held: 'an allowance pull was not made',
    answerMs: 10_000, waitMs: o.waitMs ?? 10_000, log: () => undefined, ...nodeProgram(FAKE_CORE), ...o,
  })!;
  return { core, dataDir, state: () => JSON.parse(readFileSync(join(dataDir, 'core-state.json'), 'utf8')) };
}

test('the program cannot start: nothing is pulled, the allowance is not ended, problem "core" is raised', async () => {
  const r = rig();
  const { id, leaseId } = r.door.home();
  const down = pullCore('on', { program: '/no/such/charter-core', args: [], waitMs: 200 });
  try {
    await cycle({ ...rigDeps(r), core: down.core });
    assert.deepEqual(r.chain.sends(), [], 'nothing pulled');
    assert.ok(!r.chain.calls.some((c) => c.startsWith('canPull')), 'not even checked on chain');
    assert.equal(r.door.pays.length, 0, 'no tick paid');
    assert.equal(r.door.stateOf(id), 'active', 'the allowance is not ended, nor marked spent');
    assert.equal(r.credit(id), '0');
    assert.equal(r.state.entries[id]!.ending, undefined);
    assert.equal(r.state.entries[id]!.nextReadAt, undefined, 'no backoff: the next cycle asks again');
    assert.ok(r.problems.some((p) => p.key === 'core' && /no yes to pull 168000; nothing pulled, nothing ended/.test(p.msg)), JSON.stringify(r.problems));
    const st = down.state() as { blocked: number; what: string; why: string };
    assert.equal(st.blocked, 1);
    assert.equal(st.what, 'an allowance pull was not made');
    // Its lease closes while the program is down: not re-opened, not ended.
    r.door.leases.get(leaseId)!.state = 'closed';
    r.clock.t += 60_000;
    await cycle({ ...rigDeps(r), core: down.core });
    assert.deepEqual(r.chain.sends(), []);
    assert.equal(r.door.pays.length, 0);
    assert.equal(r.door.stateOf(id), 'active');
    r.door.leases.get(leaseId)!.state = 'running';
  } finally {
    down.core.stop();
  }
  // The program answers again: the next cycle pulls and pays.
  const up = pullCore('on');
  try {
    r.clock.t += 60_000;
    await cycle({ ...rigDeps(r), core: up.core });
    assert.deepEqual(r.chain.sends(), ['pull:168000']);
    assert.equal(r.door.tickPays().length, 1);
  } finally {
    up.core.stop();
  }
});

test('kind 7 in charge: another amount is no yes, and a pull of 0 is asked too before the allowance is marked spent', async () => {
  // Another amount for this one question only: its known question it answers rightly.
  const other = nodeProgram(FAKE_CORE.replace("' pull ' + pull + '", "' pull ' + (pull === 168000n ? pull + 1n : pull) + '"));
  const r = rig();
  const { id } = r.door.home();
  const c = pullCore('on', other);
  try {
    await cycle({ ...rigDeps(r), core: c.core });
    assert.deepEqual(r.chain.sends(), []);
    assert.ok(r.problems.some((p) => p.key === 'core'));
    // Nothing left to pull: `pull 0`, the program agrees, and the allowance is spent for the period.
    r.chain.allowance = 0n;
    await cycle({ ...rigDeps(r), core: c.core });
    assert.equal(r.door.stateOf(id), 'spent_for_period');
    assert.ok(c.core.counts.asked >= 2);
  } finally {
    c.core.stop();
  }
});

test('kind 7 in shadow: the biller pulls as its own rule says, and a difference is written to core-differs.json', async () => {
  const other = nodeProgram(FAKE_CORE.replace("' pull ' + pull + '", "' pull ' + (pull + 1n) + '"));
  const r = rig();
  const { id } = r.door.home();
  const c = pullCore('shadow', other);
  try {
    await cycle({ ...rigDeps(r), core: c.core });
    assert.deepEqual(r.chain.sends(), ['pull:168000']);
    assert.equal(r.credit(id), '161000');
    await c.core.settled();
    const differ = JSON.parse(readFileSync(join(c.dataDir, 'core-differs.json'), 'utf8')) as { count: number; why: string };
    assert.equal(differ.count, 1);
    assert.match(differ.why, /^allowance [0-9a-f]{8}: kind 7 \(pull\) says pull 168001 where charter-allow says pull 168000$/);
    assert.ok(!existsSync(join(c.dataDir, 'core-state.json')));
  } finally {
    c.core.stop();
  }
});

/** The rig's deps, for a cycle with charter-core. */
function rigDeps(r: ReturnType<typeof rig>): BillerDeps {
  return {
    door: r.door, chain: r.chain, state: r.state, save: () => void (r.saved.s = JSON.stringify(r.state)), now: () => r.clock.t,
    problem: (key, msg) => void r.problems.push({ key, msg }), stops: r.stops,
  };
}

/**
 * Random runs of the biller: allowances with a running home, the clock moves, ticks come due, the permission's allowance,
 * spend and period move, accounts are short, credit is held. Gives what each cycle came to, without ids.
 * CHARTER_PULL_SEEDS=1-100 runs those.
 */
async function pullRuns(core?: Pick<ServiceCore, 'ruled'>): Promise<string[]> {
  const story: string[] = [];
  const [from, to] = (process.env.CHARTER_PULL_SEEDS ?? '1-10').split('-').map(Number) as [number, number?];
  for (let seed = from; seed <= (to ?? from); seed++) {
    let s = seed * 104_729;
    const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
    const r = rig();
    const ids: string[] = [];
    const log: string[] = [];
    for (let step = 0; step < 20; step++) {
      if (ids.length < 3 && below(3) === 0) ids.push(r.door.home({ tickMicro: ['7000', '20000', '1'][below(3)] }, { paidThrough: r.clock.t + below(60) * 60_000 }).id);
      r.clock.t += below(90) * 60_000;
      if (below(3) === 0) r.door.offer.tickPrice = ['7000', '1', '20000', '5000'][below(4)]!;
      // The permission: what it allows a period, what was spent, and sometimes a period that just reset.
      if (below(4) === 0) r.chain.allowance = [5_208_000n, 168_000n, 6999n, 1n << 100n, 0n][below(5)]!;
      if (below(6) === 0) r.chain.spent = r.chain.allowance > 7000n ? r.chain.allowance - BigInt(below(20_000)) : 0n;
      r.chain.canPullAnswer = below(8) === 0 ? { ok: false, why: 'short', detail: 'x' } : undefined;
      for (const id of ids) {
        const e = r.state.entries[id];
        if (e && below(5) === 0) e.creditMicro = String(below(30_000));
        if (e?.nextTryAt !== undefined && below(2) === 0) delete e.nextTryAt;
      }
      await cycle({ ...rigDeps(r), ...(core ? { core } : {}) });
      const states = ids.map((id) => `${r.door.stateOf(id)}:${r.credit(id) ?? '-'}`).join(',');
      log.push(`${r.chain.sends().join('+')} ${r.door.pays.filter((p) => p.status === 200).length} ${states} [${[...new Set(r.problems.map((p) => p.key))].sort().join(' ')}]`);
      r.problems.length = 0;
    }
    story.push(`seed ${seed}: ${log.join('; ')}`);
  }
  return story;
}

let billerAlone: Promise<string[]> | undefined;
const pullsAlone = (): Promise<string[]> => (billerAlone ??= pullRuns());

test('pull runs: pulls, ticks, short accounts and spent periods all happen', async () => {
  const all = (await pullsAlone()).join(' ');
  for (const k of ['pull:', 'spent_for_period', 'short']) assert.ok(all.includes(k), k);
});

test('pull runs with kind 7 in charge: the same as the biller alone, every pull asked', async () => {
  const c = pullCore('on');
  try {
    assert.deepEqual(await pullRuns(c.core), await pullsAlone());
    assert.ok(c.core.counts.asked > 10, String(c.core.counts.asked));
    assert.deepEqual({ ...c.core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, unanswered: 0, lost: 0 });
  } finally {
    c.core.stop();
  }
});

test('pull runs with kind 7 in shadow: the same as the biller alone, and no difference', async () => {
  const c = pullCore('shadow');
  try {
    assert.deepEqual(await pullRuns(c.core), await pullsAlone());
    await c.core.settled();
    assert.equal(c.core.counts.different, 0);
    assert.ok(!existsSync(join(c.dataDir, 'core-differs.json')));
  } finally {
    c.core.stop();
  }
});

test('pull runs, the real charter-core in charge: the same as the biller alone, every answer the same', { skip: coreRunsHere(), timeout: 600_000 }, async () => {
  const c = pullCore('on', { program: CORE_PROGRAM, args: [] });
  try {
    const without = await pullsAlone();
    assert.deepEqual(await pullRuns(c.core), without);
    assert.deepEqual({ ...c.core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, unanswered: 0, lost: 0 });
    console.log(`${CORE_PROGRAM}, CHARTER_CORE_PULL on: ${without.length} runs of 20 cycles, ${c.core.counts.asked} pulls asked, all as the biller alone`);
  } finally {
    c.core.stop();
  }
});

// ---- charter-core: kind 12 (CHARTER_CORE_REFUND)

/** charter-core for the biller with kind 12 alone, by CHARTER_CORE_REFUND. */
function refundCore(mode: 'shadow' | 'on', o: { program?: string; args?: string[]; waitMs?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'allow-refund-core-'));
  const core = ServiceCore.create({
    service: 'charter-allow', dataDir, rules: [PULL, REFUND], env: { CHARTER_CORE_REFUND: mode }, held: 'an allowance pull was not made',
    answerMs: 10_000, waitMs: o.waitMs ?? 10_000, log: () => undefined, ...nodeProgram(FAKE_CORE), ...o,
  })!;
  return { core, dataDir, read: (f: string) => JSON.parse(readFileSync(join(dataDir, f), 'utf8')) as Record<string, unknown> };
}

test('kind 12 in charge with no yes: revoked, nothing sent or marked sent, the end waits, and it is refunded once the program answers', async () => {
  const other = nodeProgram(FAKE_CORE.replace("' refund ' + credit", "' refund ' + (credit === 21000n ? credit + 1n : credit)"));
  for (const [name, how] of Object.entries({ down: { program: '/no/such/charter-core', args: [], waitMs: 200 }, 'another amount': other })) {
    const r = rig();
    const { id } = r.door.home({ state: 'stopping' });
    r.state.entries[id] = { allowanceId: id, creditMicro: '21000' };
    const bad = refundCore('on', how);
    try {
      for (let i = 0; i < 2; i++) await cycle({ ...rigDeps(r), core: bad.core });
      assert.deepEqual(r.chain.sends(), ['revoke'], `${name}: revoked once, nothing refunded`);
      assert.equal(r.credit(id), '21000', name);
      assert.equal(r.state.entries[id]!.refundInFlight, undefined, `${name}: not marked as sent`);
      assert.deepEqual(r.state.entries[id]!.ending, { state: 'ended', endReason: 'stopped' }, name);
      assert.equal(r.door.stateOf(id), 'stopping', `${name}: the door is not told it ended`);
      assert.ok(r.problems.some((p) => p.key === 'core' && /no yes to refund 21000; not sent/.test(p.msg)), JSON.stringify(r.problems));
      assert.deepEqual([bad.read('core-state.json').blocked, bad.read('core-state.json').what], [2, 'an allowance refund was not sent'], name);
    } finally {
      bad.core.stop();
    }
    const good = refundCore('on');
    try {
      await cycle({ ...rigDeps(r), core: good.core });
      assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:21000`], name);
      assert.equal(r.door.stateOf(id), 'ended', name);
    } finally {
      good.core.stop();
    }
  }
});

test('kind 12 in shadow: refunded as the biller says, and a difference is written; kind 7, off, is not asked', async () => {
  const other = nodeProgram(FAKE_CORE.replace("' refund ' + credit", "' refund ' + (credit + 1n)"));
  const r = rig();
  const { id } = r.door.home({ state: 'stopping' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '21000' };
  const c = refundCore('shadow', other);
  try {
    await cycle({ ...rigDeps(r), core: c.core });
    assert.deepEqual(r.chain.sends(), ['revoke', `refund:${ACCOUNT}:21000`]);
    await c.core.settled();
    assert.equal(c.core.counts.asked, 1);
    assert.match(String(c.read('core-differs.json').why), /kind 12 \(refund\) says refund 21001 where charter-allow says refund 21000$/);
  } finally {
    c.core.stop();
  }
});

/**
 * Random ends of an allowance: it is stopped, revoked or expires with some credit; refunds land, are not sent, or lose their
 * answer, and the operator then says which it was. Checks at every refund that it is the whole credit, that the permission is
 * closed and that no earlier one is unsettled. CHARTER_REFUND_SEEDS=1-1000 runs those.
 */
async function refundRuns(core?: Pick<ServiceCore, 'ruled'>): Promise<string[]> {
  const story: string[] = [];
  const [from, to] = (process.env.CHARTER_REFUND_SEEDS ?? '1-60').split('-').map(Number) as [number, number?];
  for (let seed = from; seed <= (to ?? from); seed++) {
    const below = seeded(seed);
    const r = rig();
    const { id } = r.door.home({ state: ['active', 'approved', 'short'][below(3)] });
    const e = (r.state.entries[id] = { allowanceId: id, creditMicro: String(below(4) ? below(200_000) : 0) } as AllowState['entries'][string]);
    r.chain.spent = 200_000n;
    let landed = 0n;
    let unsettled = false;
    const wrong: string[] = [];
    const log: string[] = [];
    r.chain.refund = async (_to, micro) => {
      r.chain.calls.push(`refund:${micro}`);
      // Kept for after the run: the biller takes whatever a refund throws for a lost answer.
      if (micro <= 0n || String(micro) !== e.creditMicro) wrong.push(`seed ${seed}: ${micro} of a credit of ${e.creditMicro}`);
      if (!r.chain.revoked && !r.chain.expired) wrong.push(`seed ${seed}: the permission is open`);
      if (unsettled) wrong.push(`seed ${seed}: an earlier refund is unsettled`);
      const how = below(4);
      if (how === 0) throw new NotSent('not sent');
      if (how === 1) {
        unsettled = true;
        if (below(2)) landed += micro;
        throw new Error('no answer');
      }
      landed += micro;
      return { tx: '0xrefund' };
    };
    for (let step = 0; step < 12; step++) {
      r.clock.t += 60_000;
      const act = below(6);
      if (act === 0) r.stops.add(id);
      if (act === 1) r.chain.revoked = true;
      if (act === 2) r.chain.expired = true;
      if (act === 3 && unsettled) {
        // resolve-refund sent | unsent, by what the chain shows.
        if (landed > 0n) e.creditMicro = '0';
        delete e.refundInFlight;
        unsettled = false;
      }
      await cycle({ ...rigDeps(r), ...(core ? { core } : {}) });
      log.push(`${act} ${r.chain.sends().join('+')} ${r.door.stateOf(id)} ${r.credit(id)} [${[...new Set(r.problems.map((p) => p.key))].join(' ')}]`);
      r.problems.length = 0;
    }
    assert.deepEqual(wrong, []);
    if (['ended', 'refused'].includes(r.door.stateOf(id))) assert.equal(e.creditMicro, '0', `seed ${seed}: an end holds nothing back`);
    story.push(`seed ${seed}: ${log.join('; ')}`);
  }
  return story;
}

let refundsBy: Promise<string[]> | undefined;
const refundsAlone = (): Promise<string[]> => (refundsBy ??= refundRuns());

test('refund runs: refunds and ends of each sort happen', async () => {
  const all = (await refundsAlone()).join(' ');
  for (const k of ['refund:', 'revoke', 'ended', 'refused', '[refund', '[allowance']) assert.ok(all.includes(k), k);
});

for (const [name, skip, how] of [['the fake', false, {}], ['the real charter-core', coreRunsHere(), { program: CORE_PROGRAM, args: [] }]] as const) {
  test(`refund runs with kind 12 in charge, ${name}: the same as the biller alone, every refund asked`, { skip, timeout: 600_000 }, async () => {
    const c = refundCore('on', how as { program?: string; args?: string[] });
    try {
      const without = await refundsAlone();
      assert.deepEqual(await refundRuns(c.core), without);
      assert.ok(c.core.counts.asked > 20, String(c.core.counts.asked));
      assert.deepEqual({ ...c.core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, unanswered: 0, lost: 0 });
      console.log(`${name}, CHARTER_CORE_REFUND on: ${without.length} runs of 12 cycles, ${c.core.counts.asked} refunds asked, all as the biller alone`);
    } finally {
      c.core.stop();
    }
  });
}

test('a re-open whose rent challenge rose above the approved price after the listing read pays nothing', async () => {
  const r = rig();
  const { id, homeId, leaseId } = r.door.home({}, { state: 'closed' });
  r.state.entries[id] = { allowanceId: id, creditMicro: '14000' };
  // The listing still asks the approved 7000; by the rent the door's challenge is 9000 (the host raised
  // its price and the door's offers cache turned over between the two calls). A client that signs up to
  // its own cap would pay 9000 of the person's credit; the biller must cap the sign at the approved price.
  r.door.onPay = (path, _json, maxMicro) => {
    if (path !== '/v1/rent') return undefined;
    if (maxMicro !== undefined && maxMicro < 9000n) throw new Error('no acceptable payment requirement');
    const newLease = '88'.repeat(16);
    const paidThrough = r.clock.t + HOUR;
    r.door.leases.set(newLease, { state: 'running', paidIntervals: 1, paidThrough });
    r.door.homes.get(homeId)!.leaseId = newLease;
    return { status: 200, body: { leaseId: newLease, state: 'running', paidIntervals: 1, paidThrough }, paid: 9000n };
  };
  await r.run();
  const rents = r.door.pays.filter((p) => p.path === '/v1/rent');
  assert.equal(rents.length, 1);
  assert.equal(rents[0]!.maxMicro, 7000n, 'the rent sign is capped at the price the person approved');
  assert.equal(r.credit(id), '14000', 'nothing of the credit was spent above the approved price');
  assert.equal(r.door.homes.get(homeId)!.leaseId, leaseId, 'no lease was opened at the raised price');
  assert.equal(r.door.a(id).hoursPaid, 0);
});
