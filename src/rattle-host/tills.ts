import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import type { Channel } from '@x402/evm/batch-settlement/server';
import { doorPayer, httpHostApi, type DoorPayer } from '../door/host-http.js';
import { HostQueue } from '../door/host-queue.js';
import { rawJson, requireDoor } from '../door-auth.js';
import { loadConfig } from '../host/config.js';
import { hostTickGate } from '../host/x402.js';
import { freePort } from '../rattle-base/serve.js';
import type { HostApi } from '../tenant/host-api.js';
import type { Offer } from '../types.js';
import { buildSchemes } from '../x402/seller.js';
import { startFacilitator, type StandIn } from './facilitator.js';
import { CLAIM, CLAIM_KEY, CONFIG, NETWORK, PAY_TO, idOf, type Config } from './payments.js';
import { DOOR, ENV, ORIGIN, startProgram } from './programs.js';

/** The door's key, as `DOOR` has it. For tests only. */
const DOOR_KEY = `0x${'11'.repeat(32)}` as const;
export const LEASE = 'a'.repeat(32);
/** The price of a tick in these tests. */
export const PRICE = 11_000n;

/** The settings of both hosts here, but for the ports and folders. */
export const PAID_ENV: Readonly<Record<string, string>> = { ...ENV, CHARTER_HOST_PAY_TO: PAY_TO, CHARTER_CLAIM_ADDRESS: CLAIM, CHARTER_TICK_PRICE: PRICE.toString() };
/** What the door knows of this host. */
export const offerOf = (): Offer => loadConfig({ ...PAID_ENV, CHARTER_DATA_DIR: '/none' }).offer;
/** The settings and the id of the channel that the door pays this host on, and a second one's. */
export const CHANNEL: Config = { ...CONFIG, salt: `0x${offerOf().hostId}` };
export const ID = idOf(CHANNEL);

/** One answer of a host to the door. */
export interface Said {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** The payment that the door sent, or null. */
  paid: string | null;
}

/**
 * The stand-in for leases, which both hosts here have: a folder with a file for each lease (rattle/host/src/stand_in.rt). What is in the
 * file is what the next ticks answer: a status and how many milliseconds that takes. `log` has a line for each credit and
 * for each that was taken back.
 */
export class Leases {
  constructor(readonly folder: string) {
    mkdirSync(folder, { recursive: true });
  }
  has(id: string): boolean {
    return existsSync(join(this.folder, id));
  }
  set(id: string, status = 200, ms = 0): void {
    writeFileSync(join(this.folder, id), `${status} ${ms}`);
  }
  answer(id: string): [status: number, ms: number] {
    const [status, ms] = readFileSync(join(this.folder, id), 'utf8').split(' ').map(Number);
    return [status!, ms!];
  }
  add(id: string, line: string): void {
    appendFileSync(join(this.folder, `${id}.log`), `${line}\n`);
  }
  log(id: string): string[] {
    const file = join(this.folder, `${id}.log`);
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line !== '') : [];
  }
}

/** A host with its facilitator, and the door that pays it. */
export interface Till {
  port: number;
  dataDir: string;
  leases: Leases;
  facilitator: StandIn;
  /** What the door was answered, in order. */
  said: Said[];
  payer: DoorPayer;
  api: HostApi;
  /** The channel's record, or undefined. */
  record(id?: string): Channel | undefined;
  /** A POST of the door's to this path, signed by it, with these headers more. */
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<Said>;
  deposits: bigint[];
  /** Milliseconds that the door's clock is ahead, for what it waits for a deposit. */
  ahead: number;
  /** Whether the answers to its payments get lost on their way to the door. */
  loses: boolean;
  /** What the program wrote to its error output. */
  errors(): string;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export const recordFile = (dataDir: string, id: string = ID): string => join(dataDir, 'x402-channels', 'server', `${id}.json`);

/** The door's `fetch` to a host that is on this port, whatever address it has. `said` gets each answer. */
export function toPort(port: () => number, said: Said[] = [], loses: () => boolean = () => false): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const answer = await fetch(`http://127.0.0.1:${port()}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, body: await request.text(), signal: request.signal });
    const body = await answer.text();
    said.push({ status: answer.status, headers: Object.fromEntries(answer.headers), body, paid: request.headers.get('payment-signature') });
    if (request.headers.has('payment-signature') && loses()) throw new TypeError('the answer was lost');
    return new Response(body, { status: answer.status, headers: answer.headers });
  };
}

function door(t: TestContext, port: () => number, facilitator: StandIn, said: Said[]) {
  const channelDir = mkdtempSync(join(tmpdir(), 'charter-door-'));
  t.after(() => rmSync(channelDir, { recursive: true, force: true }));
  const clock = { ahead: 0, loses: false };
  const deposits: bigint[] = [];
  const payer = doorPayer({
    key: DOOR_KEY, channelDir, depositFor: () => 100_000n, atRisk: () => 0n, readContract: facilitator.readContract, fetch: toPort(port, said, () => clock.loses),
    now: () => Date.now() + clock.ahead, onDeposit: (_host, _channel, amount) => void deposits.push(amount),
  });
  return { payer, deposits, clock, api: httpHostApi(offerOf(), { payer, queue: new HostQueue(), tickPrice: PRICE, timeoutMs: 100_000, depositTimeoutMs: 100_000 }) };
}

async function till(t: TestContext, start: (env: Record<string, string>, leases: Leases, facilitator: StandIn) => Promise<{ stop(): Promise<void>; errors(): string }>): Promise<Till> {
  const facilitator = await startFacilitator(t);
  const dataDir = mkdtempSync(join(tmpdir(), 'charter-till-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const env = { ...PAID_ENV, CHARTER_DATA_DIR: dataDir, CHARTER_HOST_PORT: String(await freePort()), CHARTER_EGRESS_FACILITATOR_PORT: String(facilitator.port) };
  const leases = new Leases(join(dataDir, 'stand-in'));
  leases.set(LEASE);
  let running = await start(env, leases, facilitator);
  t.after(() => running.stop());
  const port = Number(env.CHARTER_HOST_PORT);
  const said: Said[] = [];
  const { payer, deposits, clock, api } = door(t, () => port, facilitator, said);
  const { signDoorRequest } = await import('../door-auth.js');
  return {
    port, dataDir, leases, facilitator, said, payer, api, deposits,
    get ahead() { return clock.ahead; },
    set ahead(ms: number) { clock.ahead = ms; },
    get loses() { return clock.loses; },
    set loses(it: boolean) { clock.loses = it; },
    record: (id = ID) => (existsSync(recordFile(dataDir, id)) ? (JSON.parse(readFileSync(recordFile(dataDir, id), 'utf8')) as Channel) : undefined),
    errors: () => running.errors(),
    async post(path, body, headers = {}) {
      const text = JSON.stringify(body);
      const auth = await signDoorRequest(DOOR, ORIGIN, 'POST', path, text, Date.now());
      const all: Said[] = [];
      await toPort(() => port, all)(ORIGIN + path, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', ...headers }, body: text });
      return all[0]!;
    },
    async stop() {
      await running.stop();
    },
    async restart() {
      await running.stop();
      running = await start(env, leases, facilitator);
    },
  };
}

/** The gate of the TypeScript host, with the real middleware, the real scheme and records on disk, before the stand-in for leases. */
export const theirTill = (t: TestContext): Promise<Till> => till(t, async (env, leases, facilitator) => {
  const cfg = loadConfig(env);
  const x402 = { payTo: cfg.payTo, network: NETWORK, facilitatorUrl: facilitator.url, claimKey: CLAIM_KEY, channelDir: join(cfg.dataDir, 'x402-channels') } as const;
  const app = express();
  app.disable('x-powered-by').disable('etag');
  app.use(rawJson);
  app.post('/v1/leases/:id/ticks', requireDoor(() => DOOR.address, () => ORIGIN), (req, res, next) => {
    if (!leases.has(String(req.params.id))) return void res.status(404).json({ error: 'not_found' });
    next();
  }, hostTickGate(x402, () => cfg.offer.tickPrice, buildSchemes(x402), () => DOOR.address), (req, res) => void (async () => {
    const id = String(req.params.id);
    const { index } = req.body as { index: number };
    const [status, ms] = leases.answer(id);
    if (status === 200) leases.add(id, `credit ${index}`);
    await sleep(ms);
    res.status(status).json(status === 200 ? { index } : { error: 'stand_in' });
  })());
  const server = app.listen(cfg.port, '127.0.0.1');
  await once(server, 'listening');
  void (server.address() as AddressInfo);
  return { errors: () => '', stop: async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  } };
});

/** What a start of the Rattle host for these tests takes: the door, and a folder for the stand-in, and other times for the locks. */
export const testArguments = (leases: string, times: number[] = []): string[] => ['run', '--test-door', DOOR.address, '--test-lease', leases, ...times.map(String)];

export const ourTill = (t: TestContext, times: number[] = []): Promise<Till> => till(t, async (env, leases) => {
  const { child, ended } = startProgram(testArguments(leases.folder, times), env);
  let errors = '';
  child.stderr!.on('data', (part: Buffer) => { errors += part.toString(); });
  await Promise.race([once(child.stdout!, 'data'), ended.then(({ status, error }) => { throw new Error(`charter-host ended with ${status}: ${error}`); })]);
  return { errors: () => errors, stop: async () => {
    child.kill('SIGKILL');
    await ended;
  } };
});
