// A whole host on a real Docker, of which it sees only what is its own (real-town.ts). The first test is that guard, on a stand-in: no Docker, no device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import { diskOf, homeEnv, idOf, identity } from './disks.js';
import { fakeDocker, realSkip, type Asked, type Reply } from './fake-docker.js';
import { KEYS } from './leases.js';
import { MIB } from './real-disks.js';
import { RealTown } from './real-town.js';
import { World } from './world.js';

/** What a renter had on the machine when this was written, by name. */
const RENTER = { box: 'charter-00112233445566778899aabbccddeeff', volume: 'charter-home-0011223344556677', home: '0011223344556677' };

test('a whole host sees no box of another, and can\'t touch one, nor a volume or a device', { skip: coreRunsHere() }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = homeEnv(dir);
  const mine = idOf(0xa1);
  const file = diskOf(env, mine);
  mkdirSync(join(file, '..'), { recursive: true });
  closeSync(openSync(file, 'w'));
  truncateSync(file, MIB * 2 ** 20);
  const it = identity(file);
  // /dev/loop0 is the renter's, and each volume is on the device that `on` says.
  const on: Record<string, string> = { [`charter-stage3-t9-home-${mine}-cafe0123`]: '/dev/loop1' };
  const cli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    ({ code: 0, stderr: '', stdout: args.includes('losetup') ? `/dev/loop0 ${it.dev} ${it.ino + 1_000_000} 0 0 0\n/dev/loop1 ${it.dev} ${it.ino} 0 0 0\n` : args[1] === 'inspect' ? `${on[args.at(-1)!] ?? '/dev/loop0'}\n` : '' });
  const id = 'a'.repeat(32);
  const ours = `charter-stage3-t9-box-${id}-cafe0123`;
  const { socket, asked: passed } = await fakeDocker(t, async (asked): Promise<Reply> =>
    ({ status: 200, json: asked.path.endsWith('json?all=1') ? [{ Names: [`/${RENTER.box}`] }, { Names: ['/charter-caddy'] }, { Names: [`/${ours}`] }, { Names: [`/charter-stage3-t9-box-${id}-00000000`] }] : {} }));
  const m = new RealTown(dir, 'cafe0123', env, cli, socket);
  const ask = async (method: string, path: string, body?: unknown): Promise<Reply> => m.pass({ method, path: `/v1.45${path}`, body } as Asked);
  const lines = (): string[] => passed.map((a) => `${a.method} ${a.path}`);

  // The renter's box: no call of any kind gets to Docker.
  for (const [method, tail] of [['DELETE', '?force=1'], ['DELETE', ''], ['POST', '/start'], ['POST', '/wait'], ['POST', '/stop'], ['POST', '/kill'], ['GET', '/json'], ['GET', '/logs'], ['POST', '/exec']] as const) {
    assert.equal((await ask(method, `/containers/${RENTER.box}${tail}`) as { status?: number }).status, 404, `${method} ${tail}`);
  }
  assert.deepEqual(lines(), []);
  for (const [method, path] of [['DELETE', '/containers/charter-caddy?force=1'], ['POST', '/containers/prune'], ['POST', '/volumes/prune'], ['GET', '/volumes'], ['DELETE', '/images/charter-home'], ['POST', `/containers/${ours}/start`], ['DELETE', '/volumes/charter-caddy-data']] as const) {
    assert.equal((await ask(method, path) as { status?: number }).status, 500, path);
  }
  assert.deepEqual(lines(), []);
  // Not in the list either, before there is a box of ours and after.
  assert.deepEqual(await ask('GET', '/containers/json?all=1'), { status: 200, json: [] });

  const box = (home: string, more: Record<string, unknown> = {}) => ({ Image: 'charter-home', HostConfig: { PortBindings: { '22/tcp': [{ HostIp: '0.0.0.0', HostPort: '22000' }] }, NetworkMode: 'charter-home', Mounts: [{ Type: 'volume', Source: `charter-home-${home}`, Target: '/home/tenant' }], ...more } });
  const n = passed.length;
  const bad: Array<[string, unknown]> = [
    ['its volume', box(RENTER.home)], ['a device', box(mine, { Devices: [{}] })], ['all rights', box(mine, { Privileged: true })], ['the processes of the machine', box(mine, { PidMode: 'host' })], ['those of another box', box(mine, { IpcMode: `container:${RENTER.box}` })], ['its mounts', box(mine, { VolumesFrom: [RENTER.box] })], ['a folder', box(mine, { Binds: ['/home/charter:/x'] })], ['a way out', box(mine, { Binds: [`${dir}/../x:/x`] })],
    ['a bind for a volume', box(mine, { Mounts: [{ Type: 'bind', Source: '/', Target: '/x' }] })], ['another volume', box(mine, { Mounts: [{ Type: 'volume', Source: 'charter-caddy-data', Target: '/x' }] })], ['another image', { ...box(mine), Image: 'caddy:2.10.2' }],
  ];
  for (const [about, body] of bad) assert.equal((await ask('POST', `/containers/create?name=charter-${id}`, body) as { status?: number }).status, 500, about);
  assert.equal(passed.length, n);

  // One of ours, with a name of this run, no port and no network.
  await ask('POST', `/containers/create?name=charter-${id}`, box(mine));
  const made = passed.at(-1)!;
  assert.equal(made.path, `/v1.45/containers/create?name=${ours}`);
  const { HostConfig } = made.body as { HostConfig: Record<string, unknown> };
  assert.deepEqual([HostConfig.PortBindings, HostConfig.NetworkMode, (HostConfig.Mounts as { Source: string }[])[0]!.Source], [undefined, 'none', `charter-stage3-t9-home-${mine}-cafe0123`]);
  assert.deepEqual(await ask('GET', '/containers/json?all=1'), { status: 200, json: [{ Names: [`/charter-${id}`] }] });
  await ask('POST', `/containers/charter-${id}/start`);
  assert.equal(lines().at(-1), `POST /v1.45/containers/${ours}/start`);
  // Its device has become the renter's since: it does not start.
  on[`charter-stage3-t9-home-${mine}-cafe0123`] = '/dev/loop0';
  const before = passed.length;
  assert.equal((await ask('POST', `/containers/charter-${id}/start`) as { status?: number }).status, 500);
  assert.equal(passed.length, before);
  await ask('DELETE', `/containers/charter-${id}?force=1`);
  assert.equal(lines().at(-1), `DELETE /v1.45/containers/${ours}?force=1`);
  assert.ok(!lines().some((l) => l.includes(RENTER.box.slice(8)) || l.includes(RENTER.home) || l.includes('caddy')), lines().join('\n'));
});

test('a home on a real Docker: open, paid, asleep, awake, brought back after its box stopped, and closed', { skip: coreRunsHere() || realSkip(), timeout: 240_000 }, async (t) => {
  const m = await RealTown.start(t);
  const w = await World.make(t, { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_DATA_DIR: join(m.dir, 'data'), CHARTER_HOME_DIR: join(m.dir, 'homes'), CHARTER_RUNTIME: '' }, m);
  const more = ['--test-gib', String(MIB * 2 ** 20)];
  await w.start('ours', more);
  const began = Date.now();
  const { json } = await w.open(homeJob(KEYS[0]!));
  // It may take 2 seconds more than by the TypeScript host. If it takes less than that in all, it does not.
  const took = Date.now() - began;
  t.diagnostic(`a new home was opened in ${took} ms`);
  assert.equal(json.state, 'awaiting_first_tick', JSON.stringify(json) + w.errors + m.refused.join('\n'));
  const id = json.leaseId as string;
  const box = `charter-${id}`;
  assert.equal((await w.tick(id, 0)).status, 200, w.errors);
  await m.inside(box, 'echo here > /home/tenant/note && sync');
  const isRunning = async (): Promise<boolean> => m.inside(box, 'cat /home/tenant/note').then((it) => it === 'here', () => false);

  assert.equal((await w.ask('POST', `/v1/leases/${id}/sleep`, {})).status, 200);
  await w.until('it sleeps', () => w.lease(id).sleep?.phase === 'asleep', 60_000);
  assert.equal(await isRunning(), false);
  assert.equal((await w.ask('POST', `/v1/leases/${id}/wake`, {})).status, 200);
  await w.until('it is awake', () => w.lease(id).sleep === undefined, 60_000);
  assert.equal(await isRunning(), true, 'with what it had');

  await w.kill();
  await m.stop(box);
  await w.start('ours', more);
  await w.until('it is back', isRunning, 60_000);
  assert.deepEqual([w.lease(id).restarts, w.lease(id).paidIntervals], [1, 1]);

  // A first tick that is not charged: the lease goes, and with it its box, its volume and its disk.
  const { json: next } = await w.open(homeJob(KEYS[1]!));
  await w.until('it is closed, since nobody paid', () => w.lease(next.leaseId as string).state === 'closed', 120_000);
  await w.until('its home is gone', () => w.homes().length === 1, 30_000);
  assert.equal(await isRunning(), true);
  assert.deepEqual(m.refused, []);
});
