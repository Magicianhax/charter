import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Channel } from '@x402/evm/batch-settlement/server';
import { signDoorRequest } from '../door-auth.js';
import { freePort } from '../rattle-base/serve.js';
import type { HomeRecord } from '../host/homes.js';
import type { Lease } from '../types.js';
import { BOX_ENV, type Env } from './boxes.js';
import { startFacilitator, type StandIn } from './facilitator.js';
import { CLAIM_KEY } from './payments.js';
import { DOOR, ORIGIN, startProgram } from './programs.js';
import { ID, PAID_ENV, PRICE, door as doorOf, offerOf, recordFile } from './tills.js';
import { Town } from './town.js';

export type Kind = 'theirs' | 'ours';
/** An id as the log of the host in Rattle has it: the whole one is the only key to a lease. */
export const short = (id: string): string => id.replace(/^((?:0x)?.{8}).*$/, '$1');
/** The ids that a text has whole. An address is none: the TypeScript host writes those too. */
export const wholeIds = (text: string): string[] => text.replace(/0x[0-9a-f]{40}(?![0-9a-f])/gi, '').match(/[0-9a-f]{16,}/gi) ?? [];
export const KINDS: readonly Kind[] = ['theirs', 'ours'];
/** What a host answered. */
export interface Got { status: number; json: any; receipt?: any }

/** The door as a host sees it: who it is, and where hosts register. */
export interface DoorStand { port: number; payer: string | undefined; status: number; registered: Array<{ url: unknown; at: number }>; reads: number }

async function doorStand(t: TestContext): Promise<DoorStand> {
  const it: DoorStand = { port: 0, payer: DOOR.address, status: 202, registered: [], reads: 0 };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (part: Buffer) => { body += part.toString(); });
    req.on('end', () => {
      const send = (status: number, v: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
      if (req.method === 'GET' && req.url === '/v1/door') { it.reads++; return it.payer === undefined ? send(503, { error: 'no' }) : send(200, { payer: it.payer }); }
      if (req.method === 'POST' && req.url === '/v1/hosts') { it.registered.push({ url: (JSON.parse(body) as { url: unknown }).url, at: Date.now() }); return send(it.status, {}); }
      send(404, {});
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  it.port = (server.address() as AddressInfo).port;
  return it;
}

/** A machine, a facilitator, a door and one data folder, on which a whole host of either kind can be started, killed, and started again. */
export class World {
  child?: ChildProcess;
  ended?: Promise<unknown>;
  errors = '';
  /** All that the host in Rattle wrote, over all of its starts. */
  wrote = '';
  private isGroup = false;
  private constructor(readonly town: Town, readonly facilitator: StandIn, readonly door: DoorStand, readonly env: Env, private readonly paying: ReturnType<typeof doorOf>, private readonly isStandIn: boolean) {}

  /** `machine` is another Docker than the stand-in, by its socket. Then `town` is not to be used. */
  static async make(t: TestContext, more: Env = {}, machine?: { socket: string }): Promise<World> {
    const [town, facilitator, door] = [(machine as Town | undefined) ?? (await Town.start(t)), await startFacilitator(t), await doorStand(t)];
    const dir = mkdtempSync(join(tmpdir(), 'charter-world-'));
    const key = join(dir, 'claim.key');
    writeFileSync(key, CLAIM_KEY, { mode: 0o600 });
    const env: Env = {
      ...BOX_ENV, ...PAID_ENV, CHARTER_ALLOW_IMAGES: BOX_ENV.CHARTER_ALLOW_IMAGES!, CHARTER_DATA_DIR: join(dir, 'data'), CHARTER_HOST_PORT: String(await freePort()), CHARTER_HOME_DISK_GIB: '1',
      CHARTER_INTERVAL_SECONDS: '2', CHARTER_HOME_SLEEP_MAX: '1', CHARTER_EGRESS_FACILITATOR_PORT: String(facilitator.port), CHARTER_EGRESS_DOOR_PORT: String(door.port),
      X402_FACILITATOR_URL: facilitator.url, CHARTER_CLAIM_KEY_FILE: key, TEST_DOOR_PORT: String(door.port), ...more,
    };
    const w: World = new World(town, facilitator, door, env, doorOf(t, () => w.port, facilitator, []), machine === undefined);
    t.after(async () => {
      await w.kill();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      // So that no new line of the log can forget it.
      assert.deepEqual(wholeIds(w.wrote), [], 'the host in Rattle wrote a whole id');
    });
    return w;
  }

  get port(): number { return Number(this.env.CHARTER_HOST_PORT); }
  get dataDir(): string { return this.env.CHARTER_DATA_DIR!; }
  get homesDir(): string { return this.env.CHARTER_HOME_DIR ?? join(this.dataDir, 'homes'); }

  /** Starts a host and waits until it listens. `args` are for the one in Rattle. */
  async start(kind: Kind, args: string[] = []): Promise<void> {
    await this.launch(kind, args);
    const { child } = this;
    let said = '';
    await Promise.race([
      new Promise<void>((resolve) => child!.stdout!.on('data', (part: Buffer) => { said += part.toString(); if (said.includes('listening on')) resolve(); })),
      this.ended!.then(() => { throw new Error(`the host (${kind}) ended: ${this.errors}`); }),
    ]);
    // The one in TypeScript says so a moment before it does.
    let isOver = false;
    void this.ended!.then(() => { isOver = true; });
    await this.until('it answers', () => {
      if (isOver) throw new Error(`the host (${kind}) ended: ${this.errors}`);
      return fetch(`http://127.0.0.1:${this.port}/v1/health`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
    }, 60_000);
  }
  /** The same, and does not wait. */
  async launch(kind: Kind, args: string[] = []): Promise<void> {
    if (this.child) throw new Error('a host runs already');
    // It asks Docker by the command, which nothing here keeps from the boxes of others.
    if (kind === 'theirs' && !this.isStandIn) throw new Error('the TypeScript host runs with the stand-in for Docker only');
    // The one in Rattle is not told where the facilitator is: that is for the way out to know.
    const { X402_FACILITATOR_URL: _, ...ourEnv } = this.env;
    const child = kind === 'ours'
      ? startProgram(['run', '--test-docker', this.town.socket, ...args], ourEnv).child
      : spawn(process.execPath, ['--import', 'tsx', '--import', fileURLToPath(new URL('./their-net.ts', import.meta.url)), fileURLToPath(new URL('../host/main.ts', import.meta.url)), 'run'], { env: { ...this.env, PATH: `${this.town.bin}:/usr/bin:/bin`, HOME: '/tmp' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    this.errors = '';
    child.stderr!.on('data', (part: Buffer) => { this.errors += part.toString(); if (kind === 'ours') this.wrote += part.toString(); });
    if (kind === 'ours') child.stdout!.on('data', (part: Buffer) => { this.wrote += part.toString(); });
    this.child = child;
    this.isGroup = kind === 'theirs';
    this.ended = once(child, 'close');
  }
  /** Stops it as a crash does. */
  async kill(): Promise<void> {
    const { child, ended } = this;
    this.child = undefined;
    // With all that it has started, as systemd does. Else a `truncate` of the TypeScript host makes the disk of a home once the next host is there.
    if (child && this.isGroup) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* It is gone. */ } } else child?.kill('SIGKILL');
    // Also of one that somebody else has just stopped: until it is gone it has the port.
    await ended;
  }

  leases(): Lease[] { const file = join(this.dataDir, 'leases.json'); return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Lease[]) : []; }
  lease(id: string): Lease { return this.leases().find((l) => l.id === id)!; }
  homes(): HomeRecord[] { const file = join(this.dataDir, 'homes.json'); return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as HomeRecord[]) : []; }
  /** What the channel was charged in all, in ticks. */
  charged(): number { const file = recordFile(this.dataDir, ID); return existsSync(file) ? Number(BigInt((JSON.parse(readFileSync(file, 'utf8')) as Channel).chargedCumulativeAmount) / PRICE) : 0; }

  /** One signed request of the door's. */
  async ask(method: 'GET' | 'POST', path: string, body?: unknown, through: typeof fetch = fetch): Promise<Got> {
    const text = body === undefined ? '' : JSON.stringify(body);
    const auth = await signDoorRequest(DOOR, ORIGIN, method, path, text, Date.now());
    const r = await through(through === fetch ? `http://127.0.0.1:${this.port}${path}` : ORIGIN + path, { method, headers: { ...auth, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: text } : {}) });
    const receipt = r.headers.get('payment-response');
    return { status: r.status, json: JSON.parse((await r.text()) || 'null'), ...(receipt ? { receipt: JSON.parse(Buffer.from(receipt, 'base64').toString()) } : {}) };
  }
  /** Many jobs to open at the very same time: each request is there but for its last byte, and then all of these go at once. */
  async openAtOnce(jobs: unknown[]): Promise<Got[]> {
    const lines = await Promise.all(jobs.map(async (job) => {
      const text = JSON.stringify({ job });
      const auth = Object.entries(await signDoorRequest(DOOR, ORIGIN, 'POST', '/v1/leases', text, Date.now())).map((h) => h.join(': '));
      const socket = connect(this.port, '127.0.0.1').setNoDelay(true);
      await once(socket, 'connect');
      const bytes = Buffer.from([`POST /v1/leases HTTP/1.1`, 'Host: a.example', 'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(text)}`, 'Connection: close', ...auth, '', text].join('\r\n'));
      socket.write(bytes.subarray(0, -1));
      return { socket, last: bytes.subarray(-1) };
    }));
    await sleep(50);
    const said = lines.map(async ({ socket }) => { let all = ''; for await (const part of socket) all += String(part); return all; });
    for (const { socket, last } of lines) socket.write(last);
    return (await Promise.all(said)).map((all) => ({ status: Number(all.split(' ')[1]), json: JSON.parse(all.slice(all.indexOf('\r\n\r\n') + 4)) }));
  }
  open(job: unknown): Promise<Got> { return this.ask('POST', '/v1/leases', { job }); }
  /** A paid tick, as the door pays it. To the door each is a tick of its own, so one can be paid twice here. */
  tick(id: string, index: unknown): Promise<Got> {
    return this.ask('POST', `/v1/leases/${id}/ticks`, { index }, this.paying.payer.paidFetch(offerOf(), PRICE));
  }
  get payer() { return this.paying.payer; }
  /** Milliseconds that the door's clock is ahead. */
  set ahead(ms: number) { this.paying.clock.ahead = ms; }

  async until<T>(what: string, f: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
    const end = Date.now() + ms;
    for (;;) {
      const it = await f();
      if (it) return it;
      if (Date.now() > end) throw new Error(`${what}: not in ${ms} ms; ${JSON.stringify(this.leases().slice(-3))}\n${this.errors}`);
      await sleep(25);
    }
  }

  /** Each box that runs with a home has that home's own disk, and no home has two. */
  wrongDisks(): string[] {
    const out: string[] = [];
    const seen = new Set<number>();
    for (const [name, it] of this.town.boxes) {
      const volume = it.body.HostConfig.Mounts?.find((m) => m.Type === 'volume')?.Source;
      if (!it.running || !volume) continue;
      const own = this.town.of(join(this.homesDir, volume.slice('charter-home-'.length), 'disk.img'))[0]?.ino;
      if (it.disk === undefined || own !== it.disk) out.push(`${name} has ${it.disk}, and ${volume} is ${own}`);
      if (seen.has(it.disk!)) out.push(`${name} shares ${it.disk}`);
      seen.add(it.disk!);
    }
    return out;
  }
}
