import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import type { Lease } from '../types.js';
import { startAfter } from './killing.js';
import { KEYS } from './leases.js';
import { DOOR } from './programs.js';
import { ID, recordFile } from './tills.js';
import { plantBox } from './town.js';
import { World, short, wholeIds } from './world.js';

/** Homes that are not up though they are paid for: records that can't be written, a Docker that hangs or does not say all, and the ticks meanwhile. */

const skip = coreRunsHere();
const LONG = { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '5', CHARTER_MAX_HOMES: '4', CHARTER_HOME_SLEEP_MAX: '2' };
const box = (id: string): string => `charter-${id}`;
const awaiting = async (w: World, key: number): Promise<string> => (await w.open(homeJob(KEYS[key]!))).json.leaseId as string;
async function paidHome(w: World, key: number): Promise<string> {
  const id = await awaiting(w, key);
  assert.equal((await w.tick(id, 0)).status, 200, w.errors);
  return id;
}
/** `leases.json` and `homes.json` can't be written from here on, until `on`. The records of the channels can. */
const locked = (w: World) => ({ off: (): void => chmodSync(w.dataDir, 0o500), on: (): void => chmodSync(w.dataDir, 0o700) });
type Said = { status: number; json?: any };
const tried = (it: Promise<Said>): Promise<Said> => it.catch(() => ({ status: 0 }));

test('the list of the boxes can\'t be had at a start: no disk is attached until it was read, and then the old boxes go first', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const a = await paidHome(w, 0);
  await w.kill();
  const over = 'c'.repeat(32);
  const first = w.lease(a);
  writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify([first, { ...first, id: over, state: 'closed', closedReason: 'missed_tick' }]));
  w.town.reboot();
  plantBox(w.town, over, false, first.homeId);
  let isListed = false;
  let lists = 0;
  w.town.before = (it) => (it.path.endsWith('/containers/json?all=1') && ++lists && !isListed ? { status: 500, json: { message: 'no' } } : undefined);
  w.town.asked.length = 0;
  await w.launch('ours');
  await w.until('it asked twice', () => lists >= 2, 10_000);
  assert.deepEqual(w.town.asked.filter((it) => it.method !== 'GET').map((it) => it.path), []);
  isListed = true;
  await w.until('A is back', () => w.town.names(true).includes(box(a)));
  assert.deepEqual(w.town.names(), [box(a)]);
  const lines = w.town.asked.map((it) => `${it.method} ${it.path}`);
  assert.ok(lines.findIndex((l) => l.startsWith('DELETE') && l.includes(over)) < lines.findIndex((l) => l.includes('create?name=charter-disk-')), lines.join('\n'));
});

test('a home can\'t be brought back for a fault of the machine\'s files, and nothing can be saved: it is not up and is not paid, and it is back once both are over', { skip, timeout: 120_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const a = await paidHome(w, 0);
  await w.kill();
  w.town.reboot();
  const file = join(w.homesDir, w.lease(a).homeId!, 'charter', 'resolv.conf');
  rmSync(file);
  mkdirSync(file);
  const { off, on } = locked(w);
  off();
  try {
    await w.start('ours');
    assert.match(w.errors, /its home is not brought back: can't write resolv\.conf/);
  } finally { on(); }
  assert.deepEqual([(await w.tick(a, 1)).status, w.charged(), w.town.names()], [503, 1, []]);
  rmSync(file, { recursive: true });
  await w.until('A is back', () => w.town.names(true).includes(box(a)), 75_000);
  assert.deepEqual([w.lease(a).state, w.lease(a).paidIntervals], ['running', 1]);
  await w.until('it can be paid on', async () => (await w.tick(a, 1)).status === 200, 5_000);
});

test('a fault of the machine\'s files alone: the TypeScript host closes the paid lease, and this one keeps it', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const a = await paidHome(w, 0);
  await w.kill();
  w.town.reboot();
  const file = join(w.homesDir, w.lease(a).homeId!, 'charter', 'resolv.conf');
  rmSync(file);
  mkdirSync(file);
  await w.start('ours');
  assert.equal(w.lease(a).state, 'running', w.errors);
  await w.kill();
  await w.start('theirs');
  assert.deepEqual([w.lease(a).state, w.lease(a).closedReason], ['closed', 'host_restart']);
});

for (const what of ['the box started', 'the box does not start'] as const) {
  test(`a first tick, ${what}, and nothing can be saved from then on: it is not charged, now or later, and the lease is closed once that can be saved`, { skip, timeout: 60_000 }, async (t) => {
    const w = await World.make(t, LONG);
    await w.start('ours');
    // The door's deposit is on the chain, so what follows are vouchers.
    const other = await paidHome(w, 1);
    const a = await awaiting(w, 0);
    const { off, on } = locked(w);
    w.town.hook = (call) => { if (call !== 'start') return undefined; off(); return what === 'the box started' ? undefined : 'no'; };
    try {
      assert.ok((await tried(w.tick(a, 0))).status >= 400);
      w.town.hook = () => undefined;
      assert.deepEqual([w.lease(a).state, w.lease(a).paidIntervals], ['running', 1], 'what is on record');
      assert.ok(w.town.boxes.has(box(a)), 'its box is there for as long as the record says that it runs');
      assert.deepEqual([(await tried(w.tick(a, 0))).status, w.charged()], [503, 1]);
      await sleep(6_000);
      assert.deepEqual([(await tried(w.tick(a, 0))).status, w.charged(), w.town.boxes.has(box(a))], [503, 1, true]);
    } finally { on(); }
    await w.until('it is closed', () => w.lease(a).state === 'closed', 15_000);
    assert.deepEqual([w.lease(a).paidIntervals, w.lease(a).paidThrough, w.charged()], [0, undefined, 1]);
    await w.until('its box and its home are gone', () => w.town.names().join() === box(other) && w.homes().length === 1);
    assert.equal((await tried(w.tick(a, 0))).status, 409);
    assert.equal(await paidHome(w, 0) !== a, true);
  });
}

test('a first tick that is not charged, and can\'t be taken back: the box stays until that is saved, and nobody pays for it meanwhile', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const a = await awaiting(w, 0);
  const { off, on } = locked(w);
  w.facilitator.reply = async (path, _, usual) => { if (path !== '/settle') return { body: await usual() }; off(); return { status: 500, body: {} }; };
  try {
    assert.notEqual((await tried(w.tick(a, 0))).status, 200);
    w.facilitator.reply = undefined;
    assert.deepEqual([w.lease(a).state, w.town.names(true)], ['running', [box(a)]]);
    assert.equal((await w.ask('POST', `/v1/leases/${a}/ticks`, { index: 0 })).status, 503);
  } finally { on(); }
  await w.until('it is closed, and its box is gone', () => w.lease(a).state === 'closed' && w.town.names().length === 0, 15_000);
  assert.deepEqual([w.lease(a).paidIntervals, w.charged()], [0, 0]);
});

test('a home that went to sleep before its uncharged first tick could be taken back: the lease is closed all the same, asleep or awake again', { skip, timeout: 90_000 }, async (t) => {
  for (const isWoken of [false, true]) {
    const w = await World.make(t, LONG);
    await w.start('ours');
    const a = await awaiting(w, 0);
    const { off, on } = locked(w);
    w.facilitator.reply = async (path, _, usual) => { if (path !== '/settle') return { body: await usual() }; off(); return { status: 500, body: {} }; };
    try { assert.notEqual((await tried(w.tick(a, 0))).status, 200); } finally { on(); }
    w.facilitator.reply = undefined;
    // The close is tried again after 5 seconds. Until then the record says that it runs, with an interval that nobody paid.
    assert.equal((await w.ask('POST', `/v1/leases/${a}/sleep`, {})).status, 200, w.errors);
    assert.equal((await w.ask('POST', `/v1/leases/${a}/ticks`, { index: 0 })).status, 503, 'whoever paid now would lose it with the close');
    assert.match(w.errors, new RegExp(`lease ${short(a)}: a tick is refused: it is not up`), 'the operator\'s watch looks for this line');
    if (isWoken) {
      await w.until('it sleeps', () => w.lease(a).sleep?.phase === 'asleep' || w.lease(a).state === 'closed', 5_000);
      assert.equal(w.lease(a).state, 'running', 'the wake is asked for before the close is tried again');
      assert.equal((await w.ask('POST', `/v1/leases/${a}/wake`, {})).status, 200);
      await w.until('it is awake', () => w.town.calls.filter((it) => it === `start ${box(a)}`).length === 2);
    }
    await w.until(`it is closed, ${isWoken ? 'awake' : 'asleep'}`, () => w.lease(a).state === 'closed', 15_000);
    assert.deepEqual([w.lease(a).paidIntervals, w.lease(a).paidThrough, w.charged()], [0, undefined, 0]);
    await w.until('its box and its home are gone', () => w.town.names().length === 0 && w.homes().length === 0);
    await w.kill();
  }
});

test('while Docker is asked about a home, it turns out that its first tick was not charged: that is not forgotten', { skip, timeout: 90_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  // One deposit pays nine ticks, so each try of the next one is a deposit, which waits for the facilitator after it was counted.
  const other = await paidHome(w, 1);
  for (let n = 1; n < 9; n++) assert.equal((await w.tick(other, n)).status, 200);
  const a = await awaiting(w, 0);
  const wait = (): { on: Promise<void>; go: () => void } => { let go!: () => void; const on = new Promise<void>((resolve) => { go = resolve; }); return { on, go }; };
  const [started, settled, looked] = [wait(), wait(), wait()];
  w.town.hook = (call) => (call === 'start' ? started.on.then(() => undefined) : undefined);
  let isSettling = false;
  w.facilitator.reply = async (path, _, usual) => { if (path !== '/settle') return { body: await usual() }; isSettling = true; await settled.on; return { status: 500, body: {} }; };
  const first = tried(w.tick(a, 0));
  await w.until('the first try starts the box', () => w.town.calls.includes(`start ${box(a)}`));
  // Its hold on the channel runs out, and a second try finds the interval counted.
  const file = recordFile(w.dataDir, ID);
  const record = JSON.parse(readFileSync(file, 'utf8')) as { pendingRequest?: { expiresAt: number } };
  assert.ok(record.pendingRequest);
  writeFileSync(file, JSON.stringify({ ...record, pendingRequest: { ...record.pendingRequest, expiresAt: Date.now() - 1 } }));
  // The door makes no second deposit before the first one can't land any more.
  w.ahead = 301_000;
  const second = tried(w.tick(a, 0));
  await w.until('the second try is at the facilitator', () => isSettling);
  const { off, on } = locked(w);
  let looks = 0;
  w.town.before = async (it) => { if (it.method === 'GET' && it.path.endsWith(`${box(a)}/json`) && ++looks === 1) await looked.on; return undefined; };
  off();
  try {
    // The box runs, that can't be saved, and the second try may still be charged: so the host looks at the box again.
    started.go();
    assert.equal((await first).status, 500);
    await w.until('Docker is asked about the box', () => looks === 1, 10_000);
    settled.go();
    assert.ok((await second).status !== 200);
    await w.until('it is known that nobody paid', () => /can't be taken back/.test(w.errors), 5_000);
    looked.go();
    await sleep(500);
  } finally { on(); }
  await w.until('it is closed', () => w.lease(a).state === 'closed', 15_000);
  assert.deepEqual([w.lease(a).paidIntervals, w.lease(a).paidThrough, w.charged()], [0, undefined, 9]);
  await w.until('its box is gone', () => w.town.names().join() === box(other));
});

for (const what of ['nobody had paid for it', 'Docker refuses to make its box'] as const) {
  test(`at a start a lease has to be closed as host_restart, since ${what}, and that can't be saved: it is not paid, and it is closed once that can be saved`, { skip, timeout: 60_000 }, async (t) => {
    const isPaid = what !== 'nobody had paid for it';
    const w = await World.make(t, LONG);
    await w.start('ours');
    const a = isPaid ? await paidHome(w, 0) : await awaiting(w, 0);
    await w.kill();
    w.town.reboot();
    // A box that nobody paid for is only made, and here it is gone.
    if (!isPaid) w.town.boxes.clear();
    w.town.hook = (call) => (call === 'create' ? 'no' : undefined);
    const { off, on } = locked(w);
    off();
    try {
      await w.start('ours');
      await w.until('it was tried', () => /can't save that it is closed/.test(w.errors), 10_000);
      assert.deepEqual([(await tried(w.tick(a, isPaid ? 1 : 0))).status, w.charged()], [503, isPaid ? 1 : 0]);
      assert.equal(w.lease(a).state, isPaid ? 'running' : 'awaiting_first_tick');
      const before = w.errors.split("can't save that it is closed").length;
      await w.until('it is tried again', () => w.errors.split("can't save that it is closed").length > before, 10_000);
    } finally { on(); }
    await w.until('it is closed', () => w.lease(a).state === 'closed', 10_000);
    assert.deepEqual([w.lease(a).closedReason, w.lease(a).paidIntervals], ['host_restart', isPaid ? 1 : 0]);
    await w.until('the disk of a paid home is kept, and the other goes', () => w.homes().length === (isPaid ? 1 : 0));
  });
}

test('a tick is let in and judged while its home goes down: it is refused, and not charged', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  await paidHome(w, 1);
  const a = await awaiting(w, 0);
  // What the chain said of the channel is forgotten, so that the facilitator is asked about a voucher too.
  const file = recordFile(w.dataDir, ID);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')) as object, onchainSyncedAt: undefined }));
  // The first of two tries is held at the facilitator until the second one has failed, and could not be taken back.
  let go!: () => void;
  const held = new Promise<void>((resolve) => { go = resolve; });
  let verified = 0;
  w.facilitator.reply = async (path, _, usual) => { const body = await usual(); if (path === '/verify' && ++verified === 1) await held; return { body }; };
  const first = tried(w.tick(a, 0));
  await w.until('it is at the facilitator', () => verified === 1);
  const { off, on } = locked(w);
  w.town.hook = (call) => { if (call !== 'start') return undefined; off(); return 'no'; };
  try {
    assert.ok((await tried(w.tick(a, 0))).status >= 400);
    // The records can be written again, so nothing but the state of the home stands in its way. The close is tried again only after some seconds.
    on();
    go();
    assert.deepEqual([await first, w.charged()], [{ status: 503, json: { error: 'not_up' } }, 1]);
  } finally { on(); }
  await w.until('it is closed', () => w.lease(a).state === 'closed', 15_000);
  assert.deepEqual([w.lease(a).paidIntervals, w.charged()], [0, 1]);
});

test('ticks come all the time while a home is brought back: each is refused and not charged, or is charged for a home that is up', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const a = await paidHome(w, 0);
  await w.kill();
  w.town.reboot();
  // The host serves with the home still down, since of this box nothing is known at first.
  let isKnown = false;
  w.town.before = (it) => (!isKnown && it.path.endsWith(`${box(a)}/json`) ? { status: 500, json: { message: 'containerd is not there' } } : undefined);
  w.town.takes = { create: 700, start: 700 };
  await w.start('ours');
  setTimeout(() => { isKnown = true; }, 1_000);
  const seen: number[] = [];
  const end = Date.now() + 30_000;
  for (let n = 1; n < 6 && Date.now() < end;) {
    const said = await w.tick(a, n);
    seen.push(said.status);
    if (said.status === 200) { assert.ok(w.town.names(true).includes(box(a)) && w.lease(a).restarts === 1, 'charged for a home that is up'); n++; } else assert.equal(said.status, 503);
    assert.deepEqual([w.charged(), w.lease(a).paidIntervals], [n, n]);
  }
  assert.ok(seen.filter((s) => s === 503).length > 20 && seen.slice(-5).every((s) => s === 200), seen.join());
  // Once it is up it does not go down again.
  assert.equal(seen.lastIndexOf(503), seen.indexOf(200) - 1);
});

test('killed right after the box started: the next host writes down when, so the home has its address and can sleep, and a job is seen to end', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  w.town.work = () => ({ ms: 6_000, code: 0, result: Buffer.from('{}') });
  await w.start('ours');
  await paidHome(w, 1);
  const kill = async (id: string): Promise<string> => {
    w.town.gate = async (when, it) => { if (when !== 'after' || !it.path.endsWith(`${box(id)}/start`)) return false; await w.kill(); return true; };
    await tried(w.tick(id, 0));
    w.town.gate = () => false;
    assert.deepEqual([w.lease(id).state, w.lease(id).startedAt, w.town.names(true).includes(box(id))], ['running', undefined, true]);
    await startAfter(w, 'ours');
    await w.payer.resyncAll();
    return id;
  };
  const home = await kill(await awaiting(w, 0));
  const job = await kill((await w.open({ image: 'charter-job-python', args: { SCRIPT: 'a' } })).json.leaseId as string);
  await w.until('the home has its address', () => w.lease(home).access);
  assert.ok(w.lease(home).startedAt! > Date.now() - 30_000);
  await w.until('the job is done', () => w.lease(job).state === 'done', 15_000);
  assert.equal(w.lease(job).outputParts, 1);
  assert.equal((await w.ask('POST', `/v1/leases/${home}/sleep`, {})).status, 200);
});

test('Docker hangs on one removal: other homes sleep and wake, and a lease that is over is closed, without waiting for it', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const [a, b, c] = [await paidHome(w, 0), await paidHome(w, 1), await paidHome(w, 2)];
  await w.kill();
  const at = Date.now();
  writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify(w.leases().map((l): Lease => (l.id === c ? { ...l, paidThrough: at + 2_000 } : l))));
  let hanging = 0;
  // It does not hang up either: there is no answer for as long as the test runs.
  w.town.hook = (call, name) => { if (call !== 'remove' || name !== box(a)) return undefined; hanging++; return new Promise(() => undefined); };
  await w.start('ours');
  assert.equal((await w.ask('POST', `/v1/leases/${a}/sleep`, {})).status, 200);
  await w.until('the removal hangs', () => hanging === 1);
  assert.equal((await w.ask('POST', `/v1/leases/${b}/sleep`, {})).status, 200);
  await w.until('B sleeps', () => w.lease(b).sleep?.phase === 'asleep', 6_000);
  assert.equal((await w.ask('POST', `/v1/leases/${b}/wake`, {})).status, 200);
  await w.until('B is awake', () => w.lease(b).sleep === undefined, 6_000);
  await w.until('C is closed, and its box is gone', () => w.lease(c).state === 'closed' && !w.town.boxes.has(box(c)), 16_000);
  assert.equal(hanging, 1);
});

test('the paid time of a home ends while Docker is asked whether its box runs: the box goes all the same', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const a = await paidHome(w, 0);
  await w.kill();
  writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify(w.leases().map((l): Lease => ({ ...l, paidThrough: Date.now() + 6_000 }))));
  let looks = 0;
  w.town.before = async (it) => {
    if (it.method !== 'GET' || !it.path.endsWith(`${box(a)}/json`)) return undefined;
    // The start can't be told, so it is asked again. That answer takes until the lease is closed, and says that the box runs.
    if (++looks === 1) return { status: 500, json: { message: 'no' } };
    if (looks === 2) await w.until('A is closed', () => w.lease(a).state === 'closed', 30_000);
    return undefined;
  };
  await w.start('ours');
  await w.until('it is closed while Docker is asked', () => looks >= 2 && w.lease(a).state === 'closed', 30_000);
  assert.equal(w.lease(a).closedReason, 'missed_tick');
  await w.until('its box is gone', () => w.town.names().length === 0, 12_000);
});

test('a world with another Docker than the stand-in does not start the TypeScript host', { skip, timeout: 20_000 }, async (t) => {
  const w = await World.make(t, {}, { socket: '/nowhere.test.sock' });
  await assert.rejects(w.launch('theirs'), /stand-in for Docker only/);
  await assert.rejects(w.start('theirs'), /stand-in for Docker only/);
});

test('the life of a home with all that can go wrong in it: the log has no id whole, and says enough of each to find it', { skip, timeout: 120_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const a = await paidHome(w, 0);
  const home = w.lease(a).homeId!;
  await w.kill();
  // The machine starts again without the disk, with a box of nobody's, a lock and a damaged record.
  w.town.reboot();
  plantBox(w.town, 'd'.repeat(32), false);
  const other = `0x${'ef'.repeat(32)}`;
  writeFileSync(recordFile(w.dataDir, other), '{');
  mkdirSync(`${recordFile(w.dataDir, other)}.lock`);
  utimesSync(`${recordFile(w.dataDir, other)}.lock`, 1, 1);
  const disk = join(w.homesDir, home, 'disk.img');
  renameSync(disk, `${disk}.away`);
  await w.start('ours');
  assert.equal((await tried(w.tick(a, 1))).status, 503);
  await w.kill();
  renameSync(`${disk}.away`, disk);
  // Docker refuses, and its words have the name of the box.
  w.town.before = (it) => (it.path.includes('/start') ? { status: 500, json: { message: `can't start charter-${a} on charter-home-${home}, sha256:${'9c'.repeat(32)}` } } : undefined);
  await w.start('ours');
  await w.until('it is given up', () => w.lease(a).state === 'closed' || /can't start/.test(w.errors), 20_000);
  w.town.before = undefined;
  const { wrote } = w;
  for (const line of [`lease ${short(a)}: a tick is refused: it is not up`, `lease ${short(a)}: its home is not brought back: home ${short(home)} in `, `can't start charter-${short(a)} on charter-home-${short(home)}, sha256:9c9c9c9c`,
    'lease dddddddd: there is a box, and no such lease on record', "can't read the record of channel 0xefefefef, so", `door https://door.example is ${DOOR.address}`]) assert.ok(wrote.includes(line), `${line}\nis not in\n${wrote}`);
  assert.deepEqual(wholeIds(wrote), []);

  // On another machine: a first tick, with a deposit, for which the facilitator has no answer.
  const v = await World.make(t, LONG);
  await v.start('ours');
  const unpaid = await awaiting(v, 1);
  v.facilitator.reply = async () => ({ status: 500, body: {} });
  assert.notEqual((await tried(v.tick(unpaid, 0))).status, 200);
  await v.until('it says of which channel', () => v.wrote.includes(`a paid tick failed on channel ${short(ID)}: `), 5_000);
  assert.deepEqual(wholeIds(v.wrote), []);
});
