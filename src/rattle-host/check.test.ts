// `charter-host check`: the settings, or a copy of a data folder, read as `run` reads them, with nothing written, asked or listened on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { coreRunsHere } from '../door/test-core.js';
import { HOST_PROGRAM } from './ask.js';
import { ENV as LEAST } from './programs.js';
import { homeJob } from '../jobs.js';
import { KEYS } from './leases.js';
import { ID, recordFile } from './tills.js';
import { World } from './world.js';

const skip = coreRunsHere();
const ENV = { ...LEAST, CHARTER_DATA_DIR: '/there/is/no/such/folder' };
const LONG = { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '5', CHARTER_MAX_HOMES: '4' };

function check(args: string[], env: Record<string, string> = {}): { status: number | null; out: string; err: string } {
  const it = spawnSync(HOST_PROGRAM, ['check', ...args], { env, encoding: 'utf8', timeout: 10_000 });
  return { status: it.status, out: it.stdout, err: it.stderr };
}

/** Every file below a folder, with when it was last changed, and what it holds unless it is a home's disk. */
function whole(folder: string): Record<string, string> {
  return Object.fromEntries((readdirSync(folder, { recursive: true }) as string[]).sort().map((name) => {
    const it = statSync(join(folder, name));
    return [name, `${it.mtimeMs} ${it.mode} ${it.size} ${it.isFile() && it.size < 1e6 ? readFileSync(join(folder, name), 'utf8') : ''}`];
  }));
}

function scratch(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'charter-check-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('check: the settings are read as `run` reads them, and what is wrong is named without its value', { skip }, () => {
  assert.deepEqual(check([], ENV), { status: 0, out: 'charter-host check: the settings can be read\n', err: '' });
  // As hel1 has them.
  const web = { ...ENV, CHARTER_MAX_HOMES: '1', CHARTER_HOME_PUBLIC_HOST: '8.8.8.8', CHARTER_HOME_WEB_DOMAIN: 'Homes.example.org', CHARTER_HOME_WEB_LISTEN_PORT: '7402' };
  assert.deepEqual(check([], web), { status: 0, out: 'charter-host check: the settings can be read\n', err: '' });
  assert.match(check([], { ...web, CHARTER_HOME_WEB_DOMAIN: 'https://s3cret-value' }).err, /^charter-host: CHARTER_HOME_WEB_DOMAIN must be a DNS name (?!.*s3cret)/);
  for (const [name, value] of [['CHARTER_EGRESS_RPC_PATH', '/v2/s3cret-value'], ['CHARTER_ANON_PIDFILE', '/s3cret-value'], ['CHARTER_CLAIM_ADDRESS', 's3cret-value'], ['CHARTER_HOST_PORT', 's3cret-value']] as const) {
    const it = check([], { ...ENV, [name]: value });
    assert.equal(it.status, 1);
    assert.match(it.err, new RegExp(`^charter-host: ${name} `));
    assert.doesNotMatch(it.out + it.err, /s3cret-value/);
  }
});

test('check: what a host left is counted, and nothing is changed or shown of it', { skip, timeout: 60_000 }, async (t) => {
  const w = await World.make(t, LONG);
  await w.start('ours');
  const opened = await w.open(homeJob(KEYS[0]!));
  assert.equal(opened.status, 200);
  assert.equal((await w.tick(opened.json.leaseId as string, 0)).status, 200);
  const second = await w.open(homeJob(KEYS[1]!));
  await w.kill();
  const before = whole(w.dataDir);
  const it = check([w.dataDir], { CHARTER_CLAIM_ADDRESS: w.env.CHARTER_CLAIM_ADDRESS! });
  assert.deepEqual([it.status, it.err], [0, '']);
  assert.equal(it.out, [
    'charter-host check: the records can be read',
    'leases: 2, of them 0 booting, 1 waiting for a first tick, 1 running, 0 done, 0 closed; 0 asleep',
    'homes: 2, of them 1 paid',
    'channel records: 1, of them 0 that can\'t be read, 0 with a reservation that holds now', '',
  ].join('\n'));
  assert.deepEqual(whole(w.dataDir), before);
  const file = recordFile(w.dataDir, ID);
  const lease = w.lease(opened.json.leaseId as string);
  for (const secret of [lease.id, second.json.leaseId as string, lease.homeId!, 'ssh-ed25519', w.env.CHARTER_CLAIM_ADDRESS!]) assert.ok(!it.out.includes(secret));

  // A record that says another key collects it: `run` would stop at start.
  const other = `0x${'12'.repeat(20)}`;
  const refused = check([w.dataDir], { CHARTER_CLAIM_ADDRESS: other });
  assert.deepEqual([refused.status, refused.err], [1, 'charter-host: 1 of the channel records name another claim address than CHARTER_CLAIM_ADDRESS\n']);
  assert.equal(check([w.dataDir]).status, 0, 'without the setting there is nothing to compare');

  // A reservation that holds, and a record that is damaged.
  const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...record, pendingRequest: { pendingId: 'p', signedMaxClaimable: String(record.signedMaxClaimable), expiresAt: Date.now() + 60_000 } }));
  assert.match(check([w.dataDir]).out, /channel records: 1, of them 0 that can't be read, 1 with a reservation that holds now/);
  writeFileSync(file, '{');
  assert.match(check([w.dataDir]).out, /channel records: 1, of them 1 that can't be read, 0 with/);
});

test('check: a folder or a file that `run` would refuse is refused by its name, and a missing folder is not made', { skip }, (t) => {
  const folder = scratch(t);
  assert.equal(check([folder]).status, 0, 'an empty one is a new host\'s');
  assert.deepEqual(readdirSync(folder), []);
  const missing = join(folder, 'missing');
  assert.deepEqual(check([missing]), { status: 1, out: '', err: 'charter-host: there is no such folder\n' });
  assert.ok(!existsSync(missing));
  writeFileSync(join(folder, 'leases.json'), JSON.stringify([{ id: 'x', secret: 's3cret-value' }]));
  let it = check([folder]);
  assert.equal(it.status, 1);
  assert.match(it.err, /can't read leases\.json/);
  assert.doesNotMatch(it.err, /s3cret-value/);
  writeFileSync(join(folder, 'leases.json'), '[]');
  writeFileSync(join(folder, 'homes.json'), '{');
  it = check([folder]);
  assert.equal(it.status, 1);
  assert.match(it.err, /can't read homes\.json.*it is not JSON/);
  rmSync(join(folder, 'homes.json'));
  mkdirSync(join(folder, 'x402-channels/server'), { recursive: true });
  chmodSync(join(folder, 'x402-channels/server'), 0);
  try { it = check([folder]); } finally { chmodSync(join(folder, 'x402-channels/server'), 0o700); }
  assert.deepEqual([it.status, it.err], [1, 'charter-host: can\'t read the channel records\n']);
  assert.equal(check([folder, 'more']).status, 2);
  assert.equal(check(['--test-docker']).status, 2);
});
