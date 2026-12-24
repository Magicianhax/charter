// Homes and their disks on real loop devices, volumes and Docker, with disks of 64 MiB (real-disks.ts says what they may touch). Only with
// CHARTER_REAL_DOCKER=1. homes.test.ts has the rest, on a stand-in.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { coreRunsHere } from '../door/test-core.js';
import { HOST_PROGRAM } from './ask.js';
import type { Env } from './boxes.js';
import { NOW, diskOf, homes, idOf, isFormatted } from './disks.js';
import { realSkip, type Said } from './fake-docker.js';
import { MIB, RealMachine } from './real-disks.js';

const skip = coreRunsHere() || realSkip();
const [A, B] = [idOf(0xa1), idOf(0xb2)];
const ok = (it: Said): unknown => { assert.ok('ok' in it, JSON.stringify(it)); return it.ok; };
const bad = (it: Said, why: RegExp): void => { assert.ok('bad' in it, JSON.stringify(it)); assert.equal(it.bad, 'boot_failed'); assert.match(it.why, why); };
async function machine(t: TestContext, more: Env = {}): Promise<{ m: RealMachine; ask: (...it: unknown[]) => Promise<Said> }> {
  const m = await RealMachine.start(t, more);
  return { m, ask: async (...it) => (await homes(m.socket, m.env, [[it]], MIB))[0]![0]! };
}
/** The home is whole: one device, which its volume is on. */
async function whole(m: RealMachine, id: string): Promise<string> {
  const devices = await m.of(diskOf(m.env, id));
  assert.equal(devices.length, 1);
  assert.deepEqual([devices[0]!.ro, devices[0]!.clears], [false, false]);
  assert.equal(await m.deviceOfVolume(id), devices[0]!.name);
  return devices[0]!.name;
}

test('a disk keeps its files when its device number goes to another disk, and the volume follows', { skip, timeout: 120_000 }, async (t) => {
  const { m, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  const first = await whole(m, A);
  await m.inBox(A, 'echo mine > /disk/file; sync');
  assert.equal(ok(await ask('detach', A)), true);
  assert.deepEqual(await m.of(diskOf(m.env, A)), []);
  ok(await ask('make', B));
  // The first free number.
  assert.equal(ok(await ask('attach', B)), first);
  assert.equal(await m.deviceOfVolume(A), first);
  ok(await ask('ensure', A, NOW));
  const second = await whole(m, A);
  assert.notEqual(second, first);
  assert.equal(await m.inBox(A, 'cat /disk/file; stat -c %u:%g /disk'), 'mine\n10001:10001');
  ok(await ask('ensure', B, NOW));
  assert.equal(await whole(m, B), first);
  assert.equal(await m.inBox(B, 'ls /disk'), 'lost+found');
  t.diagnostic(`${first}, then ${second}`);
});

test('a volume in use on the wrong device stops the open, and no file of either home changes', { skip, timeout: 120_000 }, async (t) => {
  const { m, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  await m.inBox(A, 'echo a > /disk/file');
  const first = await whole(m, A);
  ok(await ask('detach', A));
  ok(await ask('ensure', B, NOW));
  assert.equal(await whole(m, B), first);
  await m.inBox(B, 'echo b > /disk/file');
  // A's volume still names the number that is B's now, and a box has it.
  const free = await m.hold(A);
  bad(await ask('ensure', A, NOW), /in use/);
  assert.equal(await m.deviceOfVolume(A), first);
  await free();
  ok(await ask('ensure', A, NOW));
  assert.deepEqual([await m.inBox(A, 'cat /disk/file'), await m.inBox(B, 'cat /disk/file')], ['a', 'b']);
  assert.notEqual(await whole(m, A), await whole(m, B));
});

test('each of the two hosts opens a home that the other made', { skip, timeout: 180_000 }, async (t) => {
  for (const more of [{}, { CHARTER_HOME_ROOT: '1' }] as Env[]) {
    const { m, ask } = await machine(t, more);
    const { runner } = m.theirs();
    const ours = ok(await ask('ensure', A, NOW));
    const theirs = await runner.ensureHome(B);
    await m.inBox(A, 'echo ours > /disk/file');
    await m.inBox(B, 'echo theirs > /disk/file');
    // As after a start of the machine: nothing is attached.
    for (const id of [A, B]) await m.detach(await whole(m, id));
    assert.deepEqual([ok(await ask('ensure', B, NOW + 1)), await runner.ensureHome(A)], [theirs, ours]);
    assert.deepEqual([await m.inBox(A, 'cat /disk/file'), await m.inBox(B, 'cat /disk/file')], ['ours', 'theirs']);
    assert.notEqual(await whole(m, A), await whole(m, B));
    // And while both are attached.
    assert.deepEqual([ok(await ask('ensure', A, NOW + 1)), await runner.ensureHome(B)], [ours, theirs]);
    // The file systems are the same but for what is of one alone.
    for (const id of [A, B]) await m.detach(await whole(m, id));
    const shown: string[] = [];
    for (const id of [A, B]) {
      const at = ['--user', '0', '-v', `${join(diskOf(m.env, id), '..')}:/home:ro`];
      await m.must(at, ['e2fsck', '-fn', '/home/disk.img']);
      shown.push((await m.must(at, ['dumpe2fs', '-h', '/home/disk.img'])).split('\n').filter((line) => !/UUID|Hash Seed|time|created|checked|writes|Checksum|Free|Mount count|checksum|Journal sequence/i.test(line)).join('\n'));
    }
    assert.equal(shown[0], shown[1]);
    assert.match(shown[0]!, /Reserved block count: +0/);
    // Each removes one that the other made.
    ok(await ask('ensure', B, NOW));
    await runner.ensureHome(A);
    assert.equal(ok(await ask('remove', B, true)), true);
    await runner.removeHome(A);
    assert.deepEqual([(await m.devices()).filter((d) => m.isMine(d)), readdirSync(m.env.CHARTER_HOME_DIR!)], [[], []]);
  }
});

test('a device that is not wholly the disk\'s own stops the open', { skip, timeout: 180_000 }, async (t) => {
  const { m, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  const file = diskOf(m.env, A);
  const first = await whole(m, A);
  const second = await m.attach(file);
  assert.notEqual(second, first);
  bad(await ask('ensure', A, NOW), /attached 2 times/);
  await m.detach(first);
  // The one that is left has another number than the volume says.
  ok(await ask('ensure', A, NOW));
  assert.equal(await whole(m, A), second);

  await m.detach(second);
  const readOnly = await m.attach(file, '--read-only');
  bad(await ask('ensure', A, NOW), /read-only/);
  await m.detach(readOnly);
  const part = await m.attach(file, '--offset', '1048576');
  bad(await ask('ensure', A, NOW), /a part of it/);
  await m.detach(part);

  // Let go while a box has it: Linux keeps it until the box is gone, and gives its number away then.
  ok(await ask('ensure', A, NOW));
  const held = await whole(m, A);
  const free = await m.hold(A);
  bad(await ask('detach', A), /in use/);
  bad(await ask('ensure', A, NOW), /being let go/);
  await free();
  assert.deepEqual(await m.of(file), []);
  ok(await ask('ensure', A, NOW));
  t.diagnostic(`${held}, then ${await whole(m, A)}`);

  // A device whose file has lost its name. Its inode stays, here by another name.
  const old = await whole(m, A);
  linkSync(file, join(m.dir, 'kept'));
  rmSync(file);
  ok(await ask('ensure', A, NOW));
  assert.notEqual(await whole(m, A), old);
  assert.equal((await m.of(join(m.dir, 'kept')))[0]!.name, old);
});

test('a home is not removed while a box has its volume, and after that nothing of it is left', { skip, timeout: 120_000 }, async (t) => {
  const { m, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  const free = await m.hold(A);
  bad(await ask('remove', A, true), /in use/);
  await whole(m, A);
  await free();
  assert.equal(ok(await ask('remove', A, true)), true);
  assert.deepEqual([(await m.devices()).filter((d) => m.isMine(d)), await m.deviceOfVolume(A), readdirSync(m.env.CHARTER_HOME_DIR!)], [[], '', []]);
});

test('two hosts that open one home at once leave one whole disk', { skip, timeout: 180_000 }, async (t) => {
  const { m, ask } = await machine(t);
  for (let round = 0; round < 4; round++) {
    await Promise.all([ask('ensure', A, NOW), ask('ensure', A, NOW)]);
    ok(await ask('ensure', A, NOW));
    await whole(m, A);
    await m.inBox(A, `test ! -e /disk/file && echo ${round} > /disk/file`);
    await Promise.all([ask('ensure', A, NOW), ask('ensure', A, NOW)]);
    ok(await ask('ensure', A, NOW));
    assert.equal(await m.inBox(A, 'cat /disk/file'), String(round));
    ok(await ask('remove', A, true));
  }
});

test('a host that is stopped dead at any call while it makes a home: the next open has a whole disk', { skip, timeout: 600_000 }, async (t) => {
  const { m, ask } = await machine(t);
  let n = 1;
  for (; ; n++) {
    const child = spawn(HOST_PROGRAM, ['ask', '--test-docker', m.socket], { stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = once(child, 'close');
    const from = m.asked.length;
    let isKilled = false;
    let late: Promise<unknown> = Promise.resolve();
    m.before = async (asked, at) => {
      if (at !== from + n) return undefined;
      isKilled = true;
      // Half of them after Docker did it, and half before.
      if (n % 2 === 0) await m.pass(asked);
      child.kill('SIGKILL');
      await closed;
      if (n % 2 === 1) await (late = m.pass(asked));
      return { text: '' };
    };
    const bytes = Buffer.from(JSON.stringify(['homes', Object.entries(m.env), MIB, [[['ensure', A, NOW]]]]));
    const head = Buffer.alloc(5);
    head[0] = 0x30;
    head.writeUInt32LE(bytes.length, 1);
    child.stdin.end(Buffer.concat([head, bytes]));
    child.stdout.resume();
    await closed;
    // A new host takes longer to start than Docker takes to end what it was asked. A container that comes while the next open works is a conflict.
    await new Promise((r) => setImmediate(r));
    await late;
    m.before = () => undefined;
    const file = diskOf(m.env, A);
    const ino = existsSync(file) ? statSync(file).ino : 0;
    if (ino !== 0) assert.ok(isFormatted(file));
    ok(await ask('ensure', A, NOW));
    if (ino !== 0) assert.equal(statSync(file).ino, ino);
    await whole(m, A);
    assert.equal(await m.inBox(A, 'touch /disk/file && ls /disk'), 'file\nlost+found');
    ok(await ask('remove', A, true));
    if (!isKilled) break;
  }
  assert.ok(n > 20, String(n));
});

test('a disk that was used is never deleted as a leftover, and one that was not is', { skip, timeout: 120_000 }, async (t) => {
  const { m, ask } = await machine(t);
  const file = diskOf(m.env, A);
  const unfinished = join(file, '../new-0123456789abcdef');
  for (const isUsed of [false, true]) {
    ok(await ask('ensure', A, NOW));
    const ino = statSync(file).ino;
    if (isUsed) await m.inBox(A, 'echo mine > /disk/file; sync');
    ok(await ask('detach', A));
    mkdirSync(unfinished);
    linkSync(file, join(unfinished, 'disk.img'));
    rmSync(file);
    const said = await ask('ensure', A, NOW);
    if (!isUsed) { ok(said); await whole(m, A); assert.equal(existsSync(unfinished), false); continue; }
    assert.ok('bad' in said && said.bad === 'disk_missing' && said.why.includes(unfinished), JSON.stringify(said));
    assert.equal(statSync(join(unfinished, 'disk.img')).ino, ino);
    // What docs/ops.md says to do.
    renameSync(join(unfinished, 'disk.img'), file);
    ok(await ask('ensure', A, NOW));
    assert.equal(await m.inBox(A, 'cat /disk/file'), 'mine');
    assert.equal(existsSync(unfinished), false);
  }
});

test('a listed difference: the features of ext4 that each mkfs turns on, and this host opens a disk of the server\'s own', { skip, timeout: 120_000 }, async (t) => {
  const { m, ask } = await machine(t);
  ok(await ask('ensure', A, NOW));
  const theirs = diskOf(m.env, B);
  mkdirSync(join(theirs, '..'));
  closeSync(openSync(theirs, 'w'));
  truncateSync(theirs, MIB * 2 ** 20);
  await m.formatAsServer(theirs);
  const [ours, old] = [await m.features(diskOf(m.env, A)), await m.features(theirs)];
  t.diagnostic(`ours: ${ours.join(' ')}`);
  t.diagnostic(`the server's: ${old.join(' ')}`);
  assert.deepEqual(ours.filter((it) => !old.includes(it)), ['metadata_csum_seed', 'orphan_file']);
  assert.deepEqual(old.filter((it) => !ours.includes(it)), []);
  ok(await ask('ensure', B, NOW));
  await whole(m, B);
  assert.equal(await m.inBox(B, 'echo b > /disk/file; cat /disk/file; stat -c %u:%g /disk'), 'b\n10001:10001');
});

test('making, opening, letting go and removing a home changes nothing in /dev but loop devices', { skip, timeout: 120_000 }, async (t) => {
  const { m, ask } = await machine(t);
  const before = await m.dev();
  // Linux makes the folders and links of a disk as it comes and goes, and changes the time of the folder that they are in.
  const others = (all: string[]): string[] => all.filter((line) => !/^\/dev(\/(block|disk)(\/\S+)?)? /.test(line));
  assert.ok(before.some((line) => /^\/dev\/null character special file 666 0:0 1:3 /.test(line)), 'what /dev/null should be');
  ok(await ask('ensure', A, NOW));
  await m.inBox(A, 'echo a > /disk/file');
  ok(await ask('detach', A));
  ok(await ask('ensure', A, NOW));
  assert.equal(ok(await ask('remove', A, true)), true);
  assert.deepEqual(others(await m.dev()), others(before));
  t.diagnostic(`${others(before).length} entries`);
});

test('how long an open takes', { skip, timeout: 120_000 }, async (t) => {
  const { m, ask } = await machine(t);
  const time = async (what: string, f: () => Promise<unknown>): Promise<number> => { const began = Date.now(); await f(); const ms = Date.now() - began; t.diagnostic(`${what}: ${ms} ms`); return ms; };
  const made = await time('a new home', async () => ok(await ask('ensure', A, NOW)));
  await time('one that is attached', async () => ok(await ask('ensure', A, NOW)));
  await m.detach(await whole(m, A));
  await time('one that is not', async () => ok(await ask('ensure', A, NOW)));
  assert.ok(made < 10_000);
  assert.equal(readFileSync(join(m.dir, 'homes.json'), 'utf8').includes(A), true);
});
