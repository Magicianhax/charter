import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Channel } from '@x402/evm/batch-settlement/server';
import { doorPayer, httpHostApi, type DoorPayer } from '../door/host-http.js';
import { HostQueue } from '../door/host-queue.js';
import { loadConfig } from '../host/config.js';
import { hostHttpApp } from '../host/http.js';
import type { Runner } from '../host/runner.js';
import { leasePrices, LeaseStore } from '../host/store.js';
import { hostTickGate } from '../host/x402.js';
import { freePort } from '../rattle-base/serve.js';
import type { HostApi } from '../tenant/host-api.js';
import type { Lease, Offer } from '../types.js';
import { buildSchemes } from '../x402/seller.js';
import { startFacilitator, type StandIn } from './facilitator.js';
import { CLAIM, CLAIM_KEY, CONFIG, NETWORK, PAY_TO, idOf, type Config } from './payments.js';
import { DOOR, ENV, ORIGIN, startProgram } from './programs.js';
import { plantBox, Town } from './town.js';

/** The door's key, as `DOOR` has it. For tests only. */
const DOOR_KEY = `0x${'11'.repeat(32)}` as const;
/** A job that runs, and one that is done. Both are there from the start, paid for one tick. */
export const LEASE = 'a'.repeat(32);
export const DONE = 'd'.repeat(32);
/** The price of a tick in these tests. */
export const PRICE = 11_000n;

/** The settings of both hosts here, but for the ports and folders. */
export const PAID_ENV: Readonly<Record<string, string>> = { ...ENV, CHARTER_HOST_PAY_TO: PAY_TO, CHARTER_CLAIM_ADDRESS: CLAIM, CHARTER_TICK_PRICE: PRICE.toString(), CHARTER_MAX_LEASES: '3' };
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

/** A job that runs, paid for its first hour and until long after a test, so that the next tick is the one with index 1. */
export function runningJob(id: string): Lease {
  const hour = 3_600_000;
  const at = Math.floor(Date.now() / hour) * hour;
  return { id, offerId: 'a', job: { image: 'charter-job-python', args: { SCRIPT: 'print(1)' } }, state: 'running', createdAt: at - 2, bootedAt: at - 1, startedAt: at, paidIntervals: 1, paidThrough: at + 24 * hour, tickPrice: PRICE.toString() };
}
/** Puts leases on record, and the box of each that runs. */
export function plantLeases(dataDir: string, town: Town, leases: Lease[]): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'leases.json'), JSON.stringify(leases), { mode: 0o600 });
  for (const l of leases) if (l.state === 'running') plantBox(town, l.id, true);
}

/** A host with its facilitator, and the door that pays it. */
export interface Till {
  port: number;
  dataDir: string;
  /** Its Docker. The host in TypeScript has no use for it here. */
  town: Town;
  /** The lease, as it is on record. */
  lease(id?: string): Lease;
  /** How many ticks of `LEASE` were counted since the start of the test. */
  counted(): number;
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
  /** Closes the connection of each call of the door's that waits for an answer. */
  hangUp(): void;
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

/** The door's `fetch` to a host that is on this port, whatever address it has. `said` gets each answer. Each call that is under way is in `calls`, and ends when that is aborted: the signal of
 * a `Request` that was made of another can't be relied on for it, as Node lets go of the link between the two when it collects garbage. */
export function toPort(port: () => number, said: Said[] = [], loses: () => boolean = () => false, calls = new Set<AbortController>()): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const call = new AbortController();
    if (request.signal.aborted) call.abort();
    request.signal.addEventListener('abort', () => call.abort(), { once: true });
    calls.add(call);
    let answer: Response;
    let body: string;
    try {
      answer = await fetch(`http://127.0.0.1:${port()}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, body: await request.text(), signal: call.signal });
      body = await answer.text();
    } finally {
      calls.delete(call);
    }
    said.push({ status: answer.status, headers: Object.fromEntries(answer.headers), body, paid: request.headers.get('payment-signature') });
    if (request.headers.has('payment-signature') && loses()) throw new TypeError('the answer was lost');
    return new Response(body, { status: answer.status, headers: answer.headers });
  };
}

export function door(t: TestContext, port: () => number, facilitator: StandIn, said: Said[]) {
  const channelDir = mkdtempSync(join(tmpdir(), 'charter-door-'));
  t.after(() => rmSync(channelDir, { recursive: true, force: true }));
  const clock = { ahead: 0, loses: false };
  const deposits: bigint[] = [];
  const calls = new Set<AbortController>();
  const payer = doorPayer({
    key: DOOR_KEY, channelDir, depositFor: () => 100_000n, atRisk: () => 0n, readContract: facilitator.readContract, fetch: toPort(port, said, () => clock.loses, calls),
    now: () => Date.now() + clock.ahead, onDeposit: (_host, _channel, amount) => void deposits.push(amount),
  });
  return { payer, deposits, clock, hangUp: () => { for (const call of calls) call.abort(); }, api: httpHostApi(offerOf(), { payer, queue: new HostQueue(), tickPrice: PRICE, timeoutMs: 100_000, depositTimeoutMs: 100_000 }) };
}

async function till(t: TestContext, start: (env: Record<string, string>, town: Town, facilitator: StandIn) => Promise<{ stop(): Promise<void>; errors(): string }>): Promise<Till> {
  const facilitator = await startFacilitator(t);
  const dataDir = mkdtempSync(join(tmpdir(), 'charter-till-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const env = { ...PAID_ENV, CHARTER_DATA_DIR: dataDir, CHARTER_HOST_PORT: String(await freePort()), CHARTER_EGRESS_FACILITATOR_PORT: String(facilitator.port) };
  const town = await Town.start(t);
  town.work = () => ({ ms: 600_000, code: 0 });
  plantLeases(dataDir, town, [runningJob(LEASE), { ...runningJob(DONE), state: 'done' }]);
  const lease = (id = LEASE): Lease => (JSON.parse(readFileSync(join(dataDir, 'leases.json'), 'utf8')) as Lease[]).find((l) => l.id === id)!;
  let running = await start(env, town, facilitator);
  t.after(() => running.stop());
  const port = Number(env.CHARTER_HOST_PORT);
  const said: Said[] = [];
  const { payer, deposits, clock, hangUp, api } = door(t, () => port, facilitator, said);
  const { signDoorRequest } = await import('../door-auth.js');
  return {
    port, dataDir, town, lease, counted: () => lease().paidIntervals - 1, facilitator, said, payer, api, deposits, hangUp,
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
      running = await start(env, town, facilitator);
    },
  };
}

/** The app of the TypeScript host, with the real gate, the real scheme and records on disk, and a runner that has nothing to do. */
export const theirTill = (t: TestContext): Promise<Till> => till(t, async (env, _, facilitator) => {
  const cfg = loadConfig(env);
  const x402 = { payTo: cfg.payTo, network: NETWORK, facilitatorUrl: facilitator.url, claimKey: CLAIM_KEY, channelDir: join(cfg.dataDir, 'x402-channels') } as const;
  const store = new LeaseStore(join(cfg.dataDir, 'leases.json'));
  const never = (what: string) => (): never => { throw new Error(`no test of these asks for ${what}`); };
  const app = hostHttpApp({
    store, runner: new Proxy({} as Runner, { get: (_, name) => never(`the runner's ${String(name)}`) }), offer: cfg.offer, now: Date.now, maxLeases: cfg.maxLeases, maxHomes: cfg.maxHomes, maxSleepers: cfg.maxSleepers,
    log: () => undefined, door: () => DOOR.address, origin: () => ORIGIN, tickGate: hostTickGate(x402, leasePrices(store, () => cfg.offer.tickPrice), buildSchemes(x402), () => DOOR.address), offerJson: never('the offer'),
  });
  const server = app.listen(cfg.port, '127.0.0.1');
  await once(server, 'listening');
  return { errors: () => '', stop: async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  } };
});

/** What a start of the Rattle host for these tests takes: the door, a Docker, and other times for the locks. */
export const testArguments = (docker: string, times: number[] = []): string[] => ['run', '--test-door', DOOR.address, '--test-docker', docker, ...(times.length > 0 ? ['--test-times', ...times.map(String)] : [])];

export const ourTill = (t: TestContext, times: number[] = []): Promise<Till> => till(t, async (env, town) => {
  const { child, ended } = startProgram(testArguments(town.socket, times), env);
  let errors = '';
  child.stderr!.on('data', (part: Buffer) => { errors += part.toString(); });
  await Promise.race([once(child.stdout!, 'data'), ended.then(({ status, error }) => { throw new Error(`charter-host ended with ${status}: ${error}`); })]);
  return { errors: () => errors, stop: async () => {
    child.kill('SIGKILL');
    await ended;
  } };
});
