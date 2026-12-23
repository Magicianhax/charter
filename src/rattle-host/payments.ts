import { fileURLToPath } from 'node:url';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { BATCH_SETTLEMENT_ADDRESS, voucherTypes } from '@x402/evm';
import { computeChannelId, createBatchSettlementEIP3009DepositPayload } from '@x402/evm/batch-settlement/client';
import { BatchSettlementEvmScheme as Facilitator } from '@x402/evm/batch-settlement/facilitator';
import { BatchSettlementChannelManager, BatchSettlementEvmScheme, InMemoryChannelStorage, type Channel, type ChannelStorage } from '@x402/evm/batch-settlement/server';
import { decodeFunctionData, encodeFunctionResult, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { seeded } from '../door/test-core.js';
import { BASE_USDC, MAX_TIMEOUT_SECONDS, WITHDRAW_DELAY_SECONDS, claimSigner, microToUsdc } from '../x402/seller.js';
import { askHost } from './ask.js';
import { DOOR } from './programs.js';

/**
 * The host's side of a payment as @x402/evm does it, for tests: its own server code, asked as the middleware asks it, and its own
 * facilitator code, which reads the chain from a map. Only the chain is made up.
 */

export const NETWORK = 'eip155:8453';
export const PAY_TO = '0x00000000000000000000000000000000000000b1';
/** The claim key of these tests, which holds nothing, and its address. */
export const CLAIM_KEY: Hex = `0x${'ab'.repeat(32)}`;
export const CLAIM = claimSigner(CLAIM_KEY).address;
export const STRANGER = privateKeyToAccount(`0x${'ef'.repeat(32)}`);
const ZERO = `0x${'0'.repeat(40)}`;

/** What `charter-host ask` takes for the terms of a tick. */
export const termsOf = (price: bigint): string[] => [DOOR.address, PAY_TO, CLAIM, price.toString()];

export interface Config {
  payer: string; payerAuthorizer: string; receiver: string; receiverAuthorizer: string; token: string; withdrawDelay: number; salt: string;
}
export const CONFIG: Readonly<Config> = {
  payer: DOOR.address, payerAuthorizer: DOOR.address, receiver: PAY_TO, receiverAuthorizer: CLAIM, token: BASE_USDC,
  withdrawDelay: WITHDRAW_DELAY_SECONDS, salt: `0x${'5'.padStart(64, '0')}`,
};
export const idOf = (config: Config, chain = NETWORK): Hex => computeChannelId(config as never, chain);

export const signVoucher = (who: PrivateKeyAccount, channelId: string, max: bigint, chainId = 8453): Promise<Hex> => who.signTypedData({
  domain: { name: 'x402 Batch Settlement', version: '1', chainId, verifyingContract: BATCH_SETTLEMENT_ADDRESS },
  types: voucherTypes, primaryType: 'Voucher', message: { channelId: channelId as Hex, maxClaimableAmount: max },
});

export interface Sent {
  x402Version: number; accepted: PaymentRequirements;
  payload: {
    type: string; channelConfig: Config; voucher: { channelId: string; maxClaimableAmount: string; signature: string };
    deposit?: { amount: string; authorization: { erc3009Authorization: Record<string, string> } };
  };
}
export const headerOf = (sent: unknown): string => Buffer.from(JSON.stringify(sent)).toString('base64');

/** A voucher for `signed`, or with `deposit` a deposit of that much and the voucher, as the door sends it. */
export async function payment(accepted: PaymentRequirements, signed: bigint, deposit?: bigint, config: Config = CONFIG): Promise<Sent> {
  if (deposit !== undefined) {
    const { payload } = await createBatchSettlementEIP3009DepositPayload(DOOR, 2, accepted, config as never, deposit.toString(), signed.toString());
    return { x402Version: 2, accepted, payload: payload as never };
  }
  const channelId = idOf(config);
  const voucher = { channelId, maxClaimableAmount: signed.toString(), signature: await signVoucher(DOOR, channelId, signed) };
  return { x402Version: 2, accepted, payload: { type: 'voucher', channelConfig: config, voucher } };
}

/** What the facilitator says of a channel, as `charter-host ask` takes it. */
export interface Seen { balance: string; totalClaimed: string; withdrawRequestedAt: number; refundNonce: number }

const MULTICALL = parseAbi([
  'function channels(bytes32 channelId) view returns (uint128 balance, uint128 totalClaimed)',
  'function pendingWithdrawals(bytes32 channelId) view returns (uint128 amount, uint40 initiatedAt)',
  'function refundNonce(bytes32 channelId) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
]);

export interface Library {
  storage: ChannelStorage;
  chain: Chain;
  requirements(price: bigint): Promise<PaymentRequirements>;
  /** What the facilitator says now of a channel, as `verify` or `settle` would. */
  says(id: string): Seen;
  /** Collects what was charged, as the collector does: on the chain, and then in the records. It gives how many vouchers. */
  collect(): Promise<number>;
  /**
   * What the TypeScript host makes of a payment, to the end: the new total, or why not. `asked`: the facilitator was asked.
   * `seen`: what it said with a yes.
   */
  take(header: string, price: bigint): Promise<{ total?: bigint; why?: string; asked: boolean; seen?: Seen }>;
}

/** What the chain has of each channel, by its id in lower case. */
export type Chain = Map<string, { balance: bigint; claimed: bigint }>;

/** The library's own facilitator, on a chain that is a map. */
export function facilitatorOn(chain: Chain): Facilitator {
  const at = (id: unknown) => chain.get(String(id).toLowerCase()) ?? { balance: 0n, claimed: 0n };
  return new Facilitator({
    getAddresses: () => [STRANGER.address],
    getCode: async () => undefined,
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      if (functionName !== 'tryAggregate') return undefined;
      return (args[1] as Array<{ callData: Hex }>).map(({ callData }) => {
        const call = decodeFunctionData({ abi: MULTICALL, data: callData });
        const it = at(call.args[0]);
        const result = call.functionName === 'channels' ? [it.balance, it.claimed] : call.functionName === 'pendingWithdrawals' ? [0n, 0] : call.functionName === 'balanceOf' ? 10n ** 15n : 0n;
        return { success: true, returnData: encodeFunctionResult({ abi: MULTICALL, functionName: call.functionName, result } as never) };
      });
    },
    writeContract: async ({ args }: { args: unknown[] }) => {
      const id = idOf(args[0] as Config).toLowerCase();
      const it = at(id);
      chain.set(id, { ...it, balance: it.balance + (args[1] as bigint) });
      return `0x${'7'.repeat(64)}`;
    },
    waitForTransactionReceipt: async () => ({ status: 'success' }),
  } as never);
}

export async function library(storage: ChannelStorage = new InMemoryChannelStorage()): Promise<Library> {
  const chain: Chain = new Map();
  const at = (id: unknown) => chain.get(String(id).toLowerCase()) ?? { balance: 0n, claimed: 0n };
  const facilitator = facilitatorOn(chain);
  let asked = false;
  let seen: Seen | undefined;
  const client = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'batch-settlement', network: NETWORK }], extensions: [], signers: {} }),
    verify: async (p: PaymentPayload, r: PaymentRequirements) => {
      asked = true;
      const said = await facilitator.verify(p, r);
      const extra = said.extra as Record<string, unknown> | undefined;
      if (said.isValid && extra) {
        seen = { balance: String(extra.balance), totalClaimed: String(extra.totalClaimed), withdrawRequestedAt: Number(extra.withdrawRequestedAt), refundNonce: Number(extra.refundNonce) };
      }
      return said;
    },
    settle: (p: PaymentPayload, r: PaymentRequirements) => facilitator.settle(p, r),
  } as unknown as FacilitatorClient;
  // As `buildSchemes` of src/x402/seller.ts, but for the storage and the facilitator.
  const scheme = new BatchSettlementEvmScheme(PAY_TO, { storage, receiverAuthorizerSigner: claimSigner(CLAIM_KEY), withdrawDelay: WITHDRAW_DELAY_SECONDS });
  const server = new x402ResourceServer(client).register(NETWORK, scheme);
  await server.initialize();
  const requirements = async (price: bigint): Promise<PaymentRequirements> => {
    const option = { scheme: 'batch-settlement', network: NETWORK, payTo: PAY_TO, maxTimeoutSeconds: MAX_TIMEOUT_SECONDS, price: microToUsdc(price) } as const;
    return (await server.buildPaymentRequirementsFromOptions([option], undefined))[0]!;
  };
  const known = new Map<bigint, PaymentRequirements>();
  const take = async (header: string, price: bigint) => {
    asked = false;
    seen = undefined;
    let p: PaymentPayload;
    try {
      p = decodePaymentSignatureHeader(header);
    } catch {
      return { why: 'header', asked };
    }
    // In the order of `processHTTPRequest` of @x402/core, with the gate of src/host/x402.ts before the settlement.
    const why = async (): Promise<string | undefined> => {
      const wanted = known.get(price) ?? await requirements(price);
      known.set(price, wanted);
      const match = server.findMatchingRequirements([wanted], p);
      if (!match) return 'terms';
      if (!server.validateExtensions({ x402Version: 2, accepts: [wanted] } as never, p).valid) return 'extensions';
      const said = await server.verifyPayment(p, match);
      if (!said.isValid) return said.invalidReason ?? 'invalid';
      const raw = p.payload as unknown as Sent['payload'];
      if (raw.type === 'refund') return 'refund';
      if (raw.channelConfig.payer.toLowerCase() !== DOOR.address.toLowerCase()) return 'not_door';
      const settled = await server.settlePayment(p, match);
      return settled.success ? undefined : settled.errorReason ?? 'unsettled';
    };
    const refused = await why().catch((e: unknown) => String(e instanceof Error ? e.message : e));
    if (refused !== undefined) return { why: refused, asked, ...(seen ? { seen } : {}) };
    const id = (p.payload as unknown as Sent['payload']).voucher.channelId;
    return { total: BigInt((await storage.get(id))!.chargedCumulativeAmount), asked, ...(seen ? { seen } : {}) };
  };
  const says = (id: string): Seen => ({ balance: at(id).balance.toString(), totalClaimed: at(id).claimed.toString(), withdrawRequestedAt: 0, refundNonce: 0 });
  const collector = {
    ...client,
    settle: async (p: PaymentPayload) => {
      const { claims } = p.payload as unknown as { claims: Array<{ voucher: { channel: Config }; totalClaimed: string }> };
      for (const it of claims) {
        const id = idOf(it.voucher.channel).toLowerCase();
        chain.set(id, { ...at(id), claimed: BigInt(it.totalClaimed) });
      }
      return { success: true, transaction: `0x${'7'.repeat(64)}`, network: NETWORK };
    },
  } as unknown as FacilitatorClient;
  const manager = new BatchSettlementChannelManager({ scheme, facilitator: collector, receiver: PAY_TO, token: BASE_USDC, network: NETWORK });
  const collect = async (): Promise<number> => (await manager.claim()).reduce((n, it) => n + it.vouchers, 0);
  return { storage, chain, requirements, says, collect, take };
}

/** A record as the library keeps it. */
export function recordOf(id: string, charged: bigint, balance: bigint, claimed: bigint, syncedAt: number | undefined, config: Config = CONFIG): Channel {
  return {
    channelId: id, channelConfig: config as never, chargedCumulativeAmount: charged.toString(), signedMaxClaimable: charged.toString(), signature: `0x${'11'.repeat(65)}`,
    balance: balance.toString(), totalClaimed: claimed.toString(), withdrawRequestedAt: 0, refundNonce: 0,
    ...(syncedAt === undefined ? {} : { onchainSyncedAt: syncedAt }), lastRequestTimestamp: 1,
  };
}

// ---- Random payments, in a process of their own: node --import tsx payments.ts <seed> <how many>

/** What is wrong with a payment, and what Rattle has to say of it. More than one: which it is depends on whether the chain is asked. */
export const WRONG: Readonly<Record<string, string[]>> = {
  'another price, in what is accepted': ['terms'],
  'an old total': ['amount'],
  'one over': ['amount'],
  'one under': ['amount'],
  'another price': ['amount'],
  'a stranger pays and signs': ['payer'],
  'a stranger pays, the door signs': ['payer'],
  'the door pays, a stranger signs': ['payer'],
  'no payerAuthorizer': ['payer'],
  'another receiver': ['receiver'],
  'another payTo': ['terms'],
  'another token': ['token'],
  'another asset': ['terms'],
  'another network': ['terms'],
  'a channel of another chain': ['channel'],
  'a voucher of another chain': ['signature'],
  'another delay': ['delay'],
  'another delay, in what is accepted': ['terms'],
  'another claim address': ['claimer'],
  'another claim address, in what is accepted': ['terms'],
  'the id of other settings': ['channel'],
  'over the balance': ['balance', 'facilitator'],
  'as much is claimed': ['claimed', 'facilitator'],
  'a stranger signed': ['signature'],
  'signed for another total': ['signature'],
  'a bit of the signature': ['signature'],
};

/** The library takes these, and Rattle refuses them: the door does not make them. rattle/README.md lists them. */
const STRICTER = new Set(['the door pays, a stranger signs', 'no payerAuthorizer']);

export interface Compared {
  /** By voucher or deposit, and by what record there was. */
  accepted: Record<string, number>;
  /** By what was wrong, how many the library refused too. */
  refused: Record<string, number>;
  /** By what was wrong, how many the library took. */
  stricter: Record<string, number>;
  /** By Rattle's reason. */
  reasons: Record<string, number>;
  faults: string[];
}

export async function compare(seed: number, count: number): Promise<Compared> {
  // The library reads the clock by itself.
  const now = 1_766_500_000_000;
  Date.now = () => now;
  const below = seeded(seed);
  const theirs = await library();
  const prices = await Promise.all(Array.from({ length: 6 }, async () => {
    const price = BigInt(1 + below(20_000));
    return { price, wanted: await theirs.requirements(price) };
  }));
  const kinds = Object.keys(WRONG);
  const out: Compared = { accepted: {}, refused: {}, stricter: {}, reasons: {}, faults: [] };
  const add = (to: Record<string, number>, key: string) => { to[key] = (to[key] ?? 0) + 1; };
  const cases: Array<{ about: string; wrong: string | undefined; terms: string[]; header: string; record: Channel | null; said: Awaited<ReturnType<Library['take']>> }> = [];

  for (let n = 0; n < count; n++) {
    const { price, wanted } = prices[below(prices.length)]!;
    const wrong = below(2) === 0 ? undefined : kinds[below(kinds.length)]!;
    // With no record the earlier total is the voucher's own, so no total is wrong.
    const needsRecord = ['an old total', 'one over', 'one under', 'another price', 'as much is claimed'].includes(wrong!);
    const had = needsRecord ? ['fresh', 'stale'][below(2)]! : ['fresh', 'stale', 'never synced', 'none'][below(4)]!;
    const old = below(4) === 0 ? 0n : BigInt(below(10_000_000));
    let claimed = below(3) === 0 ? 0n : BigInt(below(Number(old) + 1));
    let signed = old + price;
    if (wrong === 'an old total') signed = old === 0n ? price * 2n : old;
    if (wrong === 'one over') signed += 1n;
    if (wrong === 'one under') signed -= 1n;
    if (wrong === 'another price') signed = old + price * BigInt(2 + below(5));
    if (wrong === 'another price, in what is accepted') signed = old + price + 1n;
    if (wrong === 'as much is claimed') claimed = signed + BigInt(below(2) * below(1000));
    let balance = (signed > claimed ? signed : claimed) + (below(3) === 0 ? 0n : BigInt(below(1_000_000)));
    if (wrong === 'over the balance') balance = signed - 1n - BigInt(below(2) * below(Number(signed)));

    const config: Config = { ...CONFIG, salt: `0x${(below(1000) + 1).toString(16).padStart(64, '0')}` };
    if (wrong === 'a stranger pays and signs') config.payer = config.payerAuthorizer = STRANGER.address;
    if (wrong === 'a stranger pays, the door signs') config.payer = STRANGER.address;
    if (wrong === 'the door pays, a stranger signs') config.payerAuthorizer = STRANGER.address;
    if (wrong === 'no payerAuthorizer') config.payerAuthorizer = ZERO;
    if (wrong === 'another receiver') config.receiver = STRANGER.address;
    if (wrong === 'another token') config.token = STRANGER.address;
    if (wrong === 'another delay') config.withdrawDelay = [900, 3599, 3601, 86_400][below(4)]!;
    if (wrong === 'another claim address') config.receiverAuthorizer = STRANGER.address;

    // A deposit brings what is missing in the channel, or more. Before it the chain holds less.
    let deposit: bigint | undefined;
    if (below(4) === 0) {
      deposit = 1n + BigInt(below(Number(balance) + 1));
      if (deposit > balance - claimed) deposit = balance > claimed ? balance - claimed : 1n;
      balance -= deposit;
      if (balance < 0n) { balance = 0n; deposit = undefined; }
    }
    if (deposit === undefined && balance === 0n && wrong === undefined) balance = signed;

    const id = idOf(config);
    const sent = await payment(wanted, signed, deposit, config);
    const { payload } = sent;
    const accepted: PaymentRequirements = structuredClone(wanted);
    sent.accepted = accepted;
    if (wrong === 'another price, in what is accepted') accepted.amount = (price + 1n).toString();
    if (wrong === 'another payTo') accepted.payTo = STRANGER.address;
    if (wrong === 'another asset') accepted.asset = STRANGER.address;
    if (wrong === 'another network') accepted.network = 'eip155:84532';
    if (wrong === 'another delay, in what is accepted') accepted.extra = { ...accepted.extra, withdrawDelay: 900 };
    if (wrong === 'another claim address, in what is accepted') accepted.extra = { ...accepted.extra, receiverAuthorizer: STRANGER.address };
    const { voucher } = payload;
    if (wrong === 'a channel of another chain') {
      voucher.channelId = idOf(config, 'eip155:84532');
      voucher.signature = await signVoucher(DOOR, voucher.channelId, signed);
    }
    if (wrong === 'the id of other settings') {
      voucher.channelId = idOf({ ...config, withdrawDelay: 3601 });
      voucher.signature = await signVoucher(DOOR, voucher.channelId, signed);
    }
    if (wrong === 'a voucher of another chain') voucher.signature = await signVoucher(DOOR, id, signed, 84532);
    if (wrong === 'a stranger signed' || wrong === 'a stranger pays and signs' || wrong === 'the door pays, a stranger signs') voucher.signature = await signVoucher(STRANGER, id, signed);
    if (wrong === 'signed for another total') voucher.signature = await signVoucher(DOOR, id, signed + 1n);
    if (wrong === 'a bit of the signature') {
      const bytes = Buffer.from(voucher.signature.slice(2), 'hex');
      const place = below(64);
      bytes[place] = bytes[place]! ^ (1 << below(8));
      voucher.signature = `0x${bytes.toString('hex')}`;
    }

    theirs.chain.clear();
    theirs.chain.set(id.toLowerCase(), { balance, claimed });
    // A stale record knows an older balance.
    const record = had === 'none' ? null
      : had === 'fresh' ? recordOf(id, old, balance, claimed, now - below(300_001), config)
        : recordOf(id, old, balance / 2n, claimed / 2n, had === 'stale' ? now - 300_001 - below(10_000_000) : undefined, config);
    await theirs.storage.updateChannel(id, () => record ?? undefined);
    const header = headerOf(sent);
    const said = await theirs.take(header, price);
    await theirs.storage.updateChannel(id, () => undefined);
    if (voucher.channelId !== id) await theirs.storage.updateChannel(voucher.channelId, () => undefined);
    cases.push({ about: `${seed}/${n}: ${wrong ?? 'nothing wrong'}, ${deposit === undefined ? 'voucher' : 'deposit'}, ${had}`, wrong, terms: termsOf(price), header, record, said });
  }

  // First with what the record says, and then with what the facilitator said, if the library asked it and it said yes.
  const ask = async (seen: (c: (typeof cases)[number]) => Seen | null) =>
    (await askHost(cases.map((c) => ({ op: 'J', bytes: Buffer.from(JSON.stringify([c.terms, c.record, seen(c), now, c.header])) })), 120_000))
      .map((a) => (a.ok ? (JSON.parse(a.bytes.toString()) as string) : `!${a.bytes.toString()}`));
  const first = await ask(() => null);
  const second = await ask((c) => c.said.seen ?? null);
  cases.forEach((c, i) => {
    const { about, wrong, said } = c;
    let ours = first[i]!;
    const fault = (what: string) => out.faults.push(`${about}: ${what}. Rattle: ${first[i]}, then ${second[i]}. The library: ${said.total ?? said.why}, asked ${said.asked}`);
    // Whether the facilitator is asked is the library's own rule, wherever neither side refuses before that.
    if (said.total !== undefined && !ours.startsWith('!') && (ours === 'ask') !== said.asked) fault('one of the two asks the facilitator');
    if (ours === 'ask') ours = said.seen ? second[i]! : '!facilitator';
    if (!ours.startsWith('!')) {
      if (said.total === undefined || said.total.toString() !== ours) return void fault('Rattle says yes and the library does not say the same');
      if (wrong !== undefined) return void fault('both say yes');
      add(out.accepted, about.split(', ').slice(1).join(', '));
      return;
    }
    if (wrong === undefined) return void fault('Rattle refuses a payment that is right');
    const reason = ours.slice(1);
    if (!WRONG[wrong]!.includes(reason)) fault(`expected ${WRONG[wrong]!.join(' or ')}`);
    if (said.total !== undefined && !STRICTER.has(wrong)) fault('only Rattle refuses');
    add(said.total === undefined ? out.refused : out.stricter, wrong);
    add(out.reasons, reason);
  });
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = await compare(Number(process.argv[2]), Number(process.argv[3]));
  process.stdout.write(JSON.stringify({ ...out, faults: out.faults.slice(0, 20) }));
}
