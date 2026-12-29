// The copies of published files that the host in Rattle keeps (rattle/host/src/copies.rt): who shares one, for how long, and what they may take together. Each home here
// serves files only, so no port of this machine is used, and this file may run beside web.test.ts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import { SLACK } from '../rattle-base/serve.js';
import { short } from './world.js';
import { archive, call, keyOf, memory, times, up, webHost, type Up, type WebHost } from './webs.js';

const skip = coreRunsHere();
const LARGE = 19 * 1024 * 1024;

/** One client of a file. It takes `rate` bytes a second, or nothing after the first piece. */
interface Client { got: () => number; isCut: () => boolean; isWhole: () => boolean; leave: () => void }
function client(t: TestContext, port: number, name: string, path = '/large.bin', rate = 0): Client {
  const socket = connect(port, '127.0.0.1');
  let [got, isCut, whole, left, budget] = [0, false, Infinity, false, 1];
  const isWhole = (): boolean => got >= whole;
  socket.on('error', () => undefined);
  // One that reads nothing does not see the end: `sockets` asks Linux.
  socket.on('close', () => { if (!left && !isWhole()) isCut = true; });
  socket.on('data', (part: Buffer) => {
    if (got === 0) {
      const end = part.indexOf('\r\n\r\n');
      const length = /content-length: (\d+)/i.exec(part.subarray(0, end).toString('latin1'));
      if (part.toString('latin1', 9, 12) === '200' && length) whole = end + 4 + Number(length[1]);
    }
    got += part.length;
    budget -= part.length;
    if (budget <= 0) socket.pause();
  });
  const timer = setInterval(() => { budget = Math.min(budget + rate / 20, rate); if (budget > 0) socket.resume(); }, 50);
  const leave = (): void => { left = true; clearInterval(timer); socket.destroy(); };
  t.after(leave);
  socket.write(`GET ${path} HTTP/1.1\r\nHost: ${name}\r\n\r\n`);
  return { got: () => got, isCut: () => isCut, isWhole, leave };
}
/** One small file, and how long it took. */
async function page(port: number, it: Up, path = '/index.html'): Promise<{ status: number; body: string; ms: number }> {
  const at = Date.now();
  const got = await call(port, it.name, { path });
  return { status: got.status, body: got.body, ms: Date.now() - at };
}

/** `n` homes that serve files only. */
async function homes(t: TestContext, n: number, args: string[], more = {}): Promise<WebHost & { all: Up[]; publish: (it: Up, files: Record<string, string | Buffer> | number) => void }> {
  const host = await webHost(t, 'ours', args, { CHARTER_MAX_LEASES: String(n), CHARTER_MAX_HOMES: String(n), ...more });
  const all: Up[] = [];
  for (let i = 0; i < n; i++) all.push(await up(host.w, i, 'static'));
  return { ...host, all, publish: (it, files) => { host.w.town.published.set(`charter-${it.id}`, typeof files === 'number' ? files : archive(files)); } };
}
/** A folder of nearly the most that may be published, another for each `n`. */
const large = (n: number): Record<string, string | Buffer> => ({ 'index.html': `${n}`, 'large.bin': Buffer.alloc(LARGE, n) });

/** Changes the folder of each of these again and again, with a client that is slow to take the file of each. Every few changes nobody asks for a while. */
async function press(t: TestContext, { port, w, publish }: Awaited<ReturnType<typeof homes>>, by: Up[], rounds: number): Promise<{ clients: Client[]; isOver: () => void; done: Promise<unknown> }> {
  const clients: Client[] = [];
  let isOver = false;
  let n = 0;
  const done = Promise.all(by.map(async (it) => {
    while (!isOver) {
      for (let i = 0; i < 3 && !isOver; i++) {
        publish(it, large(++n % 250));
        await sleep(350);
        if (isOver) return;
        clients.push(client(t, port, it.name));
        await sleep(150);
      }
      await sleep(900);
    }
  }));
  t.after(() => { isOver = true; });
  const before = w.town.copies.length;
  await w.until('the folders were read a few times', () => w.town.copies.length - before >= 3 * rounds * by.length, 60_000);
  return { clients, isOver: () => { isOver = true; }, done };
}

test('a renter who changes a folder while clients are slow, also over quiet times, stops no other home', { skip, timeout: 120_000 }, async (t) => {
  const host = await homes(t, 2, times({ fresh: 300, idle: 600 }));
  const [a, b] = host.all as [Up, Up];
  host.publish(b, { 'index.html': 'b' });
  const it = await press(t, host, [a], 5);
  for (let i = 0; i < 5; i++) {
    const got = await page(host.port, b);
    assert.deepEqual([got.status, got.body], [200, 'b'], `after ${got.ms} ms, with ${it.clients.length} slow clients`);
    assert.ok(got.ms < 5_000, `${got.ms} ms`);
    await sleep(350);
  }
  // The most of one home, and what the rest of the host takes.
  const kB = await memory(host.w.child!.pid!, 'VmRSS');
  t.diagnostic(`${it.clients.length} slow clients, ${kB} kB`);
  assert.ok(kB < (72 + 50) * 1024, `${kB} kB`);
  it.isOver();
  await it.done;
});

test('a folder that does not change has one copy, over quiet times too, and nobody is cut', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a], publish, w } = await homes(t, 1, times({ fresh: 300, idle: 600 }));
  const files = large(1);
  const clients: Client[] = [];
  // What a folder may be for a moment between: as it is, away while it is published again, not to be read, and another.
  const betweens: Array<undefined | number | Record<string, string>> = [undefined, undefined, undefined, undefined, 404, 500, { 'index.html': 'other' }];
  for (const between of betweens) {
    if (between !== undefined) {
      publish(a!, between);
      await page(port, a!);
      await sleep(1_050);
    }
    publish(a!, files);
    clients.push(client(t, port, a!.name, '/large.bin', 2 * 1024 * 1024));
    await w.until('it began', () => clients.at(-1)!.got() > 0);
    await sleep(800);
  }
  const kB = await memory(w.child!.pid!, 'VmRSS');
  t.diagnostic(`${clients.length} clients, ${kB} kB`);
  await w.until('all have it', () => clients.every((it) => it.isWhole() || it.isCut()), 30_000);
  assert.deepEqual(clients.map((it) => it.isCut()), clients.map(() => false));
  assert.ok(w.town.copies.length >= 9, `${w.town.copies.length} reads`);
  // One copy, and what comes in while it is compared.
  assert.ok(kB < (2 * 20 + 30) * 1024, `${kB} kB`);
});

test('three renters together who do the same stop no other home either', { skip, timeout: 180_000 }, async (t) => {
  const host = await homes(t, 5, times({ fresh: 300, idle: 600 }));
  const [a, b, c, d, e] = host.all as [Up, Up, Up, Up, Up];
  host.publish(d, { 'index.html': 'd', 'large.bin': Buffer.alloc(LARGE, 1) });
  host.publish(e, { 'index.html': 'e' });
  // Someone who takes a file of another home, at 2 MB a second.
  const honest = client(t, host.port, d.name, '/large.bin', 2e6);
  await host.w.until('it began', () => honest.got() > 0);
  const it = await press(t, host, [a, b, c], 4);
  let worst = 0;
  for (let i = 0; i < 6; i++) {
    const got = await page(host.port, e);
    worst = Math.max(worst, got.ms);
    assert.deepEqual([got.status, got.body], [200, 'e'], `after ${got.ms} ms`);
    await sleep(350);
  }
  t.diagnostic(`the slowest answer of another home: ${worst} ms, with ${it.clients.length} slow clients`);
  assert.ok(worst < 15_000);
  await host.w.until('the file of another home is whole', () => honest.isWhole() || honest.isCut(), 30_000);
  assert.ok(honest.isWhole(), `cut after ${honest.got()} bytes`);
  it.isOver();
  await it.done;
});

test('a client has to take a file at the least rate, and one that does gets all of it', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a], publish, w } = await homes(t, 1, times({ taken: 1_000, rate: 4_000_000 }));
  publish(a!, large(1));
  const at = Date.now();
  // It takes some of it 20 times a second, so it never stands still.
  const slow = client(t, port, a!.name, '/large.bin', 600_000);
  const quick = client(t, port, a!.name, '/large.bin', 12_000_000);
  await w.until('the quick one has it', () => quick.isWhole(), 15_000);
  quick.leave();
  // What Linux has for the slow one still comes after the end, so ask whether the host has let go.
  await w.until('the slow one is let go', async () => (await sockets(w.child!.pid!, port)) === 0, 15_000 - (Date.now() - at));
  assert.ok(!slow.isWhole());
});
/** How many connections to this port the host has. */
async function sockets(pid: number, port: number): Promise<number> {
  const hex = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  const inodes = new Set((await readFile(`/proc/${pid}/net/tcp`, 'utf8')).split('\n').map((line) => line.trim().split(/\s+/)).filter((f) => f[1] === hex && f[3] !== '0A').map((f) => f[9]));
  const links = await Promise.all((await readdir(`/proc/${pid}/fd`)).map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')));
  return links.filter((it) => inodes.has(/^socket:\[(\d+)\]$/.exec(it)?.[1] ?? '')).length;
}

test('a read that takes longer than a copy is fresh is one read for all who wait, and so is one that fails', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a], publish, w } = await homes(t, 1, times({ fresh: 500 }));
  const { town } = w;
  town.copying = () => sleep(1_500);
  /** Ten at once, and five more while the folder is read. */
  const many = async (): Promise<string[]> => {
    const first = Array.from({ length: 10 }, () => call(port, a!.name));
    await sleep(900);
    const later = Array.from({ length: 5 }, () => call(port, a!.name));
    return (await Promise.all([...first, ...later])).map((it) => `${it.status} ${it.body}`);
  };
  publish(a!, { 'index.html': 'one' });
  assert.deepEqual(new Set(await many()), new Set(['200 one']));
  assert.equal(town.copies.length, 1);
  // It is fresh from its end.
  assert.equal((await call(port, a!.name)).body, 'one');
  assert.equal(town.copies.length, 1);
  await sleep(600);
  publish(a!, 500);
  assert.deepEqual(new Set(await many()), new Set(['503 The files published here cannot be read right now.\n']));
  assert.equal(town.copies.length, 2);
  // Not tried again for a second after its end, and then it is.
  assert.equal((await call(port, a!.name)).status, 503);
  assert.equal(town.copies.length, 2);
  town.copying = () => undefined;
  publish(a!, { 'index.html': 'two' });
  assert.equal((await call(port, a!.name)).status, 503);
  await sleep(1_050);
  assert.equal((await call(port, a!.name)).body, 'two');
  assert.equal(town.copies.length, 3);
});

test('what is logged: a folder that can\'t be read once, however often it is asked for, with 8 characters of the lease and nothing of the visitor', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a], publish, w } = await homes(t, 1, times({ fresh: 100 }));
  assert.match(w.errors, new RegExp(`^charter-host: web names on 127\\.0\\.0\\.1:${port} for \\*\\.homes\\.example\\.net$`, 'm'));
  const lines = (): string[] => w.errors.split('\n').filter((line) => line.includes('published files'));
  publish(a!, 500);
  for (let i = 0; i < 3; i++) {
    assert.equal((await call(port, a!.name, { path: '/s3cret-name?s3cret-query', headers: { 'x-forwarded-for': '9.9.9.9', cookie: 's3cret-cookie' } })).status, 503);
    await sleep(1_050);
  }
  assert.equal(w.town.copies.length, 3);
  assert.deepEqual(lines(), [`charter-host: lease ${short(a!.id)}: the published files can't be read`]);
  // Once it could be read again, the next failure is another.
  publish(a!, { 'index.html': 'ok' });
  assert.equal((await call(port, a!.name)).status, 200);
  await sleep(150);
  publish(a!, 500);
  assert.equal((await call(port, a!.name)).status, 503);
  await w.until('it is logged', () => lines().length === 2);
  assert.doesNotMatch(w.wrote, /s3cret|9\.9\.9\.9|index\.html/);
});

test('who waited for a read gets what it gave, also when a copy is fresh for no time', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a], publish, w } = await homes(t, 1, times({ fresh: 1 }));
  w.town.copying = () => sleep(500);
  publish(a!, { 'index.html': 'one' });
  const got = await Promise.all(Array.from({ length: 10 }, () => call(port, a!.name)));
  assert.deepEqual(got.map((it) => it.body), Array.from({ length: 10 }, () => 'one'));
  assert.equal(w.town.copies.length, 1);
});

test('a home taken down while its folder is read is not served from it', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a], publish, w } = await homes(t, 1, times({ fresh: 500 }));
  publish(a!, { 'index.html': 'one' });
  let isReading = false;
  w.town.copying = async () => { isReading = true; await sleep(1_500); };
  const many = Array.from({ length: 5 }, () => call(port, a!.name));
  await w.until('it is read', () => isReading);
  await w.ask('POST', `/v1/leases/${a!.id}/web`, { web: false });
  assert.deepEqual(new Set((await Promise.all(many)).map((it) => it.body)), new Set(['This home has no web address.\n']));
});

test('72 MiB for one home: the oldest copy is given up, and who took from it is cut', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a, b], publish, w } = await homes(t, 2, times({ fresh: 300 }));
  publish(b!, { 'index.html': 'b', 'large.bin': Buffer.alloc(LARGE, 9) });
  const other = client(t, port, b!.name);
  const clients: Client[] = [];
  for (let n = 1; n <= 3; n++) {
    publish(a!, large(n));
    clients.push(client(t, port, a!.name));
    await w.until('it began', () => clients.at(-1)!.got() > 0);
    await sleep(350);
  }
  assert.equal(await sockets(w.child!.pid!, port), 4, 'three copies fit');
  publish(a!, large(4));
  assert.equal((await page(port, a!)).body, '4');
  // Now and not before: the first is cut, and nobody else.
  await w.until('one is cut', async () => (await sockets(w.child!.pid!, port)) === 3, 5_000);
  await sleep(2_500);
  assert.equal(await sockets(w.child!.pid!, port), 3);
  assert.ok(!other.isCut());
});

test('256 MiB for all: the home that holds the most gives up first', { skip, timeout: 90_000 }, async (t) => {
  const { port, all, publish, w } = await homes(t, 6, times({ fresh: 300 }));
  const [f, ...large_] = [all[5]!, ...all.slice(0, 5)];
  publish(f, large(99));
  const small = client(t, port, f.name);
  await w.until('it began', () => small.got() > 0);
  // Four homes with three copies each, one after another, and then a sixth home, for whose read there is no room.
  for (let n = 1; n <= 3; n++) {
    for (const it of large_.slice(0, 4)) publish(it, large(n));
    await Promise.all(large_.slice(0, 4).map(async (it) => { const c = client(t, port, it.name); await w.until('it began', () => c.got() > 0, 25_000); }));
    await sleep(350);
  }
  const before = await sockets(w.child!.pid!, port);
  const last = large_[4]!;
  publish(last, { 'index.html': 'last' });
  const got = await page(port, last);
  assert.deepEqual([got.status, got.body], [200, 'last']);
  await sleep(3_000);
  const after = await sockets(w.child!.pid!, port);
  t.diagnostic(JSON.stringify({ before, after, ms: got.ms, kB: await memory(w.child!.pid!, 'VmRSS') }));
  assert.ok(before <= 13 && after < 13 && after >= before - 2, `${before}, then ${after}`);
  assert.ok(await memory(w.child!.pid!, 'VmRSS') < (256 + 50) * 1024);
  small.leave();
  await sleep(200);
  assert.equal(await sockets(w.child!.pid!, port), after - 1, 'the one with one copy was not cut');
});

test('three folders are read at once, and the next when one is done', { skip, timeout: 60_000 }, async (t) => {
  const { port, all, publish, w } = await homes(t, 5, []);
  for (const it of all) publish(it, { 'index.html': it.id });
  let [now, most] = [0, 0];
  w.town.copying = async () => { most = Math.max(most, ++now); await sleep(400); now--; };
  const at = Date.now();
  assert.deepEqual((await Promise.all(all.map((it) => call(port, it.name)))).map((it) => it.body), all.map((it) => it.id));
  assert.equal(most, 3);
  assert.ok(Date.now() - at >= 800);
});

/** An archive with 1000 files whose names are as long as they may be, of a byte that is no UTF-8. */
function longNames(): Buffer {
  const files = Array.from({ length: 1_000 }, (_, i) => [`${`${i}`.padStart(4, '0')}${`/${'Q'.repeat(249)}`.repeat(16)}`, ''] as const);
  const tar = archive(Object.fromEntries(files));
  for (let i = 0; i < tar.length; i++) if (tar[i] === 0x51) tar[i] = 0xff;
  return tar;
}
test('names take no memory beside the archive', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a, b], publish, w } = await homes(t, 2, []);
  publish(b!, { 'index.html': 'b' });
  assert.equal((await call(port, b!.name)).status, 200);
  const pid = w.child!.pid!;
  const tar = longNames();
  w.town.published.set(`charter-${a!.id}`, tar);
  assert.equal((await call(port, a!.name, { path: '/none' })).status, 404);
  const name = `0007${`/${'%EF%BF%BD'.repeat(249)}`.repeat(4)}`;
  assert.equal((await call(port, a!.name, { path: `/${name}` })).status, 404);
  // What the reading took goes back to Linux within a minute at most, so wait for less than twice the archive.
  const before = await memory(pid, 'VmRSS');
  t.diagnostic(`${tar.length >> 10} kB of archive, ${before} kB in all`);
  assert.ok(before < 12 * 1024 + (tar.length >> 10), `${before} kB`);
});

test('a request for a file costs little, whatever the names in the folder are, and 60 at once hold up no paid tick', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a, b], w } = await homes(t, 2, []);
  const pid = w.child!.pid!;
  /** What the host has used of the processors, in ms. */
  const used = async (): Promise<number> => { const it = (await readFile(`/proc/${pid}/stat`, 'latin1')).split(') ')[1]!.split(' '); return 10 * (Number(it[11]) + Number(it[12])); };
  // 1000 names of 4096 bytes, the longest there may be, that differ at their end alone, and one that is as long and is not there. A `Q` stands for a byte that is no UTF-8:
  // in a request that is nine letters, so a head has room for some only.
  const names = (some: number): string[] => Array.from({ length: 1_001 }, (_, n) => `${'Q'.repeat(some)}${'x'.repeat(4_096 - 15 - 4 - some)}${String(n).padStart(4, '0')}`);
  const tick = async (i: number): Promise<number> => { const at = Date.now(); assert.equal((await w.tick(b!.id, i)).status, 200); return Date.now() - at; };
  let ticks = 0;
  for (const [about, all] of [['text', names(0)], ['no UTF-8', names(1_000)]] as const) {
    const tar = archive(Object.fromEntries(all.slice(0, 1_000).map((it) => [it, ''])));
    for (let i = tar.indexOf(0x51); i >= 0; i = tar.indexOf(0x51, i)) tar[i] = 0xff;
    w.town.published.set(`charter-${a!.id}`, tar);
    // The copy before is fresh for 10 seconds.
    if (ticks > 0) await sleep(10_100);
    const path = (it: string): string => `/${it.replaceAll('Q', '%EF%BF%BD')}`;
    assert.equal((await call(port, a!.name, { path: path(all[999]!) })).status, 200);
    const before = await used();
    const [at, seen] = [Date.now(), [] as number[]];
    // Not 64, the most of one home: the place of a request is free a moment after its answer.
    const many = Array.from({ length: 60 }, async () => { for (let i = 0; i < 5; i++) assert.equal((await call(port, a!.name, { path: path(all[1_000]!) })).status, 404); });
    for (let i = 0; i < 5; i++) seen.push(await tick(++ticks));
    await Promise.all(many);
    const each = (await used() - before) / 300;
    t.diagnostic(`${about}: ${each.toFixed(2)} ms of a processor for a request, 300 in ${Date.now() - at} ms, the slowest tick ${Math.max(...seen)} ms`);
    assert.ok(each < 1.5, `${each} ms`);
    assert.ok(Math.max(...seen) < SLACK, `${seen}`);
  }
});

test('a new lease in the same home gets none of the files of the one before', { skip, timeout: 60_000 }, async (t) => {
  const { port, all: [a], publish, w } = await homes(t, 1, times({ fresh: 300_000 }), { CHARTER_INTERVAL_SECONDS: '4' });
  publish(a!, { 'index.html': 'before' });
  assert.equal((await page(port, a!)).body, 'before');
  await w.until('the first lease is over', () => w.lease(a!.id).state === 'closed', 40_000);
  const job = homeJob(keyOf(0));
  const { json } = await w.open({ ...job, args: { ...job.args, WEB: 'static' } });
  assert.equal((await w.tick(json.leaseId, 0)).status, 200);
  assert.equal(w.lease(json.leaseId).homeId, a!.homeId);
  w.town.published.set(`charter-${json.leaseId}`, archive({ 'index.html': 'after' }));
  assert.equal((await page(port, a!)).body, 'after');
});
