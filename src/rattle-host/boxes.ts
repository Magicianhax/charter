import { join } from 'node:path';
import type { Exec } from '../exec.js';
import { loadConfig } from '../host/config.js';
import { HomeStore, type HomeRecord } from '../host/homes.js';
import { dockerRunner, type Runner } from '../host/runner.js';
import type { JobSpec } from '../types.js';
import type { Question } from '../rattle-base/check.js';
import { ENV } from './programs.js';

/** The settings of a host with every kind of box. `CHARTER_DATA_DIR` is still to be given. */
export const BOX_ENV: Readonly<Record<string, string>> = {
  ...ENV,
  CHARTER_DOOR_URL: 'https://door.example',
  CHARTER_ALLOW_IMAGES: 'charter-job-fetch,charter-job-python,charter-job-rattle,charter-home,charter-rattle-home',
  CHARTER_RATTLE: 'prove',
  CHARTER_PROXY: 'socks5://127.0.0.1:9150',
  CHARTER_JOB_DNS: '172.17.0.1',
  CHARTER_RUNTIME: 'runsc',
  CHARTER_CPU: '2',
  CHARTER_MEMORY_MIB: '2048',
  CHARTER_JOB_CPU: '1',
  CHARTER_JOB_MEMORY_MIB: '4096',
  CHARTER_MAX_LEASES: '3',
  CHARTER_MAX_HOMES: '2',
  CHARTER_HOME_PUBLIC_HOST: '8.8.8.8',
  CHARTER_HOME_GATEWAY: '172.19.0.1',
};
export type Env = Record<string, string>;

/** The runner that src/host/main.ts makes for these settings. It keeps a new list of homes, with this one in it. */
export function theirRunner(env: Env, exec: Exec, home?: HomeRecord, hasWeb = false): Runner {
  const cfg = loadConfig(env);
  const homes = new HomeStore();
  if (home) homes.put(home);
  const h = cfg.home;
  const none: Exec = async () => { throw new Error('no test of these makes a disk'); };
  return dockerRunner({
    exec, outRoot: join(cfg.dataDir, 'out'), allow: cfg.allowImages, proxy: cfg.proxy, jobDns: cfg.jobDns, runtime: cfg.runtime, cpu: cfg.offer.cpu, memoryMiB: cfg.offer.memoryMiB, jobSize: cfg.offer.job,
    home: h && {
      homesDir: h.dir, network: h.network, gateway: h.gateway, socksPort: h.socksPort, httpPort: h.httpPort, diskGib: h.diskGib, root: h.root, homes, publicHost: h.publicHost,
      ...(hasWeb ? { webDomain: 'homes.example.net' } : {}), tools: { truncate: none, mkfs: none, losetup: none }, doorUrl: cfg.doorUrl,
    },
  });
}

export const leaseOf = (id: string, job: JobSpec): object => ({ id, offerId: 'a', job, state: 'booting', createdAt: 1, paidIntervals: 0 });

/** What `boxes::spec` gives for the same. */
export const specQuestion = (env: Env, id: string, job: JobSpec, home?: HomeRecord, hasWeb = false): Question =>
  ({ op: 'P', bytes: Buffer.from(JSON.stringify([Object.entries(env), hasWeb, leaseOf(id, job), home ?? null])) });

type Members = Record<string, unknown>;

/** What a line for `docker create` or `docker run` asks for, as the body of the call. Only the flags of src/host/runner.ts are known. */
export function bodyOf(argv: string[]): Members {
  const [host, top]: [Members, Members] = [{ NetworkMode: 'default', RestartPolicy: { Name: 'no' } }, {}];
  const add = (to: Members, name: string, value: unknown): void => { ((to[name] ??= []) as unknown[]).push(value); };
  const bytes = (text: string): number => Number.parseInt(text, 10) * (text.endsWith('g') ? 2 ** 30 : 2 ** 20);
  const FLAGS: Record<string, (v: string) => void> = {
    '--name': () => {},
    '--cpus': (v) => { host.NanoCpus = Number(v) * 1e9; },
    '--memory': (v) => { host.Memory = bytes(v); },
    '--memory-swap': (v) => { host.MemorySwap = bytes(v); },
    '--pids-limit': (v) => { host.PidsLimit = Number(v); },
    '--cap-drop': (v) => add(host, 'CapDrop', v),
    '--cap-add': (v) => { add(host, 'CapAdd', `CAP_${v}`); (host.CapAdd as string[]).sort(); },
    '--security-opt': (v) => add(host, 'SecurityOpt', v),
    '-v': (v) => add(host, 'Binds', v),
    '--tmpfs': (v) => { host.Tmpfs = { ...(host.Tmpfs as object), [v.split(':')[0]!]: v.split(':')[1] ?? '' }; },
    '--ulimit': (v) => add(host, 'Ulimits', { Name: v.split('=')[0], Hard: Number(v.split('=')[1]), Soft: Number(v.split('=')[1]) }),
    '--restart': (v) => { host.RestartPolicy = { Name: v }; },
    '--runtime': (v) => { host.Runtime = v; },
    '--network': (v) => { host.NetworkMode = v; },
    '--dns': (v) => add(host, 'Dns', v),
    '--add-host': (v) => add(host, 'ExtraHosts', v),
    '-e': (v) => add(top, 'Env', v),
    '--user': (v) => { top.User = v; },
    '--entrypoint': (v) => { top.Entrypoint = [v]; },
    '-p': (v) => {
      const [HostIp, HostPort, port] = v.split(':');
      host.PortBindings = { ...(host.PortBindings as object), [`${port}/tcp`]: [{ HostIp, HostPort }] };
      top.ExposedPorts = { ...(top.ExposedPorts as object), [`${port}/tcp`]: {} };
    },
    '--mount': (v) => {
      const m = Object.fromEntries(v.split(',').map((part) => part.split('='))) as Record<string, string>;
      add(host, 'Mounts', { Type: m.type, Source: m.src, Target: m.dst, ...(m['volume-subpath'] ? { VolumeOptions: { Subpath: m['volume-subpath'] } } : {}) });
    },
  };
  let i = 1;
  for (; argv[i]!.startsWith('-'); i++) {
    const flag = argv[i]!;
    if (flag === '--rm') continue;
    if (flag === '--read-only') { host.ReadonlyRootfs = true; continue; }
    const read = FLAGS[flag];
    if (!read) throw new Error(`a flag that bodyOf does not know: ${flag}`);
    read(argv[++i]!);
  }
  top.Image = argv[i];
  if (argv.length > i + 1) top.Cmd = argv.slice(i + 1);
  return { ...top, HostConfig: host };
}
