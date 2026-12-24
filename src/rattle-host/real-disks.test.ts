// The guard between the tests with real disks and a machine that has disks of others (real-disks.ts), on a stand-in: no Docker, no device.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreRunsHere } from '../door/test-core.js';
import { diskOf, homeEnv, idOf, identity } from './disks.js';
import { fakeDocker, type Asked, type Reply } from './fake-docker.js';
import { MIB, RealMachine } from './real-disks.js';

const skip = coreRunsHere();
const A = idOf(0xa1);
const LIST = ['losetup', '--noheadings', '--raw', '--output', 'NAME,BACK-MAJ:MIN,BACK-INO,RO,OFFSET,SIZELIMIT,AUTOCLEAR'];

/** /dev/loop0 is a renter's, and /dev/loop1 has a disk of the test. `lines` is what losetup lists. */
async function guarded(t: TestContext): Promise<{ m: RealMachine; lines: string[]; volume: { device: string }; ran: string[]; passed: Asked[]; file: string; renter: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'charter-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = homeEnv(dir);
  const file = diskOf(env, A);
  mkdirSync(join(file, '..'), { recursive: true });
  closeSync(openSync(file, 'w'));
  truncateSync(file, MIB * 2 ** 20);
  const it = identity(file);
  const renter = `/dev/loop0 ${it.dev} ${it.ino + 1_000_000} 0 0 0`;
  const lines = [renter, `/dev/loop1 ${it.dev} ${it.ino} 0 0 0`];
  const [ran, volume]: [string[], { device: string }] = [[], { device: '/dev/loop0' }];
  const cli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    const said = (stdout: string): { code: number; stdout: string; stderr: string } => ({ code: 0, stdout, stderr: '' });
    if (args.includes('-n') && args.includes('losetup')) return said(`${lines.join('\n')}\n`);
    if (args[1] === 'inspect') return said(`${volume.device}\n`);
    ran.push(args.join(' '));
    return said('');
  };
  const { socket, asked: passed } = await fakeDocker(t, async (): Promise<Reply> => ({ status: 200, json: {} }));
  return { m: new RealMachine(dir, 'cafe0123', env, cli, socket), lines, volume, ran, passed, file, renter };
}
const create = (Cmd: string[], source = '/dev'): Asked => ({ method: 'POST', path: `/v1.45/containers/create?name=charter-disk-${A}`, body: { Image: 'charter-disk', Cmd, HostConfig: { Mounts: [{ Source: source, Target: '/x' }] } } });
const start: Asked = { method: 'POST', path: `/v1.45/containers/charter-disk-${A}/start`, body: undefined };

test('of losetup nothing passes but the commands that a home needs, word for word', { skip }, async (t) => {
  const { m, lines, ran, passed } = await guarded(t);
  const bad = [['-D'], ['--detach-all'], ['-d', '/dev/loop1', '/dev/loop0'], ['-d', '/dev/loop1', '-D'], ['--detach', '/dev/loop1'], ['-d', '-D'], ['-d'], ['-d /dev/loop1'], ['-c', '/dev/loop1'], ['--find', '--show', '/etc/passwd'],
    ['--find', '--show', '--nooverlap', '/disk/disk.img', '-D'], [...LIST.slice(1), '-D'], []].map((it) => ['losetup', ...it]);
  for (const cmd of [...bad, ['sh', '-c', 'losetup -D'], ['losetup -D'], ['mkfs.ext4', '-F', '/dev/loop0'], ['dd', 'of=/dev/loop0'], ['blockdev', '/dev/loop0']]) {
    const n = m.refused.length;
    assert.deepEqual(await m.pass(create(cmd)), { status: 500, json: { message: 'the test refuses the command' } }, cmd.join(' '));
    assert.equal(m.refused.length, n + 1);
    if (cmd[0] === 'losetup') { await assert.rejects(m.tool([], cmd), /refuses/, cmd.join(' ')); assert.equal(m.refused.length, n + 2); }
  }
  // Nor does the host in TypeScript get more.
  for (const args of [['-D'], ['--detach-all'], ['-j', '/etc/passwd'], ['--find', '--show', join(m.dir, '../x')], ['-d', '/dev/loop1', '/dev/loop0']]) await assert.rejects(m.theirs().tools.losetup(args, {}));
  assert.deepEqual([ran, passed], [[], []]);
  // What a home needs does pass.
  for (const it of [create(LIST), create(['losetup', '--find', '--show', '--nooverlap', '/disk/disk.img'], join(m.dir, 'homes', A)), create(['losetup', '-d', '/dev/loop1'])]) assert.equal(await m.wrong(it), null);
  // One that was refused fails the test that asked.
  lines.pop();
  await assert.rejects(m.end([JSON.stringify((await m.devices())[0])]), /^Error: refused: /);
});

test('a device is let go only if it has a file of the test when that happens', { skip }, async (t) => {
  const { m, lines, ran, passed, renter } = await guarded(t);
  assert.equal(await m.wrong(create(['losetup', '-d', '/dev/loop0'])), 'the device');
  assert.equal(await m.wrong(create(['losetup', '-d', '/dev/loop7'])), 'the device');
  await assert.rejects(m.detach('/dev/loop0'), /not of this test/);
  assert.deepEqual([ran, passed], [[], []]);
  // The number is the renter's by the time that the container starts.
  const mine = lines[1]!;
  assert.deepEqual(await m.pass(create(['losetup', '-d', '/dev/loop1'])), { status: 200, bytes: Buffer.from('{}') });
  lines[1] = renter.replace('loop0', 'loop1');
  assert.deepEqual(await m.pass(start), { status: 500, json: { message: 'the test refuses the device' } });
  await assert.rejects(m.detach('/dev/loop1'), /not of this test/);
  assert.deepEqual([ran.length, passed.length], [0, 1]);
  // One that goes when its last user does may be gone, and its number another's, at any moment.
  lines[1] = mine.replace(/0$/, '1');
  assert.deepEqual(await m.pass(start), { status: 500, json: { message: 'the test refuses the device' } });
  await assert.rejects(m.detach('/dev/loop1'), /goes by itself/);
  // The test's own.
  lines[1] = mine;
  await m.pass(start);
  assert.deepEqual(passed.map(({ path }) => path.split('/').at(-1)!.split('?')[0]), ['create', 'start', 'wait']);
  await m.detach('/dev/loop1');
  assert.equal(ran.length, 1);
  assert.match(ran[0]!, / losetup -d \/dev\/loop1$/);
});

test('nothing is mounted, and no volume made, on a device of another', { skip }, async (t) => {
  const { m, volume, ran, passed } = await guarded(t);
  const make = (device: string, Name = `charter-home-${A}`): Asked => ({ method: 'POST', path: '/v1.45/volumes/create', body: { Name, DriverOpts: { device } } });
  for (const device of ['/dev/loop0', '/dev/loop7', '/dev/sda']) assert.equal(await m.wrong(make(device)), 'the volume');
  assert.equal(await m.wrong(make('/dev/loop1')), null);
  await assert.rejects(m.inBox(A, 'true'), /not of this test/);
  await assert.rejects(m.hold(A), /not of this test/);
  assert.deepEqual([ran, passed], [[], []]);
  volume.device = '/dev/loop1';
  await m.inBox(A, 'true');
  assert.equal(ran.length, 1);
  // Names of the run, so never a renter's volume.
  assert.match(ran[0]!, new RegExp(`src=charter-stage3-t9-home-${A}-cafe0123,`));
});

test('no folder and no file but those of the test', { skip }, async (t) => {
  const { m, ran, passed } = await guarded(t);
  const attach = ['losetup', '--find', '--show', '--nooverlap', '/disk/disk.img'];
  for (const source of ['/home/charter/.local/share/charter/homes/0011223344556677', '/', m.dir, `${m.dir}/../x`]) assert.equal(await m.wrong(create(attach, source)), 'the folder', source);
  for (const path of ['/etc/passwd', `${m.dir}/../x`]) await assert.rejects(m.attach(path));
  for (const [method, path] of [['DELETE', '/v1.45/volumes/charter-home-x'], ['POST', '/v1.45/volumes/prune'], ['POST', '/v1.45/containers/prune'], ['DELETE', '/v1.45/containers/charter-00112233445566778899aabbccddeeff?force=1'], ['POST', '/v1.45/containers/charter-caddy/stop']]) {
    assert.equal(await m.wrong({ method: method!, path: path!, body: undefined }), 'the call', path);
  }
  assert.deepEqual([ran, passed], [[], []]);
});

test('the clean-up lets go of the test\'s own device alone, and says so if one stays', { skip }, async (t) => {
  const { m, lines, ran, file, renter } = await guarded(t);
  // The stand-in keeps the device: it stays in the list.
  await assert.rejects(m.end([]), /still attached/);
  assert.deepEqual(ran.filter((it) => it.includes('losetup')).map((it) => it.split('losetup')[1]), [' -d /dev/loop1']);
  // Now it is gone, and the renter's is as it was.
  lines.pop();
  ran.length = 0;
  identity(file);
  const [name, dev, ino] = renter.split(' ');
  await m.end([JSON.stringify({ name, dev, ino: Number(ino), ro: false, clears: false })]);
  assert.deepEqual(ran.filter((it) => it.includes('losetup')), []);
});
