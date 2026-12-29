import type { HomeRecord } from '../host/homes.js';
import { homeIdOf, homeJob, normalizeSshKeys } from '../jobs.js';
import type { CloseReason, JobSpec, Lease, LeaseState, SleepState } from '../types.js';

/** Random leases and homes, of the kinds that src/types.ts and src/host/homes.ts describe. None is from a real host. */

export type Random = (n: number) => number;
export const pick = <T>(random: Random, from: readonly T[]): T => from[random(from.length)]!;

export const NOW = 1_766_000_000_000;
export const HOUR = 3_600_000;
export const MINUTE = 60_000;

/** A few key sets, so that random leases often share a home. */
export const KEYS = [0, 1, 2, 3].map((i) => normalizeSshKeys([`ssh-ed25519 ${Buffer.from([0, 0, 0, 11, ...Buffer.from('ssh-ed25519'), 0, 0, 0, 32, ...Array<number>(32).fill(i + 1)]).toString('base64')}`])!);
export const HOME_IDS = KEYS.map(homeIdOf);

export const STATES: LeaseState[] = ['booting', 'awaiting_first_tick', 'running', 'done', 'closed'];
export const REASONS: CloseReason[] = ['boot_failed', 'missed_tick', 'max_intervals', 'host_restart', 'busy', 'home_in_use'];
const PHASES: SleepState['phase'][] = ['stopping', 'asleep', 'waking', 'awake'];

const hex = (random: Random, digits: number): string => Array.from({ length: digits }, () => '0123456789abcdef'[random(16)]).join('');

/** Now and then a member that no host knows, which has to stay. */
const strange = (random: Random): object => (random(6) ? {} : { later: { at: [1, 'é"\n', null, 1.5], b: {} } });

/** A time up to a few hours from `NOW`, to the millisecond or on a whole minute. */
export const time = (random: Random): number => NOW + (random(4) ? random(12 * HOUR) - 6 * HOUR : (random(13) - 6) * MINUTE);

export function randomJob(random: Random, isHome = random(4) > 0): JobSpec {
  const web = pick(random, [{}, {}, {}, { WEB: '0' }, { WEB: 'static' }, { WEB: '1' }]) as Record<string, string>;
  if (!isHome) return pick(random, [{ image: 'charter-job-python', args: { SCRIPT: 'print("é")' } }, { image: 'charter-job-fetch', args: { URLS: 'https://a.example/' } }, { image: 'charter-job-rattle', args: {} }, { image: 'charter-homes', args: web }]);
  const job = homeJob(pick(random, KEYS), pick(random, ['charter-home', 'charter-hermes', 'charter-rattle-home']));
  return { ...job, args: { ...job.args, ...web }, ...strange(random) } as JobSpec;
}

export function randomSleep(random: Random): SleepState {
  const phase = pick(random, PHASES);
  const everyMinutes = 60 + random(random(2) ? 60 : 44_581);
  return {
    phase,
    hoursPerPaidHour: random(5) ? 12 : 1 + random(24),
    ...(random(5) ? { wakeAt: time(random) } : {}),
    ...(random(2) ? { everyMinutes, awakeMinutes: 5 + random(everyMinutes - 5) } : {}),
    ...(phase === 'awake' && random(8) ? { sleepAt: time(random) } : {}),
    ...(random(3) ? {} : { retryAt: time(random) }),
    ...(random(4) ? {} : { failures: random(12), wakeError: 'boot_failed' }),
    ...strange(random),
  };
}

export function randomLease(random: Random): Lease {
  const job = randomJob(random);
  const isHome = 'SSH_KEYS' in job.args;
  // Most are running: the rules have the most to say of those.
  const state = random(2) ? 'running' : pick(random, STATES);
  const address = { host: '8.8.8.8', port: 22_000 + random(100), user: 'tenant', ...strange(random) };
  const access = pick(random, [undefined, null, { ssh: address }, {
    ssh: address,
    ...(random(2) ? { onion: { host: `${'a'.repeat(56)}.onion`, port: 22, user: 'tenant' } } : {}),
    http: { url: 'https://h0.homes.example', port: 8080, ...(random(2) ? { static: true as const } : {}), ...strange(random) },
    ...strange(random),
  }]);
  const createdAt = time(random);
  return {
    id: hex(random, 32),
    offerId: 'offer-1',
    job,
    state,
    createdAt,
    ...(state !== 'booting' ? { bootedAt: createdAt + random(9000) } : {}),
    ...(random(4) ? { startedAt: createdAt + 9000 + random(9000) } : {}),
    paidIntervals: random(5) ? 1 + random(40) : 0,
    ...(random(12) ? { paidThrough: time(random) } : {}),
    ...(random(6) ? { tickPrice: pick(random, ['11000', '7000', '0', '000011', '999999999999999', '1000000000000000', '', 'x', '-1', ' 7', '7\n', '٣']) } : {}),
    ...(state === 'closed' ? { closedReason: pick(random, REASONS) } : {}),
    ...(state === 'done' ? { outputParts: random(9) } : {}),
    ...(isHome ? { homeId: homeIdOf(job.args.SSH_KEYS!.split('\n')) } : {}),
    ...(isHome && random(5) ? { restarts: random(4) } : {}),
    ...(isHome && access !== undefined ? { access } : {}),
    ...(isHome && random(2) ? { sleep: randomSleep(random) } : {}),
    ...(random(20) ? {} : { landing: { chain: 'base', tx: '0x1', shared: false } }),
    ...strange(random),
  };
}

export function randomHome(random: Random, homeId: string = hex(random, 16)): HomeRecord {
  return {
    homeId,
    port: 22_000 + random(random(2) ? 4 : 100),
    createdAt: time(random),
    paidOnce: random(4) > 0,
    ...(random(4) ? { lastClosedAt: time(random) } : {}),
    ...(random(2) ? { shortHold: true as const } : {}),
    ...(random(4) ? { paidMs: pick(random, [0, HOUR, 24 * HOUR - 1, 24 * HOUR, 24 * HOUR + 1, 900 * HOUR]) } : {}),
    ...(random(2) ? { layout: 2 as const, ...(random(2) ? { sys: ['charter-home', 'charter-hermes'] } : {}) } : {}),
    ...strange(random),
  };
}
