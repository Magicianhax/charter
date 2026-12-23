import type { BatchSettlementChannelManager, Channel, ChannelStorage } from '@x402/evm/batch-settlement/server';
import { MAX_INTERVAL_SECONDS } from '../offer.js';

/**
 * The door's side of renters' batch-settlement channels: claim the vouchers it holds, settle the claimed
 * funds to payTo, and give idle channels' unspent deposits back. The facilitator submits every transaction.
 */

/** A channel that paid nothing for this long, with money left in it, is refunded: the renter is done. */
export const REFUND_IDLE_MS = 600_000;
/** A host's refund window: 7 days, so a renter's home outlives a quiet week before the door's deposit is refunded. */
export const REFUND_IDLE_HOST_MS = 604_800_000;
/** Claims, settles and refunds go out this often; a channel still ticking within REFUND_IDLE_MS waits for the next round unless withdrawing. */
export const CLAIM_INTERVAL_SECONDS = 600;
export const REFUND_INTERVAL_SECONDS = 600;
/** A host collects what it is owed at least this often, even on a channel that is never quiet. */
export const COLLECT_AT_LEAST_MS = 86_400_000;

/**
 * The idle window the door uses, given the `intervalSeconds` of every lease it has opened: twice the
 * longest interval, never under REFUND_IDLE_MS. An hourly payer is quiet for about half an hour between
 * ticks; the 10 minute default would refund its deposit mid-lease. Intervals are capped at
 * MAX_INTERVAL_SECONDS (offers past it are refused), and the cap is applied again here so a lease
 * snapshot written before the bound existed cannot stretch the window past two days.
 */
export function idleMsFor(intervalSeconds: Iterable<number>): number {
  let longest = 0;
  for (const s of intervalSeconds) if (s > longest) longest = s;
  return Math.max(REFUND_IDLE_MS, 2 * 1000 * Math.min(longest, MAX_INTERVAL_SECONDS));
}

/** The slice of BatchSettlementChannelManager the command and the timers use. */
export type ClaimManager = Pick<BatchSettlementChannelManager, 'claim' | 'refund' | 'settle' | 'start'>;

const unspent = (c: Channel): bigint => BigInt(c.balance) - BigInt(c.chargedCumulativeAmount);
const unclaimed = (c: Channel): bigint => BigInt(c.chargedCumulativeAmount) - BigInt(c.totalClaimed);
const pending = (c: Channel, now: number): boolean => c.pendingRequest !== undefined && c.pendingRequest.expiresAt > now;
const idle = (c: Channel, now: number, idleMs: number): boolean => now - c.lastRequestTimestamp >= idleMs;

/** Channels to refund now: idle for `idleMs`, no live request, and a balance above what their vouchers cover. */
export function selectRefundable(channels: Channel[], now: number, idleMs = REFUND_IDLE_MS): Channel[] {
  return channels.filter((c) => unspent(c) > 0n && !pending(c, now) && idle(c, now, idleMs));
}

/**
 * Channels to claim now: vouchers past what is claimed on chain, and either idle (the lease is over or
 * paused), withdrawing, or close enough to the withdraw delay that the claim must go out this round. A
 * payer who asked to withdraw gets the balance back after the withdraw delay, so the door claims at
 * once, well inside it; the tick route refuses that channel's vouchers meanwhile. The deadline case
 * covers a withdraw the door never synced (no tick arrived to carry it): for an hourly lease the idle
 * window (twice the interval) outlasts the withdraw delay, so without it the claim would come after
 * the payer could finalize. The margin is two claim rounds, not one: rounds run every
 * CLAIM_INTERVAL_SECONDS, so a channel selected one round before the delay runs out can have its claim
 * submitted seconds before finalize opens; two rounds leaves a full round of slack. Claiming early only
 * moves what the signed voucher already covers.
 */
export function selectClaimable(channels: Channel[], now: number, idleMs = REFUND_IDLE_MS): Channel[] {
  return channels.filter(
    (c) =>
      unclaimed(c) > 0n &&
      (c.withdrawRequestedAt > 0 || idle(c, now, idleMs) || now - c.lastRequestTimestamp >= c.channelConfig.withdrawDelay * 1000 - 2 * CLAIM_INTERVAL_SECONDS * 1000),
  );
}

/**
 * A claim selector for channels that are never quiet: several homes paying at different times keep a
 * host's one channel busy for good, so selectClaimable never picks it. This one picks a channel that owes
 * something, has no live request, and whose `totalClaimed` has not moved for `maxAgeMs`. It remembers what
 * it saw, so make one per process and call it with the full channel list on every round. The channels on
 * the first round are due at once, because how long they have waited is not known (a restart must not put
 * the collection off by another day); one first seen later starts its day then. A claim that failed leaves
 * `totalClaimed` where it was, so the channel is picked again next round. The age is measured from the last
 * change of `totalClaimed`, not from the oldest voucher owed, so the first voucher after a long unused spell
 * may be collected when it is only minutes old, which only brings a collection forward.
 */
export function overdueClaims(maxAgeMs: number): (channels: Channel[], now: number) => Channel[] {
  let seen = new Map<string, { claimed: string; since: number }>();
  let firstRound = true;
  return (channels, now) => {
    // Rebuilt on every round, so channels that are no longer listed are forgotten.
    const next: typeof seen = new Map();
    for (const c of channels) {
      const last = seen.get(c.channelId);
      if (last?.claimed === c.totalClaimed) next.set(c.channelId, last);
      else next.set(c.channelId, { claimed: c.totalClaimed, since: !last && firstRound ? -Infinity : now });
    }
    seen = next;
    firstRound = false;
    return channels.filter((c) => unclaimed(c) > 0n && !pending(c, now) && now - next.get(c.channelId)!.since >= maxAgeMs);
  };
}

/** Milliseconds after a refund round before the settle that moves what the refund claimed to payTo. */
const SETTLE_AFTER_REFUND_MS = 5_000;

/**
 * Every 10 min: claim what selectClaimable picks (and, with `collectAtLeastMs`, what overdueClaims picks)
 * and settle it, and refund idle channels. A refund claims
 * the channel's vouchers in the same transaction but settles nothing, so a settle follows each refund round.
 * Claims wait `idleMs`, but no longer than `collectAtLeastMs` when it is given; refunds wait `refundIdleMs`
 * (default `idleMs`). Errors are logged, never thrown.
 */
export function startClaims(
  m: ClaimManager,
  opts: {
    /** The claim idle window, read on each round (idleMsFor the leases' intervals). */
    idleMs: () => number;
    /** The refund idle window, read on each round: a host's is REFUND_IDLE_HOST_MS. Default: `idleMs`. */
    refundIdleMs?: () => number;
    /** Claim a channel at least this often even if it is never quiet: a host's is COLLECT_AT_LEAST_MS. Default: only by idleness or withdrawal. */
    collectAtLeastMs?: number;
    log: (m: string) => void;
    schedule?: (fn: () => void, ms: number) => unknown;
  },
): void {
  const { idleMs, log, schedule = setTimeout } = opts;
  const refundIdleMs = opts.refundIdleMs ?? idleMs;
  const overdue = opts.collectAtLeastMs === undefined ? undefined : overdueClaims(opts.collectAtLeastMs);
  let settleDue = false;
  m.start({
    claimIntervalSecs: CLAIM_INTERVAL_SECONDS,
    settleIntervalSecs: CLAIM_INTERVAL_SECONDS,
    refundIntervalSecs: REFUND_INTERVAL_SECONDS,
    selectClaimChannels: (channels, ctx) => {
      const claimable = selectClaimable(channels, ctx.now, idleMs());
      // A channel picked both ways is claimed once.
      return overdue ? [...new Set([...claimable, ...overdue(channels, ctx.now)])] : claimable;
    },
    selectRefundChannels: (channels, ctx) => selectRefundable(channels, ctx.now, refundIdleMs()),
    onClaim: (r) => log(`x402 claimed ${r.vouchers} vouchers tx ${r.transaction}`),
    onSettle: (r) => log(`x402 settled tx ${r.transaction}`),
    onRefund: (r) => {
      log(`x402 refunded ${r.channel} tx ${r.transaction}`);
      if (settleDue) return;
      settleDue = true;
      schedule(() => {
        settleDue = false;
        m.settle().then(
          (s) => log(`x402 settled tx ${s.transaction}`),
          (e: unknown) => log(`x402 settle after refund: ${String(e instanceof Error ? e.message : e).slice(0, 200)}`),
        );
      }, SETTLE_AFTER_REFUND_MS);
    },
    onError: (e) => log(`x402 claims: ${String(e instanceof Error ? e.message : e).slice(0, 200)}`),
  });
}

export const X402_USAGE = 'usage: charter-door x402 status | claim | settle | refund';

/** `charter-door x402 status | claim | settle | refund`: the timers' work, now, for a demo or for ops. Safe beside a running door (file locks). */
export async function x402Command(
  args: string[],
  m: ClaimManager,
  storage: ChannelStorage,
  now: () => number,
  out: (m: string) => void,
  idleMs: () => number = () => REFUND_IDLE_MS,
): Promise<number> {
  const [cmd, ...rest] = args;
  if (rest.length > 0 || (cmd !== 'status' && cmd !== 'claim' && cmd !== 'settle' && cmd !== 'refund')) {
    out(X402_USAGE);
    return 2;
  }
  if (cmd === 'settle') {
    out(`settled tx ${(await m.settle()).transaction}`);
    return 0;
  }
  if (cmd === 'status') {
    const all = await storage.list();
    if (all.length === 0) out('no channels');
    for (const c of all) out(`${c.channelId} balance ${c.balance} charged ${c.chargedCumulativeAmount} claimed ${c.totalClaimed} idle ${Math.floor((now() - c.lastRequestTimestamp) / 1000)} s`);
    return 0;
  }
  if (cmd === 'claim') {
    // Claims are printed before the settle is tried: a settle that fails must not hide a claim that went out.
    const claims = await m.claim({ idleSecs: 0 });
    for (const c of claims) out(`claimed ${c.vouchers} vouchers tx ${c.transaction}`);
    if (claims.length === 0) {
      out('nothing to claim');
      return 0;
    }
    try {
      out(`settled tx ${(await m.settle()).transaction}`);
      return 0;
    } catch (e) {
      out(`settle: ${String(e instanceof Error ? e.message : e).slice(0, 200)} (the claim may not be mined yet: run x402 settle in a minute)`);
      return 1;
    }
  }
  const targets = selectRefundable(await storage.list(), now(), idleMs());
  if (targets.length === 0) {
    out('nothing to refund');
    return 0;
  }
  // Refunds are printed before the settle is tried, as claims are: a settle that fails must not hide a
  // refund that went out. A refund claims the vouchers but settles nothing (see startClaims), so the
  // settle follows here too, or the claimed funds wait for a later settle the operator was not told to run.
  const refunds = await m.refund(targets.map((c) => c.channelId));
  for (const r of refunds) out(`refunded ${r.channel} tx ${r.transaction}`);
  if (refunds.length === 0) return 0;
  try {
    out(`settled tx ${(await m.settle()).transaction}`);
    return 0;
  } catch (e) {
    out(`settle: ${String(e instanceof Error ? e.message : e).slice(0, 200)} (the refund may not be mined yet: run x402 settle in a minute)`);
    return 1;
  }
}

export const HOST_X402_USAGE = 'usage: charter-host x402 status | claim';

/** `charter-host x402 status | claim`: the host's channel records, or claim and settle every voucher now. Safe beside a running host. */
export async function hostX402Command(args: string[], m: ClaimManager, storage: ChannelStorage, now: () => number, out: (m: string) => void): Promise<number> {
  if (args.length !== 1 || (args[0] !== 'status' && args[0] !== 'claim')) {
    out(HOST_X402_USAGE);
    return 2;
  }
  return x402Command(args, m, storage, now, out);
}
