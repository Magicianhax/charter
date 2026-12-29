import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import type { Lease } from '../types.js';
import { KEYS } from './leases.js';
import { World } from './world.js';

const skip = coreRunsHere();
const RECORDS = 5_000;
/**
 * Leases are kept for good, so what a host takes for each of them counts more every month. When each change made a copy of all records, and a tree of their text, 5,000 of
 * them took up to 48 MiB: every thread that had changed one kept pages for it. Measured since: up to 16 MiB, of which 6 are the records.
 */
const MOST_KIB = 24 * 1024;

test('a host with 5,000 old leases stays small, whatever thread changes a record', { skip, timeout: 120_000 }, async (t) => {
  const w = await World.make(t, { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '5', CHARTER_MAX_HOMES: '4', CHARTER_HOME_SLEEP_MAX: '2' });
  await w.start('ours');
  const homes: string[] = [];
  for (const key of [0, 1]) {
    const { json } = await w.open(homeJob(KEYS[key]!));
    assert.equal((await w.tick(json.leaseId, 0)).status, 200);
    homes.push(json.leaseId as string);
  }
  await w.kill();
  const [a, b] = homes as [string, string];
  const old = Array.from({ length: RECORDS }, (): Lease => ({ ...w.lease(a), id: randomBytes(16).toString('hex'), homeId: undefined, state: 'closed', closedReason: 'missed_tick' }));
  writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify([...old, ...w.leases()]));
  await w.start('ours');
  const pid = w.child!.pid!;
  const highest = (): number => Number(/^VmHWM:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1]);
  // The files are read whole at the start, once. What that took is told, and the mark is set back.
  t.diagnostic(`${highest()} KiB at most during the start`);
  writeFileSync(`/proc/${pid}/clear_refs`, '5');
  const until = Date.now() + 25_000;
  let naps = 0;
  let ticks = 0;
  await Promise.all([
    (async () => { for (let n = 1; Date.now() < until; n++) { assert.equal((await w.tick(b, n)).status, 200); ticks++; await sleep(200); } })(),
    (async () => {
      while (Date.now() < until) {
        assert.equal((await w.ask('POST', `/v1/leases/${a}/sleep`, {})).status, 200);
        await w.until('it sleeps', () => w.lease(a).sleep?.phase === 'asleep');
        assert.equal((await w.ask('POST', `/v1/leases/${a}/wake`, {})).status, 200);
        await w.until('it is awake', () => w.lease(a).sleep === undefined);
        naps++;
      }
    })(),
  ]);
  const most = highest();
  t.diagnostic(`${most} KiB at most, after ${ticks} ticks and ${naps} naps`);
  assert.equal(w.leases().length, RECORDS + 2);
  assert.ok(naps >= 2 && ticks > 20, `${naps} naps, ${ticks} ticks`);
  assert.ok(most <= MOST_KIB, `${most} KiB`);
});
