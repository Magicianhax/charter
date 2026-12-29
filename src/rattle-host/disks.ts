import { closeSync, linkSync, mkdirSync, openSync, readSync, rmSync, statSync, truncateSync, writeSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Exec } from '../exec.js';
import { HomeStore } from '../host/homes.js';
import { dockerRunner, type Runner } from '../host/runner.js';
import { loadConfig } from '../host/config.js';
import { BOX_ENV, type Env } from './boxes.js';
import { VERSION, callDocker, fakeDocker, noContainer, type Asked, type Reply, type Said } from './fake-docker.js';

export const GIB = 2 ** 30;
export const NOW = 1_700_000_000_000;
/** The settings of a host that takes homes, with its homes in this folder. */
export const homeEnv = (dir: string, more: Env = {}): Env => ({ ...BOX_ENV, CHARTER_DATA_DIR: dir, CHARTER_HOME_DISK_GIB: '1', CHARTER_HOME_DIR: join(dir, 'homes'), ...more });
export const idOf = (n: number): string => n.toString(16).padStart(16, '0');
export const diskOf = (env: Env, id: string): string => join(env.CHARTER_HOME_DIR!, id, 'disk.img');

/**
 * What the host in Rattle says to each step (rattle/host/src/ask_disks.rt). Each lane is a thread of one host, and does its steps in turn.
 * `mib` is what counts as one GiB of a new disk: tests with real disks make small ones.
 */
export async function homes(socket: string, env: Env, lanes: unknown[][][], mib = 1024, limitMs = 60_000): Promise<Said[][]> {
  const [said] = await callDocker(socket, [['homes', Object.entries(env), mib, lanes]], limitMs);
  if (!said || !('ok' in said)) throw new Error(JSON.stringify(said));
  return said.ok as Said[][];
}
/** One step, alone. */
export const step = async (socket: string, env: Env, ...it: unknown[]): Promise<Said> => (await homes(socket, env, [[it]]))[0]![0]!;

export interface Loop { name: string; dev: string; ino: number; ro: boolean; offset: number; clears: boolean; held: boolean }
export interface Volume { device: string; held: boolean }
export type Body = { Image: string; User: string; Cmd: string[]; Entrypoint?: string[]; HostConfig: Record<string, unknown> & { Mounts: { Type: string; Source: string; Target: string }[] } };

const MAGIC = 1080;
/** `major:minor` and the inode, as `losetup` names a file. */
export function identity(path: string): { dev: string; ino: number } {
  const s = statSync(path);
  const major = ((s.dev >>> 8) & 0xfff);
  return { dev: `${major}:${(s.dev & 0xff) | ((s.dev >>> 12) & 0xfff00)}`, ino: s.ino };
}
export function isFormatted(path: string): boolean {
  const [fd, two] = [openSync(path, 'r'), Buffer.alloc(2)];
  readSync(fd, two, 0, 2, MAGIC);
  closeSync(fd);
  return two.readUInt16LE(0) === 0xef53;
}

/** Writes what Linux does when it mounts a file system: the time, and how often. */
export function use(path: string): void {
  const [fd, bytes] = [openSync(path, 'r+'), Buffer.alloc(10)];
  bytes.writeUInt32LE(1_700_000_000, 0);
  bytes.writeUInt16LE(1, 8);
  writeSync(fd, bytes, 0, 4, 1024 + 44);
  writeSync(fd, bytes, 8, 2, 1024 + 52);
  closeSync(fd);
}

/** A machine with loop devices, volumes and Docker, as far as the disks of homes need one. The files are real, and the devices are a list. */
export class Machine {
  loops: Loop[] = [];
  volumes = new Map<string, Volume>();
  containers = new Map<string, { body: Body; code: number; out: string; err: string }>();
  /** Every tool that ran, by its container's body. */
  ran: Body[] = [];
  /** The inode of each file that was formatted, and the options. */
  formats: { ino: number; size: number; args: string[] }[] = [];
  /** Files that had a file system and were formatted again. None ever may be. */
  twice: string[] = [];
  /** An answer in place of the machine's own, before it does anything. */
  before: (asked: Asked, n: number) => Reply | undefined | Promise<Reply | undefined> = () => undefined;
  /** The tools that run now, and whether two ever did. */
  private busy = 0;
  overlapped = false;
  socket = '';
  asked: Asked[] = [];

  static async start(t: TestContext): Promise<Machine> {
    const m = new Machine();
    const { socket, asked } = await fakeDocker(t, async (it) => (await m.before(it, m.asked.length)) ?? m.reply(it));
    [m.socket, m.asked] = [socket, asked];
    return m;
  }

  format(path: string, args: string[]): void {
    if (isFormatted(path)) this.twice.push(path);
    const s = statSync(path);
    this.formats.push({ ino: s.ino, size: s.size, args });
    const fd = openSync(path, 'r+');
    writeSync(fd, Buffer.from([0x53, 0xef]), 0, 2, MAGIC);
    closeSync(fd);
  }
  of(path: string): Loop[] {
    const it = identity(path);
    return this.loops.filter((l) => l.dev === it.dev && l.ino === it.ino);
  }
  attach(path: string, ro = false): string {
    let n = 0;
    while (this.loops.some((l) => l.name === `/dev/loop${n}`)) n++;
    this.loops.push({ name: `/dev/loop${n}`, ...identity(path), ro, offset: 0, clears: false, held: false });
    return `/dev/loop${n}`;
  }
  detach(name: string): number {
    const it = this.loops.find((l) => l.name === name);
    if (!it) return 1;
    // One that is in use goes when its last user does.
    if (it.held) it.clears = true;
    else this.loops = this.loops.filter((l) => l !== it);
    return 0;
  }
  /** Nothing is attached after it, and the volumes stay as they were. */
  reboot(): void { this.loops = []; this.containers.clear(); }

  protected run(body: Body): { code: number; out: string; err: string } {
    this.ran.push(body);
    const [tool, ...args] = body.Cmd as [string, ...string[]];
    const real = (path: string): string => {
      const m = body.HostConfig.Mounts.find((it) => path.startsWith(`${it.Target}/`));
      if (!m) throw new Error(`no mount has ${path}`);
      return join(m.Source, path.slice(m.Target.length));
    };
    if (tool === 'mkfs.ext4') {
      const path = real(args.at(-1)!);
      if (!existsSync(path)) return { code: 1, out: '', err: 'The file does not exist and no size was specified.' };
      this.format(path, args.slice(0, -1));
      return { code: 0, out: '', err: '' };
    }
    if (tool === 'losetup' && args[0] === '-d') return { code: this.detach(args[1]!), out: '', err: '' };
    if (tool === 'losetup' && args[0] === '--find') {
      const path = real(args.at(-1)!);
      const [has] = this.of(path);
      if (has?.ro) return { code: 1, out: '', err: 'overlapping read-only loop device exists' };
      return { code: 0, out: `${has?.name ?? this.attach(path)}\n`, err: '' };
    }
    if (tool === 'losetup' && args[0] === '--noheadings') {
      const bit = (b: boolean): string => (b ? '1' : '0');
      return { code: 0, out: this.loops.map((l) => `${l.name} ${l.dev} ${l.ino} ${bit(l.ro)} ${l.offset} 0 ${bit(l.clears)}\n`).join(''), err: '' };
    }
    throw new Error(`no such tool: ${body.Cmd.join(' ')}`);
  }

  async reply({ method, path, body }: Asked): Promise<Reply> {
    const [, kind, rest = ''] = /^\/v1\.45\/([a-z]+)\/(.*)$/.exec(path) ?? [];
    if (path === '/version') return VERSION;
    if (kind === 'images') return { status: 200, json: { Id: 'x' } };
    if (kind === 'volumes') return this.volume(method, rest, body as { Name: string; DriverOpts: { device: string } });
    if (rest.startsWith('create?name=')) {
      const name = rest.slice(12);
      if (this.containers.has(name)) return { status: 409, json: { message: 'Conflict' } };
      this.containers.set(name, { body: body as Body, code: 0, out: '', err: '' });
      return { status: 201, json: { Id: 'x' } };
    }
    const [, name = '', action] = /^([^/?]+)(?:[/?](.*))?$/.exec(rest) ?? [];
    const it = this.containers.get(name);
    if (!it) return noContainer(name);
    if (method === 'DELETE') { this.containers.delete(name); return { status: 204 }; }
    if (action === 'start') {
      this.busy++;
      if (this.busy > 1) this.overlapped = true;
      // Long enough for another thread to come in between.
      await new Promise((r) => setTimeout(r, 3));
      Object.assign(it, this.run(it.body));
      this.busy--;
      return { status: 204 };
    }
    if (action === 'wait') return { status: 200, json: { StatusCode: it.code } };
    const piece = (which: number, text: string): Buffer => { const head = Buffer.alloc(8); head[0] = which; head.writeUInt32BE(Buffer.byteLength(text), 4); return text === '' ? Buffer.alloc(0) : Buffer.concat([head, Buffer.from(text)]); };
    return { status: 200, bytes: Buffer.concat([piece(1, it.out), piece(2, it.err)]) };
  }

  private volume(method: string, rest: string, body: { Name: string; DriverOpts: { device: string } }): Reply {
    if (method === 'POST') {
      if (!this.volumes.has(body.Name)) this.volumes.set(body.Name, { device: body.DriverOpts.device, held: false });
      return { status: 201, json: {} };
    }
    const name = rest.split('?')[0]!;
    const it = this.volumes.get(name);
    if (!it) return { status: 404, json: { message: `get ${name}: no such volume` } };
    if (method === 'GET') return { status: 200, json: { Name: name, Options: { type: 'ext4', device: it.device } } };
    if (it.held) return { status: 409, json: { message: 'volume is in use' } };
    this.volumes.delete(name);
    return { status: 204 };
  }

  /** The commands of the host in TypeScript, on this machine. */
  protected get docker(): Exec {
    return async (args) => {
      const [name, done] = [args.at(-1)!, { code: 0, stdout: '', stderr: '' }];
      const it = this.volumes.get(name);
      if (args[1] === 'inspect') return it ? { ...done, stdout: `${it.device}\n` } : { ...done, code: 1 };
      if (args[1] === 'rm') { if (it?.held) return { ...done, code: 1, stderr: 'volume is in use' }; this.volumes.delete(name); return done; }
      if (args[1] === 'create') { if (!it) this.volumes.set(name, { device: args.find((a) => a.startsWith('device='))!.slice(7), held: false }); return done; }
      throw new Error(`docker ${args.join(' ')}`);
    };
  }
  protected get tools(): { truncate: Exec; mkfs: Exec; losetup: Exec } {
    const said = (code: number, stdout = ''): { code: number; stdout: string; stderr: string } => ({ code, stdout, stderr: '' });
    return {
      truncate: async ([, size, file]) => { closeSync(openSync(file!, 'a')); truncateSync(file!, Number.parseInt(size!, 10) * GIB); return said(0); },
      mkfs: async (args) => { this.format(args.at(-1)!, args.slice(0, -1)); return said(0); },
      losetup: async (args) => {
        if (args[0] === '-d') return said(this.detach(args[1]!));
        if (args[0] === '-j') return said(0, existsSync(args[1]!) ? this.of(args[1]!).map((l) => `${l.name}: [2049]:${l.ino} (/disk.img)\n`).join('') : '');
        return said(0, `${this.attach(args.at(-1)!)}\n`);
      },
    };
  }
  theirs(env: Env): { runner: Runner; store: HomeStore } { return theirHomes(env, this.docker, this.tools); }
}

/** The runner of src/host/main.ts for these settings, but for the commands and the clock. */
export function theirHomes(env: Env, exec: Exec, tools: { truncate: Exec; mkfs: Exec; losetup: Exec }): { runner: Runner; store: HomeStore } {
  const cfg = loadConfig(env);
  const h = cfg.home!;
  const store = new HomeStore(join(cfg.dataDir, 'homes.json'));
  const home = { homesDir: h.dir, network: h.network, gateway: h.gateway, socksPort: h.socksPort, httpPort: h.httpPort, diskGib: h.diskGib, root: h.root, homes: store, publicHost: h.publicHost, tools, doorUrl: cfg.doorUrl, now: () => NOW };
  return { store, runner: dockerRunner({ exec, outRoot: join(cfg.dataDir, 'out'), allow: cfg.allowImages, runtime: cfg.runtime, home }) };
}

/** Puts a formatted disk where a home's is, as another host would, and gives its inode. */
export function plant(m: Machine, env: Env, id: string): number {
  const path = diskOf(env, id);
  mkdirSync(join(path, '..'), { recursive: true });
  const other = `${path}.other`;
  closeSync(openSync(other, 'w'));
  truncateSync(other, GIB);
  m.format(other, []);
  linkSync(other, path);
  rmSync(other);
  return statSync(path).ino;
}
