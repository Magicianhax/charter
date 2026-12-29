import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { privateKeyToAccount } from 'viem/accounts';
import { coreRunsHere } from '../door/test-core.js';
import { signDoorRequest } from '../door-auth.js';
import { homeJob } from '../jobs.js';
import { freePort } from '../rattle-base/serve.js';
import { HomeStore, sweepDue } from '../host/homes.js';
import type { Lease } from '../types.js';
import { KEYS } from './leases.js';
import { ORIGIN } from './programs.js';
import { plantBox } from './town.js';
import { KINDS, World, short } from './world.js';

/** What a host does by itself: at its start, each second, and each hour. Those that take a minute or more are in rounds-slow.test.ts. */

const skip = coreRunsHere();
const HOUR = 3_600_000;
const LONG = { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '5', CHARTER_MAX_HOMES: '4', CHARTER_HOME_SLEEP_MAX: '2' };
const python = { image: 'charter-job-python', args: { SCRIPT: 'print(1)' } };
const box = (id: string): string => `charter-${id}`;

async function paidHome(w: World, key: number): Promise<string> {
  const { json } = await w.open(homeJob(KEYS[key]!));
  assert.equal(json.state, 'awaiting_first_tick', JSON.stringify(json) + w.errors);
  assert.equal((await w.tick(json.leaseId, 0)).status, 200);
  return json.leaseId as string;
}

for (const kind of KINDS) {
  test(`a start with ${kind === 'ours' ? 'this' : 'the TypeScript'} host after Docker stopped some boxes: a paid home is back, what runs is left alone, and the rest is closed`, { skip, timeout: 60_000 }, async (t) => {
    const w = await World.make(t, LONG);
    w.town.work = () => ({ ms: 60_000, code: 0 });
    await w.start('theirs');
    const [runs, stopped] = [await paidHome(w, 0), await paidHome(w, 1)];
    const waits = (await w.open(homeJob(KEYS[2]!))).json.leaseId as string;
    const jobs = [(await w.open(python)).json.leaseId as string, (await w.open(python)).json.leaseId as string];
    assert.deepEqual([w.lease(jobs[1]!).closedReason ?? w.lease(jobs[1]!).state, (await w.tick(jobs[0]!, 0)).status], ['awaiting_first_tick', 200]);
    await w.kill();
    const before = w.lease(stopped);
    w.town.boxes.get(box(stopped))!.running = false;
    w.town.boxes.get(box(jobs[0]!))!.running = false;
    w.town.calls.length = 0;
    await w.start(kind);
    const states = [runs, stopped, waits, ...jobs].map((id) => [w.lease(id).state, w.lease(id).closedReason, w.lease(id).restarts]);
    assert.deepEqual(states, [['running', undefined, 0], ['running', undefined, 1], ['closed', 'host_restart', 0], ['closed', 'host_restart', undefined], ['closed', 'host_restart', undefined]]);
    assert.deepEqual(w.town.names(true), [box(runs), box(stopped)].sort());
    assert.deepEqual(w.town.names(), [box(runs), box(stopped)].sort());
    assert.ok(!w.town.calls.some((c) => c.includes(runs)));
    assert.deepEqual([w.lease(stopped).paidIntervals, w.lease(stopped).paidThrough], [before.paidIntervals, before.paidThrough]);
    assert.deepEqual([w.wrongDisks(), w.town.twice], [[], []]);
    // The home that was never paid for is gone, and its keys can open again.
    assert.equal(w.homes().length, 2);
    assert.equal((await w.open(homeJob(KEYS[2]!))).json.state, 'awaiting_first_tick');
  });
}

test('after a start of the machine every old box goes before the first disk is attached, and each home gets its own disk', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const homes = [await paidHome(w, 0), await paidHome(w, 1), await paidHome(w, 2)];
  await w.ask('POST', `/v1/leases/${homes[2]}/sleep`, {});
  await w.until('the third sleeps', () => w.lease(homes[2]!).sleep?.phase === 'asleep');
  await w.kill();
  // A box of a lease that is over, which Docker did not remove then, and one of the home that sleeps.
  const over = 'c'.repeat(32);
  const all = w.leases();
  const first = all.find((l) => l.id === homes[0])!;
  writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify([...all, { ...first, id: over, state: 'closed', closedReason: 'missed_tick' }]));
  w.town.reboot();
  plantBox(w.town, over, false, first.homeId);
  plantBox(w.town, homes[2]!, false, w.lease(homes[2]!).homeId);
  const nobodys = 'd'.repeat(32);
  plantBox(w.town, nobodys, false);
  // Somebody else is quicker, so every number moves on by one.
  const other = join(w.dataDir, 'other.img');
  closeSync(openSync(other, 'w'));
  truncateSync(other, 1 << 20);
  w.town.attach(other);
  w.town.asked.length = 0;
  await w.start('ours');
  const lines = w.town.asked.map((it) => `${it.method} ${it.path}`);
  const removed = [homes[0]!, homes[1]!, homes[2]!, over].map((id) => lines.findIndex((l) => l === `DELETE /v1.45/containers/${box(id)}?force=1`));
  const attached = lines.findIndex((l) => l.startsWith('POST /v1.45/containers/create?name=charter-disk-'));
  const change = lines.findIndex((l) => /^(DELETE|POST) \/v1.45\/volumes/.test(l));
  assert.ok(removed.every((n) => n >= 0 && n < attached && n < change), `${removed.join()} and ${attached}, ${change}`);
  assert.deepEqual(w.town.names(), [box(homes[0]!), box(homes[1]!), box(nobodys)].sort());
  assert.match(w.errors, /lease d{8}: there is a box, and no such lease on record: left/);
  assert.deepEqual([w.wrongDisks(), w.town.twice], [[], []]);
  assert.ok(homes.every((id) => w.lease(id).state === 'running'));
  assert.equal((await w.ask('POST', `/v1/leases/${homes[2]}/wake`, {})).status, 200);
  await w.until('the third is awake', () => w.town.names(true).includes(box(homes[2]!)) && w.lease(homes[2]!).sleep === undefined);
  assert.deepEqual(w.wrongDisks(), []);
});

test('a dead box that Docker does not remove: no other home gets the device that it is on', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const [a, b] = [await paidHome(w, 0), await paidHome(w, 1)];
  await w.kill();
  w.town.reboot();
  // B's box, whose volume is on the second device, stays, and A, B and a stranger come in an order in which A gets that one.
  const other = join(w.dataDir, 'other.img');
  closeSync(openSync(other, 'w'));
  truncateSync(other, 1 << 20);
  w.town.attach(other);
  w.town.hook = (call, name) => (call === 'remove' && name === box(b) ? 'device or resource busy' : undefined);
  await w.start('ours');
  assert.deepEqual([w.lease(a).state, w.lease(b).state], ['running', 'running']);
  assert.ok(!w.town.names(true).includes(box(a)), 'A waits, since the box of B may start on its disk');
  assert.match(w.errors, new RegExp(`a box of home ${short(w.lease(b).homeId!)} may be there, and its volume is on the device of this home`));
});

test('one box of which Docker says nothing holds up nobody, and is judged once it is known', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const [a, b] = [await paidHome(w, 0), await paidHome(w, 1)];
  await w.kill();
  for (const id of [a, b]) w.town.boxes.get(box(id))!.running = false;
  let isKnown = false;
  w.town.before = (it) => (!isKnown && it.path.endsWith(`${box(a)}/json`) ? { status: 500, json: { message: 'containerd is not there' } } : undefined);
  await w.start('ours');
  assert.deepEqual([w.lease(a).state, w.lease(b).state], ['running', 'running']);
  assert.deepEqual(w.town.names(true), [box(b)]);
  await sleep(6_000);
  assert.deepEqual([w.lease(a).state, w.town.names(true)], ['running', [box(b)]]);
  isKnown = true;
  await w.until('A is back', () => w.town.names(true).includes(box(a)));
  // That is written once its box runs.
  await w.until('its restart is on record', () => w.lease(a).restarts > 0);
  assert.equal(w.lease(a).restarts, 1);
});

test('Docker gives no answer any more: no paid home is closed, nothing is judged, and all goes on once it answers', { skip, timeout: 90_000 }, async (t) => {
  const w = await World.make(t, LONG);
  w.town.work = () => ({ ms: 1_000, code: 0, result: Buffer.from('{}') });
  await w.start('ours');
  const [a, b] = [await paidHome(w, 0), await paidHome(w, 1)];
  const job = (await w.open(python)).json.leaseId as string;
  assert.equal((await w.tick(job, 0)).status, 200);
  w.town.isSilent = true;
  assert.equal((await w.ask('POST', `/v1/leases/${b}/sleep`, {})).status, 200);
  assert.equal((await w.tick(a, 1)).status, 200);
  const refused = (await w.open(homeJob(KEYS[2]!))).json;
  assert.deepEqual([refused.state, refused.closedReason, refused.error], ['closed', 'boot_failed', 'boot_failed']);
  await sleep(12_000);
  assert.equal((await w.ask('GET', '/v1/health')).status, 200);
  assert.deepEqual([a, b].map((id) => [w.lease(id).state, w.lease(id).sleep?.phase]), [['running', undefined], ['running', 'stopping']]);
  w.town.isSilent = false;
  await w.until('B sleeps', () => w.lease(b).sleep?.phase === 'asleep');
  await w.until('the job is done', () => w.lease(job).state === 'done');
  // That is saved first, and then its box goes.
  await w.until('only the box of A is left', () => w.town.names().join() === box(a));
  assert.deepEqual([w.lease(a).state, w.lease(a).paidIntervals], ['running', 2]);
});

test('a box that Docker does not remove is asked for again until it is gone', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, { ...LONG, CHARTER_INTERVAL_SECONDS: '1' });
  await w.start('ours');
  const id = await paidHome(w, 0);
  let tries = 0;
  w.town.hook = (call) => (call === 'remove' && ++tries < 3 ? 'device or resource busy' : undefined);
  await w.until('it is closed', () => w.lease(id).state === 'closed');
  assert.equal(w.homes()[0]!.paidOnce, true);
  await w.until('its box is gone', () => w.town.names().length === 0);
  assert.equal(tries, 3);
});

test('a paid home whose disk is gone: an open says boot_failed, makes no new disk, and the log says where the disk should be', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, { ...LONG, CHARTER_INTERVAL_SECONDS: '1' });
  await w.start('ours');
  const id = await paidHome(w, 0);
  await w.until('it is closed', () => w.lease(id).state === 'closed' && w.town.names().length === 0);
  const { homeId } = w.homes()[0]!;
  const folder = join(w.homesDir, homeId);
  // A second name of it, as a stop in the middle of the making leaves one.
  const left = join(folder, 'new-0123456789abcdef');
  mkdirSync(left);
  renameSync(join(folder, 'disk.img'), join(left, 'disk.img'));
  const said = (await w.open(homeJob(KEYS[0]!))).json;
  assert.deepEqual([said.state, said.closedReason, said.error], ['closed', 'boot_failed', 'boot_failed']);
  assert.ok(!existsSync(join(folder, 'disk.img')));
  assert.equal(w.homes().length, 1);
  assert.match(w.errors, new RegExp(`home ${short(homeId)} in .*: its disk is not there, and it was paid for\\. There is one at .*/${short(homeId)}/new-.*/disk\\.img`));
  assert.ok(existsSync(join(left, 'disk.img')));
});

test('a wake that fails is not billed, waits longer each time, and says why', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const id = await paidHome(w, 0);
  await w.ask('POST', `/v1/leases/${id}/sleep`, {});
  await w.until('it sleeps', () => w.lease(id).sleep?.phase === 'asleep');
  const through = w.lease(id).paidThrough!;
  w.town.hook = (call) => (call === 'start' ? 'no' : undefined);
  await w.ask('POST', `/v1/leases/${id}/wake`, {});
  const { sleep: it, paidThrough, state } = await w.until('it failed', () => (w.lease(id).sleep?.phase === 'asleep' && w.lease(id).sleep?.failures ? w.lease(id) : undefined));
  assert.deepEqual([state, paidThrough, it!.failures, it!.wakeError], ['running', through, 1, 'boot_failed']);
  assert.ok(Math.abs(it!.retryAt! - Date.now() - 60_000) < 3_000);
  assert.deepEqual(w.town.names(), []);
  w.town.hook = () => undefined;
  // To ask for it by hand does not wait.
  await w.ask('POST', `/v1/leases/${id}/wake`, {});
  const up = await w.until('it is awake', () => (w.lease(id).sleep === undefined ? w.lease(id) : undefined));
  assert.ok(up.paidThrough! < Date.now() + HOUR && up.paidThrough! > Date.now() + HOUR - 30_000);
  assert.deepEqual(w.town.names(true), [box(id)]);
  // The box is told a time before it starts, and the exact one once its wake is on record.
  await w.until('the box is told', () => Number(readFileSync(join(w.homesDir, up.homeId!, 'charter', 'paid-through'), 'utf8')) === up.paidThrough);
});

test('a home is due to wake while the records can\'t be written: it wakes as soon as they can be', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const id = await paidHome(w, 0);
  assert.equal((await w.ask('POST', `/v1/leases/${id}/sleep`, { wakeAt: Date.now() + 4_000, allowShort: true })).status, 200);
  await w.until('it sleeps', () => w.lease(id).sleep?.phase === 'asleep', 3_500);
  chmodSync(w.dataDir, 0o500);
  try {
    await w.until('the host tried', () => w.errors.includes("can't save that a home wakes"));
  } finally {
    chmodSync(w.dataDir, 0o700);
  }
  await w.until('it is awake', () => w.lease(id).sleep === undefined && w.town.names(true).includes(box(id)), 10_000);
});

test('two homes are due to wake and one place is free: the earlier one gets it', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, { ...LONG, CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '3' });
  await w.start('ours');
  const [a, b] = [await paidHome(w, 0), await paidHome(w, 1)];
  const at = Date.now();
  for (const [id, wakeAt] of [[a, at + 6_000], [b, at + 5_000]] as const) assert.equal((await w.ask('POST', `/v1/leases/${id}/sleep`, { wakeAt, allowShort: true })).status, 200);
  await w.until('both sleep', () => [a, b].every((id) => w.lease(id).sleep?.phase === 'asleep'), 4_000);
  const others = [await paidHome(w, 2), (await w.open(python)).json.leaseId as string];
  await w.until('B is awake', () => w.lease(b).sleep === undefined);
  await sleep(3_000);
  assert.deepEqual([w.lease(a).sleep?.phase, w.town.names().length], ['asleep', 3]);
  assert.equal((await w.ask('GET', '/v1/offer')).json.home.free, 0, 'a home that is due goes before a new one');
  void others;
});

test('the hourly sweep removes what the rules of the TypeScript host say, and nothing else', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const ids = [await paidHome(w, 0), await paidHome(w, 1), await paidHome(w, 2)];
  const never = (await w.open(homeJob(KEYS[3]!))).json.leaseId as string;
  await w.kill();
  const day = 24 * HOUR;
  // One is over and its time to be kept too, one is over and is still kept, one runs, and one was never paid for.
  const leases = w.leases().map((l): Lease => (l.id === ids[2] ? l : { ...l, state: 'closed', closedReason: l.id === never ? 'boot_failed' : 'missed_tick' }));
  const homes = w.homes().map((h) => {
    const l = leases.find((it) => it.homeId === h.homeId)!;
    return l.id === ids[0] ? { ...h, paidOnce: true, paidMs: HOUR, lastClosedAt: Date.now() - day - 1 } : l.id === ids[1] ? { ...h, paidOnce: true, paidMs: HOUR, lastClosedAt: Date.now() - day + HOUR } : h;
  });
  writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify(leases));
  writeFileSync(join(w.dataDir, 'homes.json'), JSON.stringify(homes));
  for (const id of [ids[0]!, ids[1]!, never]) w.town.boxes.delete(box(id));
  const due = sweepDue(new HomeStore(join(w.dataDir, 'homes.json')), new Set([w.lease(ids[2]!).homeId!]), Date.now()).map((h) => h.homeId).sort();
  assert.deepEqual(due, [w.lease(ids[0]!).homeId!, w.lease(never).homeId!].sort());
  const all = homes.map((h) => h.homeId);
  await w.start('ours', ['--test-every', '600000', '500']);
  await w.until('two are gone', () => w.homes().length === 2);
  await sleep(1_500);
  assert.deepEqual(w.homes().map((h) => h.homeId).sort(), all.filter((id) => !due.includes(id)).sort());
  for (const id of all) assert.equal(existsSync(join(w.homesDir, id, 'disk.img')), !due.includes(id));
});

const NEW_DOOR = privateKeyToAccount(`0x${'33'.repeat(32)}`);
test('the door\'s address is read again and again: a new one is let in and the old one is not, and a failure changes nothing', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  const nobody = 'f'.repeat(32);
  const path = `/v1/leases/${nobody}`;
  const old = async (): Promise<number> => (await w.ask('GET', path)).status;
  const next = async (): Promise<number> => (await fetch(`http://127.0.0.1:${w.port}${path}`, { headers: await signDoorRequest(NEW_DOOR, ORIGIN, 'GET', path, '', Date.now()) as Record<string, string> })).status;
  w.door.payer = undefined;
  await w.start('ours', ['--test-every', '200', '3600000']);
  assert.deepEqual([await old(), await next()], [401, 401]);
  w.door.payer = '0x12';
  await sleep(2_500);
  assert.equal(await old(), 401);
  w.door.payer = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
  await w.until('the door is known', async () => (await old()) === 404);
  assert.equal(await next(), 401);
  w.door.payer = NEW_DOOR.address;
  await w.until('the new one is let in', async () => (await next()) === 404);
  assert.equal(await old(), 401);
  w.door.payer = undefined;
  const { reads } = w.door;
  await w.until('it was read again', () => w.door.reads > reads + 1);
  assert.deepEqual([await old(), await next()], [401, 404]);
  assert.match(w.errors, /gave no payer address \(status 503\); keeping 0x/);
});

/** The last line in which the host says how it is, for deploy/host/switch-host.sh. */
const stateOf = (w: World): string | undefined => w.errors.match(/^charter-host: state: .*$/gm)?.at(-1)?.replace('charter-host: state: ', '');

test('the door can\'t be reached at the start, and then it can: the host asks again within seconds, and lets it in', { skip, timeout: 60_000 }, async (t) => {
  // As after a start of the machine, when the way out is not up yet. The host has its usual times here.
  const port = await freePort();
  const w = await World.make(t, { ...LONG, CHARTER_EGRESS_DOOR_PORT: String(port) });
  const path = `/v1/leases/${'f'.repeat(32)}`;
  await w.start('ours');
  assert.equal((await w.ask('GET', path)).status, 401);
  await w.until('it says so', () => stateOf(w) === 'no door is known, leases not up: 0');
  await sleep(7_000);
  assert.equal(w.errors.match(/gave no answer; keeping none/g)?.length, 1, 'and is not said again each time');
  const way = createServer((from) => { const to = connect(w.door.port, '127.0.0.1'); from.pipe(to).pipe(from); for (const it of [from, to]) it.on('error', () => { from.destroy(); to.destroy(); }); }).listen(port, '127.0.0.1');
  t.after(() => way.close());
  await w.until('the door is let in', async () => (await w.ask('GET', path)).status === 404, 12_000);
  await w.until('it says so', () => stateOf(w) === 'the door is known, leases not up: 0');
  // Known, it is asked again after 10 minutes, as before.
  const { reads } = w.door;
  await sleep(7_000);
  assert.equal(w.door.reads, reads);
});

test('how the host is, is said again as often as the homes are swept, which is each hour, though nothing changed', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours', ['--test-every', '600000', '2000']);
  const said = (): number => w.errors.match(/^charter-host: state: the door is known, leases not up: 0$/gm)?.length ?? 0;
  await w.until('it said so three times', () => said() >= 3, 15_000);
  await w.kill();
  await w.start('ours');
  await sleep(6_000);
  assert.equal(said(), 1, 'and at its usual times not each few seconds');
});
