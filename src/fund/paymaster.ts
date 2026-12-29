// The grant fund's paymaster: one pass over the grants, run every 60 s. It judges one queued pitch,
// opens the oldest approved grant when a home slot is free and the pot covers it, and pays each granted
// home one hour at a time for 720 hours, within a day cap. Everything it spends goes through
// `door.pay`; every id it puts in a path is checked first; one bad grant never stops the others.
import type { GrantState } from '../door/grants.js';
import type { Answer, DoorClient } from './door-client.js';
import { UNREADABLE, type PitchIn, type Verdict } from './judge.js';
import type { DoorPatch, FundGrant, FundState } from './state.js';
import type { ServiceCore } from '../core/service.js';
import { COMMITMENT, commitmentFields, commitmentHours, commitmentVerdict, DAY_CAP, dayCapFields, dayCapVerdict, type GrantAnswer } from './grant-rule.js';
import { SLEEP_HOURS_PER_PAID_HOUR } from '../sleep.js';

/** A grant is this many hours of a home. */
export const GRANT_HOURS = 720;
/** The most the fund pays for one tick, in micro-USDC (the door client's signing cap is the same). */
export const MAX_TICK_MICRO = 20_000n;
/** After a refused open or tick, the grant is left alone this long. */
export const BACKOFF_MS = 5 * 60_000;
/** An approved grant that waited this long for a slot expires. */
export const WAIT_MS = 45 * 86_400_000;
/** After hour 720 the lease is read this long, only to see whether the grantee renews. */
export const WATCH_MS = 7 * 86_400_000;
/** The longest the fund goes without reading a live lease. */
const READ_EVERY_MS = 3_600_000;
export const HOME_USED_REASON = 'This home has had a grant before.';
/** A pitch whose judge call failed this many times (not counting an unavailable API) is declined as unreadable. */
export const MAX_JUDGE_TRIES = 3;

const ID = /^[0-9a-f]{32}$/;
const IMAGES = ['charter-home', 'charter-hermes'];
const MAX_KEYS = 8;

const isObj = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const errText = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200);
const errOf = (a: Answer): string => (isObj(a.body) && typeof a.body.error === 'string' ? a.body.error.slice(0, 64) : 'no error field');
const short = (id: string): string => id.slice(0, 8);

// ---- the pure checks ----

/** Balance covers (hours left on every live grant + 720 for a new one) x tick x 1.1. A count that is not a number is read as a full month. */
export function commitmentOk(balance: bigint, live: { hoursLeft: number }[], tick: bigint): boolean {
  return commitmentVerdict(balance, commitmentHours(live), tick) === 'ok';
}

/**
 * Spend today plus `cost` stays within `live` x 24 x tick x 1.5. The paymaster checks each grant on its own
 * (`live` = 1, the grant's own spend today), so one grant ending never blocks another. No price: no spend.
 */
export function dayCapOk(spentToday: bigint, live: number, tick: bigint, cost: bigint): boolean {
  // `live` is a JS number: one that is not a safe positive integer is no input, and is asked of nobody.
  if (!Number.isSafeInteger(live) || live <= 0) return false;
  return dayCapVerdict(spentToday, BigInt(live), tick, cost) === 'ok';
}

/**
 * A running lease's next tick is due half an interval before its paid time runs out, never earlier. A sleeping
 * home's is due while under an interval and a half of awake time is left: it can wake between two hourly reads,
 * and must not run out before the next one. The rate is Charter's own, never the host's word for it.
 */
export function tickDue(lease: { state: string; paidThrough?: number; sleep?: unknown }, intervalSeconds: number, now: number): boolean {
  if (lease.state !== 'running') return false;
  if (typeof lease.paidThrough !== 'number' || !Number.isFinite(lease.paidThrough)) return false;
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return false;
  const asleep = isObj(lease.sleep) && lease.sleep.phase !== 'awake';
  const leadMs = intervalSeconds * 1000 * (asleep ? 1.5 * SLEEP_HOURS_PER_PAID_HOUR : 0.5);
  return lease.paidThrough - leadMs <= now;
}

// ---- what the door says ----

/**
 * A tick answer the door may have given after it paid the host: a 5xx (a host send that timed out, a host
 * error), a 402 (settlement fails after the host tick, answered `settlement_failed`), or the host's own
 * 409 lease_done / not_running. The host may count that hour though the fund's payment did not settle.
 */
function mayHaveHostPaid(a: Answer): boolean {
  if (a.status >= 500 || a.status === 402) return true;
  return a.status === 409 && isObj(a.body) && (a.body.error === 'lease_done' || a.body.error === 'not_running');
}

interface Offer {
  offerId: string;
  images: string[];
  intervalSeconds: number;
  tick: bigint;
  free: number;
  /** The door's public record of the host (`/v1/offers`); absent when the door sent none. */
  record?: { leasesFinished: number; lastProbeFailedAt?: number; funding?: string };
}

/** A failed probe this recent keeps a host out of new grants. */
export const GRANT_PROBE_FAIL_MS = 7 * 86_400_000;
/** Finished paid leases a host needs before a new grant opens on it (CHARTER_GRANT_MIN_LEASES overrides). */
export const DEFAULT_GRANT_MIN_LEASES = 5;
export const NO_PROVEN_HOST = 'no host with a record has a free home slot; waiting';
/** Live grant homes one host may hold at once (CHARTER_GRANT_HOMES_PER_HOST overrides). */
export const DEFAULT_GRANT_HOMES_PER_HOST = 2;
export const NO_ROOM_HOST = 'no host with a record has room for another grant home; waiting';

/** The host part of an offerId (`<hostId>:<id>`). */
const hostOfOffer = (offerId: string): string => offerId.split(':')[0]!;

/** A host a new grant may open on: at least `minLeases` finished leases and no failed probe in the last 7 days. */
export function grantEligible(
  o: { record?: { leasesFinished: number; lastProbeFailedAt?: number } },
  now: number,
  minLeases: number,
): boolean {
  const r = o.record;
  if (!r || !isCount(r.leasesFinished) || r.leasesFinished < minLeases) return false;
  if (typeof r.lastProbeFailedAt === 'number' && now - r.lastProbeFailedAt < GRANT_PROBE_FAIL_MS) return false;
  return true;
}

/** A tick price the fund will pay: a decimal string, more than 0, at most MAX_TICK_MICRO. */
function priceOf(x: unknown): bigint | undefined {
  if (typeof x !== 'string' || !/^\d{1,12}$/.test(x)) return undefined;
  const p = BigInt(x);
  return p > 0n && p <= MAX_TICK_MICRO ? p : undefined;
}

function readOffer(o: unknown): Offer | undefined {
  if (!isObj(o) || typeof o.offerId !== 'string' || o.offerId.length < 1 || o.offerId.length > 256) return undefined;
  if (!Array.isArray(o.images) || !Number.isSafeInteger(o.intervalSeconds) || o.intervalSeconds <= 0) return undefined;
  const tick = priceOf(o.tickPrice);
  if (tick === undefined) return undefined;
  const free = isObj(o.home) && Number.isSafeInteger(o.home.free) ? (o.home.free as number) : 0;
  const out: Offer = { offerId: o.offerId, images: o.images.filter((i: unknown) => typeof i === 'string'), intervalSeconds: o.intervalSeconds, tick, free };
  const r = o.record;
  if (isObj(r) && isCount(r.leasesFinished)) {
    out.record = {
      leasesFinished: r.leasesFinished,
      ...(typeof r.lastProbeFailedAt === 'number' && Number.isFinite(r.lastProbeFailedAt) ? { lastProbeFailedAt: r.lastProbeFailedAt } : {}),
      ...(typeof r.funding === 'string' ? { funding: r.funding } : {}),
    };
  }
  return out;
}

/**
 * What a `POST /v1/rent` answer means for the fund. `retry` is true when an earlier open of the same
 * grant got no answer (its `opening` marker was still set):
 * - `opened`: 200, a lease is open and its first hour paid.
 * - `lost`: no answer (network error or the client's timeout); the door may still have opened and settled.
 * - `held`: `home_in_use` after an unanswered open: that open may be the running home. Nothing more is paid.
 * - `in_use`: `home_in_use` on a first try: another home with these keys is running, paid by somebody else.
 * - `refused`: a definite refusal; nothing of this grant's runs on that host.
 * - `refused_still_unknown`: a door-level refusal of a retry (it never reached the host), so the earlier
 *   unanswered open is still unknown.
 */
type RentOutcome = 'opened' | 'lost' | 'held' | 'in_use' | 'refused' | 'refused_still_unknown';

function rentOutcome(a: Answer | Error, retry: boolean): RentOutcome {
  if (a instanceof Error) return 'lost';
  if (a.status === 200) return 'opened';
  const body = isObj(a.body) ? a.body : {};
  if (body.error === 'home_in_use' || body.closedReason === 'home_in_use') return retry ? 'held' : 'in_use';
  // A `closedReason` means the host itself answered the open, after its home_in_use check passed.
  if (!retry || typeof body.closedReason === 'string') return 'refused';
  return 'refused_still_unknown';
}

/** A grant as `GET /v1/fund/grants` lists it, with only what the paymaster reads. */
interface DoorGrant { grantId: string; state: string; image?: unknown; sshKeys?: unknown; decidedAt?: unknown; createdAt?: unknown }

function homeOf(g: DoorGrant): { sshKeys: string[]; image: string } | undefined {
  const keys = g.sshKeys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_KEYS) return undefined;
  if (!keys.every((k) => typeof k === 'string' && k.length > 0 && k.length <= 16_384)) return undefined;
  if (typeof g.image !== 'string' || !IMAGES.includes(g.image)) return undefined;
  return { sshKeys: [...keys], image: g.image };
}

/** When the grant was approved (or made, failing that); Infinity when the door gave neither. */
function approvedAt(g: DoorGrant): number {
  if (typeof g.decidedAt === 'number' && Number.isFinite(g.decidedAt)) return g.decidedAt;
  if (typeof g.createdAt === 'number' && Number.isFinite(g.createdAt)) return g.createdAt;
  return Infinity;
}

// ---- judging ----

/**
 * Judges the oldest queued pitch and posts the verdict. A home (key set) that already has a grant past
 * `queued` (other than declined) is declined with a fixed reason and no model call. An error leaves the
 * pitch queued and is thrown for the cycle to record; with `state`, each failed judge call is counted per
 * grant (an error `transient` calls not the pitch's fault is not), and the MAX_JUDGE_TRIES-th failure declines
 * the pitch with the fixed unreadable reason. A queued pitch Drew stopped is declined the same way with no
 * model call: the way out for a pitch whose every judge call fails without counting.
 */
export function makeJudgeOne(d: {
  door: DoorClient;
  judge: (p: PitchIn, ctx: { grantsLeft: number }) => Promise<Verdict>;
  /** The number the public page shows (main.ts fundLeft). Unknown (undefined or a throw): the pitch waits, not counted against it. */
  grantsLeft: () => Promise<number | undefined>;
  state?: FundState;
  save?: () => void;
  transient?: (e: unknown) => boolean;
}): () => Promise<void> {
  return async () => {
    const q = await d.door.fund('GET', '/v1/fund/queue');
    if (q.status !== 200 || !isObj(q.body)) throw new Error(`GET /v1/fund/queue answered ${q.status}`);
    const p = q.body.grant;
    if (p === null || p === undefined) return;
    if (!isObj(p) || typeof p.grantId !== 'string' || !ID.test(p.grantId)) throw new Error('the queue answered a grant id that is not 32 hex characters; not judged');
    if (typeof p.homeId !== 'string' || p.homeId.length === 0) throw new Error(`queued grant ${short(p.grantId)} has no homeId; not judged`);
    if (typeof p.name !== 'string' || typeof p.pitch !== 'string' || typeof p.image !== 'string') throw new Error(`queued grant ${short(p.grantId)} is missing name, pitch or image; not judged`);

    const all = await d.door.fund('GET', '/v1/fund/grants');
    if (all.status !== 200 || !isObj(all.body) || !Array.isArray(all.body.grants)) throw new Error(`GET /v1/fund/grants answered ${all.status}`);
    const used = all.body.grants.some(
      (g: unknown) => isObj(g) && g.grantId !== p.grantId && g.homeId === p.homeId && g.state !== 'queued' && g.state !== 'declined',
    );

    const id: string = p.grantId;
    const tries = d.state?.judgeAttempts[id] ?? 0;
    const unreadable = { state: 'declined' as const, reason: UNREADABLE };
    let verdict: { state: GrantState; summary?: string; reason: string };
    if (used) {
      verdict = { state: 'declined', reason: HOME_USED_REASON };
    } else if (tries >= MAX_JUDGE_TRIES || d.state?.stopped.includes(id)) {
      verdict = unreadable;
    } else {
      const pitch: PitchIn = { name: p.name, ...(typeof p.link === 'string' ? { link: p.link } : {}), image: p.image, pitch: p.pitch };
      const grantsLeft = await d.grantsLeft();
      if (grantsLeft === undefined) throw new Error(`grant ${id}: the grants left are unknown (no home offer the fund can pay); the pitch stays queued`);
      let v: Verdict;
      try {
        v = await d.judge(pitch, { grantsLeft });
      } catch (e) {
        // The full id, so Drew can `stop` a pitch that keeps failing without being counted.
        if (!d.state || d.transient?.(e)) throw new Error(`grant ${id}: the judge call failed, not counted against the pitch, which stays queued: ${errText(e)}`);
        d.state.judgeAttempts[id] = tries + 1;
        d.save?.();
        if (tries + 1 < MAX_JUDGE_TRIES) throw new Error(`grant ${id}: the judge call failed (try ${tries + 1} of ${MAX_JUDGE_TRIES}): ${errText(e)}`);
        v = { decision: 'decline', summary: '', reason: UNREADABLE };
      }
      verdict = { state: v.decision === 'grant' ? 'approved_waiting' : 'declined', summary: v.summary, reason: v.reason };
    }
    const r = await d.door.fund('POST', `/v1/fund/grants/${id}`, verdict);
    if (r.status !== 200) throw new Error(`posting the verdict for grant ${short(id)} answered ${r.status} ${errOf(r)}`);
    if (d.state && d.state.judgeAttempts[id] !== undefined) {
      delete d.state.judgeAttempts[id];
      d.save?.();
    }
  };
}

// ---- the cycle ----

export interface CycleDeps {
  door: DoorClient;
  /** The fund's own wallet address, for the public report `PUT /v1/fund/public` takes. */
  address: string;
  balance: () => Promise<bigint>;
  now: () => number;
  state: FundState;
  save: () => void;
  problem: (key: string, msg: string) => void;
  judgeOne: () => Promise<void>;
  /** The balance last reported (decimal micro-USDC), for closing intake while the RPC is down. */
  lastBalanceMicro?: () => string | undefined;
  /** Finished leases a host needs before a new grant opens on it. Default 5. */
  minLeases?: number;
  /** Live grant homes one host may hold before new grants skip it. Default 2. */
  grantHomesPerHost?: number;
  /**
   * charter-core, asked kinds 5 and 6 as CHARTER_CORE_GRANT says (src/core/service.ts). Absent while it is off: the fund's
   * own rules decide alone. In shadow they still decide. On, nothing is paid without its yes; with none the hold ends no
   * grant (a lease that closes for want of a held tick is not counted against it), the problem is `core`, and the next
   * cycle tries again.
   */
  core?: Pick<ServiceCore, 'ruled'>;
}

/** One pass. Never throws: every failure is a `problem` and the pass goes on with the next grant. */
export async function cycle(d: CycleDeps): Promise<void> {
  await new Pass(d).run();
}

class Pass {
  private readonly t: number;
  private offersP?: Promise<Offer[] | undefined>;
  private balanceP?: Promise<bigint | undefined>;

  constructor(private readonly d: CycleDeps) {
    this.t = d.now();
  }

  private get s(): FundState {
    return this.d.state;
  }

  private problem(key: string, msg: string): void {
    try {
      this.d.problem(key, msg);
    } catch {
      // a broken reporter must not stop the pass
    }
  }

  private async safe(key: string, f: () => Promise<void>, about = ''): Promise<void> {
    try {
      await f();
    } catch (e) {
      this.problem(key, `${about}${errText(e)}`);
    }
  }

  async run(): Promise<void> {
    for (const g of Object.values(this.s.grants)) if (g.pending) await this.safe('door', () => this.flush(g), `grant ${short(g.grantId)}: `);
    if (this.s.stopAll) await this.safe('intake', () => this.closeIntake());
    else await this.safe('judge', () => this.d.judgeOne());
    const waiting = await this.list('approved_waiting');
    const active = await this.list('active');
    await this.safe('stop', () => this.stops(waiting, active));
    for (const g of this.live()) await this.safe('lease', () => this.tend(g), `grant ${short(g.grantId)}: `);
    for (const a of active ?? []) {
      if (!this.s.grants[a.grantId]) this.problem('grant', `grant ${a.grantId} is active at the door but the fund has no record of it; not paying it`);
    }
    if (waiting) {
      await this.safe('expire', () => this.expire(waiting));
      if (!this.s.stopAll) await this.safe('open', () => this.openOldest(waiting));
    }
    for (const g of Object.values(this.s.grants)) {
      if (g.watchUntil !== undefined && g.watchUntil > this.t && !g.renewedByGrantee) await this.safe('lease', () => this.watch(g), `grant ${short(g.grantId)}: `);
    }
    for (const g of Object.values(this.s.grants)) {
      if (g.openUnknown !== undefined && g.endedAt === undefined) this.heldProblem(g);
    }
  }

  private heldProblem(g: FundGrant): void {
    const when = new Date(g.opening?.at ?? g.openUnknown!).toISOString();
    this.problem(
      'open-unknown',
      `grant ${g.grantId}: an open on offer ${g.opening?.offerId ?? 'unknown'} at ${when} got no answer, and the host now says a home with these keys is running. The fund may have paid for it and pays nothing more for this grant. Drew: look at the grant and stop it.`,
    );
  }

  // -- local records --

  /** Grants with a lease the fund is paying for: opened, not ended, not completed. */
  private live(): FundGrant[] {
    return Object.values(this.s.grants).filter((g) => g.leaseId !== undefined && g.endedAt === undefined && g.watchUntil === undefined);
  }

  private record(id: string): FundGrant {
    const g: FundGrant = { grantId: id, fundTicks: 0, reopened: false };
    this.s.grants[id] = g;
    return g;
  }

  private mayPay(g: FundGrant): boolean {
    return (
      !this.s.stopAll &&
      !this.s.stopped.includes(g.grantId) &&
      g.endedAt === undefined &&
      g.watchUntil === undefined &&
      g.openUnknown === undefined &&
      g.fundTicks < GRANT_HOURS
    );
  }

  /** The fund's own answer to kind 5 or 6, asked of charter-core as CHARTER_CORE_GRANT says: true only when the fund may go on. */
  private ruled(rule: typeof DAY_CAP, who: string, fields: bigint[], ours: GrantAnswer, why: string): Promise<boolean> {
    return this.d.core ? this.d.core.ruled(rule, who, fields, ours, ours === 'ok', why) : Promise.resolve(ours === 'ok');
  }

  /** The fund's rule allowed, charter-core in charge did not: nothing is paid or ended, and the next cycle asks again. */
  private coreHeld(grantId: string, what: string): void {
    this.problem('core', `grant ${short(grantId)}: charter-core gave no yes to ${what}; nothing paid, nothing ended, tried again next cycle (docs/ops.md, "charter-core in charge")`);
  }

  /** No tick of this grant is held for charter-core any more: a later close of its lease is the grant's own (FundGrant.coreHeldAt). */
  private holdOver(g: FundGrant): void {
    delete g.coreHeldAt;
    delete g.coreHeldTick;
  }

  /** Kind 5 for one grant: its own spend today, one live grant, and `tick` as the cost. */
  private dayCap(g: FundGrant, tick: bigint, what: string): Promise<{ ours: GrantAnswer; yes: boolean }> {
    const fields = dayCapFields(this.spent(g), 1n, tick, tick);
    const ours = dayCapVerdict(...(fields as [bigint, bigint, bigint, bigint]));
    return this.ruled(DAY_CAP, `grant ${short(g.grantId)}`, fields, ours, `charter-core gave no yes to the day cap of grant ${short(g.grantId)} for ${what}`).then((yes) => ({ ours, yes }));
  }

  private today(): string {
    return new Date(this.t).toISOString().slice(0, 10);
  }

  /** What the fund paid on `g` today, for its own day cap. */
  private spent(g: FundGrant): bigint {
    const day = this.today();
    if (g.daySpend?.day !== day) g.daySpend = { day, micro: '0' };
    return BigInt(g.daySpend.micro);
  }

  /** Books `price` to the grant's day and to the fund's whole day (the record of the sum). */
  private addSpend(g: FundGrant, price: bigint): void {
    g.daySpend = { day: this.today(), micro: (this.spent(g) + price).toString() };
    const day = this.today();
    if (this.s.spend.day !== day) this.s.spend = { day, micro: '0' };
    this.s.spend.micro = (BigInt(this.s.spend.micro) + price).toString();
  }

  // -- the door's grant log --

  /** Queues `patch` for the door, saves, and sends it. A failed send is sent again next cycle. */
  private async change(g: FundGrant, patch: DoorPatch): Promise<void> {
    g.pending = { ...g.pending, ...patch };
    this.d.save();
    await this.safe('door', () => this.flush(g), `grant ${short(g.grantId)}: `);
  }

  private async flush(g: FundGrant): Promise<void> {
    const patch = g.pending;
    if (!patch) return;
    if (!ID.test(g.grantId)) {
      delete g.pending;
      this.d.save();
      return this.problem('door', 'a fund record has a grant id that is not 32 hex characters; its update is dropped');
    }
    const a = await this.d.door.fund('POST', `/v1/fund/grants/${g.grantId}`, patch);
    if (a.status === 200) {
      delete g.pending;
      this.d.save();
      return;
    }
    if (a.status === 400 || a.status === 404 || a.status === 409) {
      // Sending it again would get the same answer.
      delete g.pending;
      this.d.save();
      return this.problem('door', `the door refused update ${JSON.stringify(patch)} for grant ${g.grantId}: ${a.status} ${errOf(a)}; dropped`);
    }
    this.problem('door', `the door answered ${a.status} to an update for grant ${g.grantId}; sending it again next cycle`);
  }

  private async list(state: GrantState): Promise<DoorGrant[] | undefined> {
    let a: Answer;
    try {
      a = await this.d.door.fund('GET', `/v1/fund/grants?state=${state}`);
    } catch (e) {
      this.problem('grants', `listing ${state} grants: ${errText(e)}`);
      return undefined;
    }
    if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.grants)) {
      this.problem('grants', `listing ${state} grants answered ${a.status}`);
      return undefined;
    }
    const out: DoorGrant[] = [];
    for (const g of a.body.grants as unknown[]) {
      if (!isObj(g) || g.state !== state) continue;
      if (typeof g.grantId !== 'string' || !ID.test(g.grantId)) {
        this.problem('grants', `the door listed a ${state} grant whose id is not 32 hex characters; skipped`);
        continue;
      }
      out.push(g as DoorGrant);
    }
    return out;
  }

  private async closeIntake(): Promise<void> {
    // Closing never waits on the RPC: with no balance read, the last known balance (or 0) goes instead.
    const bal = await this.balance();
    const last = this.d.lastBalanceMicro?.();
    const balanceMicro = bal !== undefined ? bal.toString() : typeof last === 'string' && /^\d+$/.test(last) ? last : '0';
    const a = await this.d.door.fund('PUT', '/v1/fund/public', { address: this.d.address, balanceMicro, grantsLeft: 0, open: false });
    if (a.status !== 200) this.problem('intake', `closing intake answered ${a.status} ${errOf(a)}`);
  }

  private balance(): Promise<bigint | undefined> {
    this.balanceP ??= this.d.balance().then(
      (b) => {
        if (typeof b === 'bigint' && b >= 0n) return b;
        this.problem('balance', 'the balance read is not a whole number of micro-USDC');
        return undefined;
      },
      (e) => {
        this.problem('balance', `the balance read failed: ${errText(e)}`);
        return undefined;
      },
    );
    return this.balanceP;
  }

  /** The offers a new grant may open on: free slot, the image, a proven host, not waiting for funding. */
  private proven(offers: Offer[], image: string): Offer[] {
    const min = this.d.minLeases ?? DEFAULT_GRANT_MIN_LEASES;
    return offers.filter((o) => o.free > 0 && o.images.includes(image) && o.record?.funding !== 'waiting' && grantEligible(o, this.t, min));
  }

  /**
   * `proven` offers on hosts that still have room under the per-host cap. A host's count is the fund's own
   * grants with a live lease or an open in progress there, not counting `self` (a grant's own home never
   * blocks itself). `full` is true when eligible offers exist but every one sits on a full host.
   */
  private withRoom(offers: Offer[], image: string, self: string): { fits: Offer[]; full: boolean } {
    const eligible = this.proven(offers, image);
    const cap = this.d.grantHomesPerHost ?? DEFAULT_GRANT_HOMES_PER_HOST;
    const held = new Map<string, number>();
    for (const g of Object.values(this.s.grants)) {
      if (g.grantId === self || g.endedAt !== undefined || g.watchUntil !== undefined) continue;
      // An open in progress (a re-open keeps the old leaseId until it answers) counts on the host it is going to.
      const offerId = g.opening?.offerId ?? g.offerId;
      if (offerId === undefined) {
        if (g.leaseId !== undefined) this.problem('cap-' + g.grantId, `grant ${short(g.grantId)}: no host on record, not counted toward the per-host cap until it re-opens`);
        continue;
      }
      const h = hostOfOffer(offerId);
      held.set(h, (held.get(h) ?? 0) + 1);
    }
    const fits = eligible.filter((o) => (held.get(hostOfOffer(o.offerId)) ?? 0) < cap);
    return { fits, full: eligible.length > 0 && fits.length === 0 };
  }

  private offers(): Promise<Offer[] | undefined> {
    this.offersP ??= (async () => {
      let a: Answer;
      try {
        a = await this.d.door.get('/v1/offers');
      } catch (e) {
        this.problem('offers', `GET /v1/offers: ${errText(e)}`);
        return undefined;
      }
      const list = Array.isArray(a.body) ? a.body : isObj(a.body) && Array.isArray(a.body.offers) ? a.body.offers : undefined;
      if (a.status !== 200 || !list) {
        this.problem('offers', `GET /v1/offers answered ${a.status}`);
        return undefined;
      }
      return list.map(readOffer).filter((o: Offer | undefined): o is Offer => o !== undefined);
    })();
    return this.offersP;
  }

  // -- stops and expiry --

  private async stops(waiting: DoorGrant[] | undefined, active: DoorGrant[] | undefined): Promise<void> {
    const listed = new Set([...(waiting ?? []), ...(active ?? [])].map((g) => g.grantId));
    const ids = new Set<string>();
    if (this.s.stopAll) {
      for (const id of listed) ids.add(id);
      for (const g of Object.values(this.s.grants)) if (g.endedAt === undefined && g.watchUntil === undefined) ids.add(g.grantId);
    } else {
      for (const id of this.s.stopped) ids.add(id);
    }
    for (const id of ids) {
      if (typeof id !== 'string' || !ID.test(id)) {
        this.problem('stop', 'the stop list holds an id that is not 32 hex characters; ignored');
        continue;
      }
      const rec = this.s.grants[id];
      if (rec && (rec.endedAt !== undefined || rec.watchUntil !== undefined)) continue;
      // A stop for a grant still queued (or unknown) waits until the door shows it approved.
      if (!rec && !listed.has(id)) continue;
      await this.end(rec ?? this.record(id), 'stopped');
    }
  }

  private async end(g: FundGrant, state: 'ended_early' | 'stopped' | 'expired'): Promise<void> {
    g.endedAt = this.t;
    delete g.backoffUntil;
    delete g.nextReadAt;
    await this.change(g, { state });
  }

  private async expire(waiting: DoorGrant[]): Promise<void> {
    for (const w of waiting) {
      const rec = this.s.grants[w.grantId];
      if (rec && (rec.leaseId !== undefined || rec.endedAt !== undefined || rec.watchUntil !== undefined || rec.openUnknown !== undefined)) continue;
      if (this.t - approvedAt(w) > WAIT_MS) await this.end(rec ?? this.record(w.grantId), 'expired');
    }
  }

  // -- money --

  /** Counts one paid hour: the grant's count, the lease's count, the day's spend; completes at 720. */
  private async counted(g: FundGrant, price: bigint, extra: DoorPatch): Promise<void> {
    g.fundTicks += 1;
    g.leaseTicks = (g.leaseTicks ?? 0) + 1;
    g.lastPaidAt = this.t;
    delete g.backoffUntil;
    this.holdOver(g);
    this.addSpend(g, price);
    const patch: DoorPatch = { ...extra, paidHours: g.fundTicks };
    if (g.fundTicks >= GRANT_HOURS) {
      g.watchUntil = this.t + WATCH_MS;
      g.nextReadAt = this.t + READ_EVERY_MS;
      patch.state = 'completed';
    }
    await this.change(g, patch);
  }

  /** The next lease read: when the next tick comes due, and at least once an hour. */
  private readAgainAt(g: FundGrant, paidThrough: unknown, intervalSeconds: number): void {
    g.nextReadAt =
      typeof paidThrough === 'number' && Number.isFinite(paidThrough)
        ? Math.min(paidThrough - (intervalSeconds * 1000) / 2, this.t + READ_EVERY_MS)
        : this.t;
  }

  private backOff(g: FundGrant): void {
    g.backoffUntil = this.t + BACKOFF_MS;
    this.d.save();
  }

  /** `POST /v1/rent` for `g`'s home on `offer`. Answers the door's answer, or the error a request threw. */
  private async rent(g: FundGrant, offer: Offer, home: { sshKeys: string[]; image: string }): Promise<Answer | Error> {
    try {
      // Capped at the checked offer's tick: the door prices the rent from its offers as they stand
      // when the call lands (for a home, the holder's offer), so a price above the checked one signs
      // nothing and answers as the 402 the re-open already waits on.
      return await this.d.door.pay('/v1/rent', { offerId: offer.offerId, home: { sshKeys: home.sshKeys, image: home.image } }, offer.tick);
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  }

  /** A paid open whose answer carries no usable lease id: the hour is counted as spent, the grant ends. */
  private async paidUnusable(g: FundGrant, price: bigint): Promise<void> {
    delete g.opening;
    g.fundTicks += 1;
    g.lastPaidAt = this.t;
    this.addSpend(g, price);
    g.endedAt = this.t;
    this.problem('open', `grant ${g.grantId}: the door took payment for an open but answered no usable lease id; ending the grant`);
    await this.change(g, { state: 'ended_early', paidHours: g.fundTicks });
  }

  private async openOldest(waiting: DoorGrant[]): Promise<void> {
    const ready = waiting
      .filter((w) => {
        const rec = this.s.grants[w.grantId];
        return !rec || (rec.leaseId === undefined && rec.endedAt === undefined && rec.watchUntil === undefined && rec.openUnknown === undefined);
      })
      .filter((w) => !this.s.stopped.includes(w.grantId))
      .filter((w) => (this.s.grants[w.grantId]?.ownHomeUntil ?? 0) <= this.t)
      .sort((a, b) => approvedAt(a) - approvedAt(b));
    const w = ready[0];
    if (!w) return;
    const rec0 = this.s.grants[w.grantId];
    if ((rec0?.backoffUntil ?? 0) > this.t) return;
    const home = homeOf(w);
    if (!home) return this.problem('open', `grant ${w.grantId} has no usable keys or image; not opening it`);
    const offers = await this.offers();
    if (!offers) return;
    // After an unanswered open, only the same offer: its host refuses a second home on these keys.
    // That retry does not need a free slot, since the host checks home_in_use before it counts slots.
    const pinned = rec0?.opening;
    const room = pinned ? undefined : this.withRoom(offers, home.image, w.grantId);
    const offer = pinned
      ? offers.find((o) => o.offerId === pinned.offerId && o.images.includes(home.image))
      : room!.fits[0];
    if (!offer) {
      if (pinned) this.problem('open', `grant ${short(w.grantId)}: an earlier open on offer ${pinned.offerId} got no answer and that offer is not listed now; waiting for it, not opening anywhere else`);
      else this.problem('open', `grant ${short(w.grantId)}: ${room!.full ? NO_ROOM_HOST : NO_PROVEN_HOST}`);
      return;
    }
    const bal = await this.balance();
    if (bal === undefined) return;
    const live = this.live();
    const hours = commitmentHours(live.map((g) => ({ hoursLeft: GRANT_HOURS - g.fundTicks })));
    const committed = commitmentVerdict(bal, hours, offer.tick);
    const covered = await this.ruled(COMMITMENT, `grant ${short(w.grantId)}`, commitmentFields(bal, hours, offer.tick), committed, `charter-core gave no yes to the balance covering grant ${short(w.grantId)}`);
    if (committed !== 'ok') {
      return this.problem('commitment', `the balance (${bal} micro-USDC) cannot cover grant ${short(w.grantId)} on top of ${live.length} live; it waits`);
    }
    if (!covered) return this.coreHeld(w.grantId, 'the balance covering it; not opened');
    if (rec0) {
      const cap = await this.dayCap(rec0, offer.tick, 'its open');
      if (cap.ours !== 'ok') return this.problem('daycap', `the day cap leaves no room to open grant ${short(w.grantId)} today`);
      if (!cap.yes) return this.coreHeld(w.grantId, 'its day cap; not opened');
    }

    const g = rec0 ?? this.record(w.grantId);
    g.home = home;
    // Saved before the request: an answer lost to a timeout or a crash leaves this marker behind.
    g.opening = { offerId: offer.offerId, at: pinned?.at ?? this.t };
    this.d.save();
    const a = await this.rent(g, offer, home);
    switch (rentOutcome(a, pinned !== undefined)) {
      case 'opened': {
        const ok = a as Answer;
        const paid = ok.paid ?? offer.tick;
        delete g.opening;
        offer.free -= 1;
        const leaseId = isObj(ok.body) ? ok.body.leaseId : undefined;
        if (typeof leaseId !== 'string' || !ID.test(leaseId)) return this.paidUnusable(g, paid);
        g.leaseId = leaseId;
        g.offerId = offer.offerId;
        g.leaseTicks = 0;
        this.readAgainAt(g, ok.body.paidThrough, offer.intervalSeconds);
        return this.counted(g, paid, { state: 'active', leaseId });
      }
      case 'lost':
        this.backOff(g);
        return this.problem('open', `grant ${short(g.grantId)}: the open on offer ${offer.offerId} got no answer (${errText(a)}); trying that offer again in 5 minutes`);
      case 'held':
        g.openUnknown = this.t;
        this.d.save();
        return this.heldProblem(g);
      case 'in_use':
        // The grantee pays its own home while it waits. The grant is kept, and opens once that home has closed.
        delete g.opening;
        g.ownHomeUntil = this.t + READ_EVERY_MS;
        return this.d.save();
      case 'refused':
        delete g.opening;
        this.backOff(g);
        return this.problem('open', `grant ${short(g.grantId)}: the open answered ${(a as Answer).status} ${errOf(a as Answer)}; trying again in 5 minutes`);
      case 'refused_still_unknown':
        this.backOff(g);
        return this.problem('open', `grant ${short(g.grantId)}: the retry answered ${(a as Answer).status} ${errOf(a as Answer)}; the earlier open is still unknown, trying offer ${offer.offerId} again in 5 minutes`);
    }
  }

  /** Reads a live grant's lease (when a read is due), then re-opens it, ends it, or pays its next hour. */
  private async tend(g: FundGrant): Promise<void> {
    if (!this.mayPay(g)) return;
    if ((g.backoffUntil ?? 0) > this.t) return;
    if ((g.nextReadAt ?? 0) > this.t) return;
    const leaseId = g.leaseId!;
    if (!ID.test(leaseId)) return this.problem('lease', `grant ${g.grantId} holds a lease id that is not 32 hex characters; not paying it`);

    let r: Answer;
    try {
      r = await this.d.door.get(`/v1/leases/${leaseId}`);
    } catch (e) {
      g.nextReadAt = this.t + BACKOFF_MS;
      return this.problem('lease', `grant ${short(g.grantId)}: reading lease ${short(leaseId)} threw ${errText(e)}; trying again in 5 minutes`);
    }
    const lease = isObj(r.body) ? r.body.lease : undefined;
    if (r.status !== 200 || !isObj(lease) || !isCount(lease.paidIntervals) || typeof lease.state !== 'string') {
      g.nextReadAt = this.t + BACKOFF_MS;
      return this.problem('lease', `grant ${short(g.grantId)}: reading lease ${short(leaseId)} answered ${r.status}`);
    }
    const paid = lease.paidIntervals;

    // A tick sent last time whose answer never came: the host's count says whether it was paid.
    if (g.inflight) {
      const f = g.inflight;
      delete g.inflight;
      if (f.leaseId === leaseId && paid > f.index) await this.counted(g, BigInt(f.price), {});
      else this.d.save();
      if (!this.mayPay(g)) return;
    }

    // A tick answered with an error after the door may have paid the host: if the host counted it, the
    // hour is the door's, not the grantee's. It raises leaseTicks only; the fund did not pay it.
    if (g.hostPaid) {
      const h = g.hostPaid;
      delete g.hostPaid;
      if (h.leaseId === leaseId && paid > h.index) g.leaseTicks = (g.leaseTicks ?? g.fundTicks) + 1;
      this.d.save();
    }

    if (paid > (g.leaseTicks ?? g.fundTicks) && !g.renewedByGrantee) {
      g.renewedByGrantee = true;
      await this.change(g, { renewedByGrantee: true });
    }

    // The host has counted the held tick, and the fund did not pay it: the grantee did.
    if (g.coreHeldTick !== undefined && paid > g.coreHeldTick) {
      this.holdOver(g);
      this.d.save();
    }

    if (lease.state === 'closed' || lease.state === 'done') {
      // A re-open whose answer was lost is tried again on its offer; otherwise the second close ends it.
      // A close after a tick held for charter-core is the fund's own doing: never the grant's second close.
      if (g.reopened && g.opening === undefined && g.coreHeldAt === undefined) return this.end(g, 'ended_early');
      return this.reopen(g, r.body.offer);
    }
    if (r.body.stopped === true) {
      g.nextReadAt = this.t + BACKOFF_MS;
      return this.problem('tick', `grant ${short(g.grantId)}: the door stopped lease ${short(leaseId)}; no tick until it closes and re-opens`);
    }
    const offer = readOffer(r.body.offer);
    if (!offer) {
      g.nextReadAt = this.t + BACKOFF_MS;
      return this.problem('price', `grant ${short(g.grantId)}: lease ${short(leaseId)} has no usable tick price; nothing paid`);
    }
    if (!tickDue(lease as { state: string; paidThrough?: number }, offer.intervalSeconds, this.t)) {
      this.readAgainAt(g, lease.paidThrough, offer.intervalSeconds);
      this.d.save();
      return;
    }
    const cap = await this.dayCap(g, offer.tick, `tick ${paid}`);
    // The lease is open and its tick is decided without a hold (a yes, the setting off again, or the fund's own refusal).
    if (g.coreHeldAt !== undefined && (cap.yes || cap.ours !== 'ok')) {
      this.holdOver(g);
      this.d.save();
    }
    if (cap.ours !== 'ok') {
      g.nextReadAt = this.t + BACKOFF_MS;
      return this.problem('daycap', `grant ${short(g.grantId)}: its day cap is reached; tick ${paid} not paid`);
    }
    if (!cap.yes) {
      // Saved: if the lease closes for want of this tick, that close is not counted against the grant (FundGrant.coreHeldAt).
      g.coreHeldAt = this.t;
      g.coreHeldTick = paid;
      this.d.save();
      return this.coreHeld(g.grantId, `its day cap; tick ${paid} not paid`);
    }
    await this.payTick(g, leaseId, paid, offer);
  }

  private async payTick(g: FundGrant, leaseId: string, index: number, offer: Offer): Promise<void> {
    if (!this.mayPay(g)) return;
    // Saved before the request: if the answer is lost, the next read of the host's count settles it.
    g.inflight = { leaseId, index, price: offer.tick.toString() };
    this.d.save();
    let a: Answer;
    try {
      a = await this.d.door.pay(`/v1/leases/${leaseId}/ticks`, { index }, offer.tick);
    } catch (e) {
      this.backOff(g);
      return this.problem('tick', `grant ${short(g.grantId)} tick ${index}: no answer (${errText(e)}); the host's count decides at the next read, in 5 minutes`);
    }
    delete g.inflight;
    if (a.status === 200) {
      this.readAgainAt(g, isObj(a.body) ? a.body.paidThrough : undefined, offer.intervalSeconds);
      return this.counted(g, offer.tick, {});
    }
    // duplicate: the host already counted this index. out_of_order: the grantee paid it between this read
    // and this tick. Either way nothing was paid and the next read has the host's new count.
    if (a.status === 409 && isObj(a.body) && (a.body.error === 'duplicate' || a.body.error === 'out_of_order')) {
      this.d.save();
      return;
    }
    if (mayHaveHostPaid(a)) g.hostPaid = { leaseId, index };
    this.backOff(g);
    this.problem('tick', `grant ${short(g.grantId)} tick ${index} answered ${a.status} ${errOf(a)}; trying again in 5 minutes`);
  }

  /**
   * The one re-open a grant gets after its lease closes, with the same keys. A definite refusal ends the
   * grant; a lost answer is tried again on the same offer only, as an open is.
   */
  private async reopen(g: FundGrant, leaseOffer: unknown): Promise<void> {
    if (!this.mayPay(g)) return;
    const home = g.home;
    if (!home) {
      this.problem('open', `grant ${g.grantId}: its lease closed and the fund has no keys on record to re-open it; ending the grant`);
      return this.end(g, 'ended_early');
    }
    const offers = await this.offers();
    if (!offers) {
      // The offers could not be read at all (throw or non-200): back off like every other failing
      // branch here, or the closed lease is re-read every cycle while the offers are down.
      g.nextReadAt = this.t + BACKOFF_MS;
      return this.problem('open', `grant ${short(g.grantId)}: its lease closed and the offers could not be read; trying again in 5 minutes`);
    }
    const pinned = g.opening;
    let offer: Offer | undefined;
    let full = false;
    let holderWaits = false;
    const same = isObj(leaseOffer) ? leaseOffer.offerId : undefined;
    const holder = g.offerId ? hostOfOffer(g.offerId) : typeof same === 'string' ? hostOfOffer(same) : undefined;
    // The door pins a home to the host holding its disk, whatever offer is named. While that host is
    // still listed but none of its offers fits a grant (no free home slot, no record, the image gone),
    // naming another host still opens there: refused by that host, which would end the grant, or
    // opened past the fund's own eligibility. Wait instead, as for "no offer now": when the holder
    // fits again the re-open goes there, and when it leaves the offers the door answers
    // home_host_gone (hidden) or lets a named offer open fresh (dropped). A pinned retry naming
    // another host waits the same way, its pin kept, so home_in_use detection is only delayed; a
    // retry pinned to the holder itself still runs, as before.
    const holderWait = (fits: Offer[]): boolean =>
      holder !== undefined &&
      offers.some((o) => hostOfOffer(o.offerId) === holder) &&
      !fits.some((o) => hostOfOffer(o.offerId) === holder);
    if (pinned) {
      offer = offers.find((o) => o.offerId === pinned.offerId && o.images.includes(home.image));
      if (holder !== undefined && hostOfOffer(pinned.offerId) !== holder) {
        holderWaits = holderWait(this.withRoom(offers, home.image, g.grantId).fits);
      }
    } else {
      const room = this.withRoom(offers, home.image, g.grantId);
      full = room.full;
      const fits = room.fits;
      // The holder's own fitting offer before any other host's: the door opens there either way, so the
      // price the fund checks and counts is the holder's, not another host's.
      offer = fits.find((o) => o.offerId === same) ?? fits.find((o) => holder !== undefined && hostOfOffer(o.offerId) === holder) ?? fits[0];
      holderWaits = holderWait(fits);
    }
    if (!offer || holderWaits) {
      g.nextReadAt = this.t + BACKOFF_MS;
      return this.problem(
        'open',
        holderWaits
          ? `grant ${short(g.grantId)}: its lease closed and the host that holds the home is listed but does not fit a grant now; waiting for it, not opening anywhere else`
          : pinned
            ? `grant ${short(g.grantId)}: an earlier re-open on offer ${pinned.offerId} got no answer and that offer is not listed now; waiting for it, not opening anywhere else`
            : `grant ${short(g.grantId)}: its lease closed and ${full ? NO_ROOM_HOST : NO_PROVEN_HOST}`,
      );
    }
    const cap = await this.dayCap(g, offer.tick, 'its re-open');
    if (cap.ours !== 'ok') {
      g.nextReadAt = this.t + BACKOFF_MS;
      return this.problem('daycap', `grant ${short(g.grantId)}: its day cap leaves no room to re-open today`);
    }
    if (!cap.yes) return this.coreHeld(g.grantId, 'its day cap; not re-opened');
    // Saved before the request: a crash or a lost answer can never lead to a re-open somewhere else.
    const wasReopened = g.reopened;
    // After a tick held for charter-core the close was the fund's doing: this re-open is not the grant's one.
    g.reopened = g.coreHeldAt === undefined ? true : wasReopened;
    g.opening = { offerId: offer.offerId, at: pinned?.at ?? this.t };
    this.d.save();
    const a = await this.rent(g, offer, home);
    switch (rentOutcome(a, pinned !== undefined)) {
      case 'opened': {
        const ok = a as Answer;
        const paid = ok.paid ?? offer.tick;
        delete g.opening;
        offer.free -= 1;
        const leaseId = isObj(ok.body) ? ok.body.leaseId : undefined;
        if (typeof leaseId !== 'string' || !ID.test(leaseId)) return this.paidUnusable(g, paid);
        g.leaseId = leaseId;
        g.offerId = offer.offerId;
        g.leaseTicks = 0;
        this.readAgainAt(g, ok.body.paidThrough, offer.intervalSeconds);
        return this.counted(g, paid, { leaseId });
      }
      case 'lost':
        this.backOff(g);
        return this.problem('open', `grant ${short(g.grantId)}: the re-open on offer ${offer.offerId} got no answer (${errText(a)}); trying that offer again in 5 minutes`);
      case 'held':
        g.openUnknown = this.t;
        this.d.save();
        return this.heldProblem(g);
      case 'refused_still_unknown':
        this.backOff(g);
        return this.problem('open', `grant ${short(g.grantId)}: the re-open retry answered ${(a as Answer).status} ${errOf(a as Answer)}; the earlier re-open is still unknown, trying offer ${offer.offerId} again in 5 minutes`);
      case 'in_use':
      case 'refused': {
        delete g.opening;
        const r = a as Answer;
        if (r.status === 409 && errOf(r) === 'home_host_gone') {
          // The host that holds the disk is not answering now, and nothing was paid: wait, as for "no offer now".
          g.reopened = wasReopened;
          g.nextReadAt = this.t + BACKOFF_MS;
          this.d.save();
          return this.problem('open', `grant ${short(g.grantId)}: the host that holds the home is gone for now (home_host_gone); waiting to re-open`);
        }
        if (r.status === 402 && errOf(r) !== 'settlement_failed') {
          // The door's challenge asked more than the fund will sign — the host holding the home raised
          // its price past the fund's tick cap, so its offer is filtered out of the fund's offers and
          // another host was named, but the door pins the home to its holder and prices the rent
          // there. Nothing opened and nothing was paid (a settlement that failed after the open
          // answers settlement_failed and still ends the grant): wait, as for home_host_gone, for the
          // price to come back under the cap or the holder to leave the offers.
          g.reopened = wasReopened;
          g.nextReadAt = this.t + BACKOFF_MS;
          this.d.save();
          return this.problem('open', `grant ${short(g.grantId)}: the re-open answered 402 ${errOf(r)}; waiting to re-open`);
        }
        this.problem('open', `grant ${short(g.grantId)}: the re-open answered ${r.status} ${errOf(r)}; ending the grant`);
        return this.end(g, 'ended_early');
      }
    }
  }

  /** After completion: read the lease about once an hour, only to see whether the grantee renewed. */
  private async watch(g: FundGrant): Promise<void> {
    if ((g.nextReadAt ?? 0) > this.t || !g.leaseId || !ID.test(g.leaseId)) return;
    g.nextReadAt = this.t + READ_EVERY_MS;
    const r = await this.d.door.get(`/v1/leases/${g.leaseId}`);
    const lease = isObj(r.body) ? r.body.lease : undefined;
    if (r.status !== 200 || !isObj(lease) || !isCount(lease.paidIntervals)) {
      this.d.save();
      return this.problem('lease', `grant ${short(g.grantId)}: reading lease ${short(g.leaseId)} after completion answered ${r.status}`);
    }
    if (lease.paidIntervals > (g.leaseTicks ?? g.fundTicks)) {
      g.renewedByGrantee = true;
      return this.change(g, { renewedByGrantee: true });
    }
    this.d.save();
  }
}
