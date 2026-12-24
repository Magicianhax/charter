// The settings of the host in Rattle, against those of the host in TypeScript: loadConfig in src/host/config.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modeOf } from '../core/rules.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { loadConfig, type HostConfig } from '../host/config.js';
import { PAID } from '../host/paid-rule.js';
import { offerToJson } from '../offer.js';
import { askHost } from './ask.js';
import { ENV, startHosts, startProgram } from './programs.js';

const skip = coreRunsHere();
const NOW = 1_766_000_000_000;
type Env = Record<string, string>;

const FULL: Env = { ...ENV, CHARTER_DATA_DIR: '/srv/data' };
const HOMES: Env = { ...FULL, CHARTER_ALLOW_IMAGES: 'charter-job-python,charter-home', CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '2', CHARTER_HOME_PUBLIC_HOST: '8.8.8.8' };

/** What each host makes of some variables: its offer as text, and its settings; or what it says when it refuses them. */
type Read = { offer: string; settings: unknown } | { refusal: string };

function theirs(env: Env, free: number | null): Read {
  let c: HostConfig;
  try {
    c = loadConfig(env);
    modeOf(PAID, env);
  } catch (e) {
    return { refusal: (e as Error).message };
  }
  const offer = { ...c.offer, expiresAt: NOW + 2_700_000 };
  if (offer.home && free !== null) offer.home = { ...offer.home, free };
  // What only this host has, or refuses to be without, is left out.
  const { claimKeyFile: _key, facilitatorUrl: _facilitator, offer: _offer, home, ...rest } = c;
  const { onion: _onion, ...kept } = home ?? {};
  return { offer: offerToJson(offer), settings: JSON.parse(JSON.stringify({ ...rest, ...(home ? { home: kept } : {}) })) as unknown };
}

async function ours(cases: Array<{ env: Env; free: number | null }>): Promise<Read[]> {
  const got = await askHost(cases.flatMap(({ env, free }) => {
    const bytes = Buffer.from(JSON.stringify([Object.entries(env), free, NOW]));
    return [{ op: 'o', bytes }, { op: 's', bytes }];
  }));
  return cases.map((_, i) => {
    const [offer, settings] = [got[2 * i]!, got[2 * i + 1]!];
    assert.equal(offer.ok, settings.ok);
    return offer.ok ? { offer: offer.bytes.toString(), settings: JSON.parse(settings.bytes.toString()) as unknown } : { refusal: offer.bytes.toString() };
  });
}

// ---- Where the two differ

const trimmed = (env: Env, name: string): string => env[name]?.trim() ?? '';
const isOn = (env: Env, name: string): boolean => ['1', 'true', 'yes'].includes(trimmed(env, name).toLowerCase());

/** An address that `URL` takes, and that Rattle does not try to read as it does. */
function isPlainUrl(text: string): boolean {
  const host = /^https:\/\/([A-Za-z0-9._-]+)(:\d{1,5})?\/*$/.exec(text)?.[1]?.replace(/\.$/, '');
  if (host === undefined || host.split('.').some((label) => label.toLowerCase().startsWith('xn--'))) return false;
  return !/^(\d+|0x.*)$/i.test(host.split('.').at(-1)!) || host.split('.').every((label) => /^(0|[1-9]\d*)$/.test(label)) && host.split('.').length === 4;
}

/** Whether a folder has a part `.` or `..`, or an empty one. Slashes at its end are no part. */
const isOddFolder = (path: string): boolean => /[^/]/.test(path) && path.replace(/\/+$/, '').replace(/^\//, '').split('/').some((part) => ['', '.', '..'].includes(part));

/** A proxy that `boxes::proxy_in_box` takes. */
function isPlainProxy(text: string): boolean {
  const [, host, port] = /^(?:https?|socks5h?):\/\/([a-z0-9._-]+)(?::([1-9]\d{0,4}))?\/?$/.exec(text) ?? [];
  if (host === undefined || Number(port ?? 1) > 65535 || host.split('.').some((label) => !/^[a-z0-9_-]{1,63}$/.test(label))) return false;
  return !/^(\d+|0x.*)$/.test(host.split('.').at(-1)!) || /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){3}$/.test(host) && host.split('.').every((n) => Number(n) <= 255);
}

/** What the Rattle host refuses and the TypeScript host takes: the setting that it names, when, and why. rattle/README.md lists them too. */
const DIFFERENT: Array<{ setting: RegExp; when: (env: Env, name: string) => boolean; why: string }> = [
  { setting: /./, when: (env, name) => /[^ -~]/.test((env[name] ?? '').replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')), why: 'JavaScript and Rattle trim, lower and match such characters in other ways' },
  { setting: /^CHARTER_HOST_URL$/, when: (env, name) => !isPlainUrl(trimmed(env, name)), why: 'URL rewrites it: the name could then be another than the door has' },
  { setting: /^CHARTER_TICK_PRICE$/, when: (env, name) => BigInt(trimmed(env, name)) >= 1n << 64n, why: 'money is 64 bits here' },
  { setting: /^X402_FACILITATOR_URL$/, when: (env, name) => trimmed(env, name) !== 'https://facilitator.payai.network', why: 'the way out says where the facilitator is' },
  { setting: /^CHARTER_HOME_ONION$/, when: isOn, why: 'no onion homes here' },
  { setting: /^CHARTER_ANON_(HS_DIR|PIDFILE)$/, when: (env, name) => trimmed(env, name) !== '', why: 'only onion homes use them, and a host whose homes have no public address needs them' },
  { setting: /^CHARTER_HOME_WEB_(DOMAIN|LISTEN_PORT)$/, when: (env, name) => trimmed(env, name) !== '', why: 'no web names here yet' },
  { setting: /^CHARTER_CORE_PAID$/, when: (env, name) => ['off', 'shadow'].includes(trimmed(env, name)), why: 'the rule is always on here' },
  { setting: /^CHARTER_(DATA|HOME)_DIR$/, when: (env, name) => isOddFolder(trimmed(env, name)), why: 'path.join drops such parts, and after a link that can be another folder' },
  { setting: /^CHARTER_PROXY$/, when: (env, name) => !isPlainProxy(trimmed(env, name)), why: 'URL rewrites it for a proxy on the loopback, and only for these forms is it known here how' },
  { setting: /^CHARTER_CLAIM_ADDRESS$/, when: (env, name) => !/^0x[0-9a-f]{40}$/.test(trimmed(env, name)), why: 'new: this host never sees the key' },
  { setting: /^CHARTER_EGRESS_(DOOR|FACILITATOR)_PORT$/, when: (env, name) => !(/^\d+$/.test(trimmed(env, name)) && Number(trimmed(env, name)) >= 1 && Number(trimmed(env, name)) <= 65535), why: 'new' },
];

/** That both refuse, or both read the same, or the difference is one of those above. Gives which. */
function compare(env: Env, free: number | null, our: Read): 'same' | 'both refuse' | number {
  const their = theirs(env, free);
  const why = JSON.stringify({ env, their, our });
  if ('refusal' in our) {
    const name = /^((?:CHARTER|X402)_[A-Z0-9_]+) /.exec(our.refusal)?.[1];
    assert.ok(name, why);
    if ('refusal' in their) return 'both refuse';
    const which = DIFFERENT.findIndex((d) => d.setting.test(name) && d.when(env, name));
    assert.ok(which >= 0, why);
    return which;
  }
  assert.ok(!('refusal' in their), why);
  assert.equal(our.offer, their.offer, why);
  const { claimAddress, egressDoorPort, egressFacilitatorPort, ...settings } = our.settings as Record<string, unknown>;
  // Their folders without the slashes at the end, which ours loses before a name is added.
  const { home, dataDir } = their.settings as { home?: { dir: string }; dataDir: string };
  const bare = (dir: string): string => dir.replace(/(?<=.)\/+$/, '');
  assert.deepEqual(settings, { ...their.settings, dataDir: bare(dataDir), ...(home && { home: { ...home, dir: bare(home.dir) } }) }, why);
  assert.equal(claimAddress, env.CHARTER_CLAIM_ADDRESS!.trim(), why);
  assert.equal(egressDoorPort, Number(env.CHARTER_EGRESS_DOOR_PORT?.trim() || 3781), why);
  assert.equal(egressFacilitatorPort, Number(env.CHARTER_EGRESS_FACILITATOR_PORT?.trim() || 3782), why);
  return 'same';
}

// ---- Random settings

/** Folders that `path.join` writes in another way than they are given, or that lead out of where they start. */
const ODD_FOLDERS = ['/srv//data', './data', '.', '..', '/srv/x/../data', '//srv/data', '/srv/./data', '/srv/data/..', '../data', '/srv/data/.'];

/** For each setting some values that a host may take, and some that it should not. */
const VALUES: Record<string, [good: string[], bad: string[]]> = {
  CHARTER_HOST_URL: [
    ['https://a.example', 'https://A.Example/', 'https://a.example:443', 'https://a.example:0443//', 'https://a.example:8443', 'https://a_b.c-d.example.', 'https://8.8.4.4', 'https://8.8.4.4.', 'https://-a.example', 'https://1.a.example', 'https://a.example:0'],
    ['http://a.example', 'https://a.example/x', 'https://a.example?', 'https://a.example/#', 'https://localhost', 'https://a.localhost', 'https://a', 'https://.a.example', 'https://a..example', 'https://a.example..', 'https://10.0.0.1', 'https://100.64.0.1', 'https://192.0.2.1', 'https://255.1.1.1', 'https://1.2.3', 'https://1.2.3.4.5', 'https://1.2.3.256', 'https://a.example:65536', 'https://a.example:x', 'https://', 'a.example', `https://${'a'.repeat(2040)}.example`,
      // Those that only URL reads.
      'https://u@a.example', 'https:a.example', 'https:\\\\a.example', 'HTTPS://a.example', 'https:///a.example', 'https://a.example:', 'https://a.example:000443', 'https://8.8.8.010', 'https://0x8.8.8.8', 'https://8.8.2056', 'https://a.0x', 'https://a.0xg', 'https://xn--mnchen-3ya.example', 'https://xn--a.example', 'https://%61.example', 'https://[2606:4700::1111]', 'https://[::1]', 'https://a.example/.', 'https://a b.example', 'https://m\u00fcnchen.example'],
  ],
  CHARTER_HOST_PAY_TO: [[`0x${'ab'.repeat(20)}`, `0x${'AB'.repeat(20)}`, `0x${'aB'.repeat(20)}`], ['0x', `0x${'a'.repeat(39)}`, `0x${'a'.repeat(41)}`, `0X${'ab'.repeat(20)}`, `0x${'ag'.repeat(20)}`, 'ab'.repeat(21)]],
  CHARTER_HOST_PORT: [['1', '7401', '65535', '007401'], ['0', '65536', '-1', '+1', '1.5', '1e3', 'x', '18446744073709551617']],
  CHARTER_DOOR_URL: [['https://charterhome.dev', 'https://door.example/', 'https://door.example/x//', 'https://door.example/a b'], ['http://door.example', 'https://', 'https:///x', 'door.example', 'https:// x']],
  CHARTER_CLAIM_KEY_FILE: [['/k', 'k'], []],
  CHARTER_CLAIM_ADDRESS: [[`0x${'cd'.repeat(20)}`], ['0x', `0x${'CD'.repeat(20)}`, `0x${'c'.repeat(39)}`, 'x']],
  X402_FACILITATOR_URL: [['https://facilitator.payai.network'], ['https://other.example']],
  CHARTER_DATA_DIR: [['/srv/data', '/srv/data/', '/srv/data//', 'data', 'a/b', '/', '//', '/srv/.data', '/srv/..data'], ODD_FOLDERS],
  CHARTER_ALLOW_IMAGES: [['charter-job-python', ' charter-job-python , charter-job-fetch,', 'a,a', 'charter-job-python,charter-home', 'charter-hermes', 'charter-rattle-home,x', 'charter-job-rattle'], [',', ' , ,']],
  CHARTER_PROXY: [['socks5://172.17.0.1:9150', 'socks5://127.0.0.1:9150', 'socks5h://localhost', 'http://a.example:8080/', 'https://a_b-c'], ['x', 'SOCKS5://172.17.0.1:9150', 'http://u:p@a.example', 'http://A.example', 'http://a.example:080', 'http://a.example:65536', 'http://a.example/x', 'http://127.1:80', 'http://0x7f.1', 'http://[::1]:1', 'ftp://a.example', 'http://']],
  CHARTER_JOB_DNS: [['172.17.0.1', '010.0.0.255'], ['172.17.0', '1.2.3.4.5', '1.2.3.256', '1.2.3.0001', '1..2.3', 'a.b.c.d']],
  CHARTER_RUNTIME: [['runsc', 'io.x_y-z', 'a', 'a'.repeat(64)], ['-runsc', '.x', 'a b', 'a/b', 'a'.repeat(65)]],
  CHARTER_MAX_LEASES: [['1', '2', '3', '10', '9007199254740991'], ['0', '9007199254740992', 'x', '-1']],
  CHARTER_MAX_HOMES: [['0', '1', '2', '3'], ['11', '-1', 'x', '1.0', '9007199254740992']],
  CHARTER_HOME_SLEEP_MAX: [['0', '1', '5'], ['-1', 'x']],
  CHARTER_HOME_GATEWAY: [['172.19.0.1', '10.0.0.1'], ['172.19.0', 'x', '256.1.1.1']],
  CHARTER_HOME_PUBLIC_HOST: [['8.8.8.8', '100.63.0.1', '100.128.0.1', '172.15.0.1', '172.32.0.1', '192.0.1.1', '198.17.0.1', '198.20.0.1', '223.255.255.255', '008.8.8.8'],
    ['0.1.1.1', '10.1.1.1', '127.0.0.1', '100.64.0.1', '100.127.0.1', '169.254.1.1', '172.16.0.1', '172.31.0.1', '192.168.1.1', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.19.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', 'a.example', '8.8.8', '8.8.8.8:22']],
  CHARTER_HOME_DISK_GIB: [['1', '2', '64', '02'], ['0', '65', 'x', '1.5', '-1']],
  CHARTER_HOME_ROOT: [['1', 'true', 'YES', '0', 'no', 'x'], []],
  CHARTER_HOME_ONION: [['0', 'off', 'x'], ['1', 'True', 'yes']],
  CHARTER_ANON_HS_DIR: [[], ['/hs.d']],
  CHARTER_ANON_PIDFILE: [[], ['/pid']],
  CHARTER_HOME_WEB_DOMAIN: [[], ['homes.example.net', '*.x', 'a']],
  CHARTER_HOME_WEB_LISTEN_PORT: [[], ['7402', '0', '65536']],
  CHARTER_HOME_DIR: [['/srv/homes', '/srv/homes/', 'homes', '/'], ODD_FOLDERS],
  CHARTER_HOME_NETWORK: [['net'], []],
  CHARTER_HOME_SOCKS_PORT: [['1', '9150', '65535'], ['0', '65536', 'x']],
  CHARTER_HOME_HTTP_PORT: [['1', '9180', '65535'], ['0', '65536', 'x']],
  CHARTER_HOST_X_HANDLE: [['drew', '@drew', '@@A_1', 'a'.repeat(15), '@', '@ '], ['a'.repeat(16), 'a-b', '@ a', 'a@b']],
  CHARTER_CPU: [['1', '2', '8'], ['0', 'x', '0.5']],
  CHARTER_MEMORY_MIB: [['1024', '4096', '8192'], ['0', 'x']],
  CHARTER_JOB_CPU: [['1', '2'], ['0', 'x']],
  CHARTER_JOB_MEMORY_MIB: [['1024', '4095', '4096'], ['0', 'x']],
  CHARTER_RATTLE: [['run', 'prove', 'prove, run', 'RUN,', 'run,run', ','], ['x', 'run,x', 'run prove']],
  CHARTER_CORE_PAID: [['on'], ['off', 'shadow', 'ON', 'x', '1']],
  CHARTER_OFFER_ID: [['a', 'a "b" \\ c', 'x'.repeat(300)], []],
  CHARTER_INTERVAL_SECONDS: [['3600', '30', '9007199254740991'], ['0', 'x', '9007199254740992']],
  CHARTER_TICK_PRICE: [['11000', '1', '0011', '9007199254740993', '18446744073709551615'], ['0', '000', '18446744073709551616', '-1', 'x', '1.0']],
  CHARTER_HIDDEN_HOST: [['1', 'TRUE', 'yes', '0', ''], []],
  CHARTER_EGRESS_DOOR_PORT: [['3781', '1'], ['0', '65536', 'x']],
  CHARTER_EGRESS_FACILITATOR_PORT: [['3782', '65535'], ['0', '65536', 'x']],
};

test('10,000 random env files: both refuse, or both give the same offer', { skip }, async () => {
  const below = seeded(20261230);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const names = Object.keys(VALUES);
  const good = (env: Env, name: string): void => { if (VALUES[name]![0].length > 0) env[name] = pick(VALUES[name]![0]); };
  const damage = (env: Env): void => {
    const name = pick(names);
    const was = env[name] ?? pick([...VALUES[name]![0], ...VALUES[name]![1]]);
    const at = below(was.length + 1);
    const damages = [
      () => { env[name] = pick([...VALUES[name]![1], ...VALUES[name]![0]]); },
      () => { env[name] = pick([...VALUES[name]![1], ...VALUES[name]![0]]); },
      () => { delete env[name]; },
      () => { env[name] = pick(['', ' ', '\t ']); },
      () => { env[name] = pick([' ', '\n', '\u00a0', '\u0085', '\ufeff']) + was + pick(['', ' ', '\v\f\r', '\u2003']); },
      () => { env[name] = was.slice(0, at) + pick([...'0a.,-:/@ \t%', '\u00e9', '\u212a', '\u0661']) + was.slice(at + below(2)); },
    ];
    pick(damages)();
  };
  const cases = Array.from({ length: 10_000 }, () => {
    const env: Env = { ...pick([FULL, FULL, HOMES]) };
    for (const name of names) if (below(4) === 0) good(env, name);
    // Settings that go together, or most of these would be refused for one of them.
    if ((env.CHARTER_ALLOW_IMAGES ?? '').includes('charter-job-rattle')) Object.assign(env, { CHARTER_RATTLE: 'prove', CHARTER_JOB_MEMORY_MIB: '4096' });
    else if (below(8) && /prove/.test(env.CHARTER_RATTLE ?? '')) delete env.CHARTER_RATTLE;
    if (/hermes|home/.test(env.CHARTER_ALLOW_IMAGES!) || Number(env.CHARTER_MAX_HOMES) > 0) {
      env.CHARTER_HOME_PUBLIC_HOST ??= '8.8.8.8';
      if (below(8)) Object.assign(env, { CHARTER_MAX_LEASES: '10', CHARTER_MAX_HOMES: pick(['1', '2', '10']) });
    }
    if (env.CHARTER_HOME_ROOT && below(4)) env.CHARTER_RUNTIME = 'runsc';
    if (env.CHARTER_JOB_DNS && below(8)) env.CHARTER_PROXY = 'socks5://172.17.0.1:9150';
    if (below(100) === 0) env.CHARTER_TICK_PRICE = '18446744073709551616';
    for (let i = below(3); i > 0; i--) damage(env);
    return { env, free: pick([null, 0, 1, 2]) };
  });
  const got = await ours(cases);
  const counts: Record<string, number> = {};
  cases.forEach(({ env, free }, i) => {
    const how = compare(env, free, got[i]!);
    counts[how] = (counts[how] ?? 0) + 1;
  });
  const withHomes = cases.filter(({ env }, i) => 'offer' in got[i]! && Number(env.CHARTER_MAX_HOMES) > 0).length;
  const said = JSON.stringify({ ...counts, withHomes });
  assert.ok(counts.same! > 3_000 && counts['both refuse']! > 1_000 && withHomes > 2_000, said);
  DIFFERENT.forEach(({ setting }, i) => assert.ok(counts[i]! >= 5, `${setting}: ${said}`));
});

test('each value alone: both take it, both refuse it, or the difference is listed', { skip }, async () => {
  const cases = [FULL, HOMES].flatMap((base) => Object.entries(VALUES).flatMap(([name, [good, bad]]) => [...good, ...bad].map((value) => ({ env: { ...base, [name]: value }, free: 1 }))));
  // Those that are read only beside another.
  cases.push(...VALUES.CHARTER_JOB_DNS!.flat().map((v) => ({ env: { ...FULL, CHARTER_PROXY: 'http://a', CHARTER_JOB_DNS: v }, free: 1 })));
  cases.push({ env: { ...HOMES, CHARTER_RUNTIME: 'runsc', CHARTER_HOME_ROOT: '1', CHARTER_HOME_SLEEP_MAX: '3', CHARTER_RATTLE: 'run' }, free: 1 });
  cases.push({ env: { ...FULL, CHARTER_ALLOW_IMAGES: 'charter-job-rattle', CHARTER_RATTLE: 'prove', CHARTER_JOB_MEMORY_MIB: '4096' }, free: 1 });
  const got = await ours(cases);
  cases.forEach(({ env, free }, i) => compare(env, free, got[i]!));
});

// ---- Names

/** The names of the settings in the env files of Charter's two servers on 2026-12-23. No value was read. */
const HEL1 = [
  'CHARTER_ALLOW_IMAGES', 'CHARTER_CLAIM_KEY_FILE', 'CHARTER_CORE_PAID', 'CHARTER_DATA_DIR', 'CHARTER_DOOR_URL', 'CHARTER_HOME_DISK_GIB',
  'CHARTER_HOME_PUBLIC_HOST', 'CHARTER_HOME_ROOT', 'CHARTER_HOME_SLEEP_MAX', 'CHARTER_HOME_WEB_DOMAIN', 'CHARTER_HOST_PAY_TO', 'CHARTER_HOST_PORT',
  'CHARTER_HOST_URL', 'CHARTER_INTERVAL_SECONDS', 'CHARTER_JOB_DNS', 'CHARTER_MAX_HOMES', 'CHARTER_MAX_LEASES', 'CHARTER_OFFER_ID', 'CHARTER_PROXY',
  'CHARTER_RATTLE', 'CHARTER_RUNTIME', 'CHARTER_TICK_PRICE',
];
const RATTLE = [
  'CHARTER_ALLOW_IMAGES', 'CHARTER_CLAIM_KEY_FILE', 'CHARTER_CORE_PAID', 'CHARTER_CPU', 'CHARTER_DATA_DIR', 'CHARTER_DOOR_URL', 'CHARTER_HOME_DISK_GIB',
  'CHARTER_HOME_PUBLIC_HOST', 'CHARTER_HOME_ROOT', 'CHARTER_HOST_PAY_TO', 'CHARTER_HOST_PORT', 'CHARTER_HOST_URL', 'CHARTER_INTERVAL_SECONDS',
  'CHARTER_JOB_CPU', 'CHARTER_JOB_MEMORY_MIB', 'CHARTER_MAX_HOMES', 'CHARTER_MAX_LEASES', 'CHARTER_MEMORY_MIB', 'CHARTER_OFFER_ID', 'CHARTER_RATTLE',
  'CHARTER_RUNTIME', 'CHARTER_TICK_PRICE',
];
/** A value of each that goes with the others. */
const SAMPLE: Env = {
  ...HOMES, CHARTER_CORE_PAID: 'on', CHARTER_CPU: '2', CHARTER_DOOR_URL: 'https://charterhome.dev', CHARTER_HOME_DISK_GIB: '4', CHARTER_HOME_ROOT: '1',
  CHARTER_HOME_SLEEP_MAX: '2', CHARTER_HOST_PORT: '7401', CHARTER_INTERVAL_SECONDS: '3600', CHARTER_JOB_CPU: '1', CHARTER_JOB_DNS: '172.17.0.1',
  CHARTER_JOB_MEMORY_MIB: '4096', CHARTER_MEMORY_MIB: '2048', CHARTER_PROXY: 'socks5://172.17.0.1:9150', CHARTER_RATTLE: 'run', CHARTER_RUNTIME: 'runsc',
  CHARTER_TICK_PRICE: '11000', CHARTER_HOME_WEB_DOMAIN: 'homes.example.net',
};

test("each setting name in both servers' env files is known", { skip }, async () => {
  const env = (names: string[]): Env => Object.fromEntries([...names, 'CHARTER_CLAIM_ADDRESS'].map((name) => {
    assert.ok(SAMPLE[name], name);
    return [name, SAMPLE[name]!];
  }));
  const [rattle, hel1, later] = await ours([RATTLE, HEL1, HEL1.filter((name) => name !== 'CHARTER_HOME_WEB_DOMAIN')].map((names) => ({ env: env(names), free: 1 })));
  assert.equal(compare(env(RATTLE), 1, rattle!), 'same');
  // hel1 has web names, so it can't switch before Task 10. Nothing else there is refused.
  assert.match((hel1 as { refusal: string }).refusal, /^CHARTER_HOME_WEB_DOMAIN is not supported/);
  assert.equal(compare(env(HEL1.filter((name) => name !== 'CHARTER_HOME_WEB_DOMAIN')), 1, later!), 'same');
});

// ---- The program itself

test('refused at start, by name', { skip }, async () => {
  const without = (env: Env, name: string): Env => Object.fromEntries(Object.entries(env).filter(([n]) => n !== name));
  const cases: Array<[string, Env]> = [
    ['CHARTER_HOME_ONION', { ...FULL, CHARTER_HOME_ONION: '1' }],
    ['CHARTER_HOME_ONION', { ...HOMES, CHARTER_HOME_ONION: '1' }],
    ['CHARTER_HOME_PUBLIC_HOST', without(HOMES, 'CHARTER_HOME_PUBLIC_HOST')],
    ['CHARTER_CORE_PAID', { ...FULL, CHARTER_CORE_PAID: 'off' }],
    ['CHARTER_CORE_PAID', { ...FULL, CHARTER_CORE_PAID: 'shadow' }],
    ['CHARTER_CLAIM_ADDRESS', without(FULL, 'CHARTER_CLAIM_ADDRESS')],
    ['CHARTER_CLAIM_KEY_FILE', without(FULL, 'CHARTER_CLAIM_KEY_FILE')],
    ['CHARTER_HOME_WEB_DOMAIN', { ...HOMES, CHARTER_HOME_WEB_DOMAIN: 'homes.example.net' }],
    ['CHARTER_HOME_WEB_DOMAIN', { ...FULL, CHARTER_HOME_WEB_DOMAIN: 'homes.example.net' }],
    ['CHARTER_ANON_HS_DIR', { ...HOMES, CHARTER_ANON_HS_DIR: '/x' }],
    ...['/srv//data', './data', '.', '..', '/srv/x/../data'].flatMap((dir): Array<[string, Env]> => [
      ['CHARTER_DATA_DIR', { ...HOMES, CHARTER_DATA_DIR: dir }],
      ['CHARTER_DATA_DIR', { ...FULL, CHARTER_DATA_DIR: dir }],
      ['CHARTER_HOME_DIR', { ...HOMES, CHARTER_HOME_DIR: dir }],
    ]),
    // A name with a slip in it, one of another program, an empty one, and one in lower case.
    ['CHARTER_MAX_HOME', { ...FULL, CHARTER_MAX_HOME: '1' }],
    ['CHARTER_DOOR_PORT', { ...FULL, CHARTER_DOOR_PORT: '1' }],
    ['CHARTER_WHAT', { ...FULL, CHARTER_WHAT: '' }],
    ['CHARTER_max_homes', { ...FULL, CHARTER_max_homes: '1' }],
  ];
  for (const [name, env] of cases) {
    const { child, ended } = startProgram(['run'], env);
    // It should end by itself. One that started is stopped, and fails below.
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    const { status, error } = await ended;
    clearTimeout(timer);
    assert.equal(status, 1, `${name}: ${error}`);
    assert.ok(error.startsWith(`charter-host: ${name} `) && error.endsWith('\n'), `${name}: ${error}`);
  }
});

test('a door for tests is refused on an address that a door could reach', { skip }, async () => {
  const door = `0x${'11'.repeat(20)}`;
  for (const [args, env, status, said] of [
    [['run', '--test-door', door], { ...FULL, CHARTER_HOST_URL: 'https://host.charterhome.dev' }, 1, /--test-\.\. .*\.example/],
    [['run', '--test-door', door], { ...FULL, CHARTER_HOST_URL: 'https://8.8.8.8' }, 1, /--test-\.\. .*\.example/],
    [['run', '--test-door', 'x'], FULL, 2, /^usage: /],
    [['run', '--test-door'], FULL, 2, /^usage: /],
    [['run', door], FULL, 2, /^usage: /],
    [[], FULL, 2, /^usage: /],
    [['ask', 'x', '1'], FULL, 2, /^usage: /],
    [['ask', 'x', '1', '1', 'a'], FULL, 2, /^usage: /],
    [['ask', 'x', '1', '1', '1', '1'], FULL, 2, /^usage: /],
    // The times of a lock are for `ask` only.
    [['run', '1', '1', '1'], FULL, 2, /^usage: /],
  ] as Array<[string[], Env, number, RegExp]>) {
    const { child, ended } = startProgram(args, env);
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    const got = await ended;
    clearTimeout(timer);
    assert.equal(got.status, status, `${args}: ${got.error}`);
    assert.match(got.error, said, `${args}`);
  }
});

test('the claim key file is never opened', { skip, timeout: 20_000 }, async (t) => {
  // Nobody writes to this pipe, so a host that opened it to read would wait there, and never listen.
  const dir = mkdtempSync(join(tmpdir(), 'charter-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pipe = join(dir, 'key');
  execFileSync('mkfifo', [pipe]);
  const { ours } = await startHosts(t, { CHARTER_CLAIM_KEY_FILE: pipe });
  const res = await fetch(`http://127.0.0.1:${ours.port}/v1/health`);
  assert.deepEqual([res.status, await res.json()], [200, { ok: true }]);
  // Linux gives this for a pipe that nobody has open to read, or waits to: so none of its threads does either.
  assert.throws(() => openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK), { code: 'ENXIO' });
});

test('ask refuses what is no question, by name', { skip }, async () => {
  const texts = ['', '{}', '[]', '[[],null]', '[[["a"]],null,1]', '[[["a",1]],null,1]', '[[],-1,1]', '[[],"1",1]', '[[],null,1.5]', '[[],null,1,1]'];
  const got = await askHost([...texts.flatMap((x) => ['o', 's'].map((op) => ({ op, bytes: Buffer.from(x) }))), { op: 'z', bytes: Buffer.alloc(0) }]);
  assert.deepEqual(got.map((a) => (a.ok ? '' : '!') + a.bytes.toString()), [...texts.flatMap(() => ['!shape', '!shape']), '!op']);
});

test('a home folder is the one of the TypeScript host', { skip }, async () => {
  const dirs = VALUES.CHARTER_DATA_DIR![0];
  const got = await ours(dirs.map((dir) => ({ env: { ...HOMES, CHARTER_DATA_DIR: dir }, free: null })));
  assert.deepEqual(got.map((it) => (it as { settings: { home: { dir: string } } }).settings.home.dir), dirs.map((dir) => join(dir, 'homes')));
});
