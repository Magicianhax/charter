import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { homeJob } from '../jobs.js';
import type { Lease } from '../types.js';
import { KEYS } from './leases.js';
import { ID, recordFile } from './tills.js';
import { KINDS, World, type Kind } from './world.js';

/**
 * A host is killed at each request that it makes to Docker or the facilitator during an open, a tick, a sleep, a wake and a close: once before
 * the request is done, and once after it, with the answer lost. Then a host starts on what is left: the same kind, or the other.
 * The kills of killed-anytime.test.ts fall at any time, so also between two writes.
 */

const HOUR = 3_600_000;
export const ENV = { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '4', CHARTER_MAX_HOMES: '3', CHARTER_HOME_SLEEP_MAX: '2' };
const box = (id: string): string => `charter-${id}`;

export const OPS = ['open', 'first tick', 'first tick of a job', 'tick', 'tick with a deposit', 'sleep', 'wake', 'close'] as const;
export type Op = (typeof OPS)[number];
/** How long a job runs: a host starts on what a dead one left before it is over. */
const JOB_MS = 8_000;
/** Home A was paid for before all of this. B is the one that is opened, ticked first, or closed, and is a job for the first tick of one. */
interface Scene { w: World; a: string; b?: string; index: number; remaining: number }

async function paidHome(w: World, key: number): Promise<string> {
  const { json } = await w.open(homeJob(KEYS[key]!));
  assert.equal(json.state, 'awaiting_first_tick', JSON.stringify(json) + w.errors);
  assert.equal((await w.tick(json.leaseId, 0)).status, 200);
  return json.leaseId as string;
}

export async function prepare(w: World, kind: Kind, op: Op): Promise<Scene> {
  w.town.work = () => ({ ms: JOB_MS, code: 0, result: Buffer.from('{}') });
  await w.start(kind);
  const a = await paidHome(w, 0);
  const scene: Scene = { w, a, index: 1, remaining: 0 };
  if (op === 'first tick') scene.b = (await w.open(homeJob(KEYS[1]!))).json.leaseId as string;
  if (op === 'first tick of a job') scene.b = (await w.open({ image: 'charter-job-python', args: { SCRIPT: 'a' } })).json.leaseId as string;
  // One deposit pays nine ticks.
  if (op === 'tick with a deposit') for (; scene.index < 9; scene.index++) assert.equal((await w.tick(a, scene.index)).status, 200);
  if (op === 'wake') {
    assert.equal((await w.ask('POST', `/v1/leases/${a}/sleep`, {})).status, 200);
    await w.until('A sleeps', () => w.lease(a).sleep?.phase === 'asleep');
  }
  if (op === 'close') {
    scene.b = await paidHome(w, 1);
    await w.kill();
    const file = join(w.dataDir, 'leases.json');
    writeFileSync(file, JSON.stringify(w.leases().map((l): Lease => (l.id === scene.b ? { ...l, paidThrough: Date.now() + 100 } : l))));
  }
  const l = w.lease(a);
  scene.remaining = (l.paidThrough! - Date.now()) / (l.sleep ? 12 : 1);
  return scene;
}

/** Asks for it, and waits until all that comes of it is done, or the host is dead. */
export async function doIt({ w, a, b, index }: Scene, kind: Kind, op: Op, isOver: () => boolean): Promise<void> {
  const settled = async (what: string, f: () => boolean): Promise<void> => { await w.until(what, () => isOver() || f()); };
  if (op === 'open') await w.open(homeJob(KEYS[1]!));
  if (op === 'first tick' || op === 'first tick of a job') await w.tick(b!, 0);
  if (op === 'tick' || op === 'tick with a deposit') await w.tick(a, index);
  if (op === 'sleep') {
    await w.ask('POST', `/v1/leases/${a}/sleep`, {});
    await settled('A sleeps', () => w.lease(a).sleep?.phase === 'asleep');
  }
  if (op === 'wake') {
    await w.ask('POST', `/v1/leases/${a}/wake`, {});
    await settled('A is awake', () => w.lease(a).sleep === undefined);
  }
  if (op === 'close') {
    await w.launch(kind);
    await settled('B is closed', () => w.lease(b!).state === 'closed' && !w.town.boxes.has(box(b!)));
  }
}

/**
 * A start of a host on what a dead one left. If that one held the lock of a channel, the lock goes first, as the collector removes it after a minute:
 * until then this host does not start, and the TypeScript host waits for it without end (shared-records.test.ts has the two programs do it by themselves).
 */
export async function startAfter(w: World, then: Kind): Promise<void> {
  await w.kill();
  const records = join(recordFile(w.dataDir, ID), '..');
  if (existsSync(records)) for (const name of readdirSync(records)) if (name.endsWith('.lock')) rmSync(join(records, name));
  await w.start(then);
}

/** What has to hold once a host runs again, and the door goes on where it was. */
export async function check({ w, a, b, index, remaining }: Scene, op: Op, then: Kind, at: string): Promise<void> {
  const why = (): string => `${at}: ${JSON.stringify(w.leases())}\n${w.errors}`;
  // Its next tries for what it asked and got no answer to.
  const file = recordFile(w.dataDir, ID);
  const record = JSON.parse(readFileSync(file, 'utf8')) as { pendingRequest?: { expiresAt: number } };
  if (record.pendingRequest) {
    assert.equal(then, 'theirs', `${at}: a reservation is left after a start`);
    // It ends by itself after some minutes, and by then this host asks for the balance again too.
    writeFileSync(file, JSON.stringify({ ...record, pendingRequest: undefined, onchainSyncedAt: undefined }));
  }
  await w.payer.resyncAll();
  const live = (id: string): boolean => w.lease(id).state === 'running';
  const pay = async (id: string, n: number): Promise<void> => {
    const before = w.charged();
    // A deposit that never got to the chain is one that the door waits for, until it can't land any more.
    const said = await w.tick(id, n).catch(async () => { w.ahead = 301_000; return w.tick(id, n); });
    assert.equal(said.status, 200, `${JSON.stringify(said)} ${why()}`);
    assert.equal(w.charged(), before + 1, why());
    assert.equal(w.lease(id).paidIntervals, n + 1, why());
  };
  if (op === 'first tick') {
    // Its charge may have been lost with the host, or its answer only.
    if (live(b!)) {
      if (w.charged() < 2) await pay(b!, 0);
      await w.until('B runs', () => w.town.names(true).includes(box(b!)));
      await pay(b!, 1);
    } else {
      assert.equal(w.lease(b!).state, 'closed', why());
      assert.ok(w.charged() <= 1 + w.lease(b!).paidIntervals, `paid for nothing, ${why()}`);
    }
  }
  if (op === 'first tick of a job') {
    if (live(b!)) {
      if (w.charged() < 2) await pay(b!, 0);
      // The TypeScript host never looks for the end of a job that it finds with no `startedAt`.
      if (then === 'ours') {
        await w.until('the job is done', () => w.lease(b!).state === 'done');
        assert.equal(w.lease(b!).outputParts, 1, why());
        // That is saved first, and then its box goes.
        await w.until('its box is gone', () => !w.town.boxes.has(box(b!)));
      }
    } else {
      // Its box did not run when the host started, or the job is done.
      assert.ok(['closed', 'done'].includes(w.lease(b!).state), why());
      assert.ok(w.charged() <= 1 + w.lease(b!).paidIntervals, `paid for nothing, ${why()}`);
    }
  }
  if (op === 'tick' || op === 'tick with a deposit') {
    if (w.charged() < index + 1) await pay(a, index);
    await pay(a, index + 1);
  }
  if (op === 'open') {
    // Whatever was half made does not stand in the way of the same keys.
    const again = (await w.open(homeJob(KEYS[1]!))).json;
    assert.equal(again.state, 'awaiting_first_tick', `${JSON.stringify(again)} ${why()}`);
    await pay(again.leaseId as string, 0);
    await w.until('the boxes are those two', () => w.town.names().join() === [box(a), box(again.leaseId)].sort().join());
  }
  if (op === 'close') {
    await w.until('B is closed', () => w.lease(b!).state === 'closed');
    // The TypeScript host asks once for a box to go. One that it left, or that the first host did, stays until a person sees it, so here it goes by hand.
    if (then === 'theirs') await sleep(500).then(() => w.town.boxes.delete(box(b!)));
    await w.until('its box is gone', () => !w.town.boxes.has(box(b!)));
    assert.equal(w.lease(b!).closedReason, 'missed_tick', why());
    const kept = w.homes().find((h) => h.homeId === w.lease(b!).homeId)!;
    assert.equal(kept.paidOnce, true, why());
    const again = (await w.open(homeJob(KEYS[1]!))).json;
    assert.equal(again.state, 'awaiting_first_tick', `${JSON.stringify(again)} ${why()}`);
    await pay(again.leaseId as string, 0);
    assert.equal(w.lease(again.leaseId as string).homeId, kept.homeId);
  }
  if (op === 'sleep' || op === 'wake') {
    // It was asked for or it was not, and either way it ends as it began.
    await w.until('A sleeps, or is awake', () => w.lease(a).sleep === undefined || w.lease(a).sleep?.phase === 'asleep');
    if (w.lease(a).sleep) assert.equal((await w.ask('POST', `/v1/leases/${a}/wake`, {})).status, 200);
    await w.until('A is awake', () => w.lease(a).sleep === undefined);
  }
  // The home that was paid for is there, on its own disk, for as long as was paid.
  await w.until('A runs', () => w.town.names(true).includes(box(a)));
  const l = w.lease(a);
  assert.deepEqual([l.state, w.wrongDisks(), w.town.twice], ['running', [], []], why());
  const more = op === 'tick' || op === 'tick with a deposit' ? 2 * HOUR : 0;
  const left = l.paidThrough! - Date.now();
  assert.ok(Math.abs(left - remaining - more) < 60_000, `${left} ms are left of ${remaining + more}, ${why()}`);
  assert.ok(w.homes().some((h) => h.homeId === l.homeId));
  // Whatever runs here is whole: when it started, and where it is reached. The TypeScript host leaves a lease half started for good.
  if (then === 'ours') {
    for (const it of w.leases().filter((lease) => lease.state === 'running' && lease.homeId)) {
      await w.until(`${it.id} has its address`, () => w.lease(it.id).access);
      assert.ok(w.lease(it.id).startedAt, why());
    }
  }
  // Nothing was charged that no lease was given.
  assert.ok(w.charged() <= w.leases().reduce((n, it) => n + it.paidIntervals, 0), why());
}

/** Many at once: most of each is waiting. All are done, and then it says what went wrong in each. */
export async function inTurns<T>(all: T[], most: number, f: (it: T) => Promise<void>): Promise<void> {
  const left = [...all];
  const bad: string[] = [];
  await Promise.all(Array.from({ length: most }, async () => {
    for (let it = left.shift(); it !== undefined; it = left.shift()) await f(it).catch((e: unknown) => bad.push(`${JSON.stringify(it)}: ${e instanceof Error ? e.stack : String(e)}`.slice(0, 3_000)));
  }));
  assert.equal(bad.length, 0, `${bad.length} of ${all.length}:\n${bad.join('\n\n')}`);
}

/** All of this for each of these, by either host and then either. */
export async function killAtEach(t: TestContext, ops: readonly Op[]): Promise<void> {
  const cases = ops.flatMap((op) => KINDS.flatMap((first) => KINDS.map((then) => ({ op, first, then }))));
  const kills: Record<string, number> = {};
  await inTurns(cases, 8, async ({ op, first, then }) => {
    // Until a run comes to its end with fewer requests.
    for (let n = 0; ; n++) {
      const at = `${op}, ${first} then ${then}, at ${n}`;
      const w = await World.make(t, ENV);
      const scene = await prepare(w, first, op);
      let [seen, isDead, isArmed] = [0, false, true];
      const gate = async (): Promise<boolean> => {
        if (!isArmed || seen++ !== n) return isDead && isArmed;
        isDead = true;
        await w.kill();
        return true;
      };
      w.town.gate = gate;
      w.facilitator.reply = async (_, __, usual) => {
        if (await gate()) return 'leave';
        const body = await usual();
        return (await gate()) ? 'leave' : { body };
      };
      await doIt(scene, first, op, () => isDead).catch((e: unknown) => { if (!isDead) throw e; });
      isArmed = false;
      w.facilitator.reply = undefined;
      await startAfter(w, then);
      await check(scene, op, then, at);
      await w.kill();
      if (!isDead) break;
      kills[`${op}, ${first}`] = (kills[`${op}, ${first}`] ?? 0) + 1;
    }
  });
  t.diagnostic(JSON.stringify(kills));
  // A tick that a voucher pays asks nobody, so its kills are in the next test. All else has some.
  for (const op of ops) for (const kind of KINDS) if (op !== 'tick') assert.ok(kills[`${op}, ${kind}`]! >= 4, `${op}, ${kind}: ${kills[`${op}, ${kind}`]}`);
}
