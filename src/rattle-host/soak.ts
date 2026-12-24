import { request } from 'node:http';
import { connect } from 'node:net';
import { readdirSync, readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { seeded } from '../door/test-core.js';
import { archive, DOMAIN, serveAt, up, webHost, type Up } from './webs.js';

/**
 * The host in Rattle for an hour (`MINUTES`), under all that a door asks and much that nobody should: ticks that are paid, status, jobs that are opened, run and
 * read, homes that sleep and wake, a Docker that is silent now and then, connections that are slow, broken, forged or far too many, and visitors of the homes' web names: pages, published
 * files, slow ones and hostile ones. No test, and not run by `npm test`. It fails if an answer is wrong or a count is:
 *
 *     MINUTES=60 node --test --import tsx src/rattle-host/soak.ts
 *
 * `KINDS` picks some of the loads. Each comes at a constant rate, well below what this program can keep to the end: if it falls behind, that is a failure of the run.
 *
 * The rules for the host's memory, with any load: the highest of the last third of the time is at most 10% above the highest of the middle third, and it is never
 * above 32 MiB. With visitors (`pages`, `files`, `slow`, `badVisits`) the copies of the published files come on top of that, as said before the run. It is looked at each second. Each job leaves a lease on record for good, and that is in these numbers.
 */
const MINUTES = Number(process.env.MINUTES ?? 60);
const MOST_KIB = 32 * 1024;
/** How many samples are told, and the time between the requests of each load, in milliseconds. */
const SAMPLES = 12;
const EVERY = { ticks: 500, looks: 200, hostile: 500, pages: 100, files: 200, slow: 2_000, badVisits: 500 };
const VISITS = ['pages', 'files', 'slow', 'badVisits'];
/** What each home that serves files has published. It stays the same, but for a file with a hidden name that nobody may get. */
const PUBLISHED = archive({ 'index.html': 'a page\n'.repeat(300), 'file.bin': Buffer.alloc(150 * 1024, 'charter'), '.env': 's3cret' });

test(`a host for ${MINUTES} minutes`, { timeout: (MINUTES + 5) * 60_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Math.floor(Math.random() * 1e9));
  const below = seeded(seed);
  const { w, port: webPort } = await webHost(t, undefined, [], { CHARTER_MAX_LEASES: '8', CHARTER_MAX_HOMES: '5', CHARTER_HOME_SLEEP_MAX: '1' });
  const output = Buffer.alloc(60_000, 'x');
  w.town.work = () => ({ ms: 200, code: 0, result: output });
  await w.start('ours');
  const pid = w.child!.pid!;
  const wrong: string[] = [];
  const bad = (what: string): void => { if (wrong.length < 50) wrong.push(`${new Date().toISOString()} ${what}`); };
  const did: Record<string, number> = {};
  const one = (what: string): void => { did[what] = (did[what] ?? 0) + 1; };
  const until = Date.now() + MINUTES * 60_000;
  let isOver = false;
  after(() => { isOver = true; });
  const goes = (): boolean => !isOver && Date.now() < until;
  /** Does it again and again, each `ms` after the last was due, however long one takes. */
  const paced = async (what: string, ms: number, f: () => Promise<void>): Promise<void> => {
    for (let due = Date.now(); goes(); due += ms) {
      await f();
      const wait = due + ms - Date.now();
      if (wait > 0) await sleep(wait);
      // A Docker that is silent for 8 s may hold up a tick, and that is made up for.
      if (wait < -30_000) { bad(`${what} fell ${-wait} ms behind`); return; }
    }
  };

  const homes: string[] = [];
  // Three that have a web server, and two that serve what they publish.
  const [served, files]: Up[][] = [[], []];
  for (const key of [0, 1, 2, 3, 4]) {
    const it = await up(w, key, key < 3 ? undefined : 'static');
    (key < 3 ? served : files)!.push(it);
    homes.push(it.id);
    if (key > 2) w.town.published.set(`charter-${it.id}`, PUBLISHED);
  }
  const next = new Map(homes.map((id) => [id, 1]));
  let jobTicks = 0;
  /** Until when each home was not up, and Docker silent. */
  const away = new Map<string, number>();
  let silence = 0;
  /** Whether Docker was silent at any moment since `at`, or shortly before. */
  const silent = (at: number): boolean => silence + 5_000 > at;
  /** How long the ticks took, but for those that a silent Docker held up. */
  const tookMs: number[] = [];
  // The door has one queue for each host, and pays one tick after another.
  let turn: Promise<unknown> = Promise.resolve();
  const pay = (id: string, n: number) => { const mine = turn.then(() => w.tick(id, n)); turn = mine.catch(() => undefined); return mine; };

  const ticks = (): Promise<void> => paced('ticks', EVERY.ticks, async () => {
    const id = homes[below(homes.length)]!;
    const n = next.get(id)!;
    // Now and then one that comes twice, or too early.
    const kind = below(20);
    if (kind === 0) { const { status, json } = await w.ask('GET', `/v1/leases/${id}`); if (status !== 200 || json.lease.paidIntervals !== n) bad(`${id} has ${json.lease?.paidIntervals} of ${n}`); }
    const at = Date.now();
    const said = await pay(id, n).catch((e: unknown) => ({ status: 0, json: String(e) }));
    if (!silent(at)) tookMs.push(Date.now() - at);
    if (said.status !== 200 || said.json.paidIntervals !== n + 1 || said.json.duplicate) bad(`tick ${n} of ${id}: ${JSON.stringify(said)}`);
    else { next.set(id, n + 1); one('ticks'); }
  });
  const looks = (): Promise<void> => paced('looks', EVERY.looks, async () => {
    for (const path of [`/v1/leases/${homes[below(homes.length)]}`, '/v1/offer', '/v1/health']) {
      const { status } = await w.ask('GET', path).catch(() => ({ status: 0 }));
      if (status !== 200) bad(`${path}: ${status}`);
      one('looks');
    }
  });
  const jobs = async (): Promise<void> => {
    while (goes()) {
      await sleep(10_000);
      if (w.town.isSilent) continue;
      const { json } = await w.open({ image: 'charter-job-python', args: { SCRIPT: 'print(1)' } });
      const id = json.leaseId as string;
      // Docker may have gone silent meanwhile.
      if (json.state === 'closed') { if (json.error !== 'boot_failed') bad(`a job: ${JSON.stringify(json)}`); else one('jobs that got no box'); continue; }
      const paid = await pay(id, 0).catch((e: unknown) => ({ status: 0, json: String(e) }));
      if (paid.status !== 200) { if (paid.status !== 409) bad(`a job's tick: ${JSON.stringify(paid)}`); continue; }
      jobTicks++;
      const isDone = await w.until('a job is done', async () => (await w.ask('GET', `/v1/leases/${id}`)).json.lease.state !== 'running', 90_000).catch(() => false);
      const parts = isDone ? await Promise.all([0, 1].map((n) => w.ask('GET', `/v1/leases/${id}/output/${n}`))) : [];
      if (!Buffer.concat(parts.map((p) => Buffer.from(String(p.json?.data ?? ''), 'base64'))).equals(output)) bad(`the output of ${id}, done: ${isDone}`);
      one('jobs');
    }
  };
  const naps = async (): Promise<void> => {
    while (goes()) {
      await sleep(15_000);
      const id = homes[below(homes.length)]!;
      away.set(id, Infinity);
      const { status } = await w.ask('POST', `/v1/leases/${id}/sleep`, {});
      if (status !== 200) { bad(`sleep: ${status}`); continue; }
      await w.until('it sleeps', async () => (await w.ask('GET', `/v1/leases/${id}`)).json.lease.sleep?.phase === 'asleep', 90_000).catch(() => bad(`${id} did not fall asleep`));
      if ((await w.ask('POST', `/v1/leases/${id}/wake`, {})).status !== 200) bad('wake');
      // One that Docker's silence stopped is tried again after a minute or two.
      await w.until('it is awake', async () => (await w.ask('GET', `/v1/leases/${id}`)).json.lease.sleep === undefined, 200_000).catch(() => bad(`${id} did not wake`));
      away.set(id, Date.now());
      one('naps');
    }
  };
  const silences = async (): Promise<void> => {
    while (goes()) {
      for (let n = 0; n < 300 && goes(); n++) await sleep(1_000);
      if (!goes()) return;
      w.town.isSilent = true;
      silence = Infinity;
      await sleep(8_000);
      w.town.isSilent = false;
      silence = Date.now();
      one('silences');
    }
  };
  /** One connection that sends this, slowly or at once, and what it got. */
  const raw = (bytes: Buffer, slow = false, port = w.port): Promise<string> => new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let got = '';
    socket.on('data', (part: Buffer) => { if (got.length < 1_000) got += part.toString('latin1'); });
    const end = (): void => resolve(got);
    socket.on('error', end).on('close', end).setTimeout(20_000, () => socket.destroy());
    if (!slow) { socket.write(bytes); setTimeout(() => socket.end(), 200).unref(); return; }
    let at = 0;
    const timer = setInterval(() => { if (at >= bytes.length || socket.destroyed) { clearInterval(timer); socket.destroy(); } else socket.write(bytes.subarray(at, ++at)); }, 100);
  });
  const hostile = async (): Promise<void> => {
    const [path, noise] = [`/v1/leases/${homes[0]}/ticks`, () => Buffer.from(Array.from({ length: 1 + below(3_000) }, () => below(256)))];
    const forged = (body: string, more = ''): Buffer => Buffer.from(`POST ${path} HTTP/1.1\r\nHost: a.example\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nx-charter-door-ts: ${Date.now()}\r\nx-charter-door-sig: 0x${'ab'.repeat(65)}\r\n${more}\r\n${body}`);
    const kinds: Array<() => Promise<string>> = [
      () => raw(noise()), () => raw(forged('{"index":1}')), () => raw(forged('['.repeat(5_000))), () => raw(forged('{"index":1}', `payment-signature: ${'A'.repeat(8_000)}\r\n`)),
      () => raw(Buffer.from(`POST ${path} HTTP/1.1\r\nHost: a\r\nContent-Length: 99999999999\r\n\r\n`)), () => raw(Buffer.concat([Buffer.from('GET /v1/offer HTTP/1.1\r\n'), Buffer.alloc(40_000, 'a')])),
      () => raw(forged('{"index":1}'), true), () => raw(Buffer.from(`POST /v1/leases HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n0\r\n\r\n`)),
      async () => { const all = await Promise.all(Array.from({ length: 40 }, () => raw(Buffer.from('GET /v1/offer HTTP/1.1\r\nHos')))); return all.join(''); },
    ];
    // Some of them take 20 seconds, and nobody waits for these.
    const under = new Set<Promise<void>>();
    await paced('hostile', EVERY.hostile, async () => {
      const it: Promise<void> = kinds[below(kinds.length)]!().then((got) => {
        if (/^HTTP\/1\.1 2/m.test(got)) bad(`somebody was let in: ${got.slice(0, 200)}`);
        one('hostile');
      }).finally(() => under.delete(it));
      under.add(it);
    });
    await Promise.all(under);
  };

  const large = Buffer.alloc(512 * 1024, 'a home ');
  const evil = ['HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nabcdef', 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: upgrade\r\n\r\n', `HTTP/1.1 200 OK\r\nX: ${'a'.repeat(200_000)}\r\n\r\n`,
    'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n', 'HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nshort', 'HTTP/1.1 100 Continue\r\n\r\n'.repeat(500), ''];
  for (const it of served!) {
    await serveAt(t, it.port, (req, res) => {
      if (req.url === '/smuggled') bad(`a request of nobody's reached ${it.name}`);
      if (req.headers.host !== it.name) bad(`${it.name} got a request for ${req.headers.host}`);
      if (req.url === '/evil') { req.socket.end(evil[below(evil.length)]!); return; }
      if (req.url === '/large') { res.end(large); return; }
      req.on('error', () => undefined).pipe(res.writeHead(200, { 'x-home': it.homeId }));
    });
  }
  /** One visit, which takes `rate` bytes a second. Its answer, or undefined if it was cut. */
  const visit = (name: string, path: string, body?: Buffer, rate = Infinity): Promise<{ status: number; body: Buffer } | undefined> => new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: webPort, method: body ? 'POST' : 'GET', path, headers: { host: name }, agent: false, timeout: 60_000 }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => {
        parts.push(part);
        if (rate === Infinity) return;
        res.pause();
        setTimeout(() => res.resume(), (part.length * 1_000) / rate);
      }).on('error', () => resolve(undefined)).on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(parts) }));
    });
    req.on('error', () => resolve(undefined)).on('timeout', () => req.destroy()).end(body);
  });
  /** A visit that has to be answered with this, but while the home is not up. */
  const right = async (what: string, it: Up, path: string, whole: Buffer, body?: Buffer, rate?: number): Promise<void> => {
    const at = Date.now();
    const got = await visit(it.name, path, body, rate);
    if (got?.status === 200 && got.body.equals(whole)) one(what);
    else if ((away.get(it.id) ?? 0) >= at && (got === undefined || got.status === 503)) one(`${what} of a home that was away`);
    // A folder can't be read while Docker says nothing, and a copy is fresh for 10 seconds. A home's own server is asked without Docker.
    else if (files!.includes(it) && got?.status === 503 && silent(at)) one(`${what} while Docker was silent`);
    else bad(`${what}: ${path} of ${it.homeId}: ${got?.status} with ${got?.body.length} bytes after ${Date.now() - at} ms`);
  };
  /** Starts one each `ms`, waits for none of them, and in the end for all. */
  const beside = async (what: string, ms: number, f: () => Promise<void>): Promise<void> => {
    const under = new Set<Promise<void>>();
    await paced(what, ms, async () => {
      const it: Promise<void> = f().finally(() => under.delete(it));
      under.add(it);
    });
    await Promise.all(under);
  };
  const noise = (most: number): Buffer => Buffer.from(Array.from({ length: 1 + below(most) }, () => below(256)));
  const pages = (): Promise<void> => beside('pages', EVERY.pages, async () => {
    const it = served![below(3)]!;
    const kind = below(10);
    if (kind === 0) return right('pages', it, '/large', large);
    if (kind === 1) {
      // Caddy's question. It is yes also for a home that is away.
      const got = await visit('127.0.0.1', `/ask?domain=${it.name}`);
      if (got?.status !== 200) bad(`/ask: ${got?.status}`); else one('asks');
      return;
    }
    const sent = noise(3_000);
    return right('pages', it, '/', sent, sent);
  });
  const page = Buffer.from('a page\n'.repeat(300));
  const file = Buffer.alloc(150 * 1024, 'charter');
  const publishes = (): Promise<void> => beside('files', EVERY.files, () => (below(2) ? right('files', files![below(2)]!, '/', page) : right('files', files![below(2)]!, '/file.bin', file)));
  const slow = (): Promise<void> => beside('slow', EVERY.slow, () => (below(2) ? right('slow', files![below(2)]!, '/file.bin', file, undefined, 20_000) : right('slow', served![below(3)]!, '/large', large, undefined, 60_000)));
  const badVisits = async (): Promise<void> => {
    const [name, site] = [served![0]!.name, files![0]!.name];
    const send = (text: string, isSlow = false): Promise<string> => raw(Buffer.from(text, 'latin1'), isSlow, webPort);
    const kinds: Array<() => Promise<string>> = [
      () => raw(noise(3_000), false, webPort),
      () => send(`POST / HTTP/1.1\r\nHost: ${name}\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n0\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: ${name}\r\n\r\n`),
      () => send(`POST / HTTP/1.1\r\nHost: ${name}\r\nContent-Length: 0\r\nContent-Length: 60\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: ${name}\r\n\r\n`),
      () => send(`GET / HTTP/1.1\nHost: ${name}\n\nGET /smuggled HTTP/1.1\r\nHost: ${name}\r\n\r\n`),
      () => send(`GET / HTTP/1.1\r\nHost: ${name}\r\nX: ${'a'.repeat(40_000)}\r\n\r\n`),
      () => send(`GET / HTTP/1.1\r\nHost: h${'0'.repeat(16)}.${DOMAIN}\r\n\r\n`), () => send(`GET /ask?domain=${'a'.repeat(3_000)} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`),
      () => send(`GET /.env HTTP/1.1\r\nHost: ${site}\r\n\r\n`), () => send(`GET /%2e%2e/%2e%2e/etc/passwd HTTP/1.1\r\nHost: ${site}\r\n\r\n`),
      () => send(`GET / HTTP/1.1\r\nHost: ${name}\r\n\r\n`, true),
      async () => { await Promise.all(Array.from({ length: 40 }, () => send('GET / HTTP/1.1\r\nHos'))); return ''; },
      // It asks for much and goes away, and a home that answers with nonsense: what these get is not looked at.
      async () => { await send(`GET /file.bin HTTP/1.1\r\nHost: ${site}\r\n\r\n`); return ''; },
      async () => { await visit(name, '/evil'); return ''; },
    ];
    await beside('badVisits', EVERY.badVisits, async () => {
      const kind = below(kinds.length);
      const got = await kinds[kind]!();
      if (kind !== 9 && /^HTTP\/1\.1 2/m.test(got) || got.includes('s3cret')) bad(`a bad visit ${kind}: ${got.slice(0, 200)}`);
      one('bad visits');
    });
  };

  const began = Date.now();
  /** The resident memory each second, in KiB. */
  const memory: Array<{ at: number; rss: number }> = [];
  let highest = 0;
  const samples: object[] = [];
  const watching = async (): Promise<void> => {
    let before: Record<string, number> = {};
    for (let n = 1; goes();) {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const of = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(status)![1]);
      memory.push({ at: Date.now() - began, rss: of('VmRSS') });
      // The kernel's own mark, so that nothing between two looks is missed. It lags behind now and then, and a look can be above it.
      highest = Math.max(highest, of('VmHWM'), of('VmRSS'));
      if (Date.now() - began >= (n * MINUTES * 60_000) / SAMPLES - 2_000) {
        const part = memory.filter(({ at }) => at >= ((n - 1) * MINUTES * 60_000) / SAMPLES).map(({ rss }) => rss).sort((a, b) => a - b);
        const since = Object.fromEntries(Object.entries(did).map(([kind, all]) => [kind, all - (before[kind] ?? 0)]));
        before = { ...did };
        samples.push({ minute: Math.round((n * MINUTES * 10) / SAMPLES) / 10, lowest: part[0], median: part[part.length >> 1], highest: part.at(-1), everHighest: highest, threads: of('Threads'), files: readdirSync(`/proc/${pid}/fd`).length, leases: w.leases().length, since, wrong: wrong.length });
        console.log(JSON.stringify(samples.at(-1)));
        n++;
      }
      await sleep(1_000);
    }
  };
  const loads: Record<string, () => Promise<unknown>> = { ticks, looks, jobs, naps, silences, hostile, pages, files: publishes, slow, badVisits };
  const kinds = process.env.KINDS?.split(',') ?? Object.keys(loads);
  // Of each of the two homes one copy, as the folder stays as it is, and a read beside it.
  const copiesKib = kinds.some((kind) => VISITS.includes(kind)) ? Math.ceil((4 * PUBLISHED.length) / 1024) : 0;
  const mostKib = MOST_KIB + copiesKib;
  console.log(`seed ${seed}. The published files may add ${copiesKib} KiB: two homes with an archive of ${PUBLISHED.length} bytes, one copy and one read each. So the limit is ${mostKib} KiB`);
  await Promise.all([watching(), ...kinds.map((kind) => loads[kind]!())]);

  for (const id of homes) if (w.lease(id).paidIntervals !== next.get(id)) bad(`${id} ends with ${w.lease(id).paidIntervals} of ${next.get(id)}`);
  const total = [...next.values()].reduce((a, b) => a + b, 0) + jobTicks;
  if (w.charged() !== total) bad(`${w.charged()} ticks were charged, and ${total} were taken`);
  for (const it of [...w.wrongDisks(), ...w.town.twice]) bad(it);
  t.diagnostic(`seed ${seed}: ${JSON.stringify(did)}`);
  tookMs.sort((a, b) => a - b);
  t.diagnostic(`a tick, but for those near a silence of Docker: median ${tookMs[tookMs.length >> 1]} ms, longest ${tookMs.at(-1)} ms`);
  const third = (n: number): number => Math.max(...memory.filter(({ at }) => Math.min(2, Math.floor((3 * at) / (MINUTES * 60_000))) === n).map(({ rss }) => rss));
  const [first, middle, last] = [third(0), third(1), third(2)];
  t.diagnostic(`the highest of each third, in KiB: ${first}, ${middle}, ${last} (${((last / middle - 1) * 100).toFixed(1)}% above the middle one), and ever: ${highest}`);
  assert.deepEqual(wrong, [], w.errors.slice(-3_000));
  assert.ok(last <= middle * 1.1, `${middle} KiB in the middle third, and ${last} in the last`);
  assert.ok(highest <= mostKib, `${highest} KiB`);
});
