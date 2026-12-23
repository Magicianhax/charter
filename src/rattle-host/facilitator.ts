import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { ReadContract } from '../door/host-http.js';
import { NETWORK, facilitatorOn, idOf, type Chain, type Config, type Sent } from './payments.js';

/** What a host or a collector asks the facilitator. */
export interface Asked {
  x402Version: number;
  paymentPayload: Sent;
  paymentRequirements: Record<string, unknown>;
}

/**
 * An answer: JSON with a status, or one that goes wrong. `hang`: none, and the connection stays open. `leave`: none, and it closes.
 * `half`: a head and half of a body, and it closes.
 */
export type Reply = { status?: number; body: unknown } | 'hang' | 'leave' | { half: unknown };

export interface StandIn {
  port: number;
  url: string;
  chain: Chain;
  /** Each `/verify` and `/settle` that came, in order. */
  calls: Array<{ path: string; body: Asked }>;
  /** What to answer in the place of `usual`, which is what the library's own facilitator answers, and which puts a deposit on the chain. */
  reply?: (path: string, body: Asked, usual: () => Promise<Record<string, unknown>>) => Promise<Reply>;
  /** How the door reads the chain. */
  readContract: ReadContract;
}

/** A facilitator on loopback for tests, which records each body: the library's own one, on a chain that is a map. */
export async function startFacilitator(t: TestContext): Promise<StandIn> {
  const chain: Chain = new Map();
  const real = facilitatorOn(chain);
  const usual = async (path: string, { paymentPayload: p, paymentRequirements: r }: Asked): Promise<Record<string, unknown>> => {
    const collected = p.payload as unknown as { type: string; claims?: Array<{ voucher: { channel: Config }; totalClaimed: string }> };
    if (path === '/settle' && (collected.type === 'claim' || collected.type === 'settle')) {
      for (const it of collected.claims ?? []) {
        const id = idOf(it.voucher.channel).toLowerCase();
        const has = chain.get(id) ?? { balance: 0n, claimed: 0n };
        const claimed = BigInt(it.totalClaimed);
        // As the contract does: a claim that says no more than an earlier one changes nothing.
        if (claimed > has.claimed) chain.set(id, { ...has, claimed });
      }
      return { success: true, transaction: `0x${'8'.repeat(64)}`, network: NETWORK, amount: '0' };
    }
    return (path === '/verify' ? await real.verify(p as never, r as never) : await real.settle(p as never, r as never)) as unknown as Record<string, unknown>;
  };
  const it: StandIn = {
    port: 0, url: '', chain, calls: [],
    readContract: (async ({ args }: { args: readonly unknown[] }) => {
      const has = chain.get(String(args[0]).toLowerCase()) ?? { balance: 0n, claimed: 0n };
      return [has.balance, has.claimed];
    }) as unknown as ReadContract,
  };
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (part: Buffer) => parts.push(part));
    req.on('end', () => void (async () => {
      const path = req.url ?? '';
      const send = (status: number, body: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.method === 'GET') return send(200, { kinds: [{ x402Version: 2, scheme: 'batch-settlement', network: NETWORK }], extensions: [], signers: {} });
      const body = JSON.parse(Buffer.concat(parts).toString()) as Asked;
      if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return send(400, { error: 'not as the library asks' });
      it.calls.push({ path, body });
      const reply = it.reply ? await it.reply(path, body, () => usual(path, body)) : { body: await usual(path, body) };
      if (reply === 'hang') return;
      if (reply === 'leave') return void req.socket.destroy();
      if ('half' in reply) {
        const whole = JSON.stringify(reply.half);
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': whole.length });
        return void res.write(whole.slice(0, whole.length / 2), () => req.socket.destroy());
      }
      send(reply.status ?? 200, reply.body);
    })().catch((e: unknown) => res.writeHead(599).end(String(e))));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  it.port = (server.address() as AddressInfo).port;
  it.url = `http://127.0.0.1:${it.port}`;
  return it;
}

