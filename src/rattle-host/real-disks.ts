import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, truncateSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { execFileExec, type Exec } from '../exec.js';
import type { HomeStore } from '../host/homes.js';
import type { Runner } from '../host/runner.js';
import { homeEnv, identity, isFormatted, theirHomes } from './disks.js';
import type { Env } from './boxes.js';
import { fakeDocker, nothingLeft, type Asked, type Reply } from './fake-docker.js';

export const [DOCKER, IMAGE, OURS] = ['/var/run/docker.sock', 'charter-stage3-t9-disk', 'charter-stage3-t9-'];
/** One GiB of a setting is this much of a real disk here. */
export const MIB = 64;
const LIST = ['losetup', '-n', '--raw', '-O', 'NAME,BACK-MAJ:MIN,BACK-INO,RO,OFFSET,AUTOCLEAR'];
/** All that a home needs of losetup, but for letting go of one device. */
const OURS_ONLY = ['losetup --noheadings --raw --output NAME,BACK-MAJ:MIN,BACK-INO,RO,OFFSET,SIZELIMIT,AUTOCLEAR', 'losetup --find --show --nooverlap /disk/disk.img'];
const PRIVILEGED = ['--privileged', '--user', '0', '-v', '/dev:/dev'];

interface Tools { truncate: Exec; mkfs: Exec; losetup: Exec }
export interface Device { name: string; dev: string; ino: number; ro: boolean; clears: boolean }

/**
 * Real loop devices, volumes and Docker for a test, on a machine that may have disks of others. The folder is a new one under
 * `/root/charter-stage3/`, every disk is 64 MiB, and every container and volume has a name of this run.
 *
 * The host in Rattle speaks to a socket of this test, which gives its containers and volumes names of this run, refuses what is not for this
 * folder, and passes the rest to Docker. **A device is only ever formatted, mounted or detached here if the file behind it has the
 * device and inode number of a file that is in the folder at that moment.** No path and no loop number says so: a tool in a container shows
 * the path that it has there, and a number goes to another disk once it is free. real-disks.test.ts tests all this on a stand-in.
 */
export class RealMachine {
  /** Tests of this guard give a stand-in for the `docker` command and for Docker's socket. */
  constructor(readonly dir: string, readonly run: string, readonly env: Env, protected readonly cli: Exec = execFileExec('docker'), protected readonly docker = DOCKER) {}
  /** The last of those that let a device go, or look at one to do so. They go one after another: between the look and the end nobody else frees a device of this test, so its number can't be another disk's by then. */
  private turn: Promise<unknown> = Promise.resolve();
  protected alone<T>(f: () => Promise<T>): Promise<T> {
    const mine = this.turn.then(f);
    this.turn = mine.catch(() => undefined);
    return mine;
  }
  /** What the containers of the host are to run, by name. */
  private commands = new Map<string, string[]>();
  private count = 0;
  socket = '';
  /** What was refused since it was not of this run. None ever may be. */
  refused: string[] = [];
  asked: Asked[] = [];
  before: (asked: Asked, n: number) => Reply | undefined | Promise<Reply | undefined> = () => undefined;

  static async start(t: TestContext, more: Env = {}): Promise<RealMachine> {
    return this.begin(t, more, (dir, run, env) => new RealMachine(dir, run, env));
  }
  protected static async begin<T extends RealMachine>(t: TestContext, more: Env, make: (dir: string, run: string, env: Env) => T): Promise<T> {
    const base = process.env.TMPDIR ?? '';
    if (!/^\/root\/charter-stage3\/[a-z0-9/-]+$/.test(base)) throw new Error('TMPDIR has to be a folder under /root/charter-stage3');
    const dir = mkdtempSync(join(base, 'disks-'));
    const m = make(dir, randomBytes(4).toString('hex'), homeEnv(dir, more));
    const others = (await m.devices()).filter((d) => !m.isMine(d)).map((d) => JSON.stringify(d));
    t.after(() => m.end(others));
    const { socket, asked } = await fakeDocker(t, async (it) => (await m.before(it, m.asked.length)) ?? m.pass(it));
    [m.socket, m.asked] = [socket, asked];
    return m;
  }

  /** Files of this test, by `major:minor inode`. They are there now, so nobody else's file has these numbers. */
  private files(dir = this.dir): Map<string, string> {
    const out = new Map<string, string>();
    // A host may be at work in it.
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const s = lstatSync(path, { throwIfNoEntry: false });
      if (s?.isDirectory()) for (const [key, it] of this.files(path)) out.set(key, it);
      else if (s?.isFile()) { const it = identity(path); out.set(`${it.dev} ${it.ino}`, path); }
    }
    return out;
  }
  protected isInside(path: string): boolean { return path.startsWith(`${this.dir}/`) && !path.split('/').includes('..'); }
  isMine(d: Device): boolean { return this.files().has(`${d.dev} ${d.ino}`); }

  /** A program in the image of the disk tools, that goes when it ends. */
  async tool(flags: string[], cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    if (cmd[0] === 'losetup' && !this.isAllowed(cmd.slice(1))) { this.refused.push(cmd.join(' ')); throw new Error(`the test refuses ${cmd.join(' ')}`); }
    return this.cli(['run', '--rm', '--name', `${OURS}tool-${this.count++}-${this.run}`, '--network', 'none', '--read-only', ...flags, IMAGE, ...cmd], {});
  }
  /** All that these tests themselves ask of losetup. `-d` is for `detach` alone, which looks at the device first. */
  private isAllowed(args: string[]): boolean {
    const line = args.join(' ');
    if (line === LIST.slice(1).join(' ')) return true;
    if (args[0] === '-d') return args.length === 2 && args[1] === this.detaching;
    const path = args.at(-1)!;
    return /^(-j|--find --show( --read-only| --offset 1048576)?)$/.test(args.slice(0, -1).join(' ')) && this.isInside(path);
  }
  private detaching: string | undefined;
  async must(flags: string[], cmd: string[]): Promise<string> {
    const { code, stdout, stderr } = await this.tool(flags, cmd);
    if (code !== 0) throw new Error(`${cmd.join(' ')} ended with ${code}: ${stderr}`);
    return stdout;
  }
  /** Every loop device of the machine, by whomever. */
  async devices(): Promise<Device[]> {
    const text = await this.must(PRIVILEGED, LIST);
    return text.split('\n').filter((line) => line !== '').map((line) => {
      const [name, dev, ino, ro, , clears] = line.split(' ') as [string, string, string, string, string, string];
      return { name, dev, ino: Number(ino), ro: ro === '1', clears: clears === '1' };
    });
  }
  /** Everything in the machine's /dev but the loop devices: kind, mode, owner, numbers, and when one of these last changed. */
  async dev(): Promise<string[]> {
    const text = await this.must([...PRIVILEGED, '--entrypoint', 'find'], ['/dev', '-xdev', '!', '-name', 'loop[0-9]*', '-exec', 'stat', '-c', '%n %F %a %u:%g %t:%T %Z', '{}', '+']);
    return text.split('\n').filter((line) => line !== '').sort();
  }
  async of(path: string): Promise<Device[]> {
    const it = identity(path);
    return (await this.devices()).filter((d) => d.dev === it.dev && d.ino === it.ino);
  }
  async attach(path: string, ...flags: string[]): Promise<string> {
    if (!this.isInside(path) || statSync(path).size !== MIB * 2 ** 20) throw new Error(`not a disk of this test: ${path}`);
    return (await this.must([...PRIVILEGED, '-v', `${this.dir}:${this.dir}`], ['losetup', '--find', '--show', ...flags, path])).trim();
  }
  /** Whether this device may be let go: the file behind it is of this test, and it does not go by itself, or its number could be another's in a moment. */
  private async mayGo(name: string): Promise<boolean> {
    const it = (await this.devices()).find((d) => d.name === name);
    return it !== undefined && this.isMine(it) && !it.clears;
  }
  /** Lets a device go, if it may. */
  async detach(name: string): Promise<void> {
    await this.alone(async () => {
      if (!(await this.mayGo(name))) throw new Error(`${name} is not of this test, or goes by itself`);
      this.detaching = name;
      try { await this.must(PRIVILEGED, ['losetup', '-d', name]); } finally { this.detaching = undefined; }
    });
  }

  private real(text: string): string {
    return text.replace(/charter-((?:home|disk)-[0-9a-f]{16}(?:-[0-9a-f]{16})?)/g, `${OURS}$1-${this.run}`);
  }
  protected told(text: string): string {
    return text.replaceAll(new RegExp(`${OURS}((?:home|disk)-[0-9a-f]{16}(?:-[0-9a-f]{16})?)-${this.run}`, 'g'), 'charter-$1').replaceAll(IMAGE, 'charter-disk');
  }
  volume(id: string): string { return this.real(`charter-home-${id}`); }

  /** Why this call is not one for the disks of this test, or null. */
  async wrong({ method, path, body }: Asked): Promise<string | null> {
    if (path === '/version' || /^\/v1\.45\/images\/charter-disk\/json$/.test(path)) return null;
    if (/^\/v1\.45\/containers\/charter-disk-[0-9a-f]{16}(-[0-9a-f]{16})?[/?]/.test(path) || /^\/v1\.45\/volumes\/charter-home-[0-9a-f]{16}(\?|$)/.test(path)) return null;
    if (method !== 'POST') return 'the call';
    if (path === '/v1.45/volumes/create') {
      const { Name, DriverOpts } = body as { Name: string; DriverOpts: { device: string } };
      const device = (await this.devices()).find((d) => d.name === DriverOpts.device);
      return /^charter-home-[0-9a-f]{16}$/.test(Name) && device && this.isMine(device) && !device.clears ? null : 'the volume';
    }
    if (!/^\/v1\.45\/containers\/create\?name=charter-disk-[0-9a-f]{16}(-[0-9a-f]{16})?$/.test(path)) return 'the call';
    const { Image, Cmd, HostConfig } = body as { Image: string; Cmd: string[]; HostConfig: { Binds?: unknown; Mounts: { Source: string; Target: string }[] } };
    if (Image !== 'charter-disk' || HostConfig.Binds !== undefined) return 'the container';
    const folders = HostConfig.Mounts.filter((m) => m.Source !== '/dev');
    if (folders.some((m) => !this.isInside(m.Source))) return 'the folder';
    const command = Cmd.join(' ');
    if (/^mkfs\.ext4 -F -q -m 0 -E root_owner=(0:0|10001:10001) \/new\/disk\.img$/.test(command)) {
      // A file that another host took away meanwhile has no size, and Docker says so itself.
      return (statSync(join(folders[0]!.Source, 'disk.img'), { throwIfNoEntry: false })?.size ?? MIB * 2 ** 20) === MIB * 2 ** 20 ? null : 'the size';
    }
    if (OURS_ONLY.some((it) => JSON.stringify(it.split(' ')) === JSON.stringify(Cmd))) return null;
    // Nothing else of losetup is ever let through: `-D` would let go of every disk of the machine.
    if (Cmd.length !== 3 || !/^losetup -d \/dev\/loop\d+$/.test(command)) return 'the command';
    return (await this.mayGo(Cmd[2]!)) ? null : 'the device';
  }

  /** Passes a call to Docker, with the names of this run in it. */
  async pass(asked: Asked): Promise<Reply> {
    const wrong = await this.wrong(asked);
    if (wrong !== null) return this.refuse(wrong, asked);
    const [, name, action] = /\/containers\/(?:create\?name=)?(charter-disk-[0-9a-f-]+)(?:\/([a-z]+))?/.exec(asked.path) ?? [];
    if (name !== undefined && asked.path.includes('/create?')) this.commands.set(name, (asked.body as { Cmd: string[] }).Cmd);
    const command = this.commands.get(name ?? '');
    if (action !== 'start' || command?.[1] !== '-d') return this.send(asked);
    // It was looked at when the container was made. Now it runs, so look again, and let nobody in until it has ended.
    return this.alone(async () => {
      if (!(await this.mayGo(command[2]!))) return this.refuse('the device', asked);
      const said = await this.send(asked);
      await this.send({ method: 'POST', path: `/v1.45/containers/${name}/wait`, body: undefined });
      return said;
    });
  }
  protected refuse(wrong: string, asked: Asked): Reply {
    this.refused.push(`${wrong}: ${JSON.stringify(asked)}`);
    return { status: 500, json: { message: `the test refuses ${wrong}` } };
  }
  protected send(asked: Asked): Promise<Reply> {
    const bytes = asked.body === undefined ? undefined : Buffer.from(this.real(JSON.stringify(asked.body)).replace('"Image":"charter-disk"', `"Image":"${IMAGE}"`));
    return new Promise((resolve, reject) => {
      const path = this.real(asked.path).replace('/images/charter-disk/', `/images/${IMAGE}/`);
      request({ socketPath: this.docker, method: asked.method, path, headers: bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {} }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => parts.push(part));
        res.on('end', () => {
          const got = Buffer.concat(parts);
          resolve({ status: res.statusCode!, bytes: /\/(logs|archive)\?/.test(path) && res.statusCode === 200 ? got : Buffer.from(this.told(got.toString())) });
        });
      }).on('error', reject).end(bytes);
    });
  }

  /**
   * The host in TypeScript, `dockerRunner` as it is, on the same folder. Its `docker` has only `volume`, with names of this run. Its `truncate`
   * makes 64 MiB. Its `mkfs.ext4` and `sudo losetup` run in containers that have this test's folder at the same path, and nothing else of the machine, and
   * `losetup -d` only for a device of this test.
   */
  theirs(): { runner: Runner; store: HomeStore; tools: Tools } {
    const folder = ['-v', `${this.dir}:${this.dir}`];
    const inside = (path: string): string => { if (!path.startsWith(`${this.dir}/homes/`) || !this.isInside(path)) throw new Error(`not of this test: ${path}`); return path; };
    const docker: Exec = (args) => {
      if (args[0] !== 'volume') throw new Error(`docker ${args.join(' ')}`);
      return this.cli([...args.slice(0, -1), this.real(args.at(-1)!)], {});
    };
    const tools: Tools = {
      truncate: async ([, size, file]) => {
        closeSync(openSync(inside(file!), 'a'));
        truncateSync(file!, Number.parseInt(size!, 10) * MIB * 2 ** 20);
        return { code: 0, stdout: '', stderr: '' };
      },
      mkfs: (args) => { inside(args.at(-1)!); return this.tool(['--cap-drop', 'ALL', '--user', `${process.getuid!()}:${process.getgid!()}`, ...folder], ['mkfs.ext4', ...args]); },
      losetup: async (args) => {
        if (args.length === 2 && args[0] === '-d') { await this.detach(args[1]!); return { code: 0, stdout: '', stderr: '' }; }
        return this.tool([...PRIVILEGED, ...folder], ['losetup', ...args]);
      },
    };
    return { ...theirHomes(this.env, docker, tools), tools };
  }

  /** Nothing is mounted unless the volume is on a device of this test at this moment. */
  private async mount(id: string): Promise<string[]> {
    const name = await this.deviceOfVolume(id);
    const device = (await this.devices()).find((d) => d.name === name);
    if (!device || !this.isMine(device) || device.clears) throw new Error(`the volume of ${id} is on ${name}, which is not of this test`);
    return ['--mount', `type=volume,src=${this.volume(id)},dst=/disk`];
  }
  /** The server's own mkfs.ext4 on a file of this test, with its own settings: its /usr in a container with no rights and no network. */
  async formatAsServer(path: string): Promise<void> {
    if (!path.startsWith(`${this.dir}/`) || statSync(path).size !== MIB * 2 ** 20 || isFormatted(path)) throw new Error(`not a new disk of this test: ${path}`);
    await this.must(['--cap-drop', 'ALL', '--user', `${process.getuid!()}:${process.getgid!()}`, '-v', '/usr:/usr:ro', '-v', '/etc/mke2fs.conf:/etc/mke2fs.conf:ro', '-v', `${this.dir}:${this.dir}`],
      ['/usr/sbin/mkfs.ext4', '-F', '-q', '-m', '0', '-E', 'root_owner=10001:10001', path]);
  }
  /** The features of the file system in a file, as dumpe2fs names them. */
  async features(path: string): Promise<string[]> {
    const said = await this.must(['--user', '0', '-v', `${this.dir}:${this.dir}:ro`], ['dumpe2fs', '-h', path]);
    return /^Filesystem features: +(.*)$/m.exec(said)![1]!.split(' ').sort();
  }

  /** What a shell gives in a small box with the volume of this home at /disk, as root and with no network. */
  async inBox(id: string, script: string): Promise<string> {
    return (await this.must(['--user', '0', ...(await this.mount(id))], ['sh', '-c', script])).trim();
  }
  /** A box that has the volume of this home until it is let go. */
  async hold(id: string): Promise<() => Promise<void>> {
    const name = `${OURS}hold-${id}-${this.run}`;
    const { code, stderr } = await this.cli(['run', '-d', '--name', name, '--network', 'none', ...(await this.mount(id)), IMAGE, 'sleep', '300'], {});
    if (code !== 0) throw new Error(stderr);
    return async () => { await this.cli(['rm', '-f', name], {}); };
  }
  async deviceOfVolume(id: string): Promise<string> {
    return (await this.cli(['volume', 'inspect', '-f', '{{index .Options "device"}}', this.volume(id)], {})).stdout.trim();
  }

  /** Takes away what this test made, each thing by what it is. If that fails it says what is left, and leaves the folder. */
  async end(others: string[]): Promise<void> {
    for (const [list, rm] of [[['ps', '-a', '--filter', `name=-${this.run}`, '--format', '{{.Names}}'], ['rm', '-f']], [['volume', 'ls', '--filter', `name=-${this.run}`, '--format', '{{.Name}}'], ['volume', 'rm']]] as const) {
      const names = (await this.cli([...list], {})).stdout.split('\n').filter((name) => name.startsWith(OURS) && name.endsWith(`-${this.run}`));
      if (names.length > 0) await this.cli([...rm, ...names], {});
    }
    for (const d of await this.devices()) if (this.isMine(d) && !d.clears) await this.detach(d.name);
    const after = await this.devices();
    const left = after.filter((d) => this.isMine(d));
    if (left.length > 0) throw new Error(`still attached, and ${this.dir} stays: ${JSON.stringify(left)}`);
    await nothingLeft(this.cli, this.run);
    rmSync(this.dir, { recursive: true });
    const unknown = after.map((d) => JSON.stringify(d)).filter((d) => !others.includes(d));
    if (unknown.length > 0) throw new Error(`devices that were not there before, and are not of this test: ${unknown.join(' ')}`);
    if (this.refused.length > 0) throw new Error(`refused: ${this.refused.join('\n')}`);
  }
}
