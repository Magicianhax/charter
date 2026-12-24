import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import { KEYS } from './leases.js';
import { ORIGIN } from './programs.js';
import { World } from './world.js';

/** What takes a host a minute or more. All of it waits, so it runs side by side. */

const skip = coreRunsHere();
const LONG = { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '5', CHARTER_MAX_HOMES: '4', CHARTER_HOME_SLEEP_MAX: '2' };
const box = (id: string): string => `charter-${id}`;
async function paidHome(w: World, key: number): Promise<string> {
  const { json } = await w.open(homeJob(KEYS[key]!));
  assert.equal(json.state, 'awaiting_first_tick', JSON.stringify(json) + w.errors);
  assert.equal((await w.tick(json.leaseId, 0)).status, 200);
  return json.leaseId as string;
}

test('side by side', { skip, concurrency: true, timeout: 400_000 }, async (t) => {
  await Promise.all([
    t.test('a disk is out of sight at a start: its paid lease stays open and is tried again, and the other homes are back at once', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const [a, b] = [await paidHome(w, 0), await paidHome(w, 1)];
      await w.kill();
      w.town.reboot();
      const disk = join(w.homesDir, w.lease(a).homeId!, 'disk.img');
      renameSync(disk, `${disk}.away`);
      await w.start('ours');
      assert.deepEqual([w.lease(a).state, w.lease(b).state, w.town.names(true)], ['running', 'running', [box(b)]]);
      assert.match(w.errors, new RegExp(`lease ${a}: its home is not brought back: home ${w.lease(a).homeId} in .*: its disk is not there, and it was paid for`));
      // It is still paid for, and can be paid on.
      assert.equal((await w.tick(a, 1)).status, 200);
      await sleep(5_000);
      assert.equal(w.lease(a).state, 'running');
      renameSync(`${disk}.away`, disk);
      await w.until('A is back', () => w.town.names(true).includes(box(a)), 75_000);
      assert.deepEqual([w.lease(a).paidIntervals, w.lease(a).restarts, w.wrongDisks(), w.town.twice], [2, 1, [], []]);
    }),
    t.test('a paid home that can\'t be brought back at a start: the TypeScript host closes its lease', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('theirs');
      const a = await paidHome(w, 0);
      await w.kill();
      w.town.reboot();
      // The disk of a home that was paid for: the mount of it fails, as one does whose file is damaged. This host would make a new one if it were away.
      w.town.hook = (call) => (call === 'start' ? 'can\'t mount' : undefined);
      await w.start('theirs');
      assert.deepEqual([w.lease(a).state, w.lease(a).closedReason], ['closed', 'host_restart']);
    }),
    t.test('Docker is not there at a start: after 2 minutes the host serves, judges nothing, and sees to the homes once Docker answers', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const [a, b] = [await paidHome(w, 0), (await w.open(homeJob(KEYS[1]!))).json.leaseId as string];
      await w.kill();
      w.town.reboot();
      w.town.isSilent = true;
      const began = Date.now();
      await w.start('ours');
      const took = Date.now() - began;
      assert.ok(took > 110_000 && took < 135_000, `${took} ms`);
      assert.match(w.errors, /Docker did not answer in 120 s: no lease is judged until it does/);
      assert.deepEqual([w.lease(a).state, w.lease(b).state], ['running', 'awaiting_first_tick']);
      assert.equal((await w.tick(a, 1)).status, 200);
      assert.equal((await w.open(homeJob(KEYS[2]!))).json.error, 'boot_failed');
      w.town.isSilent = false;
      await w.until('A is back', () => w.town.names(true).includes(box(a)));
      assert.deepEqual([w.lease(a).state, w.lease(a).paidIntervals, w.lease(b).closedReason], ['running', 2, 'missed_tick'], 'the one that was never paid for ran out of time meanwhile');
      assert.deepEqual(w.wrongDisks(), []);
    }),
    t.test('a create that got no answer: the box that Docker made afterwards goes too', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const a = await paidHome(w, 0);
      let late = '';
      w.town.before = (it) => {
        const name = /containers\/create\?name=(charter-[0-9a-f]{32})$/.exec(it.path)?.[1];
        if (!name || late) return undefined;
        late = name;
        setTimeout(() => void w.town.create(name, it.body as never), 1_500);
        return { text: '' };
      };
      const said = (await w.open(homeJob(KEYS[1]!))).json;
      assert.deepEqual([said.state, said.closedReason, said.error], ['closed', 'boot_failed', 'boot_failed']);
      await w.until('it is made all the same', () => w.town.names().includes(late));
      // The keys may open again meanwhile, and then the late box goes first, since it has the volume.
      const again = (await w.open(homeJob(KEYS[1]!))).json;
      assert.equal(again.state, 'awaiting_first_tick', w.errors);
      assert.deepEqual(w.town.names(), [box(a), box(again.leaseId)].sort());
      // And with nobody who opens, by itself.
      const first = late;
      late = '';
      await w.open({ image: 'charter-job-python', args: { SCRIPT: 'a' } });
      await w.until('the second is made all the same', () => late !== first && w.town.names().includes(late));
      await w.until('it goes', () => !w.town.names().includes(late), 70_000);
    }),
    t.test('registering is tried again after 60 seconds, whatever the door said, and when the free places change', async (t) => {
      const w = await World.make(t, LONG);
      w.door.status = 429;
      await w.start('ours');
      await w.until('it registered', () => w.door.registered.length === 1);
      await sleep(50_000);
      assert.equal(w.door.registered.length, 1);
      w.door.status = 202;
      await w.until('it tried again', () => w.door.registered.length === 2, 15_000);
      const [first, second] = w.door.registered as [{ at: number; url: unknown }, { at: number }];
      assert.ok(second.at - first.at >= 59_000 && second.at - first.at < 64_000, `${second.at - first.at} ms`);
      assert.equal(first.url, ORIGIN);
      assert.match(w.errors, /register with https:\/\/door\.example answered 429; trying again in 60 s/);
      const free = (await w.ask('GET', '/v1/offer')).json.home.free as number;
      await paidHome(w, 0);
      assert.equal((await w.ask('GET', '/v1/offer')).json.home.free, free - 1);
      await w.until('it registers again', () => w.door.registered.length === 3, 65_000);
      await sleep(5_000);
      assert.equal(w.door.registered.length, 3);
    }),
  ]);
});
