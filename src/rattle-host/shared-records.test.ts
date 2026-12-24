import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Channel } from '@x402/evm/batch-settlement/server';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { signDoorRequest } from '../door-auth.js';
import { freePort } from '../rattle-base/serve.js';
import { startFacilitator } from './facilitator.js';
import { headerOf, idOf, library, payment, type Config } from './payments.js';
import { DOOR, ORIGIN, startProgram } from './programs.js';
import type { Lease } from '../types.js';
import { CHANNEL, PAID_ENV, PRICE, plantLeases, recordFile, runningJob, testArguments } from './tills.js';
import { Town } from './town.js';

const skip = coreRunsHere();
const TICKS = 5_000;
const CHANNELS = 4;
const KILLS = 30;
const COLLECT_MS = 50;
/** On the first channel each deposit pays this many ticks. The others have enough from the start. */
const TICKS_EACH_DEPOSIT = 10n;
/** How long a deposit takes to settle. */
const SETTLE_MS = 8;
/** The times of the host's locks: it waits for one, trusts its own, and takes one for abandoned. A hundredth or so of the real ones. */
const [WAIT, HELD, ABANDONED] = [100, 500, 700];
/** The most that a channel may be stuck for, by the plan. With these times it has to be far less: a lock's age, the time to a sweep, and a start. */
const STUCK_MS = 70_000;
const STUCK_HERE_MS = 10_000;

test(`the host and the collector share the records: ${TICKS} ticks on ${CHANNELS} channels, collected every ${COLLECT_MS} ms, and ${KILLS} kills`, { skip, timeout: 120_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Math.floor(Math.random() * 1e9));
  const below = seeded(seed);
  const at = `seed ${seed}`;
  const began = Date.now();
  const data = mkdtempSync(join(tmpdir(), 'charter-shared-'));
  t.after(() => rmSync(data, { recursive: true, force: true, maxRetries: 5 }));
  const records = join(data, 'x402-channels', 'server');
  mkdirSync(records, { recursive: true });
  const facilitator = await startFacilitator(t);
  facilitator.settleMs = SETTLE_MS;
  const town = await Town.start(t);
  const leaseOf = (n: number): string => n.toString(16).repeat(32);
  plantLeases(data, town, Array.from({ length: CHANNELS }, (_, n) => runningJob(leaseOf(n))));
  const port = await freePort();
  const env = { ...PAID_ENV, CHARTER_DATA_DIR: data, CHARTER_HOST_PORT: String(port), CHARTER_EGRESS_FACILITATOR_PORT: String(facilitator.port), CHARTER_MAX_LEASES: String(CHANNELS) };
  const accepted = await (await library()).requirements(PRICE);

  // ---- The two programs. Each is started again until it runs, as systemd does it.
  let isOver = false;
  const running: Partial<Record<'host' | 'collector', ChildProcess>> = {};
  let failedStarts = 0;
  const keep = async (name: 'host' | 'collector'): Promise<void> => {
    while (!isOver) {
      const child = name === 'host' ? startProgram(testArguments(town.socket, [WAIT, HELD, ABANDONED]), env).child
        : spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./collecting.ts', import.meta.url)), data, facilitator.url, String(COLLECT_MS), String(ABANDONED)], { stdio: ['ignore', 'pipe', 'inherit'] });
      const closed = once(child, 'close');
      const isUp = await Promise.race([once(child.stdout!, 'data').then(() => true), closed.then(() => false)]);
      child.stdout!.resume();
      if (isUp) running[name] = child;
      else failedStarts++;
      if (isOver) child.kill('SIGKILL');
      await closed;
      delete running[name];
      await sleep(20);
    }
  };
  const kept = [keep('host'), keep('collector')];
  t.after(async () => {
    isOver = true;
    for (const child of Object.values(running)) child.kill('SIGKILL');
    await Promise.all(kept);
  });

  // ---- The door, on each channel one tick after another
  let accepts = 0;
  let unanswered = 0;
  let deposits = 0;
  let longest = 0;
  const statuses: Record<string, number> = {};
  const pay = async (n: number): Promise<{ id: string; total: bigint; lease: string }> => {
    const config: Config = { ...CHANNEL, salt: `0x${(n + 1).toString(16).padStart(64, '0')}` };
    const id = idOf(config);
    const lease = leaseOf(n);
    const path = `/v1/leases/${lease}/ticks`;
    const balance = (): bigint => facilitator.chain.get(id.toLowerCase())?.balance ?? 0n;
    if (n > 0) facilitator.chain.set(id.toLowerCase(), { balance: 10n ** 12n, claimed: 0n });
    let total = 0n;
    for (let paid = 0; paid < TICKS / CHANNELS;) {
      const signed = total + PRICE;
      const voucher = headerOf(await payment(accepted, signed, undefined, config));
      const before = balance();
      // As the door does it: with a deposit until that is on the chain, and then with the voucher alone.
      const deposit = signed > before ? headerOf(await payment(accepted, signed, TICKS_EACH_DEPOSIT * PRICE, config)) : undefined;
      if (deposit) deposits++;
      const since = Date.now();
      // Whether an earlier try for this total had no answer, or a 500: only then may it be charged already.
      let isOpen = false;
      for (;;) {
        const body = JSON.stringify({ index: Number(signed / PRICE) });
        const header = deposit && balance() === before ? deposit : voucher;
        const auth = await signDoorRequest(DOOR, ORIGIN, 'POST', path, body, Date.now());
        const said = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'payment-signature': header }, body })
          .then(async (r) => ({ status: r.status, headers: r.headers, body: await r.text() }), () => undefined);
        statuses[said?.status ?? 'none'] = (statuses[said?.status ?? 'none'] ?? 0) + 1;
        longest = Math.max(longest, Date.now() - since);
        assert.ok(Date.now() - since < STUCK_MS, `${at}: channel ${id} is stuck`);
        const unpack = (name: string): any => JSON.parse(Buffer.from(said!.headers.get(name)!, 'base64').toString());
        if (said?.status === 200) {
          assert.equal(unpack('payment-response').extra.channelState.chargedCumulativeAmount, signed.toString(), `${at}: it charged another total`);
          break;
        }
        if (said?.status === 402) {
          const { error, accepts: [option] } = unpack('payment-required');
          if (error === 'invalid_batch_settlement_evm_cumulative_amount_mismatch') {
            // It is charged, and the answer was lost with the host. No other total may be there.
            assert.equal(option.extra.channelState?.chargedCumulativeAmount, signed.toString(), `${at}: the host has a total that nobody paid`);
            assert.ok(isOpen, `${at}: charged with no try that was left open`);
            unanswered++;
            break;
          }
          assert.equal(error, 'invalid_batch_settlement_evm_channel_busy', `${at}: ${readFileSync(recordFile(data, id), 'utf8')} with ${balance()} on the chain, now ${Date.now()}`);
        } else assert.ok(said === undefined || said.status === 500, `${at}: ${said?.status} ${said?.body}`);
        // A 500 says that nothing was charged. No answer says nothing.
        if (said === undefined) isOpen = true;
        await sleep(5);
      }
      total = signed;
      paid++;
      accepts++;
    }
    return { id, total, lease };
  };

  // ---- Whoever looks at the records meanwhile sees no total go down
  const seen = new Map<string, { charged: bigint; claimed: bigint }>();
  let looks = 0;
  const watch = async (): Promise<void> => {
    while (!isOver) {
      for (const name of readdirSync(records)) {
        if (!/^0x[0-9a-f]{64}\.json$/.test(name)) continue;
        const record = JSON.parse(readFileSync(join(records, name), 'utf8')) as Channel;
        const [charged, claimed] = [BigInt(record.chargedCumulativeAmount), BigInt(record.totalClaimed)];
        const last = seen.get(name) ?? { charged: 0n, claimed: 0n };
        assert.ok(charged >= last.charged && claimed >= last.claimed && claimed <= charged, `${at}: ${name} went from ${last.charged}/${last.claimed} to ${charged}/${claimed}`);
        assert.equal(charged % PRICE, 0n, at);
        seen.set(name, { charged, claimed });
        looks++;
      }
      await sleep(3);
    }
  };

  // ---- The kills. A third are aimed at a program that holds a lock, a third at a deposit that is being settled, and a third fall anywhere.
  // By its time too: a file's number is used again as soon as the file is gone.
  const locks = (): string[] => readdirSync(records).filter((name) => name.endsWith('.lock')).flatMap((name) => {
    try {
      const { ino, mtimeNs } = statSync(join(records, name), { bigint: true });
      return [`${name} ${ino} ${mtimeNs}`];
    } catch {
      return [];
    }
  });
  const kills = { host: 0, collector: 0 };
  const inside = { host: 0, collector: 0 };
  const settling = { host: 0, collector: 0 };
  let reserved = 0;
  // Those that dead programs left.
  const dead = new Set<string>();
  /** Stops a program that runs until it is stopped with a lock of its own: one that stays, where the other's goes in some milliseconds. */
  const stopInside = async (child: ChildProcess): Promise<void> => {
    for (let tries = 0; tries < 400 && child.exitCode === null; tries++) {
      while (!isOver && child.exitCode === null && !locks().some((lock) => !dead.has(lock))) await new Promise((resolve) => setImmediate(resolve));
      child.kill('SIGSTOP');
      const held = locks().filter((lock) => !dead.has(lock));
      await sleep(held.length > 0 ? 20 : 0);
      if (held.length > 0 && locks().some((lock) => held.includes(lock))) return;
      child.kill('SIGCONT');
      await sleep(below(4));
    }
  };
  const kill = async (): Promise<void> => {
    for (let n = 0; n < KILLS && !isOver; n++) {
      // The aimed ones take turns, so that each program dies in both ways several times, whatever the seed.
      const name = (n % 3 === 2 ? below(2) : Math.floor(n / 3) % 2) === 0 ? 'host' : 'collector';
      const goal = ((n + 1) * TICKS * 0.95) / (KILLS + 1);
      while (accepts < goal || !running[name]) {
        if (isOver) return;
        await sleep(2);
      }
      await sleep(below(40));
      const child = running[name];
      if (!child) { n--; continue; }
      if (n % 3 === 0) await stopInside(child);
      if (n % 3 === 1) {
        const until = Date.now() + 1_000;
        while (facilitator.settling === 0 && Date.now() < until) await sleep(1);
      }
      if (facilitator.settling > 0) settling[name]++;
      const exited = once(child, 'exit');
      if (child.exitCode !== null || !child.kill('SIGKILL')) { n--; continue; }
      kills[name]++;
      await exited;
      const left = locks().filter((lock) => !dead.has(lock));
      if (name === 'host' && [...seen.keys()].some((file) => (JSON.parse(readFileSync(join(records, file), 'utf8')) as Channel).pendingRequest !== undefined)) reserved++;
      // Nobody alive holds a lock for this long, so one that is still there is the dead program's.
      await sleep(60);
      const still = locks().filter((lock) => left.includes(lock));
      if (still.length > 0) inside[name]++;
      for (const lock of still) dead.add(lock);
    }
  };

  let done: Awaited<ReturnType<typeof pay>>[] = [];
  try {
    const paying = Promise.all(Array.from({ length: CHANNELS }, (_, n) => pay(n)));
    const watching = watch();
    const killing = kill();
    done = await Promise.race([paying, Promise.all([watching, killing]).then(() => paying)]);
    await killing;
    // All of it is collected in the end, by one that nobody kills.
    const until = Date.now() + 10_000;
    while (done.some(({ id, total }) => facilitator.chain.get(id.toLowerCase())!.claimed < total) && Date.now() < until) await sleep(50);
    isOver = true;
    await watching;
  } finally {
    isOver = true;
    t.diagnostic(`${at}: ${accepts} ticks in ${Date.now() - began} ms, ${unanswered} of them charged with no answer, ${deposits} with a deposit; answers ${JSON.stringify(statuses)}`);
    t.diagnostic(`kills ${JSON.stringify(kills)}, with a lock left ${JSON.stringify(inside)}, while a deposit was settled ${JSON.stringify(settling)}, host kills with a reservation left ${reserved}; ${failedStarts} starts failed; ${looks} looks; longest wait ${longest} ms`);
  }
  assert.equal(kills.host + kills.collector, KILLS, at);
  assert.equal(accepts, TICKS);
  for (const { id, total, lease } of done) {
    const record = JSON.parse(readFileSync(recordFile(data, id), 'utf8')) as Channel;
    assert.equal(total, BigInt(TICKS / CHANNELS) * PRICE);
    assert.equal(record.chargedCumulativeAmount, total.toString(), `${at}: each tick adds one price`);
    assert.equal(facilitator.chain.get(id.toLowerCase())!.claimed, total, `${at}: all is collected`);
    // What is charged was credited, once: no tick was paid for nothing, and none gave its hour twice.
    const now = (JSON.parse(readFileSync(join(data, 'leases.json'), 'utf8')) as Lease[]).find((l) => l.id === lease)!;
    const before = runningJob(lease);
    assert.deepEqual([now.state, now.paidIntervals], ['running', 1 + TICKS / CHANNELS], at);
    assert.equal((now.paidThrough! - now.startedAt!) / 3_600_000, (before.paidThrough! - before.startedAt!) / 3_600_000 + TICKS / CHANNELS, at);
  }
  // Else this tested little.
  assert.ok(inside.host >= 1 && inside.collector >= 1, `${at}: kills that left a lock: ${JSON.stringify(inside)}`);
  assert.ok(settling.host >= 1 && settling.collector >= 1, `${at}: kills while a deposit was settled: ${JSON.stringify(settling)}`);
  assert.ok(reserved >= 1, `${at}: no kill of the host left a reservation`);
  assert.ok(longest < STUCK_HERE_MS, `${at}: a channel was stuck for ${longest} ms`);
});
