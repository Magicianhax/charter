import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { askHost } from './ask.js';

const skip = coreRunsHere();
type Step = [what: 'added' | 'found' | 'charged' | 'failed', index: number];
const says = async (all: Step[][]): Promise<boolean[][]> => (await askHost(all.map((steps) => ({ op: 'u', bytes: Buffer.from(JSON.stringify(steps)) })))).map((a) => {
  assert.ok(a.ok, a.bytes.toString());
  return JSON.parse(a.bytes.toString()) as boolean[];
});

test('an interval is taken back by the last try of its tick, if one of them gave it and none was charged', { skip }, async () => {
  const cases: Array<[about: string, steps: Step[], back: number[]]> = [
    ['one try that fails', [['added', 0], ['failed', 0]], [1]],
    ['one that is charged', [['added', 0], ['charged', 0]], []],
    ['a host died after it gave it: the next try gives nothing, and what it found stays', [['found', 0], ['failed', 0]], []],
    ['a second try is charged, and then the first fails', [['added', 3], ['found', 3], ['charged', 3], ['failed', 3]], []],
    ['the first fails while a second is under way, which is charged', [['added', 3], ['found', 3], ['failed', 3], ['charged', 3]], []],
    ['both fail: the last takes it back, once', [['added', 3], ['found', 3], ['failed', 3], ['failed', 3]], [3]],
    ['another tick of the lease does not count', [['added', 3], ['added', 4], ['charged', 4], ['failed', 3]], [3]],
    ['what was taken back can be given again', [['added', 0], ['failed', 0], ['added', 0], ['failed', 0]], [1, 3]],
    ['a charge that is over says nothing of a later try', [['added', 0], ['charged', 0], ['found', 0], ['failed', 0]], []],
  ];
  const got = await says(cases.map(([, steps]) => steps));
  for (const [i, [about, , back]] of cases.entries()) assert.deepEqual(got[i]!.flatMap((it, n) => (it ? [n] : [])), back, about);
});

test('in any order of tries, a charged interval stays, and one that nobody paid for goes once all tries are over', { skip }, async () => {
  const seed = Number(process.env.SEED ?? Math.floor(Math.random() * 1e9));
  const below = seeded(seed);
  const all = Array.from({ length: 5_000 }, () => {
    const steps: Step[] = [];
    let [given, open] = [false, 0];
    // One tick, whose interval is there or not, and is found if it is there.
    for (let n = 0; n < 2 + below(8); n++) {
      if (open > 0 && below(2)) { open--; steps.push([below(3) ? 'failed' : 'charged', 7]); } else { open++; steps.push([given ? 'found' : 'added', 7]); given = true; }
    }
    while (open-- > 0) steps.push(['failed', 7]);
    return steps;
  });
  const got = await says(all);
  for (const [i, steps] of all.entries()) {
    // One spell is from a first try to when none is left. In each, an interval that was given goes exactly if none was charged.
    let [open, isCharged, isGiven] = [0, false, false];
    for (const [n, [what]] of steps.entries()) {
      if (what === 'added' || what === 'found') { open++; isGiven ||= what === 'added'; } else {
        open--;
        isCharged ||= what === 'charged';
      }
      const wanted = what === 'failed' && open === 0 && isGiven && !isCharged;
      assert.equal(got[i]![n], wanted, `seed ${seed}: step ${n} of ${JSON.stringify(steps)}`);
      if (open === 0) [isCharged, isGiven] = [false, false];
    }
  }
});
