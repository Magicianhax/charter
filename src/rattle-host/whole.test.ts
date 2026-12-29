import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HostQueue } from '../door/host-queue.js';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import type { Lease } from '../types.js';
import { KEYS } from './leases.js';
import { ID, PRICE, offerOf, recordFile } from './tills.js';
import { KINDS, World, type Got, type Kind } from './world.js';

const skip = coreRunsHere();
const MINUTE = 60_000;
/** What `World` has as CHARTER_INTERVAL_SECONDS. */
const INTERVAL_MS = 2_000;
const python = (SCRIPT = 'print(1)') => ({ image: 'charter-job-python', args: { SCRIPT } });
const OUTPUT = randomBytes(100_000);

/** Ids become `lease0`, `lease1`, .., and a time says how long after the start of the script it is. */
class Plain {
  readonly names = new Map<string, string>();
  constructor(readonly began: number) {}
  name(id: string): string {
    if (!this.names.has(id)) this.names.set(id, `lease${this.names.size}`);
    return this.names.get(id)!;
  }
  of(v: unknown): unknown {
    return JSON.parse(JSON.stringify(v ?? null), (_, it: unknown) => {
      if (typeof it === 'string') return it.replace(/\b[0-9a-f]{32}\b/g, (id) => this.name(id));
      return typeof it === 'number' && it > 1e12 ? { at: it - this.began } : it;
    }) as unknown;
  }
}
/** Equal, but for times, which may be `ms` apart, and for how many ticks are missing until a time, by as many as that is. */
function alike(ours: unknown, theirs: unknown, ms: number, at: string): void {
  if (typeof theirs === 'object' && theirs !== null && typeof ours === 'object' && ours !== null) {
    const [a, b] = [ours as Record<string, unknown>, theirs as Record<string, unknown>];
    if (typeof a.at === 'number' && typeof b.at === 'number') return assert.ok(Math.abs(a.at - b.at) <= ms, `${at}: ${a.at} and ${b.at}`);
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), `${at}: ${JSON.stringify(ours)} and ${JSON.stringify(theirs)}`);
    for (const key of Object.keys(b)) {
      if (key === 'ticksNeeded') assert.ok(Math.abs(Number(a[key]) - Number(b[key])) <= Math.ceil(ms / INTERVAL_MS), `${at}.${key}: ${String(a[key])} and ${String(b[key])}`);
      else alike(a[key], b[key], ms, `${at}.${key}`);
    }
    return;
  }
  assert.deepEqual(ours, theirs, at);
}

/** A life of a host: what each request got, what is on record at the end, and what Docker was asked. */
async function life(w: World, kind: Kind) {
  await w.start(kind);
  const plain = new Plain(Date.now());
  /** The leases that `paying` pays, by their next tick, and how often it has paid. */
  const paid = new Map<string, number>();
  let ticked = 0;
  const steps: Array<[string, unknown]> = [];
  const note = async (about: string, got: Promise<Got>): Promise<Got> => {
    const it = await got;
    const { receipt: _, ...rest } = it;
    // Whether `paying` has paid once more by now depends on the clock. What a tick of this script itself is answered does not, and is compared.
    const { lease } = it.json ?? {};
    steps.push([about, plain.of(lease && paid.size + ticked > 0 ? { ...rest, json: { ...it.json, lease: { ...lease, paidIntervals: null } } } : rest)]);
    return it;
  };
  // As the door does it: one payment after another for a host, since each voucher has the running total.
  const queue = new HostQueue();
  const tick = (id: string, index: number) => queue.run('', undefined, () => w.tick(id, index));
  const see = (about: string, path: string) => note(about, w.ask('GET', path));
  const post = (about: string, path: string, body: unknown) => note(about, w.ask('POST', path, body));
  const on = (id: string, name = '') => `/v1/leases/${id}${name && `/${name}`}`;
  const open = async (about: string, job: unknown): Promise<string> => String((await note(about, w.open(job))).json.leaseId);
  /** Keeps a lease paid from here on, a tick each second at most, until it is let go. */
  let isOver = false;
  const paying = (async () => {
    while (!isOver) {
      for (const [id, next] of paid) {
        const { json } = await w.ask('GET', on(id));
        if (json.lease.paidThrough - Date.now() > 3_000 || !paid.has(id)) continue;
        const got = await tick(id, next);
        if (got.status !== 200) throw new Error(`${kind}: ${JSON.stringify(got)}\n${w.errors}`);
        paid.set(id, next + 1);
        ticked++;
      }
      await sleep(200);
    }
  })();
  paying.catch(() => undefined);

  const offer = async (about: string) => { const { json } = await w.ask('GET', '/v1/offer'); steps.push([about, plain.of({ ...json, expiresAt: null })]); };
  await offer('the offer of an empty host');
  for (const [about, body] of Object.entries({
    'no job': {}, 'a job that is a list': { job: [] }, 'no image': { job: { args: {} } }, 'an empty image': { job: { image: '', args: {} } }, 'no args': { job: { image: 'a' } },
    'args in a list': { job: { image: 'a', args: ['b'] } }, 'an arg that is a number': { job: { image: 'a', args: { B: 1 } } }, 'a home with no keys': { job: { image: 'charter-home', args: {} } },
    'a home with a bad key': { job: { image: 'charter-home', args: { SSH_KEYS: 'ssh-ed25519 AAAA' } } }, 'a home with a key too many': { job: { image: 'charter-home', args: { SSH_KEYS: Array<string>(9).fill(KEYS[0]![0]!).join('\n') } } },
  })) await post(`open: ${about}`, '/v1/leases', body);
  const nobody = 'f'.repeat(32);
  for (const name of ['ticks', 'web', 'sleep', 'wake']) await post(`${name} of no lease`, on(nobody, name), {});
  await see('status of no lease', on(nobody));
  await see('output of no lease', on(nobody, 'output/0'));
  await see('a path that nobody has', '/v1/lease');
  await open('an image that is not allowed', { image: 'charter-job-nope', args: {} });
  await open('an arg that is not allowed', { image: 'charter-job-python', args: { SCRIPT: 'a', MORE: 'b' } });

  // A home
  const a = await open('home A', homeJob(KEYS[0]!));
  await see('A waits', on(a));
  await open('A once more', homeJob(KEYS[0]!));
  await post('A: web', on(a, 'web'), { web: false });
  await post('A: web, not one of the three', on(a, 'web'), { web: 'on' });
  await post('A: sleep, not running', on(a, 'sleep'), {});
  await post('A: wake, not running', on(a, 'wake'), {});
  await note('A: tick 0', tick(a, 0));
  await note('A: tick 0 again', tick(a, 0));
  // Not before the first: a deposit that a host does not charge is one that the door waits for.
  for (const [about, body] of Object.entries({ 'no index': {}, 'a text': { index: '0' }, 'a part': { index: 0.5 }, 'below 0': { index: -1 } })) {
    await note(`A: a tick with ${about}`, queue.run('', undefined, () => w.ask('POST', on(a, 'ticks'), body, w.payer.paidFetch(offerOf(), 11_000n))));
  }
  await note('A: a tick out of order', tick(a, 2));
  await note('A: tick 1', tick(a, 1));
  paid.set(a, 2);
  await see('A: output of a home', on(a, 'output/0'));
  await w.until('A has its address', () => w.lease(a).access);
  steps.push(['A: where it is', w.lease(a).access]);
  await post('A: web, files only', on(a, 'web'), { web: 'static' });
  await post('A: web, on', on(a, 'web'), { web: true });
  await w.until('A has its address again', () => w.lease(a).access);
  await offer('the offer with one home');

  // A job
  const j = await open('a job', python());
  await see('the job has no output yet', on(j, 'output/0'));
  await post('the job can\'t sleep', on(j, 'sleep'), {});
  await note('the job: tick 0', tick(j, 0));
  await w.until('the job is done', () => w.lease(j).state === 'done');
  for (const part of ['0', '1', '2', '3', 'x', '-1', '01']) await see(`the job: part ${part}`, on(j, `output/${part}`));
  await note('the job is done, and is ticked', tick(j, 1));
  await post('the job is done: web', on(j, 'web'), { web: true });

  // Full
  const b = await open('home B', homeJob(KEYS[1]!));
  await open('home C, and there is no place', homeJob(KEYS[2]!));
  await note('B: tick 0', tick(b, 0));
  paid.set(b, 1);
  await offer('the offer of a full host');

  // Sleep
  const day = 24 * 60 * MINUTE;
  for (const [about, body] of Object.entries({ 'a name with a slip': { wakeat: 1 }, 'a repeat with no wake': { everyMinutes: 60, awakeMinutes: 5 }, 'too short a repeat': { wakeAt: 1, everyMinutes: 5, awakeMinutes: 1 } })) await post(`A: sleep, ${about}`, on(a, 'sleep'), body);
  paid.delete(a);
  await post('A: sleep until a time that is not paid for', on(a, 'sleep'), { wakeAt: Math.floor(Date.now() / 1e6) * 1e6 + 1e6 + day });
  await post('A: sleep', on(a, 'sleep'), {});
  await w.until('A sleeps', () => w.lease(a).sleep?.phase === 'asleep');
  await see('A sleeps', on(a));
  await post('B: sleep, and there is no bed', on(b, 'sleep'), {});
  await offer('the offer while A sleeps');
  await post('A: another schedule while it sleeps', on(a, 'sleep'), { wakeAt: Math.floor(Date.now() / 1e6) * 1e6 + 1e6 + day, allowShort: true });
  await post('A: wake', on(a, 'wake'), {});
  await w.until('A is awake', () => w.lease(a).sleep === undefined);
  await post('A: wake while it is awake', on(a, 'wake'), {});
  paid.set(a, w.lease(a).paidIntervals);

  // B is not paid any more
  paid.delete(b);
  await w.until('B is closed', () => w.lease(b).state === 'closed');
  await post('B is closed: web', on(b, 'web'), { web: true });
  await post('B is closed: wake', on(b, 'wake'), {});
  await note('B is closed, and is ticked', tick(b, 9));
  await w.until('B\'s box is gone', () => !w.town.boxes.has(`charter-${b}`));
  const again = await open('B once more', homeJob(KEYS[1]!));
  await note('B once more: tick 0', tick(again, 0));
  await w.until('B has its address', () => w.lease(again).access);
  isOver = true;
  await paying;
  await w.kill();
  return { steps, leases: plain.of(w.leases()) as any[], homes: plain.of(w.homes()) as any[], calls: w.town.calls.map((c) => plain.of(c)), errors: w.errors, wrong: [...w.wrongDisks(), ...w.town.twice] };
}

test('one script to both hosts: answers, records and calls to Docker', { skip, timeout: 240_000 }, async (t) => {
  const [theirs, ours] = await Promise.all(KINDS.map(async (kind) => {
    const w = await World.make(t);
    w.town.work = () => ({ ms: 300, code: 0, result: OUTPUT });
    return life(w, kind);
  })) as [Awaited<ReturnType<typeof life>>, Awaited<ReturnType<typeof life>>];
  assert.deepEqual([theirs.wrong, ours.wrong], [[], []]);
  assert.deepEqual(ours.steps.map(([about]) => about), theirs.steps.map(([about]) => about));
  // The clocks of two scripts go apart by as much as one is slower, and a home that sleeps stretches that by 12.
  for (const [i, [about, said]] of theirs.steps.entries()) alike(ours.steps[i]![1], said, 60_000, about);
  // A listed difference: the job of a lease that nobody paid for goes from the record here.
  const unpaid = theirs.leases.filter((l) => l.state === 'closed' && l.paidIntervals === 0);
  assert.ok(unpaid.length >= 4, `${unpaid.length} closed with nothing paid`);
  for (const l of unpaid) l.job.args = {};
  // How often each home was paid for depends on the clock too.
  const still = (all: any[]) => all.map(({ paidIntervals, paidThrough, paidMs, ...rest }) => { void paidIntervals; void paidThrough; void paidMs; return rest; });
  alike(still(ours.leases), still(theirs.leases), 60_000, 'leases.json');
  alike(still(ours.homes), still(theirs.homes), 60_000, 'homes.json');
  assert.deepEqual(ours.calls, theirs.calls);
  t.diagnostic(`${theirs.steps.length} requests, ${ours.calls.length} calls about boxes`);
});

/** A paid home that runs, and the channel has money for more ticks. */
async function withHome(w: World, key = 0): Promise<string> {
  const { json } = await w.open(homeJob(KEYS[key]!));
  assert.equal(json.state, 'awaiting_first_tick', JSON.stringify(json) + w.errors);
  assert.equal((await w.tick(json.leaseId, 0)).status, 200);
  return json.leaseId as string;
}
const HOUR = { CHARTER_INTERVAL_SECONDS: '3600' };

test('many opens at once for the last places: each place goes to one', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, { ...HOUR, CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '3' });
  // Docker takes its time, so that all of them are in the open at once.
  w.town.takes = { create: 30 };
  await w.start('ours');
  // It has one of the places, and the door's deposit is on the chain.
  const stays = await withHome(w, 3);
  for (let n = 0; n < 15; n++) {
    const said = (await w.openAtOnce(Array.from({ length: 24 }, (_, k) => (n % 2 ? python(String(k)) : homeJob(KEYS[k % 3]!))))).map((it) => it.json);
    const won = said.filter((it) => it.state === 'awaiting_first_tick');
    assert.equal(won.length, 2, JSON.stringify(said));
    assert.ok(said.every((it) => it.state === 'awaiting_first_tick' || it.closedReason === 'busy' || it.closedReason === 'home_in_use'));
    assert.equal(w.leases().filter((l) => l.state !== 'closed').length, 3);
    // Their boxes go, so the places are free again. That each gets a tick that can't start its box is the shortest way.
    w.town.hook = (call) => (call === 'start' ? 'no' : undefined);
    for (const it of won) assert.equal((await w.tick(it.leaseId, 0)).status, 409);
    w.town.hook = () => undefined;
    assert.deepEqual(w.town.names(), [`charter-${stays}`]);
  }
  assert.equal(w.homes().length, 1, 'homes that nobody paid for are gone');
  assert.equal(w.charged(), 1);
});

test('two ticks at once with one index: one is credited, and none is charged for nothing', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, HOUR);
  await w.start('ours');
  const id = await withHome(w);
  for (let index = 1; index <= 20; index++) {
    const [before, charged] = [w.lease(id).paidThrough!, w.charged()];
    // Two of the door at once, which signs the same total twice. The loser is told that the channel is busy, or that this total is old.
    const said = await Promise.all([0, 1, 2].map(() => w.tick(id, index).then((it) => [it.status, it.json.duplicate], () => [402, undefined])));
    const good = said.filter(([status]) => status === 200);
    const { paidIntervals, paidThrough } = w.lease(id);
    assert.deepEqual([paidIntervals, paidThrough], [index + 1, before + 3_600_000]);
    // Each yes is one charge, and nothing else is. One of them counted the index, and any other found it counted.
    assert.equal(w.charged(), charged + good.length, JSON.stringify(said));
    assert.equal(good.filter(([, isDuplicate]) => !isDuplicate).length, 1, JSON.stringify(said));
  }
});

test('a lease is charged its own price, also after the host\'s has gone up', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, HOUR);
  await w.start('ours');
  const id = await withHome(w);
  await w.kill();
  w.env.CHARTER_TICK_PRICE = '99000';
  await w.start('ours');
  assert.equal((await w.tick(id, 1)).status, 200);
  assert.equal(w.charged(), 2);
});

test('leases from before prices were fixed: a start leaves leases.json as the TypeScript host does', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, { ...HOUR, CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '3' });
  await w.start('ours');
  const [a, b] = [await withHome(w, 0), await withHome(w, 1)];
  await w.until('both homes have their address', () => w.lease(a).access && w.lease(b).access);
  await w.kill();
  w.env.CHARTER_TICK_PRICE = '99000';
  const { tickPrice: _, ...old } = w.lease(a);
  const closed = { ...old, id: 'c'.repeat(32), state: 'closed', closedReason: 'missed_tick' };
  const text = JSON.stringify([closed, old, w.lease(b)]);
  const after = [];
  for (const kind of KINDS) {
    writeFileSync(join(w.dataDir, 'leases.json'), text);
    await w.start(kind);
    await w.until('each lease has its address', () => w.leases().filter((l) => l.access).length === 3);
    after.push(w.leases());
    await w.kill();
  }
  const [theirs, ours] = after as [Lease[], Lease[]];
  assert.deepEqual(ours, theirs);
  assert.deepEqual(ours, [closed, { ...old, tickPrice: '99000' }, (JSON.parse(text) as Lease[])[2]]);
});

/** Changes the record of the door's channel by hand, as only time does it. */
function changeRecord(w: World, by: (record: { pendingRequest?: { expiresAt: number } }) => void): void {
  const file = recordFile(w.dataDir, ID);
  const record = JSON.parse(readFileSync(file, 'utf8')) as { pendingRequest?: { expiresAt: number } };
  assert.ok(record.pendingRequest, 'a reservation');
  by(record);
  writeFileSync(file, JSON.stringify(record));
}

for (const hasSecond of [true, false]) {
  test(`the first try of a first tick takes so long that its hold on the channel ends: ${hasSecond ? 'a second is charged, and what it paid for is not taken back' : 'nobody paid, so the lease is as if it had never come'}`, { skip, timeout: 60_000 }, async (t) => {
    const w = await World.make(t, HOUR);
    await w.start('ours');
    // The door's deposit is on the chain, so the ticks after it are vouchers, for which nobody is asked.
    const other = await withHome(w, 0);
    const { json } = await w.open(homeJob(KEYS[1]!));
    const id = json.leaseId as string;
    let go!: () => void;
    const held = new Promise<void>((resolve) => { go = resolve; });
    w.town.hook = (call) => (call === 'start' ? held.then(() => undefined) : undefined);
    const first = w.tick(id, 0).then((it) => it.status, () => 'refused' as const);
    await w.until('the first try is starting the box', () => w.town.calls.includes(`start charter-${id}`));
    assert.equal(w.lease(id).paidIntervals, 1);
    if (hasSecond) {
      changeRecord(w, (record) => { record.pendingRequest!.expiresAt = Date.now() - 1; });
      const second = await w.tick(id, 0);
      assert.deepEqual([second.status, second.json.duplicate, w.charged()], [200, true, 2]);
    } else changeRecord(w, (record) => { delete record.pendingRequest; });
    go();
    assert.notEqual(await first, 200, 'the first try is not charged');
    const l = w.lease(id);
    if (hasSecond) {
      assert.deepEqual([l.state, l.paidIntervals, w.charged()], ['running', 1, 2], w.errors);
      assert.ok(l.paidThrough! > Date.now() + 3_500_000);
      assert.ok(w.town.names(true).includes(`charter-${id}`));
      assert.equal((await w.tick(id, 1)).status, 200);
    } else {
      assert.deepEqual([l.state, l.closedReason, l.paidIntervals, l.paidThrough, w.charged()], ['closed', 'missed_tick', 0, undefined, 1], w.errors);
      assert.deepEqual([w.town.names(), w.homes().map((h) => h.homeId)], [[`charter-${other}`], [w.lease(other).homeId]]);
    }
    assert.equal(w.lease(other).paidIntervals, 1);
  });
}

test('the box of a first tick does not start while another try of it is charged: the lease is over, and says that it was paid', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, HOUR);
  await w.start('ours');
  await withHome(w, 0);
  const id = (await w.open(homeJob(KEYS[1]!))).json.leaseId as string;
  let go!: () => void;
  const held = new Promise<void>((resolve) => { go = resolve; });
  w.town.hook = (call) => (call === 'start' ? held.then(() => 'no') : undefined);
  const first = w.tick(id, 0).then((it) => it.status, () => 'refused' as const);
  await w.until('the first try is starting the box', () => w.town.calls.includes(`start charter-${id}`));
  changeRecord(w, (record) => { record.pendingRequest!.expiresAt = Date.now() - 1; });
  assert.equal((await w.tick(id, 0)).status, 200);
  go();
  assert.equal(await first, 409);
  const l = w.lease(id);
  assert.deepEqual([l.state, l.closedReason, l.paidIntervals, w.charged()], ['closed', 'boot_failed', 1, 2]);
  assert.equal(w.homes().find((h) => h.homeId === l.homeId)?.paidOnce, true, 'its disk is kept for its time');
  assert.equal(w.town.boxes.has(`charter-${id}`), false);
});

test('a later tick whose charge fails is taken back, and the box is told', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, HOUR);
  await w.start('ours');
  const id = await withHome(w);
  // One deposit pays nine ticks, so the next one asks the facilitator for more, and that fails.
  for (let n = 1; n < 9; n++) assert.equal((await w.tick(id, n)).status, 200);
  const before = w.lease(id);
  w.facilitator.reply = async (path, _, usual) => (path === '/settle' ? { status: 500, body: {} } : { body: await usual() });
  const told = (): number => Number(readFileSync(join(w.homesDir, before.homeId!, 'charter', 'paid-through'), 'utf8'));
  assert.equal(told(), before.paidThrough);
  assert.notEqual(await w.tick(id, 9).then((it) => it.status, () => 'refused'), 200);
  assert.deepEqual([w.lease(id), w.charged(), told()], [before, 9, before.paidThrough]);
});

test('killed between the credit and the charge: the time is not given again, and the next try is charged', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, HOUR);
  await w.start('ours');
  const id = (await w.open(homeJob(KEYS[0]!))).json.leaseId as string;
  let settled!: () => void;
  const settling = new Promise<void>((resolve) => { settled = resolve; });
  w.facilitator.reply = async (path, _, usual) => { const body = await usual(); if (path === '/settle') { settled(); return 'hang'; } return { body }; };
  const lost = w.tick(id, 0).catch(() => undefined);
  await settling;
  const { paidIntervals, paidThrough } = w.lease(id);
  assert.equal(paidIntervals, 1);
  await w.kill();
  await lost;
  w.facilitator.reply = undefined;
  await w.start('ours');
  assert.deepEqual([w.lease(id).state, w.charged()], ['running', 0]);
  await w.payer.resyncAll();
  const again = await w.tick(id, 0);
  assert.deepEqual([again.status, again.json, w.charged()], [200, { paidIntervals: 1, paidThrough, duplicate: true }, 1]);
});

test('a full disk: a tick answers 500 and is not charged, the records stay whole, and the host answers', { skip: skip || (!process.env.RATTLE_SMALL_DISK && 'needs RATTLE_SMALL_DISK, the folder of a tmpfs of 64 KiB'), timeout: 60_000 }, async (t) => {
  const small = process.env.RATTLE_SMALL_DISK!;
  const w = await World.make(t, HOUR);
  const [data, filler] = [join(small, `data-${process.pid}`), join(small, `fill-${process.pid}`)];
  mkdirSync(data);
  t.after(() => { rmSync(data, { recursive: true, force: true }); rmSync(filler, { force: true }); });
  // The homes and the channel records are elsewhere: it is `leases.json` that finds no space.
  w.env.CHARTER_HOME_DIR = join(w.dataDir, 'homes');
  mkdirSync(join(w.dataDir, 'x402-channels'), { recursive: true });
  symlinkSync(join(w.dataDir, 'x402-channels'), join(data, 'x402-channels'));
  const channels = w.dataDir;
  w.env.CHARTER_DATA_DIR = data;
  await w.start('ours');
  const id = await withHome(w);
  const before = readFileSync(join(data, 'leases.json'), 'utf8');
  const { bavail, bsize } = statfsSync(small);
  writeFileSync(filler, Buffer.alloc(bavail * bsize));
  assert.equal(statfsSync(small).bavail, 0);
  const said = await w.tick(id, 1);
  assert.deepEqual([said.status, said.json], [500, { error: 'internal' }]);
  assert.equal(readFileSync(join(data, 'leases.json'), 'utf8'), before);
  assert.equal((await w.ask('GET', '/v1/health')).status, 200);
  assert.equal((await w.ask('GET', `/v1/leases/${id}`)).json.lease.paidIntervals, 1);
  assert.equal(JSON.parse(readFileSync(recordFile(channels, ID), 'utf8')).chargedCumulativeAmount, PRICE.toString());
  rmSync(filler);
  assert.equal((await w.tick(id, 1)).status, 200);
  assert.equal(w.lease(id).paidIntervals, 2);
});

test('more jobs than the host waits for at once: each is seen to end', { skip, timeout: 90_000 }, async (t) => {
  const w = await World.make(t, { ...HOUR, CHARTER_MAX_LEASES: '40', CHARTER_MAX_HOMES: '2' });
  // The first 32 to be waited for never end by themselves, and the last ones do at once.
  let started = 0;
  w.town.work = () => ({ ms: started++ < 32 ? 60_000 : 100, code: 0, result: Buffer.from('{}') });
  await w.start('ours');
  const ids: string[] = [];
  for (let n = 0; n < 40; n++) {
    // The first 32 are waited for before the host knows that there will be more.
    if (n === 32) await w.until('32 are waited for', () => w.town.mostWaits === 32);
    const id = (await w.open(python(String(n)))).json.leaseId as string;
    assert.equal((await w.tick(id, 0)).status, 200);
    ids.push(id);
  }
  await w.until('the last eight are done', () => ids.slice(32).every((id) => w.lease(id).state === 'done'), 40_000);
  assert.ok(w.town.mostWaits <= 32, `${w.town.mostWaits} waits at once`);
  assert.ok(ids.slice(0, 32).every((id) => w.lease(id).state === 'running'));
});

test('the record of a refused or never paid lease stays without its job, and the TypeScript host goes on with the file', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, { ...HOUR, CHARTER_MAX_LEASES: '2', CHARTER_MAX_HOMES: '2' });
  await w.start('ours');
  const kept = await withHome(w, 0);
  const id = async (job: unknown, reason?: string): Promise<string> => {
    const { status, json } = await w.open(job);
    assert.deepEqual([status, json.state, json.closedReason], [200, reason ? 'closed' : 'awaiting_first_tick', reason]);
    return json.leaseId as string;
  };
  const args = (it: string): object => w.lease(it).job.args;
  const large = python('x'.repeat(8_000));
  // Refused: no place, a home that is in use, and a box that Docker does not make.
  const waits = await id(homeJob(KEYS[1]!));
  const busy = await id(large, 'busy');
  const used = await id(homeJob(KEYS[0]!), 'home_in_use');
  // The first tick never comes.
  assert.notDeepEqual(args(waits), {});
  await w.kill();
  writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify(w.leases().map((l) => (l.id === waits ? { ...l, createdAt: l.createdAt - 1e7, bootedAt: l.bootedAt! - 1e7 } : l))));
  await w.start('ours');
  await w.until('the one that was never paid is closed', () => w.lease(waits).state === 'closed');
  const broken = await id({ image: 'charter-job-nope', args: { SCRIPT: 'x' } }, 'boot_failed');
  const jobs = [[waits, 'charter-home'], [busy, 'charter-job-python'], [used, 'charter-home'], [broken, 'charter-job-nope']] as const;
  const check = (): void => { for (const [it, image] of jobs) assert.deepEqual([w.lease(it).state, w.lease(it).paidIntervals, w.lease(it).job], ['closed', 0, { image, args: {} }]); };
  check();
  assert.deepEqual(args(kept), homeJob(KEYS[0]!).args);
  const before = await Promise.all(jobs.map(async ([it]) => (await w.ask('GET', `/v1/leases/${it}`)).json));
  await w.kill();

  // Back to the TypeScript host, and then here again: status, a tick, and the same keys once more.
  for (const kind of KINDS) {
    await w.start(kind);
    check();
    assert.deepEqual(await Promise.all(jobs.map(async ([it]) => (await w.ask('GET', `/v1/leases/${it}`)).json)), before, kind);
    assert.equal((await w.tick(kept, w.lease(kept).paidIntervals)).status, 200, kind);
    assert.equal((await w.tick(busy, 0)).status, 409, kind);
    const again = await id(homeJob(KEYS[1]!));
    // A lease that lives needs its job.
    assert.deepEqual(args(again), homeJob(KEYS[1]!).args, kind);
    await w.kill();
    // As if its first tick had not come, so that the place is free for the next round.
    writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify(w.leases().map((l) => (l.id === again ? { ...l, createdAt: l.createdAt - 1e7, bootedAt: l.bootedAt! - 1e7 } : l))));
    await w.start(kind);
    await w.until('it is closed', () => w.lease(again).state === 'closed');
    await w.kill();
  }
});

test('over 8 MiB of leases no lease is opened, while ticks, a sleep and a close go on', { skip, timeout: 120_000 }, async (t) => {
  const w = await World.make(t, { CHARTER_INTERVAL_SECONDS: '30', CHARTER_MAX_LEASES: '5', CHARTER_MAX_HOMES: '3' });
  await w.start('ours');
  const [a, b] = [await withHome(w, 0), await withHome(w, 1)];
  await w.until('both homes have their address', () => w.lease(a).access && w.lease(b).access);
  await w.kill();
  const LIMIT = 8 * 1024 * 1024;
  const size = (): number => readFileSync(join(w.dataDir, 'leases.json')).length;
  // Old leases, and one whose member that nobody knows fills the file up to 1,000 bytes under the limit.
  const old = { ...w.lease(a), state: 'closed', closedReason: 'busy', paidIntervals: 0, homeId: undefined, access: undefined, job: { image: 'charter-job-python', args: {} } };
  const live = w.leases();
  const text = (fill: number): string => JSON.stringify([...Array.from({ length: 5_000 }, (_, i) => ({ ...old, id: i.toString(16).padStart(32, '0') })), { ...old, id: 'e'.repeat(32), later: 'x'.repeat(fill) }, ...live]);
  writeFileSync(join(w.dataDir, 'leases.json'), text(LIMIT - 1_000 - Buffer.byteLength(text(0))));
  await w.start('ours');
  assert.ok(size() < LIMIT);
  const last = await w.open(python('y'.repeat(2_000)));
  assert.deepEqual([last.status, last.json.state], [200, 'awaiting_first_tick']);
  assert.ok(size() > LIMIT);
  const count = w.leases().length;
  for (const job of [python(), homeJob(KEYS[2]!)]) {
    const { status, json } = await w.open(job);
    assert.deepEqual([status, json], [503, { error: 'records_full' }]);
  }
  // One that is no job gets the answer that it always gets.
  assert.equal((await w.open({ image: 'charter-home', args: {} })).status, 400);
  assert.equal(w.leases().length, count);
  assert.match(w.errors, /an open is refused: leases\.json has 8 MiB/);
  // What is there goes on: the first tick of the last one, ticks, a sleep and a wake, and a close.
  assert.equal((await w.tick(last.json.leaseId, 0)).status, 200);
  for (const n of [1, 2]) assert.equal((await w.tick(a, n)).status, 200);
  assert.equal((await w.ask('POST', `/v1/leases/${a}/sleep`, {})).status, 200);
  await w.until('it sleeps', () => w.lease(a).sleep?.phase === 'asleep');
  assert.equal((await w.ask('POST', `/v1/leases/${a}/wake`, {})).status, 200);
  await w.until('the other home is closed', () => w.lease(b).state === 'closed', 60_000);
  assert.equal(w.homes().find((it) => it.homeId === w.lease(b).homeId)!.paidOnce, true);
  assert.ok(size() > LIMIT);
});
