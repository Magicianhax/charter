import { readFileSync } from 'node:fs';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { BatchSettlementChannelManager } from '@x402/evm/batch-settlement/server';
import { COLLECT_AT_LEAST_MS, REFUND_IDLE_HOST_MS, idleMsFor, startClaims } from '../x402/claims.js';
import { claimSigner, parseClaimKey } from '../x402/seller.js';

/**
 * The collector: what `charter-host collect` runs beside the Rattle host (rattle/host), which charges vouchers and never
 * has the claim key. This has the key, and collects them. The two share the channel records on disk, each file under its lock.
 */

/** A lock on a channel record that is older than this was left by a program that died. The Rattle host has the same (`Times` of channels.rt). */
export const ABANDONED_MS = 60_000;
/** How often locks are looked at. */
export const SWEEP_MS = 10_000;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const LOCK = /^(0x[0-9a-f]{64})\.json\.lock$/;

/** The claim key. An error names the variable and never what is in the file, nor the variable's value: somebody may have put the key there. */
export function readClaimKey(file: string | undefined): `0x${string}` {
  if (!file?.trim()) throw new Error('CHARTER_CLAIM_KEY_FILE is required');
  let text: string;
  try {
    text = readFileSync(file.trim(), 'utf8');
  } catch (e) {
    throw new Error(`CHARTER_CLAIM_KEY_FILE names a file that can't be read (${(e as NodeJS.ErrnoException).code ?? 'unknown'})`);
  }
  return parseClaimKey(text);
}

export const claimAddressOf = (key: `0x${string}`): string => claimSigner(key).address;

/**
 * Throws unless CHARTER_CLAIM_ADDRESS is the key's address. The Rattle host names that address to the door, and what a door pays into
 * a channel for another one could never be collected with this key.
 */
export function checkClaimAddress(named: string | undefined, key: `0x${string}`): void {
  const address = named?.trim();
  if (!address) throw new Error('CHARTER_CLAIM_ADDRESS is required');
  if (!ADDRESS.test(address)) throw new Error('CHARTER_CLAIM_ADDRESS must be a 0x address');
  const ours = claimAddressOf(key);
  if (address.toLowerCase() !== ours.toLowerCase()) throw new Error(`CHARTER_CLAIM_ADDRESS is ${address}, and the key in CHARTER_CLAIM_KEY_FILE has the address ${ours}`);
}

const why = (e: unknown): string => String((e as NodeJS.ErrnoException).code ?? e);

/**
 * Removes each lock of a channel record that is older than `abandonedMs`, as `channels::sweep` of the Rattle host does: by the clock less
 * the file's time, read right before it is removed, so one from the future stays. One that can't be removed does not end it.
 */
export async function sweepLocks(channelDir: string, now: number, log: (m: string) => void, abandonedMs: number = ABANDONED_MS): Promise<void> {
  const folder = join(channelDir, 'server');
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`can't look for abandoned locks: ${why(e)}`);
    return;
  }
  for (const name of names) {
    const channel = LOCK.exec(name)?.[1];
    if (channel === undefined) continue;
    const path = join(folder, name);
    try {
      if (now - Math.floor((await lstat(path)).mtimeMs) <= abandonedMs) continue;
      await unlink(path);
      log(`removed an abandoned lock of channel ${channel}`);
    } catch (e) {
      // It went in the meantime: its owner was only slow, or the other program removed it.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      log(`can't remove an abandoned lock of channel ${channel}, so no payment on it is taken: ${why(e)}`);
    }
  }
}

/**
 * Collects as the TypeScript host does (`run` of main.ts), and sweeps locks at once and then every 10 seconds, until the function that it
 * gives is called. `abandonedMs` and `sweepMs` are for tests alone.
 */
export function startCollector(o: {
  claims: BatchSettlementChannelManager;
  channelDir: string;
  /** The offer's, for how long a channel has to be quiet. */
  intervalSeconds: number;
  log: (m: string) => void;
  abandonedMs?: number;
  sweepMs?: number;
}): () => Promise<void> {
  startClaims(o.claims, { log: o.log, idleMs: () => idleMsFor([o.intervalSeconds]), refundIdleMs: () => REFUND_IDLE_HOST_MS, collectAtLeastMs: COLLECT_AT_LEAST_MS });
  let sweeping = false;
  const sweep = async (): Promise<void> => {
    if (sweeping) return;
    sweeping = true;
    await sweepLocks(o.channelDir, Date.now(), o.log, o.abandonedMs).finally(() => { sweeping = false; });
  };
  void sweep();
  const timer = setInterval(() => void sweep(), o.sweepMs ?? SWEEP_MS);
  return async () => {
    clearInterval(timer);
    await o.claims.stop();
  };
}
