import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { COLLECT_AT_LEAST_MS, REFUND_IDLE_HOST_MS } from '../x402/claims.js';
import { ABANDONED_MS, checkClaimAddress, claimAddressOf, startCollector, sweepLocks } from './collect.js';

// A key for tests, which holds nothing.
const KEY = `0x${'ab'.repeat(32)}` as const;
const { address: ADDRESS } = privateKeyToAccount(KEY);
const OTHER = privateKeyToAccount(`0x${'ef'.repeat(32)}`).address;
const id = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'host-collect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs src/host/main.ts with these variables and no others of ours. It is stopped once it wrote `until`. */
async function run(args: string[], env: Record<string, string>, until?: string): Promise<{ status: number | null; out: string; error: string }> {
  const main = fileURLToPath(new URL('./main.ts', import.meta.url));
  const child = spawn(process.execPath, ['--import', 'tsx', main, ...args], { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...env } });
  let [out, error] = ['', ''];
  child.stdout.on('data', (part: Buffer) => {
    out += part.toString();
    if (until !== undefined && out.includes(until)) child.kill('SIGTERM');
  });
  child.stderr.on('data', (part: Buffer) => { error += part.toString(); });
  const status = await new Promise<number | null>((resolve, reject) => child.on('error', reject).on('close', resolve));
  return { status, out, error };
}

const settings = (dir: string, more: Record<string, string> = {}): Record<string, string> => {
  writeFileSync(join(dir, 'key'), `${KEY}\n`, { mode: 0o600 });
  return {
    CHARTER_DATA_DIR: join(dir, 'data'), CHARTER_ALLOW_IMAGES: 'charter-job-python', CHARTER_OFFER_ID: 'o1', CHARTER_HOST_URL: 'https://host.example',
    CHARTER_HOST_PAY_TO: `0x${'3'.repeat(40)}`, CHARTER_CLAIM_KEY_FILE: join(dir, 'key'), CHARTER_CLAIM_ADDRESS: ADDRESS, X402_FACILITATOR_URL: 'http://127.0.0.1:9', ...more,
  };
};

test('claim-address prints the address of the key and nothing else', async (t) => {
  const { CHARTER_CLAIM_KEY_FILE } = settings(folder(t));
  assert.deepEqual(await run(['claim-address'], { CHARTER_CLAIM_KEY_FILE: CHARTER_CLAIM_KEY_FILE! }), { status: 0, out: `${ADDRESS}\n`, error: '' });
});

test('claim-address and collect fail on a key file that is missing, empty or bad, and print nothing of it', async (t) => {
  const dir = folder(t);
  const env = settings(dir);
  const bad: Record<string, string> = { empty: '', short: KEY.slice(0, -1), two: `${KEY}\n${KEY}\n`, words: 'correct horse battery staple' };
  for (const [name, text] of Object.entries(bad)) writeFileSync(join(dir, name), text);
  mkdirSync(join(dir, 'folder'));
  // The last is the key where the name of its file should be.
  const files = [...Object.keys(bad), 'folder', 'none'].map((name) => join(dir, name)).concat(KEY);
  await Promise.all(files.flatMap((file) => ['claim-address', 'collect'].map(async (command) => {
    const { status, out, error } = await run([command], { ...env, CHARTER_CLAIM_KEY_FILE: file });
    assert.deepEqual([status, out], [1, ''], `${command} ${file}`);
    assert.match(error, /^CHARTER_CLAIM_KEY_FILE [^\n]+\n$/);
    for (const part of ['abab', 'horse']) assert.ok(!error.includes(part), `${command} ${file}: ${error}`);
  })));
  const unset = await run(['claim-address'], {});
  assert.deepEqual([unset.status, unset.out, unset.error], [1, '', 'CHARTER_CLAIM_KEY_FILE is required\n']);
});

test('collect stops at start if CHARTER_CLAIM_ADDRESS is not the address of its key, and says both', async (t) => {
  const env = settings(folder(t));
  const wrong = await run(['collect'], { ...env, CHARTER_CLAIM_ADDRESS: OTHER });
  assert.deepEqual([wrong.status, wrong.out], [1, '']);
  assert.equal(wrong.error, `CHARTER_CLAIM_ADDRESS is ${OTHER}, and the key in CHARTER_CLAIM_KEY_FILE has the address ${ADDRESS}\n`);
  const { CHARTER_CLAIM_ADDRESS: _, ...without } = env;
  assert.equal((await run(['collect'], without)).error, 'CHARTER_CLAIM_ADDRESS is required\n');
  assert.equal((await run(['collect'], { ...env, CHARTER_CLAIM_ADDRESS: KEY })).error, 'CHARTER_CLAIM_ADDRESS must be a 0x address\n');
  assert.equal((await run(['collect', 'now'], env)).status, 2);
  assert.equal((await run(['claim-address', 'now'], env)).status, 2);
});

test('collect runs until it is stopped: it sweeps at start, and opens no port and makes no lease store', async (t) => {
  const dir = folder(t);
  const records = join(dir, 'data', 'x402-channels', 'server');
  mkdirSync(records, { recursive: true });
  const lock = join(records, `${id(1)}.json.lock`);
  writeFileSync(lock, '');
  utimesSync(lock, 1, 1);
  // Docker is not in this PATH, and a port that is taken would stop a host.
  const { status, out, error } = await run(['collect'], settings(dir), 'removed an');
  assert.deepEqual([status, error], [0, '']);
  assert.match(out, new RegExp(`removed an abandoned lock of channel ${id(1)}`));
  assert.match(out, new RegExp(`charter-host is collecting as ${ADDRESS}`));
  assert.ok(!existsSync(lock));
  assert.ok(!existsSync(join(dir, 'data', 'leases.json')));
});

test('checkClaimAddress takes the address with its checksum or in lower case', () => {
  assert.equal(claimAddressOf(KEY), ADDRESS);
  checkClaimAddress(ADDRESS, KEY);
  checkClaimAddress(` ${ADDRESS.toLowerCase()} `, KEY);
  assert.throws(() => checkClaimAddress('', KEY), /is required/);
});

test('the collector starts claims as the host does: idle for two intervals, refunds after a week, at least once a day', async (t) => {
  let config: Record<string, unknown> | undefined;
  let stopped = 0;
  const manager = { start: (c: Record<string, unknown>) => void (config = c), stop: async () => void stopped++, claim: async () => [], settle: async () => ({ transaction: '0x' }), refund: async () => [] };
  const stop = startCollector({ claims: manager as never, channelDir: folder(t), intervalSeconds: 3600, log: () => undefined });
  const HOUR = 3_600_000;
  const now = 1_766_500_000_000;
  const channel = (n: number, idleMs: number, charged = '10', claimed = '0') => ({
    channelId: id(n), channelConfig: { withdrawDelay: 3600 }, chargedCumulativeAmount: charged, totalClaimed: claimed, balance: '100', withdrawRequestedAt: 0, lastRequestTimestamp: now - idleMs,
  });
  const { selectClaimChannels, selectRefundChannels } = config as { selectClaimChannels: Function; selectRefundChannels: Function };
  assert.deepEqual([config!.claimIntervalSecs, config!.settleIntervalSecs, config!.refundIntervalSecs], [600, 600, 600]);
  const ids = (list: Array<{ channelId: string }>): string[] => list.map((c) => c.channelId);
  // The first round takes all that is owed, since nobody knows for how long. After it, a busy channel waits a day.
  const busy = channel(1, 1000);
  assert.deepEqual(ids(selectClaimChannels([busy], { now })), [id(1)]);
  const claimed = { ...busy, totalClaimed: '5' };
  assert.deepEqual(ids(selectClaimChannels([claimed], { now })), []);
  assert.deepEqual(ids(selectClaimChannels([claimed, channel(2, 2 * HOUR)], { now })), [id(2)]);
  const later = now + COLLECT_AT_LEAST_MS;
  assert.deepEqual(ids(selectClaimChannels([{ ...claimed, lastRequestTimestamp: later }], { now: later })), [id(1)]);
  assert.deepEqual(ids(selectRefundChannels([channel(1, REFUND_IDLE_HOST_MS - 1), channel(2, REFUND_IDLE_HOST_MS)], { now })), [id(2)]);
  await stop();
  assert.equal(stopped, 1);
});

test('the collector sweeps every 10 seconds', async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, 'server'));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stop = startCollector({ claims: { start: () => undefined, stop: async () => undefined } as never, channelDir: dir, intervalSeconds: 3600, log: () => undefined });
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));
  await settle();
  for (let n = 0; n < 2; n++) {
    const lock = join(dir, 'server', `${id(1)}.json.lock`);
    writeFileSync(lock, '');
    utimesSync(lock, 1, 1);
    t.mock.timers.tick(9_999);
    await settle();
    assert.ok(existsSync(lock));
    t.mock.timers.tick(1);
    await settle();
    assert.ok(!existsSync(lock));
  }
  await stop();
});

test('the sweep removes only locks of channels that are older than 60 seconds, and goes on past one that it can\'t remove', async (t) => {
  const dir = folder(t);
  const now = Date.now();
  const file = (name: string, ageMs: number): string => {
    const path = join(dir, 'server', name);
    writeFileSync(path, '');
    utimesSync(path, (now - ageMs) / 1000, (now - ageMs) / 1000);
    return path;
  };
  const log: string[] = [];
  await sweepLocks(dir, now, (m) => log.push(m));
  assert.equal(log.length, 0, 'no folder is no error');
  mkdirSync(join(dir, 'server'));
  const old = file(`${id(1)}.json.lock`, ABANDONED_MS + 1);
  const stays = [
    // A second less than too old: `utimes` rounds the time, so one of just that age is now and then a little older.
    file(`${id(2)}.json.lock`, ABANDONED_MS - 1_000), file(`${id(3)}.json.lock`, 0), file(`${id(4)}.json.lock`, -3_600_000), file(`${id(5)}.json`, 9e8), file('0xab.json.lock', 9e8),
    file(`${id(10).toUpperCase().replace('X', 'x')}.json.lock`, 9e8), file(`.${id(6)}.json.lock`, 9e8), file(`${id(7)}.json.lock.tmp`, 9e8),
  ];
  // A folder in the place of a lock can't be removed.
  const stuck = join(dir, 'server', `${id(0)}.json.lock`);
  mkdirSync(stuck);
  utimesSync(stuck, 1, 1);
  // A link is judged by itself, and not by what it leads to.
  symlinkSync(old, join(dir, 'server', `${id(8)}.json.lock`));
  await sweepLocks(dir, now, (m) => log.push(m));
  assert.ok(!existsSync(old));
  for (const path of stays) assert.ok(existsSync(path), path);
  assert.equal(log.length, 2);
  assert.ok(log.some((m) => m === `removed an abandoned lock of channel ${id(1)}`));
  assert.ok(log.some((m) => m.startsWith(`can't remove an abandoned lock of channel ${id(0)}, so no payment on it is taken: `)));
  if (process.getuid?.() !== 0) {
    chmodSync(join(dir, 'server'), 0o000);
    log.length = 0;
    await sweepLocks(dir, now, (m) => log.push(m));
    chmodSync(join(dir, 'server'), 0o700);
    assert.equal(log.length, 1);
    assert.match(log[0]!, /^can't look for abandoned locks: /);
  }
});
