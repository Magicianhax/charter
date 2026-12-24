import { connect } from 'node:net';
import { readdirSync, readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { seeded } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import { KEYS } from './leases.js';
import { World } from './world.js';

/**
 * The host in Rattle for an hour (`MINUTES`), under all that a door asks and much that nobody should: ticks that are paid, status, jobs that are opened, run and
 * read, homes that sleep and wake, a Docker that is silent now and then, and connections that are slow, broken, forged or far too many. No test, and
 * not run by `npm test`. It fails if an answer is wrong or a count is:
 *
 *     MINUTES=60 node --test --import tsx src/rattle-host/soak.ts
 *
 * `KINDS` picks some of the loads. With `KINDS=ticks,looks,hostile`, which add no lease, it fails too if the host's memory at the end is over 10% more than
 * after 5 minutes. Each job leaves a lease on record for good, so with jobs the memory grows and is only told.
 */
const MINUTES = Number(process.env.MINUTES ?? 60);
const SETTLED = Math.min(5, MINUTES / 4);

test(`a host for ${MINUTES} minutes`, { timeout: (MINUTES + 5) * 60_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Math.floor(Math.random() * 1e9));
  const below = seeded(seed);
  const w = await World.make(t, { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '6', CHARTER_MAX_HOMES: '4', CHARTER_HOME_SLEEP_MAX: '1' });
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

  const homes: string[] = [];
  for (const keys of [0, 1, 2]) {
    const { json } = await w.open(homeJob(KEYS[keys]!));
    assert.equal((await w.tick(json.leaseId, 0)).status, 200);
    homes.push(json.leaseId as string);
  }
  const next = new Map(homes.map((id) => [id, 1]));
  let jobTicks = 0;
  // The door has one queue for each host, and pays one tick after another.
  let turn: Promise<unknown> = Promise.resolve();
  const pay = (id: string, n: number) => { const mine = turn.then(() => w.tick(id, n)); turn = mine.catch(() => undefined); return mine; };

  const ticks = async (): Promise<void> => {
    while (goes()) {
      const id = homes[below(3)]!;
      const n = next.get(id)!;
      // Now and then one that comes twice, or too early.
      const kind = below(20);
      if (kind === 0) { const { status, json } = await w.ask('GET', `/v1/leases/${id}`); if (status !== 200 || json.lease.paidIntervals !== n) bad(`${id} has ${json.lease?.paidIntervals} of ${n}`); }
      const said = await pay(id, n).catch((e: unknown) => ({ status: 0, json: String(e) }));
      if (said.status !== 200 || said.json.paidIntervals !== n + 1 || said.json.duplicate) bad(`tick ${n} of ${id}: ${JSON.stringify(said)}`);
      else { next.set(id, n + 1); one('ticks'); }
      await sleep(40);
    }
  };
  const looks = async (): Promise<void> => {
    while (goes()) {
      for (const path of [`/v1/leases/${homes[below(3)]}`, '/v1/offer', '/v1/health']) {
        const { status } = await w.ask('GET', path).catch(() => ({ status: 0 }));
        if (status !== 200) bad(`${path}: ${status}`);
        one('looks');
      }
      await sleep(20);
    }
  };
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
      const id = homes[below(3)]!;
      const { status } = await w.ask('POST', `/v1/leases/${id}/sleep`, {});
      if (status !== 200) { bad(`sleep: ${status}`); continue; }
      await w.until('it sleeps', async () => (await w.ask('GET', `/v1/leases/${id}`)).json.lease.sleep?.phase === 'asleep', 90_000).catch(() => bad(`${id} did not fall asleep`));
      if ((await w.ask('POST', `/v1/leases/${id}/wake`, {})).status !== 200) bad('wake');
      // One that Docker's silence stopped is tried again after a minute or two.
      await w.until('it is awake', async () => (await w.ask('GET', `/v1/leases/${id}`)).json.lease.sleep === undefined, 200_000).catch(() => bad(`${id} did not wake`));
      one('naps');
    }
  };
  const silences = async (): Promise<void> => {
    while (goes()) {
      for (let n = 0; n < 300 && goes(); n++) await sleep(1_000);
      if (!goes()) return;
      w.town.isSilent = true;
      await sleep(8_000);
      w.town.isSilent = false;
      one('silences');
    }
  };
  /** One connection that sends this, slowly or at once, and what it got. */
  const raw = (bytes: Buffer, slow = false): Promise<string> => new Promise((resolve) => {
    const socket = connect(w.port, '127.0.0.1');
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
    while (goes()) {
      const got = await kinds[below(kinds.length)]!();
      if (/^HTTP\/1\.1 2/m.test(got)) bad(`somebody was let in: ${got.slice(0, 200)}`);
      one('hostile');
      await sleep(50);
    }
  };

  const samples: Array<{ minute: number; rss: number; threads: number; files: number }> = [];
  /** The median of 30 looks, a second apart: one alone may fall into a crowd of hostile connections. */
  const look = async (minute: number): Promise<void> => {
    const looks: Array<{ rss: number; threads: number; files: number }> = [];
    for (let n = 0; n < 30; n++) {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const of = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(status)![1]);
      looks.push({ rss: of('VmRSS'), threads: of('Threads'), files: readdirSync(`/proc/${pid}/fd`).length });
      await sleep(1_000);
    }
    samples.push({ minute, ...looks.sort((a, b) => a.rss - b.rss)[15]! });
  };
  const began = Date.now();
  const watching = async (): Promise<void> => {
    for (let n = 1; goes(); n++) {
      // The last one ends before the loads do.
      while (goes() && Date.now() < began + n * SETTLED * 60_000 - 32_000) await sleep(200);
      if (!goes()) return;
      await look(Math.round((Date.now() - began) / 6_000) / 10);
      console.log(JSON.stringify({ ...samples.at(-1), did, wrong: wrong.length }));
    }
  };
  const loads: Record<string, () => Promise<unknown>> = { ticks, looks, jobs, naps, silences, hostile: () => Promise.all([hostile(), hostile(), hostile()]) };
  const kinds = process.env.KINDS?.split(',') ?? Object.keys(loads);
  await Promise.all([watching(), ...kinds.map((kind) => loads[kind]!())]);

  for (const id of homes) if (w.lease(id).paidIntervals !== next.get(id)) bad(`${id} ends with ${w.lease(id).paidIntervals} of ${next.get(id)}`);
  const total = [...next.values()].reduce((a, b) => a + b, 0) + jobTicks;
  if (w.charged() !== total) bad(`${w.charged()} ticks were charged, and ${total} were taken`);
  for (const it of [...w.wrongDisks(), ...w.town.twice]) bad(it);
  t.diagnostic(`seed ${seed}: ${JSON.stringify(did)}`);
  for (const it of samples) t.diagnostic(JSON.stringify(it));
  assert.deepEqual(wrong, [], w.errors.slice(-3_000));
  const [first, last] = [samples[0]!, samples.at(-1)!];
  if (!kinds.includes('jobs')) assert.ok(last.rss <= first.rss * 1.1, `${first.rss} KiB after ${first.minute} minutes, ${last.rss} KiB at the end`);
});
