// The boxes of the two hosts, made on a real Docker and compared by all that `docker inspect` says of them. No box is started. Only with
// CHARTER_REAL_DOCKER=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { coreRunsHere } from '../door/test-core.js';
import type { Exec } from '../exec.js';
import type { HomeRecord } from '../host/homes.js';
import { homeIdOf, homeJob } from '../jobs.js';
import type { JobSpec } from '../types.js';
import type { Question } from '../rattle-base/check.js';
import { askHost } from './ask.js';
import { BOX_ENV, bodyOf, specQuestion, theirRunner } from './boxes.js';
import { callDocker, realDocker, realSkip } from './fake-docker.js';
import { KEYS } from './leases.js';

const skip = coreRunsHere() || realSkip();
type Members = Record<string, unknown>;
type Box = { Config: Members & { Env: string[] }; HostConfig: Members & { Binds: string[] | null }; Mounts: Array<{ Destination: string }> } & Members;

const HOME = homeIdOf(KEYS[0]!);
const home = (over: Partial<HomeRecord> = {}): HomeRecord => ({ homeId: HOME, port: 22_007, createdAt: 1, paidOnce: true, ...over });
const root = home({ layout: 2, sys: ['charter-home'] });
const odd = 'a="b" \'c\' \\ \n\t = é 日本 😀 $HOME `x` %s\r\n';
const KINDS: Record<string, { job: JobSpec; home?: HomeRecord; hasWeb?: boolean }> = {
  fetch: { job: { image: 'charter-job-fetch', args: { URLS: odd } } },
  python: { job: { image: 'charter-job-python', args: { SCRIPT: odd } } },
  rattle: { job: { image: 'charter-job-rattle', args: { PROVE: '1', FILES: odd } } },
  home: { job: homeJob(KEYS[0]!), home: home() },
  root: { job: homeJob(KEYS[0]!), home: root },
  web: { job: homeJob(KEYS[0]!), home: home(), hasWeb: true },
};

/** The members of our body that say no more than Docker's own default, so that nothing changes without them. Every other one has to be noticed when it goes. */
const RESTART = ['HostConfig.RestartPolicy', 'HostConfig.RestartPolicy.Name'];
const DEFAULTS: Record<string, string[]> = { fetch: ['HostConfig.NetworkMode', ...RESTART], python: RESTART, rattle: RESTART, home: [], root: [], web: [] };

/**
 * All that `docker inspect` says, but for what has to differ: the id and the name, wherever they stand, and the time. The command gives the
 * variables and the binds of a box in another order from run to run, though its line has them in one, so of these only the sorted lists are
 * compared here. Their order in ours is compared with that line below.
 */
function comparable(it: Box): unknown {
  const { Id, Name } = it as unknown as { Id: string; Name: string };
  const box = JSON.parse(JSON.stringify(it).replaceAll(Id, '<id>').replaceAll(Id.slice(0, 12), '<id>').replaceAll(Name.slice(1), '<name>')) as Box;
  delete box.Created;
  box.Config.Env.sort();
  box.HostConfig.Binds?.sort();
  box.Mounts.sort((a, b) => (a.Destination < b.Destination ? -1 : 1));
  return box;
}
const isSame = (a: Box, b: Box): boolean => {
  try { assert.deepEqual(comparable(a), comparable(b)); return true; } catch { return false; }
};

/** The body without one of its members, or without one item of a list, for each: with the path of what is gone. */
function without(spec: Members): Array<[string, Members]> {
  const out: Array<[string, Members]> = [];
  const walk = (at: string[]): void => {
    const value = at.reduce<unknown>((v, name) => (v as Members)[name], spec);
    if (at.length > 0) {
      if (value === null || (typeof value === 'object' && Object.keys(value).length === 0 && at.length < 3)) return;
      const copy = structuredClone(spec);
      const holder = at.slice(0, -1).reduce<unknown>((v, name) => (v as Members)[name], copy) as Members | unknown[];
      if (Array.isArray(holder)) holder.splice(Number(at.at(-1)), 1);
      else delete holder[at.at(-1)!];
      if (at.join() !== 'HostConfig' && at.join() !== 'Image') out.push([at.join('.'), copy]);
    }
    if (typeof value === 'object' && value !== null && at.length < 3) for (const name of Object.keys(value)) walk([...at, name]);
  };
  walk([]);
  return out;
}

for (const [kind, { job, home: record, hasWeb = false }] of Object.entries(KINDS)) {
  test(`${kind}: docker inspect says the same of both, and would show each setting that is missing`, { skip, timeout: 180_000 }, async (t) => {
    const { socket, dir, cli, name, volume } = realDocker(t);
    const env = { ...BOX_ENV, CHARTER_DATA_DIR: dir };
    const id = randomBytes(16).toString('hex');
    mkdirSync(join(dir, 'out', id), { recursive: true });
    mkdirSync(join(dir, 'homes', HOME, 'charter'), { recursive: true });
    writeFileSync(join(dir, 'homes', HOME, 'charter', 'resolv.conf'), '');
    const disk = volume('disk');
    assert.equal((await cli(['volume', 'create', disk], {})).code, 0);
    // This machine has no image of the first kind, and the disk is a volume of this test. Both sides get the same two changes.
    const mine = (text: string): string => text.replaceAll(`charter-home-${HOME}`, disk).replace(/^charter-job-fetch$/, 'charter-job-python');

    const [theirs, again] = [name('ts'), name('ts2')];
    let argv: string[] = [];
    const runner = (as: string) => theirRunner(env, (async (args, e) => {
      assert.equal(args[0], 'create');
      argv = args.map(mine);
      argv[argv.indexOf('--name') + 1] = as;
      return cli(argv, e);
    }) satisfies Exec, record, hasWeb);
    await runner(theirs).create(id, job);
    await runner(again).create(id, job);

    const [answer] = await askHost([specQuestion(env, id, job, record, hasWeb)]);
    assert.ok(answer!.ok, answer!.bytes.toString());
    const spec = JSON.parse(answer!.bytes.toString(), (_, v: unknown) => (typeof v === 'string' ? mine(v) : v)) as Members;
    const ours = name('rt');
    const missing = without(spec).map(([what, body], i) => ({ what, body, as: name(`no${i}`) }));
    assert.ok(missing.length > 15, String(missing.length));
    const made = await callDocker(socket, [['create', ours, spec], ...missing.map(({ as, body }) => ['create', as, body])], 170_000);
    assert.deepEqual(made[0], { ok: true });

    // Without some of them Docker makes no box at all, and then nothing is left to compare.
    const there = missing.filter((_, i) => 'ok' in made[i + 1]!);
    const { stdout, stderr, code } = await cli(['inspect', theirs, again, ours, ...there.map(({ as }) => as)], {});
    assert.equal(code, 0, stderr);
    const [their, their2, our, ...rest] = JSON.parse(stdout) as [Box, Box, Box, ...Box[]];
    assert.equal(rest.length, there.length);
    assert.deepEqual([their, their2, our].map((it) => (it.State as Members).Status), Array(3).fill('created'));
    assert.deepEqual(comparable(their), comparable(their2), 'two of the same host');
    assert.deepEqual(comparable(our), comparable(their));
    // The order and the bytes, against the line that the other host gives.
    const line = bodyOf(argv) as { Env: string[]; HostConfig: { Binds?: string[] } };
    assert.deepEqual(our.Config.Env.slice(0, line.Env.length), line.Env);
    assert.deepEqual(our.HostConfig.Binds, line.HostConfig.Binds ?? null);

    const unseen = there.filter((_, i) => isSame(rest[i]!, their)).map(({ what }) => what);
    t.diagnostic(`${missing.length} settings taken away one at a time: ${missing.length - there.length} refused by Docker, ${there.length - unseen.length} seen, not seen: ${unseen.join(', ') || 'none'}`);
    assert.deepEqual(unseen.sort(), DEFAULTS[kind]);
  });
}

test('the copy of the system folders is asked for alike', { skip, timeout: 60_000 }, async (t) => {
  const { socket, dir, cli, name, volume } = realDocker(t);
  const disk = volume('disk');
  assert.equal((await cli(['volume', 'create', disk], {})).code, 0);
  const mine = (text: string): string => text.replaceAll(`charter-home-${HOME}`, disk);
  const [theirs, ours] = [name('ts'), name('rt')];
  const env = { ...BOX_ENV, CHARTER_DATA_DIR: dir };
  // `docker run --rm` as `docker create`, so that it is not started. That it is removed is all that `--rm` adds.
  await assert.rejects(theirRunner(env, async (args, e) => {
    assert.deepEqual(args.slice(0, 2), ['run', '--rm']);
    const { code, stderr } = await cli(['create', '--name', theirs, ...args.slice(2).map(mine)], e);
    assert.equal(code, 0, stderr);
    return { code: 1, stdout: '', stderr: 'not started' };
  }, home({ layout: 2 })).create(randomBytes(16).toString('hex'), homeJob(KEYS[0]!)), /not started/);
  const question: Question = { op: 'Q', bytes: Buffer.from(JSON.stringify([HOME, 'charter-home'])) };
  const [answer] = await askHost([question]);
  const spec = JSON.parse(answer!.bytes.toString(), (_, v: unknown) => (typeof v === 'string' ? mine(v) : v)) as Members;
  assert.deepEqual(await callDocker(socket, [['create', ours, spec]]), [{ ok: true }]);
  const [their, our] = JSON.parse((await cli(['inspect', theirs, ours], {})).stdout) as [Box, Box];
  assert.deepEqual(comparable(our), comparable(their));
});
