import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, truncateSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { execFileExec, type Exec } from '../exec.js';
import type { HomeStore } from '../host/homes.js';
import type { Runner } from '../host/runner.js';
import { homeEnv, identity, theirHomes } from './disks.js';
import type { Env } from './boxes.js';
import { fakeDocker, nothingLeft, type Asked, type Reply } from './fake-docker.js';

const [DOCKER, IMAGE, OURS] = ['/var/run/docker.sock', 'charter-stage3-t8-disk', 'charter-stage3-t8-'];
/** One GiB of a setting is this much of a real disk here. */
export const MIB = 64;
const LIST = ['losetup', '-n', '--raw', '-O', 'NAME,BACK-MAJ:MIN,BACK-INO,RO,OFFSET,AUTOCLEAR'];
const PRIVILEGED = ['--privileged', '--user', '0', '-v', '/dev:/dev'];

export interface Device { name: string; dev: string; ino: number; ro: boolean; clears: boolean }

/**
 * Real loop devices, volumes and Docker for a test, on a machine that may have disks of others. The folder is a new one under
 * `/root/charter-stage3/`, every disk is 64 MiB, and every container and volume has a name of this run.
 *
 * The host in Rattle speaks to a socket of this test, which gives its containers and volumes names of this run, refuses what is not for this
 * folder, and passes the rest to Docker. **A device is only ever formatted, mounted or detached here if the file behind it has the
 * device and inode number of a file that is in the folder at that moment.** No path and no loop number says so: a tool in a container shows
 * the path that it has there, and a number goes to another disk once it is free.
 */
export class RealMachine {
  private constructor(readonly dir: string, readonly run: string, readonly env: Env) {}
  private readonly cli = execFileExec('docker');
  private count = 0;
  socket = '';
  /** What was refused since it was not of this run. None ever may be. */
  refused: string[] = [];
  asked: Asked[] = [];
  before: (asked: Asked, n: number) => Reply | undefined | Promise<Reply | undefined> = () => undefined;

  static async start(t: TestContext, more: Env = {}): Promise<RealMachine> {
    const base = process.env.TMPDIR ?? '';
    if (!/^\/root\/charter-stage3\/[a-z0-9/-]+$/.test(base)) throw new Error('TMPDIR has to be a folder under /root/charter-stage3');
    const dir = mkdtempSync(join(base, 'disks-'));
    const m = new RealMachine(dir, randomBytes(4).toString('hex'), homeEnv(dir, more));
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
  isMine(d: Device): boolean { return this.files().has(`${d.dev} ${d.ino}`); }

  /** A program in the image of the disk tools, that goes when it ends. */
  async tool(flags: string[], cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return this.cli(['run', '--rm', '--name', `${OURS}tool-${this.count++}-${this.run}`, '--network', 'none', '--read-only', ...flags, IMAGE, ...cmd], {});
  }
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
  async of(path: string): Promise<Device[]> {
    const it = identity(path);
    return (await this.devices()).filter((d) => d.dev === it.dev && d.ino === it.ino);
  }
  async attach(path: string, ...flags: string[]): Promise<string> {
    if (!path.startsWith(`${this.dir}/`) || statSync(path).size !== MIB * 2 ** 20) throw new Error(`not a disk of this test: ${path}`);
    return (await this.must([...PRIVILEGED, '-v', `${this.dir}:${this.dir}`], ['losetup', '--find', '--show', ...flags, path])).trim();
  }
  /** Lets a device go, if the file behind it is of this test. */
  async detach(name: string): Promise<void> {
    const it = (await this.devices()).find((d) => d.name === name);
    if (!it || !this.isMine(it)) throw new Error(`${name} is not of this test`);
    await this.must(PRIVILEGED, ['losetup', '-d', name]);
  }

  private real(text: string): string {
    return text.replace(/charter-((?:home|disk)-[0-9a-f]{16}(?:-[0-9a-f]{16})?)/g, `${OURS}$1-${this.run}`);
  }
  private told(text: string): string {
    return text.replaceAll(new RegExp(`${OURS}((?:home|disk)-[0-9a-f]{16}(?:-[0-9a-f]{16})?)-${this.run}`, 'g'), 'charter-$1').replaceAll(IMAGE, 'charter-disk');
  }
  volume(id: string): string { return this.real(`charter-home-${id}`); }

  /** Why this call is not one for the disks of this test, or null. */
  private async wrong({ method, path, body }: Asked): Promise<string | null> {
    if (path === '/version' || /^\/v1\.45\/images\/charter-disk\/json$/.test(path)) return null;
    if (/^\/v1\.45\/containers\/charter-disk-[0-9a-f]{16}(-[0-9a-f]{16})?[/?]/.test(path) || /^\/v1\.45\/volumes\/charter-home-[0-9a-f]{16}(\?|$)/.test(path)) return null;
    if (method !== 'POST') return 'the call';
    if (path === '/v1.45/volumes/create') {
      const { Name, DriverOpts } = body as { Name: string; DriverOpts: { device: string } };
      const device = (await this.devices()).find((d) => d.name === DriverOpts.device);
      return /^charter-home-[0-9a-f]{16}$/.test(Name) && device && this.isMine(device) ? null : 'the volume';
    }
    if (!/^\/v1\.45\/containers\/create\?name=charter-disk-[0-9a-f]{16}(-[0-9a-f]{16})?$/.test(path)) return 'the call';
    const { Image, Cmd, HostConfig } = body as { Image: string; Cmd: string[]; HostConfig: { Binds?: unknown; Mounts: { Source: string; Target: string }[] } };
    if (Image !== 'charter-disk' || HostConfig.Binds !== undefined) return 'the container';
    const folders = HostConfig.Mounts.filter((m) => m.Source !== '/dev');
    if (folders.some((m) => !m.Source.startsWith(`${this.dir}/`))) return 'the folder';
    // A file that another host took away meanwhile has no size, and Docker says so itself.
    if (Cmd[0] === 'mkfs.ext4') return (statSync(join(folders[0]!.Source, 'disk.img'), { throwIfNoEntry: false })?.size ?? MIB * 2 ** 20) === MIB * 2 ** 20 ? null : 'the size';
    if (Cmd[0] !== 'losetup') return 'the program';
    if (Cmd[1] !== '-d') return null;
    const device = (await this.devices()).find((d) => d.name === Cmd[2]);
    return device && this.isMine(device) ? null : 'the device';
  }

  /** Passes a call to Docker, with the names of this run in it. */
  async pass(asked: Asked): Promise<Reply> {
    const wrong = await this.wrong(asked);
    if (wrong !== null) { this.refused.push(`${wrong}: ${JSON.stringify(asked)}`); return { status: 500, json: { message: `the test refuses ${wrong}` } }; }
    const bytes = asked.body === undefined ? undefined : Buffer.from(this.real(JSON.stringify(asked.body)).replace('"Image":"charter-disk"', `"Image":"${IMAGE}"`));
    return new Promise((resolve, reject) => {
      const path = this.real(asked.path).replace('/images/charter-disk/', `/images/${IMAGE}/`);
      request({ socketPath: DOCKER, method: asked.method, path, headers: bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {} }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => parts.push(part));
        res.on('end', () => {
          const got = Buffer.concat(parts);
          resolve({ status: res.statusCode!, bytes: path.includes('/logs') ? got : Buffer.from(this.told(got.toString())) });
        });
      }).on('error', reject).end(bytes);
    });
  }

  /**
   * The host in TypeScript, `dockerRunner` as it is, on the same folder. Its `docker` has only `volume`, with names of this run. Its `truncate`
   * makes 64 MiB. Its `mkfs.ext4` and `sudo losetup` run in containers that have this test's folder at the same path, and nothing else of the machine, and
   * `losetup -d` only for a device of this test.
   */
  theirs(): { runner: Runner; store: HomeStore } {
    const folder = ['-v', `${this.dir}:${this.dir}`];
    const inside = (path: string): string => { if (!path.startsWith(`${this.dir}/homes/`)) throw new Error(`not of this test: ${path}`); return path; };
    const docker: Exec = (args) => {
      if (args[0] !== 'volume') throw new Error(`docker ${args.join(' ')}`);
      return this.cli([...args.slice(0, -1), this.real(args.at(-1)!)], {});
    };
    return theirHomes(this.env, docker, {
      truncate: async ([, size, file]) => {
        closeSync(openSync(inside(file!), 'a'));
        truncateSync(file!, Number.parseInt(size!, 10) * MIB * 2 ** 20);
        return { code: 0, stdout: '', stderr: '' };
      },
      mkfs: (args) => { inside(args.at(-1)!); return this.tool(['--cap-drop', 'ALL', '--user', `${process.getuid!()}:${process.getgid!()}`, ...folder], ['mkfs.ext4', ...args]); },
      losetup: async (args) => {
        if (args[0] === '-d') { await this.detach(args[1]!); return { code: 0, stdout: '', stderr: '' }; }
        inside(args.at(-1)!);
        return this.tool([...PRIVILEGED, ...folder], ['losetup', ...args]);
      },
    });
  }

  /** Nothing is mounted unless the volume is on a device of this test at this moment. */
  private async mount(id: string): Promise<string[]> {
    const name = await this.deviceOfVolume(id);
    const device = (await this.devices()).find((d) => d.name === name);
    if (!device || !this.isMine(device)) throw new Error(`the volume of ${id} is on ${name}, which is not of this test`);
    return ['--mount', `type=volume,src=${this.volume(id)},dst=/disk`];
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
  private async end(others: string[]): Promise<void> {
    for (const [list, rm] of [[['ps', '-a', '--filter', `name=-${this.run}`, '--format', '{{.Names}}'], ['rm', '-f']], [['volume', 'ls', '--filter', `name=-${this.run}`, '--format', '{{.Name}}'], ['volume', 'rm']]] as const) {
      const names = (await this.cli([...list], {})).stdout.split('\n').filter((name) => name.startsWith(OURS) && name.endsWith(`-${this.run}`));
      if (names.length > 0) await this.cli([...rm, ...names], {});
    }
    for (const d of await this.devices()) if (this.isMine(d)) await this.detach(d.name);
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
