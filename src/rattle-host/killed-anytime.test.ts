import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { check, doIt, ENV, inTurns, OPS, prepare, startAfter } from './killing.js';
import { KINDS, World } from './world.js';

const skip = coreRunsHere();

test('killed at any time during each of them', { skip, timeout: 600_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Math.floor(Math.random() * 1e9));
  const below = seeded(seed);
  const cases = Array.from({ length: 128 }, (_, n) => ({ op: OPS[n % OPS.length]!, first: KINDS[Math.floor(n / OPS.length) % 2]!, then: KINDS[Math.floor(n / (2 * OPS.length)) % 2]!, ms: below(OPS[n % OPS.length] === 'close' ? 1_500 : 40) }));
  let dead = 0;
  await inTurns(cases, 8, async ({ op, first, then, ms }) => {
    const w = await World.make(t, ENV);
    const scene = await prepare(w, first, op);
    let isDead = false;
    const doing = doIt(scene, first, op, () => isDead).then(() => true, () => false);
    await sleep(ms);
    isDead = true;
    await w.kill();
    if (!(await doing)) dead++;
    await startAfter(w, then);
    await check(scene, op, then, `seed ${seed}: ${op}, ${first} then ${then}, after ${ms} ms`);
    await w.kill();
  });
  t.diagnostic(`seed ${seed}: ${dead} of ${cases.length} died with no answer`);
});
