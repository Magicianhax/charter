// A whole host with web names on a real Docker: a real home under gVisor, reached through the port that Docker publishes. The first test is what keeps it from everything
// else on that machine (RealWebTown in real-town.ts), on a stand-in: no Docker, no device, no port.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, truncateSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreRunsHere } from '../door/test-core.js';
import { diskOf, homeEnv, idOf, identity } from './disks.js';
import { fakeDocker, realSkip, type Asked, type Reply } from './fake-docker.js';
import { MIB } from './real-disks.js';
import { RealWebTown, WEB_PORT } from './real-town.js';
import { call, up, webHost } from './webs.js';

const skip = coreRunsHere();
const FOLDER = '/home/tenant/charter-public';

test('a box gets the port of its web server on 127.0.0.1 and no other', { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = homeEnv(dir);
  const mine = idOf(0xa1);
  const file = diskOf(env, mine);
  mkdirSync(join(file, '..'), { recursive: true });
  closeSync(openSync(file, 'w'));
  truncateSync(file, MIB * 2 ** 20);
  const it = identity(file);
  const cli = async (args: string[]) => ({ code: 0, stderr: '', stdout: args.includes('losetup') ? `/dev/loop1 ${it.dev} ${it.ino} 0 0 0\n` : args[1] === 'inspect' ? '/dev/loop1\n' : '' });
  const { socket, asked: passed } = await fakeDocker(t, async (): Promise<Reply> => ({ status: 200, json: {} }));
  const m = new RealWebTown(dir, 'cafe0123', env, cli, socket);
  const id = 'a'.repeat(32);
  const ask = async (method: string, path: string, body?: unknown): Promise<number> => (await m.pass({ method, path: `/v1.45${path}`, body } as Asked) as { status: number }).status;
  const web = [{ HostIp: '127.0.0.1', HostPort: String(WEB_PORT) }];
  const ssh = [{ HostIp: '8.8.8.8', HostPort: '22000' }];
  const box = (PortBindings: unknown, more: Record<string, unknown> = {}) => ({ Image: 'charter-home', ExposedPorts: { '2222/tcp': {}, '8080/tcp': {} }, HostConfig: { PortBindings, Runtime: 'runsc', NetworkMode: 'charter-home', RestartPolicy: { Name: 'unless-stopped' }, Mounts: [{ Type: 'volume', Source: `charter-home-${mine}`, Target: '/home/tenant' }], ...more } });
  const at = (HostIp: unknown, HostPort: unknown) => ({ '2222/tcp': ssh, '8080/tcp': [{ HostIp, HostPort }] });
  const bad: Array<[string, unknown]> = [
    ['every address', at('0.0.0.0', String(WEB_PORT))], ['every address, by no name', at('', String(WEB_PORT))], ['no address', { '8080/tcp': [{ HostPort: String(WEB_PORT) }] }], ['IPv6', at('::', String(WEB_PORT))], ['another of this machine', at('127.0.0.2', String(WEB_PORT))],
    ['the live host\'s port', at('127.0.0.1', '7401')], ['a port for SSH', at('127.0.0.1', '22000')], ['any port', at('127.0.0.1', '')], ['a range', at('127.0.0.1', '23000-23010')], ['a number', at('127.0.0.1', WEB_PORT)],
    ['two', { '8080/tcp': [...web, { HostIp: '0.0.0.0', HostPort: '1' }] }], ['one more', { '8080/tcp': web, '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '80' }] }], ['another in the box', { '80/tcp': web }], ['UDP', { '8080/udp': web }], ['none', undefined], ['SSH alone', { '2222/tcp': ssh }],
  ];
  for (const [about, ports] of bad) assert.equal(await ask('POST', `/containers/create?name=charter-${id}`, box(ports)), 500, about);
  for (const [about, more] of [['another runtime', { Runtime: 'runc' }], ['none', { Runtime: undefined }], ['all ports', { PublishAllPorts: true }], ['all rights', { Privileged: true }]] as const) assert.equal(await ask('POST', `/containers/create?name=charter-${id}`, box({ '8080/tcp': web }, more)), 500, about);
  // Nor its files, before it was made here, nor those of another.
  assert.equal(await ask('GET', `/containers/charter-${id}/archive?path=${FOLDER}`), 404);
  assert.equal(passed.length, 0);

  assert.equal(await ask('POST', `/containers/create?name=charter-${id}`, box({ '2222/tcp': ssh, '8080/tcp': web })), 200);
  const { HostConfig, ExposedPorts } = passed.at(-1)!.body as { HostConfig: Record<string, unknown>; ExposedPorts: unknown };
  assert.deepEqual([HostConfig.PortBindings, ExposedPorts, HostConfig.NetworkMode, HostConfig.Runtime, HostConfig.RestartPolicy], [{ '8080/tcp': web }, { '8080/tcp': {} }, 'charter-stage3-t9-net-cafe0123', 'runsc', { Name: 'no' }]);
  assert.ok(!JSON.stringify(passed.at(-1)!.body).includes('22000'));
  assert.equal(await ask('GET', `/containers/charter-${id}/archive?path=${FOLDER}`), 200);
  assert.equal(passed.at(-1)!.path, `/v1.45/containers/charter-stage3-t9-box-${id}-cafe0123/archive?path=${FOLDER}`);
  const n = passed.length;
  for (const path of [`/containers/charter-${id}/archive?path=/etc`, `/containers/charter-${id}/archive?path=${FOLDER}/../..`, `/containers/charter-${'b'.repeat(32)}/archive?path=${FOLDER}`]) assert.notEqual(await ask('GET', path), 200, path);
  assert.notEqual(await ask('PUT', `/containers/charter-${id}/archive?path=${FOLDER}`), 200);
  assert.equal(passed.length, n);
});

test('a real home at its web name: its own server, its published files, and a takedown that cuts a download', {
  skip: skip || realSkip() || (process.env.CHARTER_REAL_WEB === '1' ? false : 'needs CHARTER_REAL_WEB=1, and the network of the machine'), timeout: 240_000,
}, async (t) => {
  const m = await RealWebTown.start(t);
  const { w, port } = await webHost(t, 'ours', ['--test-gib', String(MIB * 2 ** 20)], { CHARTER_DATA_DIR: join(m.dir, 'data'), CHARTER_HOME_DIR: join(m.dir, 'homes'), CHARTER_RUNTIME: 'runsc' }, m);
  const a = await up(w, 0);
  const box = `charter-${a.id}`;
  assert.equal(a.port, WEB_PORT);
  assert.deepEqual(await m.ports(box), { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(WEB_PORT) }] });
  assert.match(await m.inside(box, 'cat /proc/version'), /gvisor/i, 'it runs under gVisor');

  // The home's own server, a real one. Nothing answers before it is there.
  assert.equal((await call(port, a.name)).status, 502);
  await m.inside(box, `mkdir -p /home/tenant/www && cd /home/tenant/www && echo from the box > index.html && head -c 30000000 /dev/zero > large && (nohup python3 -m http.server 8080 > /dev/null 2>&1 &)`);
  await w.until('it answers', async () => (await call(port, a.name)).status === 200, 20_000);
  const own = await call(port, a.name);
  assert.deepEqual([own.body, /^SimpleHTTP/.test(String(own.headers.server))], ['from the box\n', true]);
  assert.equal((await call(port, a.name, { path: '/large' })).body.length, 30_000_000);

  // Taken down while a client takes the large file slowly.
  let [got, isOver] = [0, false];
  const slow = request({ host: '127.0.0.1', port, path: '/large', headers: { host: a.name }, agent: false }, (res) => {
    res.on('data', (part: Buffer) => { got += part.length; res.pause(); setTimeout(() => res.resume(), 50); });
    res.on('error', () => undefined).on('close', () => { isOver = true; });
  }).on('error', () => { isOver = true; });
  slow.end();
  await w.until('it comes', () => got > 0);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(isOver, false);
  const at = Date.now();
  assert.equal((await w.ask('POST', `/v1/leases/${a.id}/web`, { web: false })).status, 200);
  // Until the box has let go of it too: no connection is left at its port. Then what Linux holds still comes to the client.
  await w.until('the box is let go', async () => (await m.inside(box, "awk 'NR > 1 && $2 ~ /:1F90$/ && $4 == \"01\"' /proc/net/tcp /proc/net/tcp6 | wc -l")) === '0', 5_000);
  const ms = Date.now() - at;
  assert.ok(ms <= 5_000, `${ms} ms`);
  await w.until('the client sees the end', () => isOver, 60_000);
  assert.ok(got < 30_000_000, `${got} bytes`);
  assert.deepEqual([(await call(port, a.name)).status, (await call(port, a.name)).body], [404, 'This home has no web address.\n']);

  // Published files, by the archive that Docker makes: a link in it is not followed.
  await m.inside(box, `mkdir -p ${FOLDER}/docs && cd ${FOLDER} && echo published > index.html && echo page > docs/index.html && echo no > .hidden && ln -s /etc/passwd passwd && head -c 2000000 /dev/zero > large.bin`);
  assert.equal((await w.ask('POST', `/v1/leases/${a.id}/web`, { web: 'static' })).status, 200);
  // The host looked while nothing answered at first, and knows for 10 seconds that nothing was published.
  await w.until('it is read again', async () => (await call(port, a.name)).status === 200, 15_000);
  const answers: Array<[string, number, number]> = [];
  for (const path of ['/', '/docs/', '/large.bin', '/.hidden', '/passwd']) { const it = await call(port, a.name, { path }); answers.push([path, it.status, it.status === 200 ? it.body.length : 0]); }
  assert.deepEqual(answers, [['/', 200, 10], ['/docs/', 200, 5], ['/large.bin', 200, 2_000_000], ['/.hidden', 404, 0], ['/passwd', 404, 0]]);
  t.diagnostic(`cut after ${ms} ms, with ${got} bytes at the client`);
  assert.deepEqual(m.refused, []);
  await w.kill();
});
