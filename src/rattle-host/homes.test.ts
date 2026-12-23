// Homes and their disks in Rattle (rattle/host/src/homes.rt, disks.rt), against a stand-in for Docker and loop devices, and beside
// src/host/runner.ts on the same machine. disks.test.ts has the same with real devices.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreRunsHere } from '../door/test-core.js';
import { homeDisksFit, freeBytes, pendingGrowthBytes, type HomeRecord } from '../host/homes.js';
import { askHost, HOST_PROGRAM } from './ask.js';
import { GIB, Machine, NOW, diskOf, homeEnv, homes, idOf, identity, isFormatted, plant, step } from './disks.js';
import type { Env } from './boxes.js';
import type { Asked, Reply, Said } from './fake-docker.js';
import { startProgram } from './programs.js';
import { freePort } from '../rattle-base/serve.js';

const skip = coreRunsHere();
const NO_HOMES: Env = { CHARTER_MAX_HOMES: '0', CHARTER_ALLOW_IMAGES: 'charter-job-python', CHARTER_RATTLE: '' };
const [A, B, C] = [idOf(0xa1), idOf(0xb2), idOf(0xc3)];
const LIST = ['losetup', '--noheadings', '--raw', '--output', 'NAME,BACK-MAJ:MIN,BACK-INO,RO,OFFSET,SIZELIMIT,AUTOCLEAR'];

async function machine(t: TestContext, more: Env = {}): Promise<{ m: Machine; env: Env; dir: string; ask: (...it: unknown[]) => Promise<Said> }> {
  const dir = mkdtempSync(join(tmpdir(), 'charter-homes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const m = await Machine.start(t);
  // Whatever a test does, no file with a file system on it is formatted.
  t.after(() => assert.deepEqual(m.twice, []));
  const env = homeEnv(dir, more);
  return { m, env, dir, ask: (...it) => step(m.socket, env, ...it) };
}
const ok = (it: Said): unknown => { assert.ok('ok' in it, JSON.stringify(it)); return it.ok; };
const bad = (it: Said, code: string, why: RegExp): void => { assert.ok('bad' in it, JSON.stringify(it)); assert.equal(it.bad, code); assert.match(it.why, why); };
const recordsOf = (env: Env): HomeRecord[] => (existsSync(join(env.CHARTER_DATA_DIR!, 'homes.json')) ? (JSON.parse(readFileSync(join(env.CHARTER_DATA_DIR!, 'homes.json'), 'utf8')) as HomeRecord[]) : []);
/** Every file and folder below, with its mode and owner, its size, and what a small one holds. */
function tree(dir: string, at = ''): unknown[] {
  return readdirSync(join(dir, at)).sort().flatMap((name) => {
    const [path, s] = [join(at, name), lstatSync(join(dir, at, name))];
    return [[path, s.mode.toString(8), s.uid, s.gid, s.isDirectory() ? 'folder' : s.size, s.isFile() && s.size < 1000 ? readFileSync(join(dir, path), 'utf8') : ''], ...(s.isDirectory() ? tree(dir, path) : [])];
  });
}
/** The home is whole: one formatted disk on one device, the volume on it, and a record. */
function whole(m: Machine, env: Env, id: string): void {
  const disk = diskOf(env, id);
  assert.ok(isFormatted(disk));
  assert.equal(m.of(disk).length, 1);
  assert.equal(m.volumes.get(`charter-home-${id}`)?.device, m.of(disk)[0]!.name);
  assert.equal(recordsOf(env).filter((r) => r.homeId === id).length, 1);
  assert.equal(readFileSync(join(disk, '../charter/resolv.conf'), 'utf8'), 'nameserver 172.19.0.1\noptions ndots:0\n');
  assert.deepEqual(m.twice, []);
}
/** Nothing of the home is there. */
function nothing(m: Machine, env: Env, id: string, what: string): void {
  assert.equal(existsSync(join(env.CHARTER_HOME_DIR!, id)), false, `${what}: the folder`);
  assert.deepEqual([m.loops, m.volumes.size, recordsOf(env).length], [[], 0, 0], what);
}

test('a new home: what each tool is given, and what is there after', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  assert.deepEqual(ok(await ask('ensure', A, NOW)), { homeId: A, port: 22000, createdAt: NOW, paidOnce: false, shortHold: true });
  whole(m, env, A);
  const folder = join(env.CHARTER_HOME_DIR!, A);
  assert.deepEqual(readdirSync(folder).sort(), ['charter', 'disk.img']);
  assert.equal(statSync(diskOf(env, A)).size, GIB);

  const limits = (memory: number): object => ({ NanoCpus: 1e9, Memory: memory, MemorySwap: memory, PidsLimit: 64, ReadonlyRootfs: true, NetworkMode: 'none', LogConfig: { Type: 'json-file' }, RestartPolicy: { Name: 'no' } });
  const attach = (Mounts: object[]): object => ({ ...limits(268435456), Privileged: true, Mounts: [{ Type: 'bind', Source: '/dev', Target: '/dev' }, ...Mounts] });
  const [format, first, tie, last, ...more] = m.ran;
  assert.equal(more.length, 0);
  const made = format!.HostConfig.Mounts[0]!.Source;
  assert.match(made, new RegExp(`^${folder}/new-[0-9a-f]+$`));
  assert.deepEqual(format, {
    Image: 'charter-disk', User: `${process.getuid!()}:${process.getgid!()}`, AttachStdout: true, AttachStderr: true,
    Cmd: ['mkfs.ext4', '-F', '-q', '-m', '0', '-E', 'root_owner=10001:10001', '/new/disk.img'],
    HostConfig: { ...limits(536870912), CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], Mounts: [{ Type: 'bind', Source: made, Target: '/new' }] },
  });
  const root = { Image: 'charter-disk', User: '0', AttachStdout: true, AttachStderr: true };
  assert.deepEqual(first, { ...root, Cmd: LIST, HostConfig: attach([]) });
  assert.deepEqual(tie, { ...root, Cmd: ['losetup', '--find', '--show', '--nooverlap', '/disk/disk.img'], HostConfig: attach([{ Type: 'bind', Source: folder, Target: '/disk' }]) });
  assert.deepEqual(last, first);
  assert.equal(m.containers.size, 0);
  // What a stopped host left is found by these: the name of the home, and that of the folder.
  const names = new Set(m.asked.map(({ path }) => /charter-disk-[0-9a-f-]+/.exec(path)?.[0]).filter((name) => name !== undefined));
  assert.deepEqual([...names], [`charter-disk-${A}-${made.slice(-16)}`, `charter-disk-${A}`]);
});

test('a home id that is not 16 digits of lower-case hex reaches no container and no file', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  for (const id of ['', A.slice(1), `${A}0`, A.toUpperCase(), `../${A.slice(3)}`, `${A.slice(1)}/`, `${A.slice(1)}\n`, `${A.slice(1)}g`, '................']) {
    for (const it of [['ensure', id, NOW], ['remove', id, true], ['make', id], ['attach', id], ['detach', id], ['access', id], ['paidThrough', id, 5]]) bad(await ask(...it), 'bad_input', /^home id$/);
  }
  assert.deepEqual([m.asked, existsSync(env.CHARTER_HOME_DIR!)], [[], false]);
});

test('both hosts leave the same files, with the same owner and mode, and the same record', { skip }, async (t) => {
  for (const more of [{}, { CHARTER_HOME_ROOT: '1' }] as Env[]) {
    const [ours, theirs] = [await machine(t, more), await machine(t, more)];
    const { runner } = theirs.m.theirs(theirs.env);
    for (const id of [B, A]) {
      assert.deepEqual(ok(await ours.ask('ensure', id, NOW)), await runner.ensureHome(id));
      ok(await ours.ask('paidThrough', id, 1_700_000_123_456));
      await runner.writePaidThrough(id, 1_700_000_123_456.7);
      assert.deepEqual(ok(await ours.ask('access', id)), await runner.homeAccess(id));
    }
    assert.deepEqual(tree(ours.dir), tree(theirs.dir));
    assert.deepEqual(ours.m.volumes, theirs.m.volumes);
    // The options of mkfs, and the size.
    assert.deepEqual(ours.m.formats.map((f) => [f.size, f.args]), theirs.m.formats.map((f) => [f.size, f.args]));
    assert.equal(ours.m.formats[0]!.args.at(-1), more.CHARTER_HOME_ROOT ? 'root_owner=0:0' : 'root_owner=10001:10001');
  }
});

test('each host opens the homes of the other, and neither formats a disk that is there', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  const { runner } = m.theirs(env);
  const [ours, theirs] = [ok(await ask('ensure', A, NOW)), await runner.ensureHome(B)];
  const inodes = [A, B].map((id) => statSync(diskOf(env, id)).ino);
  for (let i = 0; i < 2; i++) {
    m.reboot();
    assert.deepEqual([await runner.ensureHome(A), ok(await ask('ensure', B, NOW + 1))], [ours, theirs]);
    [A, B].forEach((id) => whole(m, env, id));
    assert.deepEqual([ok(await ask('ensure', A, NOW + 1)), await runner.ensureHome(B)], [ours, theirs]);
    [A, B].forEach((id) => whole(m, env, id));
  }
  assert.deepEqual([A, B].map((id) => statSync(diskOf(env, id)).ino), inodes);
  assert.equal(m.formats.length, 2);
});

test('a disk file that is there is never formatted, whatever it holds and whether or not there is a record', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  const file = diskOf(env, A);
  mkdirSync(join(file, '..'), { recursive: true });
  // What the host in TypeScript leaves if it is stopped before it formats a disk.
  closeSync(openSync(file, 'w'));
  truncateSync(file, GIB);
  ok(await ask('ensure', A, NOW));
  await m.theirs(env).runner.ensureHome(A);
  assert.deepEqual([m.formats, isFormatted(file)], [[], false]);
  bad(await ask('make', A), 'boot_failed', /there is a disk already/);
  assert.deepEqual([m.formats, statSync(file).size], [[], GIB]);
  // Neither is anything else with that name, and no link is followed.
  rmSync(file);
  mkdirSync(file);
  bad(await ask('ensure', A, NOW), 'boot_failed', /disk\.img is not a file/);
  assert.deepEqual(m.formats, []);
});

test('a disk that comes into the place while another is made stays as it is', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  let planted = 0;
  m.before = ({ path }) => { if (path.endsWith('/start') && planted === 0) planted = plant(m, env, A); return undefined; };
  bad(await ask('ensure', A, NOW), 'boot_failed', /there is a disk already/);
  assert.equal(statSync(diskOf(env, A)).ino, planted);
  assert.equal(statSync(diskOf(env, A)).nlink, 1);
  assert.deepEqual(m.loops, []);
  ok(await ask('ensure', A, NOW));
  assert.equal(statSync(diskOf(env, A)).ino, planted);
  whole(m, env, A);
});

test('a disk that was left in the folder of an unfinished one is never formatted again', { skip }, async (t) => {
  // A host that was stopped after it gave a disk its name, and before it took away the first of its two.
  for (const hasName of [true, false]) {
    const { m, env, ask } = await machine(t);
    const ino = plant(m, env, A);
    const unfinished = join(diskOf(env, A), '../new-0123456789abcdef');
    mkdirSync(unfinished);
    linkSync(diskOf(env, A), join(unfinished, 'disk.img'));
    if (!hasName) rmSync(diskOf(env, A));
    const formats = m.formats.length;
    // Refused or not, no file that was formatted is formatted.
    await ask('make', A);
    await ask('ensure', A, NOW);
    assert.deepEqual(m.twice, []);
    ok(await ask('ensure', A, NOW));
    whole(m, env, A);
    assert.deepEqual([statSync(diskOf(env, A)).ino === ino, m.formats.length - formats], hasName ? [true, 0] : [false, 1]);
    assert.equal(existsSync(unfinished), hasName);
  }
});

test('two hosts that open one home at once: one disk is made, and never formatted after it has its name', { skip, timeout: 120_000 }, async (t) => {
  for (let round = 0; round < 15; round++) {
    const { m, env, ask } = await machine(t);
    await Promise.all([ask('ensure', A, NOW), ask('ensure', A, NOW), ask('ensure', A, NOW)]);
    const ino = existsSync(diskOf(env, A)) ? statSync(diskOf(env, A)).ino : 0;
    const formats = m.formats.length;
    ok(await ask('ensure', A, NOW));
    whole(m, env, A);
    if (ino !== 0) assert.deepEqual([statSync(diskOf(env, A)).ino, m.formats.length], [ino, formats]);
  }
});

type Failure = [string, (m: Machine, it: Asked) => Promise<Reply>];
const FAILURES: Failure[] = [
  ['500', async () => ({ status: 500, json: { message: 'no' } })],
  ['refused', async () => ({ status: 409, json: { message: 'no' } })],
  ['no answer', async () => ({ text: '' })],
  ['done, but the answer is lost', async (m, it) => { await m.reply(it); return { text: '' }; }],
];

test('a failure of any call while a home is made leaves no disk, volume, device or record, and the next open works', { skip, timeout: 240_000 }, async (t) => {
  const first = await machine(t);
  ok(await first.ask('ensure', A, NOW));
  const calls = first.m.asked.length;
  assert.ok(calls > 20, String(calls));
  for (const [name, failure] of FAILURES) {
    for (let n = 1; n <= calls; n++) {
      const { m, env, ask } = await machine(t);
      m.before = (it, at) => (at === n ? failure(m, it) : undefined);
      const said = await ask('ensure', A, NOW);
      const what = `${name}, call ${n}: ${m.asked[n - 1]!.method} ${m.asked[n - 1]!.path}`;
      if ('ok' in said) { whole(m, env, A); continue; }
      assert.equal(said.bad, 'boot_failed', what);
      nothing(m, env, A, what);
      ok(await ask('ensure', A, NOW));
      whole(m, env, A);
    }
  }
});

test('when Docker stays away after a failure, what is left is a whole disk, and the next open uses it', { skip, timeout: 120_000 }, async (t) => {
  const first = await machine(t);
  ok(await first.ask('ensure', A, NOW));
  let left = 0;
  for (let n = 1; n <= first.m.asked.length; n++) {
    const { m, env, ask } = await machine(t);
    let isAway = true;
    m.before = (_, at) => (isAway && at >= n ? { text: '' } : undefined);
    const said = await ask('ensure', A, NOW);
    bad(said, 'boot_failed', /./);
    assert.deepEqual(recordsOf(env), []);
    const file = diskOf(env, A);
    const ino = existsSync(file) ? statSync(file).ino : 0;
    if (ino !== 0) { left++; assert.ok(isFormatted(file)); bad(said, 'boot_failed', /left/); }
    isAway = false;
    ok(await ask('ensure', A, NOW));
    whole(m, env, A);
    if (ino !== 0) assert.equal(statSync(file).ino, ino);
  }
  assert.ok(left > 10, String(left));
});

/** Starts a host that does one step, and stops it dead at its call `n`: before Docker does it, or after. False if it ended before that. */
async function killedAt(m: Machine, env: Env, it: unknown[], n: number, isAfter: boolean): Promise<boolean> {
  const child = spawn(HOST_PROGRAM, ['ask', '--test-docker', m.socket], { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  const from = m.asked.length;
  let isKilled = false;
  m.before = async (asked, at) => {
    if (at !== from + n) return undefined;
    if (isAfter) await m.reply(asked);
    isKilled = true;
    child.kill('SIGKILL');
    await closed;
    return { text: '' };
  };
  const bytes = Buffer.from(JSON.stringify(['homes', Object.entries(env), 1024, [[it]]]));
  const head = Buffer.alloc(5);
  head[0] = 0x30;
  head.writeUInt32LE(bytes.length, 1);
  child.stdin.end(Buffer.concat([head, bytes]));
  child.stdout.resume();
  await closed;
  m.before = () => undefined;
  return isKilled;
}

test('a host that is stopped dead at any call while it makes a home: either host opens it after that, and no disk is formatted twice', { skip, timeout: 240_000 }, async (t) => {
  for (const isAfter of [false, true]) {
    let [n, disks] = [1, 0];
    for (; ; n++) {
      const [ours, theirs] = [await machine(t), await machine(t)];
      if (!(await killedAt(ours.m, ours.env, ['ensure', A, NOW], n, isAfter))) break;
      await killedAt(theirs.m, theirs.env, ['ensure', A, NOW], n, isAfter);
      for (const { m, env } of [ours, theirs]) {
        const file = diskOf(env, A);
        const ino = existsSync(file) ? statSync(file).ino : 0;
        // A file with the disk's name is a whole disk, at every moment.
        if (ino !== 0) { disks++; assert.ok(isFormatted(file)); }
        if (m === ours.m) ok(await step(m.socket, env, 'ensure', A, NOW));
        else await m.theirs(env).runner.ensureHome(A);
        whole(m, env, A);
        if (ino !== 0) assert.equal(statSync(file).ino, ino);
        assert.equal(m.loops.length, 1);
      }
      // Nothing of the stopped host is left with Docker, or it is found with the folder that it belongs to.
      for (const name of ours.m.containers.keys()) assert.ok(existsSync(join(ours.env.CHARTER_HOME_DIR!, A, `new-${name.slice(-16)}`)), name);
      assert.deepEqual(readdirSync(join(ours.env.CHARTER_HOME_DIR!, A)).filter((name) => name !== 'charter' && !name.startsWith('new-')), ['disk.img']);
    }
    assert.ok(n > 20 && disks > 20, `${n} ${disks}`);
  }
});

test('a host that is stopped dead at any call while it removes a home: the disk is whole or gone, and a removal or an open goes on from there', { skip, timeout: 240_000 }, async (t) => {
  for (const next of ['remove', 'ensure']) for (const isAfter of [false, true]) {
    let n = 1;
    for (; ; n++) {
      const { m, env, ask } = await machine(t);
      ok(await ask('ensure', A, NOW));
      if (!(await killedAt(m, env, ['remove', A, true], n, isAfter))) break;
      const file = diskOf(env, A);
      const ino = existsSync(file) ? statSync(file).ino : 0;
      assert.equal(recordsOf(env).length, 1);
      if (next === 'remove') { assert.equal(ok(await ask('remove', A, true)), true); nothing(m, env, A, `call ${n}`); continue; }
      ok(await ask('ensure', A, NOW));
      whole(m, env, A);
      if (ino !== 0) assert.equal(statSync(file).ino, ino);
    }
    assert.ok(n > 5, String(n));
  }
});

test('no_disk when the 3 GiB floor would be crossed once every disk is full, as the other host says', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  const { runner } = m.theirs(env);
  const other = diskOf(env, C);
  mkdirSync(join(other, '..'), { recursive: true });
  closeSync(openSync(other, 'w'));
  const free = await freeBytes(env.CHARTER_HOME_DIR!);
  // 2.5 GiB would be left for a disk of 1 GiB, and then 8.
  truncateSync(other, free - 2.5 * GIB);
  bad(await ask('ensure', A, NOW), 'no_disk', /./);
  await assert.rejects(runner.ensureHome(A), { code: 'no_disk' });
  assert.deepEqual([m.asked, existsSync(join(env.CHARTER_HOME_DIR!, A)), recordsOf(env)], [[], false, []]);
  // A home that has its disk already is not refused.
  ok(await ask('ensure', C, NOW));
  truncateSync(other, free - 8 * GIB);
  ok(await ask('ensure', A, NOW));
});

const room = async (dir: string): Promise<unknown> => { const [a] = await askHost([{ op: 'D', bytes: Buffer.from(JSON.stringify(['room', dir])) }]); return a!.ok ? JSON.parse(a!.bytes.toString()) : a!.bytes.toString(); };

test('fit is that of the other host, and does not overflow', { skip, timeout: 60_000 }, async () => {
  let seed = 12345;
  const random = (below: number): number => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return Math.floor((seed / 2 ** 31) * below); };
  const cases: [bigint, bigint, bigint][] = [];
  for (let i = 0; i < 20_000; i++) {
    const [gib, fits] = [1 + random(64), random(6)];
    const pending = random(500 * GIB);
    // Near a whole number of disks.
    cases.push([BigInt(Math.max(0, 3 * GIB + pending + fits * gib * GIB + random(3) - 1 - random(2) * random(GIB))), BigInt(pending), BigInt(gib)]);
  }
  const theirs = cases.map(([f, p, g]) => String(homeDisksFit(Number(f), Number(p), Number(g))));
  const most = 2n ** 64n - 1n;
  cases.push([most, 0n, 1n], [most, most, 1n], [0n, most, 64n], [most, 0n, most], [most, 0n, 0n], [3n * 2n ** 30n, 0n, 1n], [0n, 0n, 1n]);
  theirs.push(String((most - 3n * 2n ** 30n) / 2n ** 30n), '0', '0', '0', '0', '0', '0');
  const said = await askHost(cases.map((c) => ({ op: 'D', bytes: Buffer.from(JSON.stringify(['fit', ...c.map(String)])) })));
  assert.deepEqual(said.map((a) => JSON.parse(a.bytes.toString()) as string), theirs);
  assert.ok(new Set(theirs).size > 6);
});

test('free space and what the disks may still grow by are those of the other host', { skip }, async (t) => {
  const { dir } = await machine(t);
  const folder = join(dir, 'homes');
  assert.deepEqual(await room(folder), [null, '0']);
  mkdirSync(folder);
  const file = (id: string, size: number, holds: number): void => { mkdirSync(join(folder, id)); writeFileSync(join(folder, id, 'disk.img'), Buffer.alloc(holds, 1)); truncateSync(join(folder, id, 'disk.img'), size); };
  file(A, GIB, 100_000);
  file(B, 40 * GIB, 0);
  file(C, 5, 5);
  mkdirSync(join(folder, 'none'));
  mkdirSync(join(folder, 'folder/disk.img'), { recursive: true });
  writeFileSync(join(folder, 'plain'), 'x');
  const [free, pending] = (await room(folder)) as [string, string];
  assert.equal(Number(pending), await pendingGrowthBytes(folder));
  assert.ok(Number(pending) > 40 * GIB);
  const s = statfsSync(folder);
  assert.ok(Math.abs(Number(free) - s.bavail * s.bsize) < GIB, free);
});

test('a listed difference: a homes folder that can\'t be read makes no disk, where the other host counts no other disks', { skip: skip || (process.getuid?.() === 0 && 'root may read everything') }, async (t) => {
  const { m, env, ask } = await machine(t);
  mkdirSync(env.CHARTER_HOME_DIR!);
  chmodSync(env.CHARTER_HOME_DIR!, 0o300);
  const theirs = await pendingGrowthBytes(env.CHARTER_HOME_DIR!);
  const said = await ask('ensure', A, NOW);
  chmodSync(env.CHARTER_HOME_DIR!, 0o700);
  assert.equal(theirs, 0);
  bad(said, 'boot_failed', /free space/);
  assert.deepEqual(m.asked, []);
});

test('ports are given as by the other host, and a full range makes nothing', { skip, timeout: 60_000 }, async (t) => {
  const [ours, theirs] = [await machine(t), await machine(t)];
  const { runner } = theirs.m.theirs(theirs.env);
  const said = await homes(ours.m.socket, ours.env, [[['ensure', A, NOW], ['ensure', B, NOW], ['ensure', C, NOW], ['remove', B, true], ['ensure', idOf(4), NOW], ['ensure', B, NOW], ['ensure', A, NOW]]]);
  const ports = said[0]!.map(ok).map((r) => (r as HomeRecord).port);
  const wanted: (number | undefined)[] = [];
  for (const id of [A, B, C]) wanted.push((await runner.ensureHome(id)).port);
  await runner.removeHome(B);
  wanted.push(undefined);
  for (const id of [idOf(4), B, A]) wanted.push((await runner.ensureHome(id)).port);
  assert.deepEqual([ports, ports.slice(4)], [wanted, [22001, 22003, 22000]]);

  const full = await machine(t);
  writeFileSync(join(full.dir, 'homes.json'), JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ homeId: idOf(1000 + i), port: 22000 + i, createdAt: 1, paidOnce: true }))));
  bad(await full.ask('ensure', A, NOW), 'boot_failed', /^home port range 22000-22099 is full$/);
  assert.deepEqual([full.m.asked, existsSync(full.env.CHARTER_HOME_DIR!)], [[], false]);
});

test('after the machine started again each home gets its own disk, on whatever device it has now', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  const [volA, volB] = [`charter-home-${A}`, `charter-home-${B}`];
  ok(await ask('ensure', A, NOW));
  ok(await ask('ensure', B, NOW));
  assert.deepEqual([m.volumes.get(volA)!.device, m.volumes.get(volB)!.device], ['/dev/loop0', '/dev/loop1']);
  m.reboot();
  // B comes first, and takes the number that A's volume still names.
  ok(await ask('ensure', B, NOW));
  assert.deepEqual([m.volumes.get(volA)!.device, m.volumes.get(volB)!.device], ['/dev/loop0', '/dev/loop0']);
  ok(await ask('ensure', A, NOW));
  whole(m, env, A);
  whole(m, env, B);
  assert.equal(m.formats.length, 2);
});

test('a volume in use on another device than the disk\'s stops the open, and one on the right device does not', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  const volume = m.volumes.get(`charter-home-${A}`)!;
  volume.held = true;
  ok(await ask('ensure', A, NOW));
  volume.device = '/dev/loop7';
  bad(await ask('ensure', A, NOW), 'boot_failed', /volume.*in use/);
  assert.deepEqual([volume.device, isFormatted(diskOf(env, A))], ['/dev/loop7', true]);
  volume.held = false;
  ok(await ask('ensure', A, NOW));
  whole(m, env, A);
});

test('Docker keeping a volume on its old device though it said it was made again stops the open', { skip }, async (t) => {
  const { m, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  m.volumes.get(`charter-home-${A}`)!.device = '/dev/loop7';
  m.before = ({ method, path }) => (method === 'DELETE' && path.includes('/volumes/') ? { status: 204 } : undefined);
  bad(await ask('ensure', A, NOW), 'boot_failed', /is on \/dev\/loop7 and not on \/dev\/loop0/);
});

test('a device that is not wholly the disk\'s own stops the open', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  const file = diskOf(env, A);
  const one = { ...m.loops[0]! };
  const stops = async (loops: typeof m.loops, why: RegExp): Promise<void> => {
    m.loops = loops;
    const before = JSON.stringify([m.loops, [...m.volumes]]);
    bad(await ask('ensure', A, NOW), 'boot_failed', why);
    assert.equal(JSON.stringify([m.loops, [...m.volumes]]), before);
    // A listed difference: the other host takes the first, as it is.
    await m.theirs(env).runner.ensureHome(A);
    assert.equal(JSON.stringify([m.loops, [...m.volumes]]), before);
  };
  // Two devices with one file are two file systems that know nothing of each other.
  await stops([one, { ...one, name: '/dev/loop5' }], /attached 2 times/);
  await stops([{ ...one, ro: true }], /read-only/);
  await stops([{ ...one, offset: 512 }], /a part of it/);
  // It goes when its last user does, and its number may then be another disk's.
  await stops([{ ...one, clears: true, held: true }], /being let go/);
  // A device whose file was deleted has another inode than the file that has its name now, also when its number is the one of the volume.
  const old = { ...one, ino: one.ino + 1_000_000 };
  m.loops = [old];
  ok(await ask('ensure', A, NOW));
  assert.deepEqual(m.loops, [old, { ...one, name: '/dev/loop1' }]);
  assert.equal(m.volumes.get(`charter-home-${A}`)!.device, '/dev/loop1');
  // The same inode on another file system is another file.
  m.loops = [{ ...one, dev: '7:9' }];
  ok(await ask('ensure', A, NOW));
  assert.equal(m.volumes.get(`charter-home-${A}`)!.device, '/dev/loop1');
  assert.deepEqual(identity(file), { dev: one.dev, ino: one.ino });
});

test('a list of devices that is not understood stops the open', { skip }, async (t) => {
  for (const text of ['/dev/loop0', '/dev/loop0  5 0 0 0 0', '/dev/loop0 8:1 x 0 0 0 0', '/dev/sda 8:1 5 0 0 0 0', '/dev/loop0 8:1 5 0 0 0 0 0', 'losetup: no']) {
    const { m, ask } = await machine(t);
    const frame = Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, text.length + 1]), Buffer.from(`${text}\n`)]);
    m.before = ({ path }) => (path.includes('/logs') && m.ran.at(-1)!.Cmd[1] === '--noheadings' ? { status: 200, bytes: frame } : undefined);
    bad(await ask('ensure', A, NOW), 'boot_failed', /list of loop devices/);
  }
});

test('a home is removed whole: volume, device, folder, then record', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  // Not when what the caller says of it does not hold any more.
  assert.equal(ok(await ask('remove', A, false)), false);
  whole(m, env, A);
  const calls = m.asked.length;
  assert.equal(ok(await ask('remove', A, true)), true);
  nothing(m, env, A, 'removed');
  assert.deepEqual(m.asked.slice(calls).filter(({ path }) => path.endsWith('/start')).length, 3);
  assert.deepEqual(m.ran.slice(-3).map((r) => r.Cmd), [LIST, ['losetup', '-d', '/dev/loop0'], LIST]);
  // One that is not there is gone already.
  assert.equal(ok(await ask('remove', A, true)), true);
});

test('a listed difference: a home whose volume or device is in use is not removed, where the other host deletes its disk', { skip }, async (t) => {
  for (const which of ['volume', 'device']) {
    const { m, env, ask } = await machine(t);
    ok(await ask('ensure', A, NOW));
    const held = which === 'volume' ? m.volumes.get(`charter-home-${A}`)! : m.loops[0]!;
    held.held = true;
    bad(await ask('remove', A, true), 'boot_failed', /in use/);
    assert.ok(isFormatted(diskOf(env, A)));
    assert.equal(recordsOf(env).length, 1);
    await m.theirs(env).runner.removeHome(A);
    assert.equal(existsSync(diskOf(env, A)), false);
  }
});

test('a failure of any call while a home is removed leaves its disk and its record, or nothing, and the next removal works', { skip, timeout: 120_000 }, async (t) => {
  for (const [name, failure] of FAILURES) {
    for (let n = 1; ; n++) {
      const { m, env, ask } = await machine(t);
      ok(await ask('ensure', A, NOW));
      const from = m.asked.length;
      m.before = (it, at) => (at === from + n ? failure(m, it) : undefined);
      const said = await ask('remove', A, true);
      if ('bad' in said) { assert.ok(isFormatted(diskOf(env, A)), name); assert.equal(recordsOf(env).length, 1); assert.equal(ok(await ask('remove', A, true)), true); }
      nothing(m, env, A, `${name}, call ${n}`);
      if (m.asked.length < from + n) { assert.ok(n > 5); break; }
    }
  }
});

test('making and removing take turns, also for other homes', { skip, timeout: 120_000 }, async (t) => {
  const { m, env } = await machine(t);
  const lane = (id: string): unknown[][] => Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? ['ensure', id, NOW] : ['remove', id, true]));
  const said = await homes(m.socket, env, [lane(A), lane(A), lane(B), lane(C), [['ensure', idOf(4), NOW]], [['ensure', idOf(4), NOW]]]);
  for (const it of said.flat()) ok(it);
  assert.equal(m.overlapped, false);
  assert.deepEqual(recordsOf(env).map((r) => r.homeId), [idOf(4)]);
  whole(m, env, idOf(4));
  assert.deepEqual([m.loops.length, m.volumes.size, readdirSync(env.CHARTER_HOME_DIR!)], [1, 1, [idOf(4)]]);
  assert.deepEqual(m.formats.filter((f) => f.ino === statSync(diskOf(env, idOf(4))).ino).length >= 1, true);
});

test('the records can be read and changed during every call to Docker, and what changed meanwhile stays', { skip, timeout: 120_000 }, async (t) => {
  const { m, env, dir, ask } = await machine(t);
  ok(await ask('ensure', B, NOW));
  const from = m.asked.length;
  ok(await ask('ensure', C, NOW));
  ok(await ask('remove', C, true));
  const calls = m.asked.length - from;
  const done = join(env.CHARTER_HOME_DIR!, B, 'charter/paid-through');
  let late = 0;
  m.before = async (_, at) => {
    const n = at - from - calls;
    writeFileSync(join(dir, `go-${n}`), '');
    const until = Date.now() + 5_000;
    while ((existsSync(done) ? readFileSync(done, 'utf8') : '') !== `${n}\n`) {
      if (Date.now() > until) { late++; break; }
      await new Promise((r) => setTimeout(r, 1));
    }
    return undefined;
  };
  const other = Array.from({ length: calls }, (_, i) => [['until', join(dir, `go-${i + 1}`)], ['paid', B], ['access', B], ['paidThrough', B, i + 1]]).flat();
  const said = await homes(m.socket, env, [[['ensure', A, NOW], ['remove', A, true]], other], 1024, 110_000);
  said.flat().forEach(ok);
  assert.deepEqual([late, m.asked.length - from - calls], [0, calls]);
  // An existing home whose record changes while its disk is looked for.
  m.before = async (_, at) => { if (at === from + 2 * calls + 2) { writeFileSync(join(dir, 'now'), ''); await new Promise((r) => setTimeout(r, 200)); } return undefined; };
  writeFileSync(join(dir, 'homes.json'), readFileSync(join(dir, 'homes.json'), 'utf8').replace('"paidOnce":true', '"paidOnce":false'));
  const [first] = await homes(m.socket, env, [[['ensure', B, NOW]], [['until', join(dir, 'now')], ['paid', B]]]);
  assert.equal((ok(first![0]!) as HomeRecord).paidOnce, true);
  assert.equal(recordsOf(env)[0]!.paidOnce, true);
});

test('whether a home may go is asked when its turn has come, and not before', { skip }, async (t) => {
  const { m, env, dir, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  const from = m.asked.length;
  m.before = async (_, at) => {
    if (at !== from + 2) return undefined;
    writeFileSync(join(dir, 'one'), '');
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(join(dir, 'two'), '');
    await new Promise((r) => setTimeout(r, 300));
    return undefined;
  };
  const [, removed] = await homes(m.socket, env, [[['ensure', A, NOW]], [['until', join(dir, 'one')], ['remove', A, 'unpaid']], [['until', join(dir, 'two')], ['paid', A]]]);
  assert.equal(ok(removed![1]!), false);
  whole(m, env, A);
});

test('a record that can\'t be saved leaves nothing of a new home', { skip }, async (t) => {
  const { m, env, dir, ask } = await machine(t);
  // A folder in the way of the temporary file.
  mkdirSync(join(dir, 'homes.json.tmp-rt'));
  bad(await ask('ensure', A, NOW), 'boot_failed', /record/);
  nothing(m, env, A, 'unsaved');
  // The disk of a home whose folder was there goes, and the rest of the folder stays.
  mkdirSync(join(env.CHARTER_HOME_DIR!, A, 'hs'), { recursive: true });
  bad(await ask('ensure', A, NOW), 'boot_failed', /record/);
  assert.deepEqual([existsSync(diskOf(env, A)), existsSync(join(env.CHARTER_HOME_DIR!, A, 'hs')), m.loops, m.volumes.size], [false, true, [], 0]);
  // A disk that was there before stays.
  const ino = plant(m, env, A);
  bad(await ask('ensure', A, NOW), 'boot_failed', /record/);
  assert.equal(statSync(diskOf(env, A)).ino, ino);
});

test('a listed difference: when its record can\'t be saved, the other host leaves the disk of a new home', { skip: skip || (process.getuid?.() === 0 && 'root may write everywhere') }, async (t) => {
  const { m, env, dir, ask } = await machine(t);
  mkdirSync(env.CHARTER_HOME_DIR!);
  chmodSync(dir, 0o500);
  const said = await ask('ensure', A, NOW);
  const ours = [existsSync(diskOf(env, A)), m.loops.length, m.volumes.size];
  const theirs = await m.theirs(env).runner.ensureHome(A).then(() => 'made', () => 'failed');
  chmodSync(dir, 0o700);
  bad(said, 'boot_failed', /record/);
  assert.deepEqual([ours, theirs, existsSync(diskOf(env, A)), m.loops.length, m.volumes.size], [[false, 0, 0], 'failed', true, 1, 1]);
});

test('a listed difference: a root home whose disk had to be made again is seeded again', { skip }, async (t) => {
  const { m, env, dir, ask } = await machine(t, { CHARTER_HOME_ROOT: '1' });
  const record = { homeId: A, port: 22005, createdAt: 5, paidOnce: true, layout: 2, sys: ['charter-home'] };
  writeFileSync(join(dir, 'homes.json'), JSON.stringify([record]));
  const { sys: _, ...rest } = record;
  assert.deepEqual(ok(await ask('ensure', A, NOW)), rest);
  whole(m, env, A);
  // Not when the disk is there.
  writeFileSync(join(dir, 'homes.json'), JSON.stringify([record]));
  assert.deepEqual([ok(await ask('ensure', A, NOW)), await m.theirs(env).runner.ensureHome(A)], [record, record]);
});

test('the layout of a home that has a record stays, whatever the setting says now', { skip }, async (t) => {
  const { m, dir, ask } = await machine(t, { CHARTER_HOME_ROOT: '1' });
  writeFileSync(join(dir, 'homes.json'), JSON.stringify([{ homeId: A, port: 22005, createdAt: 5, paidOnce: true }]));
  ok(await ask('ensure', A, NOW));
  assert.equal(m.formats[0]!.args.at(-1), 'root_owner=10001:10001');
});

test('access needs a record, and a host with no homes makes none', { skip }, async (t) => {
  const { m, env, ask } = await machine(t);
  bad(await ask('access', A), 'bad_input', /no home record/);
  const none = { ...env, ...NO_HOMES };
  for (const it of [['ensure', A, NOW], ['remove', A, true], ['access', A], ['paidThrough', A, 5]]) bad(await step(m.socket, none, ...it), 'image_not_allowed', /a home image/);
  assert.deepEqual(m.asked, []);
});

test('who reads the paid time while it is written sees a whole number, and nothing else is left', { skip, timeout: 60_000 }, async (t) => {
  const { m, env, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  const lane = (from: number): unknown[][] => Array.from({ length: 300 }, (_, i) => ['paidThrough', A, from + i]);
  const [folder, seen] = [join(env.CHARTER_HOME_DIR!, A, 'charter'), new Set<string>()];
  let isOver = false;
  const writing = homes(m.socket, env, [lane(1_000_000), lane(2_000_000), lane(3_000_000)]).finally(() => { isOver = true; });
  while (!isOver) {
    if (existsSync(join(folder, 'paid-through'))) seen.add(readFileSync(join(folder, 'paid-through'), 'utf8'));
    await new Promise((r) => setImmediate(r));
  }
  (await writing).flat().forEach(ok);
  assert.ok(seen.size > 5, String(seen.size));
  for (const text of seen) assert.match(text, /^[123]000\d{3}\n$/);
  assert.deepEqual(readdirSync(folder).sort(), ['paid-through', 'resolv.conf']);
});

test('at start the host says by name that the image of the disk tools is missing, if it takes homes, and goes on', { skip }, async (t) => {
  for (const [hasHomes, isMissing] of [[true, true], [true, false], [false, true]] as const) {
    const { m, env } = await machine(t);
    m.before = ({ path }) => (isMissing && path.includes('/images/') ? { status: 404, json: { message: 'No such image: charter-disk:latest' } } : undefined);
    const { child, ended } = startProgram(['run', '--test-docker', m.socket], { ...env, ...(hasHomes ? {} : NO_HOMES), CHARTER_HOST_PORT: String(await freePort()) });
    await Promise.race([once(child.stdout!, 'data'), ended.then(({ error }) => { throw new Error(error); })]);
    child.kill('SIGKILL');
    const { error } = await ended;
    if (hasHomes && isMissing) assert.match(error, /^charter-host: there is no image charter-disk: .*\n$/);
    else assert.equal(error, '');
    assert.equal(m.asked.some(({ path }) => path === '/v1.45/images/charter-disk/json'), hasHomes);
  }
});
