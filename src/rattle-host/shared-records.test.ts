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
import { CHANNEL, Leases, PAID_ENV, PRICE, recordFile, testArguments } from './tills.js';

const skip = coreRunsHere();
const TICKS = 5_000;
const CHANNELS = 4;
const KILLS = 30;
const COLLECT_MS = 50;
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
  const leases = new Leases(join(data, 'stand-in'));
  const port = await freePort();
  const env = { ...PAID_ENV, CHARTER_DATA_DIR: data, CHARTER_HOST_PORT: String(port), CHARTER_EGRESS_FACILITATOR_PORT: String(facilitator.port) };
  const accepted = await (await library()).requirements(PRICE);

  // ---- The two programs. Each is started again until it runs, as systemd does it.
  let isOver = false;
  const running: Partial<Record<'host' | 'collector', ChildProcess>> = {};
  let failedStarts = 0;
  const keep = async (name: 'host' | 'collector'): Promise<void> => {
    while (!isOver) {
      const child = name === 'host' ? startProgram(testArguments(leases.folder, [WAIT, HELD, ABANDONED]), env).child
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
  let longest = 0;
  const statuses: Record<string, number> = {};
  const pay = async (n: number): Promise<{ id: string; total: bigint; lease: string }> => {
    const config: Config = { ...CHANNEL, salt: `0x${(n + 1).toString(16).padStart(64, '0')}` };
    const id = idOf(config);
    const lease = n.toString(16).repeat(32);
    const path = `/v1/leases/${lease}/ticks`;
    // A real lease is written to the disk meanwhile, so the channel is reserved for longer than the two writes of its record take.
    leases.set(lease, 200, 5);
    facilitator.chain.set(id.toLowerCase(), { balance: 10n ** 12n, claimed: 0n });
    let total = 0n;
    for (let paid = 0; paid < TICKS / CHANNELS;) {
      const signed = total + PRICE;
      const header = headerOf(await payment(accepted, signed, undefined, config));
      const since = Date.now();
      // Whether an earlier try for this total had no answer, or a 500: only then may it be charged already.
      let isOpen = false;
      for (;;) {
        const body = JSON.stringify({ index: Number(signed / PRICE) });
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
          assert.equal(error, 'invalid_batch_settlement_evm_channel_busy', at);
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

  // ---- The kills. Every other one waits until somebody holds a lock.
  const locks = (): string[] => readdirSync(records).filter((name) => name.endsWith('.lock')).flatMap((name) => {
    try {
      return [`${name} ${statSync(join(records, name)).ino}`];
    } catch {
      return [];
    }
  });
  const kills = { host: 0, collector: 0 };
  const inside = { host: 0, collector: 0 };
  let reserved = 0;
  const kill = async (): Promise<void> => {
    for (let n = 0; n < KILLS && !isOver; n++) {
      const name = below(2) === 0 ? 'host' : 'collector';
      const goal = ((n + 1) * TICKS * 0.95) / (KILLS + 1);
      while (accepts < goal || !running[name]) {
        if (isOver) return;
        await sleep(2);
      }
      await sleep(below(40));
      if (n % 2 === 0) {
        const until = Date.now() + 500;
        while (locks().length === 0 && Date.now() < until) await new Promise((resolve) => setImmediate(resolve));
      }
      const child = running[name];
      if (!child) { n--; continue; }
      const before = locks();
      child.kill('SIGKILL');
      kills[name]++;
      await once(child, 'exit');
      // Nobody holds a lock for this long, so one that is still there is the dead program's.
      const left = locks();
      if (name === 'host') reserved += [...seen.keys()].filter((file) => (JSON.parse(readFileSync(join(records, file), 'utf8')) as Channel).pendingRequest !== undefined).length > 0 ? 1 : 0;
      await sleep(60);
      const still = locks();
      if (left.some((lock) => still.includes(lock)) || before.some((lock) => still.includes(lock))) inside[name]++;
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
    t.diagnostic(`${at}: ${accepts} ticks in ${Date.now() - began} ms, ${unanswered} of them charged with no answer; answers ${JSON.stringify(statuses)}`);
    t.diagnostic(`kills ${JSON.stringify(kills)}, with a lock left ${JSON.stringify(inside)}, host kills with a reservation left ${reserved}; ${failedStarts} starts failed; ${looks} looks; longest wait ${longest} ms`);
  }
  assert.equal(kills.host + kills.collector, KILLS, at);
  assert.equal(accepts, TICKS);
  for (const { id, total, lease } of done) {
    const record = JSON.parse(readFileSync(recordFile(data, id), 'utf8')) as Channel;
    assert.equal(total, BigInt(TICKS / CHANNELS) * PRICE);
    assert.equal(record.chargedCumulativeAmount, total.toString(), `${at}: each tick adds one price`);
    assert.equal(facilitator.chain.get(id.toLowerCase())!.claimed, total, `${at}: all is collected`);
    // What is charged was credited: no tick was paid for nothing.
    const log = new Set(leases.log(lease));
    for (let n = 1; n <= TICKS / CHANNELS; n++) assert.ok(log.has(`credit ${n}`), `${at}: tick ${n} was charged and never credited`);
  }
  assert.ok(inside.host + inside.collector >= 5, `${at}: only ${inside.host + inside.collector} kills left a lock, so this tested little`);
  assert.ok(reserved >= 1, `${at}: no kill of the host left a reservation`);
  assert.ok(longest < STUCK_HERE_MS, `${at}: a channel was stuck for ${longest} ms`);
});
