// The files of the leases and the homes in Rattle (rattle/host/src/{records,shapes}.rt), against LeaseStore and HomeStore.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { HomeStore, type HomeRecord } from '../host/homes.js';
import { fixTickPrices, LeaseStore } from '../host/store.js';
import { freePort } from '../rattle-base/serve.js';
import type { Lease } from '../types.js';
import { askHost } from './ask.js';
import { HOME_IDS, NOW, pick, randomHome, randomLease } from './leases.js';
import { ENV, startProgram } from './programs.js';

const skip = coreRunsHere();
const SMALL_DISK = process.env.RATTLE_SMALL_DISK;
const DAY = 86_400_000;

function folder(t: TestContext, under = tmpdir()): string {
  const dir = mkdtempSync(join(under, 'records-'));
  t.after(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

/** What `Records` says to each step on this folder, or why it does not open. */
async function records(dir: string, steps: unknown[][], hasHomes = true): Promise<unknown[] | string> {
  const [a] = await askHost([{ op: 'l', bytes: Buffer.from(JSON.stringify([dir, hasHomes, steps])) }]);
  return a!.ok ? JSON.parse(a!.bytes.toString()) as unknown[] : a!.bytes.toString();
}

const json = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
const held = (dir: string, name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'));

/** A lease as the host in TypeScript writes it, with a home that sleeps. */
const LEASE: Lease = {
  id: 'ab'.repeat(16), offerId: 'offer-1', job: { image: 'charter-home', args: { SSH_KEYS: 'ssh-ed25519 AAAA' } }, state: 'running', createdAt: NOW, bootedAt: NOW + 1, startedAt: NOW + 2,
  paidIntervals: 3, paidThrough: NOW + 3, tickPrice: '7000', homeId: HOME_IDS[0]!, restarts: 1,
  access: { ssh: { host: '8.8.8.8', port: 22_000, user: 'tenant' }, http: { url: 'https://h0.homes.example', port: 8080, static: true } },
  sleep: { phase: 'asleep', hoursPerPaidHour: 12, wakeAt: NOW + 4, everyMinutes: 60, awakeMinutes: 5, retryAt: NOW + 5, failures: 1, wakeError: 'boot_failed' },
};
const HOME: HomeRecord = { homeId: HOME_IDS[0]!, port: 22_000, createdAt: NOW, paidOnce: true, lastClosedAt: NOW + 1, shortHold: true, paidMs: 7, layout: 2, sys: ['charter-home'] };
const OTHER: Lease = { ...LEASE, id: 'cd'.repeat(16), paidIntervals: 9 };

test("both servers' kinds of record read and write back equal", { skip }, async (t) => {
  const random = seeded(12);
  const dir = folder(t);
  // One server has homes, and the other had jobs only for a time. Members that neither host knows are at every level.
  const strange = { ...LEASE, id: 'ef'.repeat(16), later: { a: [1, null, 'é', 1.5, 1e21, { b: false }] }, landing: { chain: 'base', tx: '0x1', shared: false },
    job: { ...LEASE.job, x: 1 }, access: { ssh: { ...LEASE.access!.ssh, x: 2 }, onion: { host: 'a.onion', port: 22, user: 'tenant', x: 3 }, http: { ...LEASE.access!.http!, x: 4 }, x: 5 }, sleep: { ...LEASE.sleep!, x: 6 } } as Lease;
  const { homeId: _h, access: _a, sleep: _s, restarts: _r, ...job } = { ...LEASE, id: '01'.repeat(16), state: 'done' as const, outputParts: 2 };
  const leases = [LEASE, strange, job, { ...LEASE, id: '02'.repeat(16), access: null }, ...Array.from({ length: 500 }, () => randomLease(random))];
  const homes = [HOME, { ...randomHome(random, HOME_IDS[1]), later: { deep: [{}] } }, ...Array.from({ length: 80 }, () => randomHome(random))];
  const [store, kept] = [new LeaseStore(join(dir, 'leases.json')), new HomeStore(join(dir, 'homes.json'))];
  writeFileSync(join(dir, 'leases.json'), JSON.stringify(leases));
  writeFileSync(join(dir, 'homes.json'), JSON.stringify(homes));

  // Rattle reads what TypeScript wrote, and writes it all again with one more.
  const [last, lastHome] = [randomLease(random), randomHome(random)];
  const said = await records(dir, [['read'], ['putBoth', last, lastHome], ['read']]);
  assert.deepEqual(said, json([[leases, homes], 'ok', [[...leases, last], [...homes, lastHome]]]));
  // TypeScript reads what Rattle wrote, writes, and Rattle reads that.
  assert.deepEqual(store.all(), json([...leases, last]));
  assert.deepEqual(kept.all(), json([...homes, lastHome]));
  store.put({ ...LEASE, state: 'closed', closedReason: 'missed_tick' });
  kept.delete(HOME.homeId);
  assert.deepEqual(await records(dir, [['read']]), [json([store.all(), kept.all()])]);
  assert.equal(statSync(join(dir, 'leases.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir).sort(), ['homes.json', 'leases.json']);
});

test('a change puts, replaces in place and removes; two records with one id are one, as in a Map; what did not change is not written', { skip }, async (t) => {
  const dir = folder(t);
  const [a, b] = [HOME, { ...HOME, homeId: HOME_IDS[1]!, port: 22_001 }];
  assert.deepEqual(await records(dir, [['read'], ['putLease', LEASE], ['putLease', OTHER], ['putLease', { ...LEASE, paidIntervals: 4 }], ['putHome', a], ['putHome', b], ['removeHome', a.homeId], ['removeHome', 'none'], ['read']]),
    [[[], []], ...Array<string>(7).fill('ok'), json([[{ ...LEASE, paidIntervals: 4 }, OTHER], [b]])]);
  const twice = JSON.stringify([LEASE, OTHER, { ...LEASE, paidIntervals: 5 }]);
  writeFileSync(join(dir, 'leases.json'), twice);
  const want = new LeaseStore(join(dir, 'leases.json')).all();
  assert.deepEqual(want.map((l) => l.paidIntervals), [5, 9]);
  assert.deepEqual(await records(dir, [['read'], ['putHome', a]]), [json([want, [b]]), 'ok']);
  assert.equal(readFileSync(join(dir, 'leases.json'), 'utf8'), twice);
});

test('a folder that is not there is made, for its user only, and a file is not made before there is a record', { skip }, async (t) => {
  const dir = join(folder(t), 'a', 'b');
  assert.deepEqual(await records(`${dir}//`, [['read'], ['removeHome', 'x']]), [[[], []], 'ok']);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(await records(dir, [['putLease', LEASE]]), ['ok']);
  assert.deepEqual(readdirSync(dir), ['leases.json']);
});

test('a change whose write fails is not visible', { skip }, async (t) => {
  const dir = folder(t);
  assert.deepEqual(await records(dir, [['putBoth', LEASE, HOME]]), ['ok']);
  const both = (): string[] => ['leases.json', 'homes.json'].map((name) => readFileSync(join(dir, name), 'utf8'));
  const before = both();
  const was = json([[LEASE], [HOME]]);
  const paid = { ...HOME, paidMs: 8 };

  // Nothing can be written.
  chmodSync(dir, 0o500);
  assert.deepEqual(await records(dir, [['putLease', OTHER], ['read'], ['putBoth', OTHER, paid], ['read']]), ['PermissionDenied', was, 'PermissionDenied', was]);
  chmodSync(dir, 0o700);
  assert.deepEqual(both(), before);

  // The homes are written and the leases can't be: the homes go back. What leases.json holds is then not known, so the next change
  // writes it again, and is refused too as long as that fails.
  mkdirSync(join(dir, 'leases.json.tmp-rt', 'x'), { recursive: true });
  assert.deepEqual(await records(dir, [['putBoth', OTHER, paid], ['read'], ['putHome', paid], ['read']]), ['IsADirectory', was, 'IsADirectory', was]);
  assert.deepEqual(both(), before);
  // A change of the homes alone, when the last write was good, does not touch the leases.
  assert.deepEqual(await records(dir, [['putHome', paid], ['read'], ['putHome', HOME]]), ['ok', json([[LEASE], [paid]]), 'ok']);
  assert.deepEqual(both(), before);
  rmSync(join(dir, 'leases.json.tmp-rt'), { recursive: true });

  // A number that JavaScript would round, and a home on a host that takes none.
  assert.deepEqual(await records(dir, [['tooLate', LEASE.id], ['read']]), ['InvalidInput', was]);
  assert.deepEqual(await records(dir, [['putBoth', OTHER, paid], ['read']], false), ['Unsupported', [[json(LEASE)], []]]);
  assert.deepEqual(both(), before);
  assert.deepEqual(await records(dir, [['putLease', OTHER], ['read']]), ['ok', json([[LEASE, OTHER], [HOME]])]);
});

test('a full disk: the change is not visible, and the next one that fits is saved', { skip: skip || (!SMALL_DISK && 'needs RATTLE_SMALL_DISK, the folder of a tmpfs of 64 KiB') }, async (t) => {
  const dir = folder(t, SMALL_DISK);
  const large = { ...OTHER, tickPrice: '1'.repeat(100_000) };
  assert.deepEqual(await records(dir, [['putBoth', LEASE, HOME], ['putLease', large], ['read'], ['putLease', OTHER], ['read']]),
    ['ok', 'StorageFull', json([[LEASE], [HOME]]), 'ok', json([[LEASE, OTHER], [HOME]])]);
  assert.deepEqual(held(dir, 'leases.json'), json([LEASE, OTHER]));
});

test('a change of many steps of which one file can not be written: memory and both files are as before', { skip }, async (t) => {
  const more = { ...HOME, homeId: HOME_IDS[1]!, port: 22_001 };
  const all = [['putLease', { ...LEASE, paidIntervals: 4 }], ['restart', LEASE.id], ['putLease', OTHER], ['restart', OTHER.id], ['putHome', more], ['markHome', HOME.homeId], ['removeHome', HOME.homeId], ['restartAll']];
  for (const blocked of ['leases.json', 'homes.json']) {
    const dir = folder(t);
    assert.deepEqual(await records(dir, [['putBoth', LEASE, HOME]]), ['ok']);
    const files = ['leases.json', 'homes.json'].map((name) => readFileSync(join(dir, name), 'utf8'));
    const was = json([[LEASE], [HOME]]);
    mkdirSync(join(dir, `${blocked}.tmp-rt`, 'x'), { recursive: true });
    // Twice, so that the second starts from what the first put back.
    assert.deepEqual(await records(dir, [['many', all, 'ok'], ['read'], ['files'], ['many', all, 'ok'], ['read'], ['files']]), Array(2).fill(['IsADirectory', was, files]).flat(), blocked);
    rmSync(join(dir, `${blocked}.tmp-rt`), { recursive: true });
    const [a, b] = [{ ...LEASE, paidIntervals: 4, restarts: 3 }, { ...OTHER, restarts: 3 }];
    assert.deepEqual(await records(dir, [['read'], ['many', all, 'ok'], ['read']]), [was, 'ok', json([[a, b], [more]])]);
  }
});

test('each file has the very bytes that all of its records give when they are written as one value', { skip }, async (t) => {
  const random = seeded(18);
  const dir = folder(t);
  const odd = { ...LEASE, id: '03'.repeat(16), job: { image: 'é"\\\n\u0001\u2028😀', args: {} }, later: [1.5, 1e21, null, {}] } as Lease;
  const [leases, homes] = [[LEASE, odd, ...Array.from({ length: 300 }, () => randomLease(random))], HOME_IDS.map((id) => randomHome(random, id))];
  const steps = [...leases.map((l) => ['putLease', l]), ...homes.map((it) => ['putHome', it])];
  const looks = [['files'], ['asOne']];
  // One record, all of them, and none.
  const said = await records(dir, [...steps.slice(0, 1), ['putHome', HOME], ...looks, ...steps, ...looks, ...[HOME, ...homes].map((it) => ['removeHome', it.homeId]), ...looks]) as any[];
  const pairs = said.filter((it) => Array.isArray(it));
  assert.equal(pairs.length, 6);
  for (const n of [0, 2, 4]) assert.deepEqual(pairs[n], pairs[n + 1]);
  assert.deepEqual([JSON.parse(pairs[2][0]), pairs[4][1]], [json(leases), '[]']);
  // No lease is ever removed, so a file with none is one that was there at the start. It is not written while nothing changes.
  writeFileSync(join(dir, 'leases.json'), '[]');
  const [files, asOne] = (await records(dir, [['putHome', HOME], ...looks]) as any[]).slice(1);
  assert.deepEqual(files, asOne);
  assert.equal(files[0], '[]');
});

test('the start fixes the price of 10,000 random leases as in TypeScript, in memory and in the file', { skip }, async (t) => {
  const random = seeded(19);
  const dir = folder(t);
  const store = new LeaseStore(join(dir, 'leases.json'));
  const leases = [...new Map(Array.from({ length: 10_000 }, () => randomLease(random)).map((l) => [l.id, l])).values()];
  const text = JSON.stringify(leases);
  writeFileSync(join(dir, 'leases.json'), text);
  const mine = new LeaseStore();
  leases.forEach((l) => mine.put(l));
  fixTickPrices(mine, 18_446_744_073_709_551_615n);
  const want = json(mine.all()) as Lease[];
  const changed = want.filter((l, i) => l.tickPrice !== leases[i]!.tickPrice).length;
  assert.ok(changed > 500 && changed < 9_000, `${changed} changed`);
  assert.deepEqual(await records(dir, [['fixTickPrices', '18446744073709551615'], ['read']]), ['ok', [want, []]]);
  assert.deepEqual(store.all(), want);
});

test('many threads: a reader never sees a change that was not saved, and no change is lost', { skip }, async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, 'leases.json'), JSON.stringify([{ ...LEASE, restarts: 0 }]));
  const [a] = await askHost([{ op: 't', bytes: Buffer.from(JSON.stringify([dir, 8, 90])) }], 120_000);
  assert.ok(a!.ok, a!.bytes.toString());
  // Every third change of each of the 8 can't be saved.
  assert.deepEqual(JSON.parse(a!.bytes.toString()), [480, 0]);
  assert.equal((held(dir, 'leases.json') as Lease[])[0]!.restarts, 480);
});

/** Opens a folder whose `leases.json` is this text. */
async function withText(t: TestContext, text: string | Buffer, name = 'leases.json', hasHomes = true): Promise<unknown[] | string> {
  const dir = folder(t);
  writeFileSync(join(dir, name), text);
  const said = await records(dir, [['read'], ['putLease', OTHER]], hasHomes);
  // What it does not open it leaves as it is.
  if (typeof said === 'string') {
    assert.deepEqual(readFileSync(join(dir, name)), Buffer.from(text));
    assert.deepEqual(readdirSync(dir), [name]);
  }
  return said;
}

test('a damaged file stops the host at start, as in TypeScript, and is left as it is', { skip }, async (t) => {
  for (const [text, why] of [['', 'it is not JSON'], ['[', 'it is not JSON'], ['[{"id":1}', 'it is not JSON'], ['{}', 'it is not a list'], ['null', 'it is not a list'], ['7', 'it is not a list'], ['[null]', 'record 1 has a wrong or missing it']] as const) {
    assert.equal(await withText(t, text), `can't read leases.json in CHARTER_DATA_DIR: ${why}`, text);
    assert.equal(await withText(t, text, 'homes.json'), `can't read homes.json in CHARTER_DATA_DIR: ${why}`, text);
    const dir = folder(t);
    writeFileSync(join(dir, 'x.json'), text);
    assert.throws(() => new LeaseStore(join(dir, 'x.json')).all(), text);
  }
  const dir = folder(t);
  mkdirSync(join(dir, 'leases.json'));
  assert.equal(await records(dir, []), "can't read leases.json in CHARTER_DATA_DIR: it is a folder");
  rmSync(join(dir, 'leases.json'), { recursive: true });
  writeFileSync(join(dir, 'leases.json'), '[]', { mode: 0 });
  assert.equal(await records(dir, []), "can't read leases.json in CHARTER_DATA_DIR: permission denied");
  assert.throws(() => new LeaseStore(join(dir, 'leases.json')).all(), /EACCES/);
  // A host that takes no homes does not look at their file, as in TypeScript.
  assert.deepEqual(await withText(t, '[', 'homes.json', false), [[[], []], 'ok']);
});

test('a listed difference: a record that TypeScript takes and that says something else than its types stops the host', { skip }, async (t) => {
  const sleep = LEASE.sleep!;
  const bad: Array<[string, object]> = [
    ['id', { id: 'AB'.repeat(16) }], ['id', { id: 'ab' }], ['id', { id: undefined }], ['homeId', { homeId: '../../etc/passwd' }], ['homeId', { homeId: null }],
    ['offerId', { offerId: 1 }], ['job', { job: undefined }], ['args', { job: { image: 'x', args: { A: 1 } } }], ['image', { job: { args: {} } }],
    ['state', { state: 'lost' }], ['closedReason', { closedReason: 'bored' }], ['createdAt', { createdAt: '1' }], ['createdAt', { createdAt: null }], ['bootedAt', { bootedAt: null }],
    ['paidIntervals', { paidIntervals: -1 }], ['paidIntervals', { paidIntervals: 1.5 }], ['paidThrough', { paidThrough: 2 ** 53 }], ['tickPrice', { tickPrice: 7000 }],
    ['access', { access: [] }], ['ssh', { access: {} }], ['port', { access: { ssh: { host: 'a', port: 65_536, user: 'b' } } }], ['port', { access: { ssh: { host: 'a', port: 0, user: 'b' } } }],
    ['static', { access: { ...LEASE.access, http: { url: 'x', port: 1, static: false } } }], ['sleep', { sleep: null }], ['phase', { sleep: { ...sleep, phase: 'x' } }],
    ['hoursPerPaidHour', { sleep: { ...sleep, hoursPerPaidHour: 0 } }], ['hoursPerPaidHour', { sleep: { ...sleep, hoursPerPaidHour: 1.5 } }],
    ['everyMinutes', { sleep: { ...sleep, everyMinutes: undefined } }], ['awakeMinutes', { sleep: { ...sleep, awakeMinutes: undefined } }],
    ['everyMinutes', { sleep: { ...sleep, everyMinutes: 0 } }], ['everyMinutes', { sleep: { ...sleep, everyMinutes: 44_641 } }], ['awakeMinutes', { sleep: { ...sleep, awakeMinutes: 44_641 } }],
  ];
  for (const [member, change] of bad) {
    const text = JSON.stringify([OTHER, { ...LEASE, ...change }]);
    assert.equal(await withText(t, text), `can't read leases.json in CHARTER_DATA_DIR: record 2 has a wrong or missing ${member}`, text);
    const dir = folder(t);
    writeFileSync(join(dir, 'leases.json'), text);
    assert.equal(new LeaseStore(join(dir, 'leases.json')).all().length, 2);
  }
  for (const [member, change] of [['homeId', { homeId: '../x' }], ['port', { port: 70_000 }], ['createdAt', { createdAt: undefined }], ['paidOnce', { paidOnce: 1 }], ['lastClosedAt', { lastClosedAt: null }],
    ['shortHold', { shortHold: false }], ['paidMs', { paidMs: 0.5 }], ['layout', { layout: 3 }], ['sys', { sys: 'charter-home' }], ['sys', { sys: [1] }]] as Array<[string, object]>) {
    const text = JSON.stringify([{ ...HOME, ...change }]);
    assert.equal(await withText(t, text, 'homes.json'), `can't read homes.json in CHARTER_DATA_DIR: record 1 has a wrong or missing ${member}`, text);
  }
  // The largest number that both have.
  assert.deepEqual(((await withText(t, JSON.stringify([{ ...LEASE, paidThrough: 2 ** 53 - 1 }]))) as unknown[])[1], 'ok');
});

test('a listed difference: an edit by hand while the host runs is not seen, and the next change writes over it', { skip }, async (t) => {
  const dir = folder(t);
  const store = new LeaseStore(join(dir, 'leases.json'));
  store.put(LEASE);
  writeFileSync(join(dir, 'leases.json'), JSON.stringify([OTHER]));
  assert.deepEqual(store.all(), [OTHER]);
  store.put(LEASE);
  assert.deepEqual(store.all(), [OTHER, LEASE]);

  // A new start reads the edit.
  assert.deepEqual(await records(dir, [['read']]), [json([[OTHER, LEASE], []])]);

  // Of a host that runs, it is lost: once some of these changes are saved the file is emptied, and the last one still has them all.
  writeFileSync(join(dir, 'leases.json'), JSON.stringify([{ ...LEASE, restarts: 0 }]));
  let isOver = false;
  let isEdited = false;
  const asked = askHost([{ op: 't', bytes: Buffer.from(JSON.stringify([dir, 8, 300])) }], 120_000).finally(() => { isOver = true; });
  while (!isOver && !isEdited) {
    if ((held(dir, 'leases.json') as Lease[])[0]!.restarts! > 0) {
      writeFileSync(join(dir, 'by-hand'), '[]');
      renameSync(join(dir, 'by-hand'), join(dir, 'leases.json'));
      isEdited = true;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  const [a] = await asked;
  assert.ok(isEdited && a!.ok);
  assert.equal((JSON.parse(a!.bytes.toString()) as number[])[0], 1600);
  assert.equal((held(dir, 'leases.json') as Lease[])[0]!.restarts, 1600);

  // Nor can a question of a test make one.
  assert.equal(await records(dir, [['edit', '[]']]), 'shape');
});

test('a change that refuses after it changed something saves nothing, and is not visible', { skip }, async (t) => {
  const dir = folder(t);
  assert.deepEqual(await records(dir, [['putBoth', LEASE, HOME]]), ['ok']);
  const before = ['leases.json', 'homes.json'].map((name) => [readFileSync(join(dir, name), 'utf8'), statSync(join(dir, name)).ino]);
  assert.deepEqual(await records(dir, [['putBothAndRefuse', OTHER, { ...HOME, paidMs: 8 }], ['read']]), ['refused', json([[LEASE], [HOME]])]);
  assert.deepEqual(['leases.json', 'homes.json'].map((name) => [readFileSync(join(dir, name), 'utf8'), statSync(join(dir, name)).ino]), before);
});

test('3,000 random changes of many steps: each is there whole once it is saved, and one that is refused or can not be saved leaves nothing', { skip }, async (t) => {
  const random = seeded(17);
  const dir = folder(t);
  const some = Array.from({ length: 12 }, () => randomLease(random));
  // What the host says of them: `on_home_restarted` adds one to the restarts of a lease.
  const [leases, homes] = [new Map<string, Lease>(), new Map<string, HomeRecord>()];
  const restarted = (l: Lease): Lease => ({ ...l, restarts: (l.restarts ?? 0) + 1 });
  const isLive = (l: Lease): boolean => ['booting', 'awaiting_first_tick', 'running'].includes(l.state);
  const [steps, want]: unknown[][] = [[], []];
  const ends = { ok: 0, refuse: 0, tooLate: 0 };
  for (let n = 0; n < 3_000; n++) {
    const [nextLeases, nextHomes] = [new Map(leases), new Map(homes)];
    const all = Array.from({ length: random(6) }, () => {
      const l = pick(random, some);
      const id = pick(random, HOME_IDS);
      const kind = random(6);
      if (kind === 0) { const it = { ...l, paidIntervals: n }; nextLeases.set(l.id, it); return ['putLease', it]; }
      if (kind === 1) { const it = nextLeases.get(l.id); if (it) nextLeases.set(l.id, restarted(it)); return ['restart', l.id]; }
      if (kind === 2) { for (const it of nextLeases.values()) if (isLive(it)) nextLeases.set(it.id, restarted(it)); return ['restartAll']; }
      if (kind === 3) { const it = { ...HOME, homeId: id, createdAt: NOW + n }; nextHomes.set(id, it); return ['putHome', it]; }
      if (kind === 4) { const it = nextHomes.get(id); if (it) nextHomes.set(id, { ...it, paidMs: 7 }); return ['markHome', id]; }
      nextHomes.delete(id);
      return ['removeHome', id];
    });
    const end = pick(random, ['ok', 'ok', 'refuse', 'tooLate'] as const);
    steps.push(['many', all, end]);
    // With no lease there is no number that can't be saved.
    const isSaved = end === 'ok' || (end === 'tooLate' && nextLeases.size === 0);
    want.push(isSaved ? 'ok' : end === 'refuse' ? 'refused' : 'InvalidInput');
    ends[end]++;
    if (isSaved) {
      for (const [to, from] of [[leases, nextLeases], [homes, nextHomes]] as Array<[Map<string, unknown>, Map<string, unknown>]>) { to.clear(); for (const [id, it] of from) to.set(id, it); }
    }
    // What it has in memory, and what is on the disk.
    const both = json([[...leases.values()], [...homes.values()]]);
    steps.push(['read'], ['files']);
    want.push(both, both);
  }
  assert.ok(Math.min(...Object.values(ends)) > 500, JSON.stringify(ends));
  const said = await records(dir, steps) as unknown[];
  want.forEach((it, i) => {
    // A file is not made before it has a record.
    const got = i % 3 === 2 ? (said[i] as Array<string | null>).map((text) => JSON.parse(text ?? '[]') as unknown) : said[i];
    assert.deepEqual(got, it, `step ${i}: ${JSON.stringify(steps[i - (i % 3)])}`);
  });
  assert.deepEqual([held(dir, 'leases.json'), held(dir, 'homes.json')], json([[...leases.values()], [...homes.values()]]));
});

test('a change of the leases alone does not write homes.json, and one of the homes alone not leases.json', { skip }, async (t) => {
  const dir = folder(t);
  const files = (): number[] => ['leases.json', 'homes.json'].map((name) => statSync(join(dir, name)).ino);
  // As TypeScript writes them, with a home twice, so that this host would write other bytes.
  writeFileSync(join(dir, 'leases.json'), JSON.stringify([LEASE], null, 1));
  writeFileSync(join(dir, 'homes.json'), JSON.stringify([HOME, HOME], null, 1));
  const [leases, homes] = files();
  assert.deepEqual(await records(dir, [['putHome', HOME], ['putLease', OTHER]]), ['ok', 'ok']);
  // One write at most, since the second of two could have the first number again.
  const [leases2, homes2] = files();
  assert.ok(leases2 !== leases && homes2 === homes);
  assert.deepEqual(await records(dir, [['putHome', { ...HOME, paidMs: 8 }]]), ['ok']);
  const [leases3, homes3] = files();
  assert.ok(leases3 === leases2 && homes3 !== homes2);
});

/** What `Records` makes of a text before it looks at the records in it. */
const askText = (texts: string[]) => askHost(texts.map((it) => ({ op: 'N', bytes: Buffer.from(it) })));

/** With each half of a surrogate pair as U+FFFD, in names too, which is what docker is given of it. */
const wellFormed = (v: unknown): unknown =>
  typeof v === 'string' ? v.toWellFormed()
    : Array.isArray(v) ? v.map(wellFormed)
      : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([name, it]) => [name.toWellFormed(), wellFormed(it)])) : v;

test('a listed difference: half of a surrogate pair in a lease is read as U+FFFD, which is what its box got', { skip }, async (t) => {
  // What Node hands to docker.
  assert.equal(Buffer.from('\ud800').toString('hex'), 'efbfbd');
  assert.equal(execFileSync(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', 'a\udc00\ud800b']).toString('hex'), '61efbfbdefbfbd62');

  const dir = folder(t);
  const script = 'print(1) # \ud800 \udc00 \ud83d\ude00 \ud800\ud800x \\ud800 é\u0000';
  const odd: Lease = { ...LEASE, id: '04'.repeat(16), job: { image: 'x\udfff', args: { SCRIPT: script, 'A\ud800': '\ud800' } } };
  const store = new LeaseStore(join(dir, 'leases.json'));
  for (const l of [LEASE, odd, OTHER]) store.put(l);
  const text = readFileSync(join(dir, 'leases.json'), 'utf8');
  assert.ok(text.includes('# \\ud800 \\udc00'));

  const want = wellFormed(json([LEASE, odd, OTHER])) as Lease[];
  assert.equal(want[1]!.job.args.SCRIPT, 'print(1) # \ufffd \ufffd \ud83d\ude00 \ufffd\ufffdx \\ud800 é\u0000');
  assert.deepEqual(await records(dir, [['read']]), [[want, []]]);
  // Not written before something changes.
  assert.equal(readFileSync(join(dir, 'leases.json'), 'utf8'), text);
  const third = { ...LEASE, id: '05'.repeat(16) };
  assert.deepEqual(await records(dir, [['putLease', third]]), ['ok']);
  assert.deepEqual(store.all(), [...want, json(third)]);

  writeFileSync(join(dir, 'homes.json'), JSON.stringify([{ ...HOME, sys: ['\ud800'], later: '\udc00' }]));
  assert.deepEqual((await records(dir, [['read']]) as [[unknown, unknown]])[0][1], [json({ ...HOME, sys: ['\ufffd'], later: '\ufffd' })]);
});

test('100,000 random texts of backslashes, u, digits, quotes and halves: the string that JSON.parse(..).toWellFormed() gives, or refused by both', { skip }, async () => {
  const random = seeded(16);
  const PARTS = ['\\', '\\', '\\\\', 'u', 'U', '"', 'd', '8', '0', 'F', 'g', 'n', ' ', 'é', '😀', '\\ud800', '\\uDBFF', '\\udc00', '\\uDfFf', '\\ud83d\\ude00', '\\uD83D\\uDE00', '\\ud7ff', '\\ue000', '\\u0000', '\\u005c', '\\ud80', '\\\\ud800', '\\"', '\\n'];
  const fixed = ['"\\ud800"', '"\\ud800', '"\\ud800\\"', '\\ud800', '"" \\ud800', '["\\ud800"\\udc00]', '"\\ud800\\ud83d\\ude00"', '"\\udc00\\ud800"', '"\\ud800\\n\\udc00"', '"\\ud800udc00"', '"\\\\ud800"', '"\\\\\\ud800"', '"\\ud800\\', '"\\ud800\\u', '"\\ud800\\udc0', '"\\ud800\\\\udc00"', ''];
  const texts = [...fixed, ...Array.from({ length: 100_000 - fixed.length }, () => {
    // Half of them only of parts that a string may have, or few would be JSON.
    const from = random(2) ? PARTS : PARTS.slice(13, 25).concat(PARTS.slice(26));
    const inner = Array.from({ length: random(9) }, () => pick(random, from)).join('');
    return random(20) ? `"${inner}"` : inner;
  })];
  let [read, changed, refused] = [0, 0, 0];
  const got = await askText(texts);
  texts.forEach((text, i) => {
    let theirs: unknown;
    try { theirs = JSON.parse(text); } catch { refused++; return assert.equal(got[i]!.ok, false, text); }
    read++;
    if (JSON.stringify(theirs) !== JSON.stringify(wellFormed(theirs))) changed++;
    assert.ok(got[i]!.ok, text);
    assert.deepEqual(JSON.parse(got[i]!.bytes.toString()), wellFormed(theirs), text);
  });
  assert.ok(read > 40_000 && changed > 20_000 && refused > 20_000, `${read} read, ${changed} changed, ${refused} refused`);
});

test('any other text that JSON.parse takes: one that the host in TypeScript can write is read', { skip }, async (t) => {
  const dir = folder(t);
  const every = Array.from({ length: 0x3000 }, (_, i) => String.fromCharCode(i)).join('');
  const args = { [every]: every, '': '', b: '1', 2: '2', ['__proto__']: 'x', SCRIPT: '\ufeff\u2028\u2029\uffff\u{10ffff}\0' };
  const l = { ...LEASE, job: { image: every, args } };
  new LeaseStore(join(dir, 'leases.json')).put(l);
  assert.deepEqual(await records(dir, [['read']]), [[[json(l)], []]]);
  // What that host never writes: more than 64 deep, and bytes that are not UTF-8. Both stop the start.
  const deep = `${'['.repeat(65)}${']'.repeat(65)}`;
  for (const text of [`[{"id":${deep}}]`, Buffer.concat([Buffer.from('[{"id":"'), Buffer.from([0xff]), Buffer.from('"}]')])]) {
    JSON.parse(text.toString());
    assert.equal(await withText(t, text), "can't read leases.json in CHARTER_DATA_DIR: it is not JSON");
  }
});

test('over 16 MiB warns, once a day', { skip }, async (t) => {
  const dir = folder(t);
  const line = (name: string, mib: number): string => `${name} has ${mib} MiB. Over 64 MiB it can't be written, and then no lease can be opened or paid`;
  // The text of a lease with a member of this many bytes, to come to a length exactly.
  const file = (length: number): string => {
    const empty = JSON.stringify([{ ...LEASE, later: '' }]).length;
    return JSON.stringify([{ ...LEASE, later: 'x'.repeat(length - empty) }]);
  };
  const warnings = [['warning', NOW], ['warning', NOW + 1], ['warning', NOW + DAY - 1], ['warning', NOW + DAY], ['warning', NOW + DAY + 1]];
  writeFileSync(join(dir, 'leases.json'), file(16 * 1024 * 1024));
  assert.deepEqual(await records(dir, warnings), [null, null, null, null, null]);
  writeFileSync(join(dir, 'leases.json'), file(16 * 1024 * 1024 + 1));
  assert.deepEqual(await records(dir, warnings), [line('leases.json', 16), null, null, line('leases.json', 16), null]);
  // By a change of the host itself.
  writeFileSync(join(dir, 'leases.json'), file(16 * 1024 * 1024 - 100));
  assert.deepEqual(await records(dir, [['warning', NOW], ['putLease', OTHER], ['warning', NOW], ['warning', NOW + 1]]), [null, 'ok', line('leases.json', 16), null]);
  rmSync(join(dir, 'leases.json'));
  writeFileSync(join(dir, 'homes.json'), JSON.stringify([{ ...HOME, later: 'x'.repeat(17 * 1024 * 1024) }]));
  assert.deepEqual(await records(dir, warnings), [line('homes.json', 17), null, null, line('homes.json', 17), null]);
});

test('the host itself stops before it answers anyone if a file of records can not be read, and says why', { skip, timeout: 20_000 }, async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, 'leases.json'), '[{}]');
  const { child, ended } = startProgram(['run'], { ...ENV, CHARTER_DATA_DIR: dir, CHARTER_HOST_PORT: String(await freePort()) });
  t.after(() => { child.kill('SIGKILL'); });
  const { status, error } = await ended;
  assert.equal(status, 1);
  assert.match(error, /can't read leases\.json in CHARTER_DATA_DIR: record 1 has a wrong or missing id/);
  assert.equal(readFileSync(join(dir, 'leases.json'), 'utf8'), '[{}]');
});
