import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OfferLite } from '../social/facts.js';
import type { Telegram } from '../social/telegram.js';
import { balanceTick } from './balance.js';
import type { ResidentConfig } from './config.js';
import { ResidentStore } from './store.js';

const DAY1 = Date.UTC(2026, 11, 12, 10);
const WALLET = '0xf13a3ad8876c742eeb6b02529355fd46e6adec8b';
const home = (tickPrice: string, intervalSeconds = 3600): OfferLite => ({ offerId: 'o', tickPrice, intervalSeconds, images: [], home: { diskGiB: 10, slots: 6, free: 3, root: true } });

function setup(opts: { wallet?: string; offers?: OfferLite[] | Error; balance?: bigint | Error; tgDown?: boolean } = {}) {
  let now = DAY1;
  const sent: string[] = [];
  const reads: string[] = [];
  let tgDown = opts.tgDown ?? false;
  const tg: Telegram = {
    send: async (t) => {
      if (tgDown) throw new Error('telegram down');
      sent.push(t);
    },
    updates: async () => [],
  };
  const store = new ResidentStore(join(mkdtempSync(join(tmpdir(), 'resident-balance-')), 'resident.json'), () => now);
  const cfg = { walletAddress: 'wallet' in opts ? opts.wallet : WALLET } as ResidentConfig;
  const balance = opts.balance ?? 500_000n;
  const deps = {
    cfg,
    store,
    tg,
    offers: async () => {
      if (opts.offers instanceof Error) throw opts.offers;
      return opts.offers ?? [home('12000')];
    },
    readUsdc: async (a: string) => {
      reads.push(a);
      if (balance instanceof Error) throw balance;
      return balance;
    },
    now: () => now,
  };
  return { deps, sent, reads, store, advance: (ms: number) => void (now += ms), setTgDown: (v: boolean) => void (tgDown = v) };
}

test('balanceTick tells Drew once a day when under 72 hours of rent', async () => {
  const t = setup();
  await balanceTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0]!, /41 hours/);
  assert.deepEqual(t.reads, [WALLET]);
  assert.equal(t.store.get().lowBalanceDay, '2026-12-12');
  t.advance(3_600_000);
  await balanceTick(t.deps);
  assert.equal(t.sent.length, 1, 'same UTC day: silent');
  t.advance(24 * 3_600_000);
  await balanceTick(t.deps);
  assert.equal(t.sent.length, 2, 'next UTC day: told again');
});

test('balanceTick prices the cheapest home offer and ignores jobs', async () => {
  const job: OfferLite = { offerId: 'j', tickPrice: '1', intervalSeconds: 3600, images: [] };
  const t = setup({ offers: [job, home('20000'), home('10000')], balance: 719_999n });
  await balanceTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0]!, /71 hours/);
});

test('balanceTick is silent with enough balance, with no wallet address, and when readUsdc throws', async () => {
  const enough = setup({ balance: 864_000n });
  await balanceTick(enough.deps);
  assert.equal(enough.sent.length, 0);

  const none = setup({ wallet: undefined });
  await balanceTick(none.deps);
  assert.equal(none.reads.length, 0);
  assert.equal(none.sent.length, 0);

  const broken = setup({ balance: new Error('rpc down with secret-xyz') });
  await balanceTick(broken.deps);
  assert.equal(broken.sent.length, 0);
  assert.equal(broken.store.get().lowBalanceDay, undefined);
});

test('balanceTick does nothing when no home offer is listed', async () => {
  const t = setup({ offers: [] });
  await balanceTick(t.deps);
  assert.equal(t.reads.length, 0);
  assert.equal(t.sent.length, 0);
});

test('balanceTick message has no em dash', async () => {
  const t = setup();
  await balanceTick(t.deps);
  assert.ok(!t.sent[0]!.includes(String.fromCharCode(0x2014)));
});

test('balanceTick is silent when offers() throws', async () => {
  const t = setup({ offers: new Error('door down') });
  await balanceTick(t.deps);
  assert.equal(t.reads.length, 0);
  assert.equal(t.sent.length, 0);
  assert.equal(t.store.get().lowBalanceDay, undefined);
});

test('balanceTick does not mark the day told when the Telegram send fails; the next hour retries', async () => {
  const t = setup({ tgDown: true });
  await balanceTick(t.deps);
  assert.equal(t.sent.length, 0);
  assert.equal(t.store.get().lowBalanceDay, undefined, 'a failed send must not burn the day');
  t.setTgDown(false);
  t.advance(3_600_000);
  await balanceTick(t.deps);
  assert.equal(t.sent.length, 1, 'retried on the next hourly tick');
  assert.equal(t.store.get().lowBalanceDay, '2026-12-12');
});

test('balanceTick prices a sub-hourly tick per hour, not per tick', async () => {
  // 6000 micro per 1800 s is 12000 per hour: 500000 micro is about 41 hours,
  // under the 72-hour line, so the warning fires and reports 41, not 83.
  const t = setup({ offers: [home('6000', 1800)], balance: 500_000n });
  await balanceTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0]!, /41 hours/);
});

test('balanceTick picks the cheapest home per hour, not per tick', async () => {
  // 6000 per half hour (12000/hour) loses to 10000 per hour, although its
  // tick price is smaller: 719999 micro is 71 hours at the hourly offer.
  const t = setup({ offers: [home('6000', 1800), home('10000')], balance: 719_999n });
  await balanceTick(t.deps);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0]!, /71 hours/);
});

test('balanceTick ignores a home offer with no positive interval', async () => {
  const t = setup({ offers: [home('1', 0), home('1', -60)] });
  await balanceTick(t.deps);
  assert.equal(t.reads.length, 0);
  assert.equal(t.sent.length, 0);
});
