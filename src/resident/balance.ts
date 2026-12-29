import type { OfferLite } from '../social/facts.js';
import type { Telegram } from '../social/telegram.js';
import type { ResidentConfig } from './config.js';
import type { ResidentStore } from './store.js';

/** Hourly. */
export const BALANCE_TICK_MS = 3_600_000;
/** Tell Drew when the wallet holds less than this many hours of rent. */
export const LOW_BALANCE_HOURS = 72n;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface BalanceDeps {
  cfg: ResidentConfig;
  store: ResidentStore;
  tg: Telegram;
  offers: () => Promise<OfferLite[]>;
  /** USDC in micro units held by the address. */
  readUsdc: (address: string) => Promise<bigint>;
  now: () => number;
}

/**
 * No wallet address, no home offer, an offers or balance read that throws, or a Telegram send that fails: nothing is marked (the loop's next hour tries again).
 */
export async function balanceTick(deps: BalanceDeps): Promise<void> {
  const address = deps.cfg.walletAddress;
  if (!address) return;
  const today = utcDay(deps.now());
  if (deps.store.get().lowBalanceDay === today) return;

  let offers: OfferLite[];
  try {
    offers = await deps.offers();
  } catch {
    return;
  }
  // A tick price buys one interval, not one hour: rank homes by price per hour
  // (cross-multiplied, so the comparison stays exact in BigInt).
  const homes = offers
    .filter((o) => o.home && /^\d+$/.test(o.tickPrice) && BigInt(o.tickPrice) > 0n && Number.isSafeInteger(o.intervalSeconds) && o.intervalSeconds > 0)
    .map((o) => ({ price: BigInt(o.tickPrice), interval: BigInt(o.intervalSeconds) }));
  if (!homes.length) return;
  const cheapest = homes.reduce((a, b) => (a.price * b.interval <= b.price * a.interval ? a : b));

  let balance: bigint;
  try {
    balance = await deps.readUsdc(address);
  } catch {
    return;
  }
  // Low when the balance covers under LOW_BALANCE_HOURS at the hourly price:
  // balance / (price per interval) intervals, scaled to hours, cross-multiplied.
  if (balance * cheapest.interval >= cheapest.price * LOW_BALANCE_HOURS * 3600n) return;
  const hoursLeft = (balance * cheapest.interval) / (cheapest.price * 3600n);

  try {
    await deps.tg.send(`charterresident wallet is low: about ${hoursLeft} hours of rent left at the cheapest home price. Fund ${address} with USDC on Base.`);
  } catch {
    return; // Not marked told: the next hourly tick retries, so a Telegram outage cannot burn the day.
  }
  deps.store.update((s) => void (s.lowBalanceDay = today));
}
