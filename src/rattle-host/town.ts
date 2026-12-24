import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { bodyOf } from './boxes.js';
import { Machine, type Body } from './disks.js';
import { fakeDocker, noContainer, type Asked, type Reply } from './fake-docker.js';

export interface Box {
  body: Body;
  running: boolean;
  /** What it ended with, once it was started and does not run. */
  code: number;
  /** Who waits for its end. */
  waiting: Array<(code: number) => void>;
  /** The file that was mounted as its home when it started. */
  disk?: number;
}
interface Done { code: number; stdout: string; stderr: string; bytes?: string }
const OK: Done = { code: 0, stdout: '', stderr: '' };
const PUBLISHED = '/home/tenant/charter-public';
const DOWN: Done = { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' };

/** What a job does once it is started: it ends after `ms` with `code`, and `result` is what it leaves. */
export interface Work { ms: number; code: number; result?: Uint8Array }

/**
 * A machine whose Docker also runs boxes, for a whole host: the one in Rattle by the socket, and src/host/main.ts, unchanged, by commands named
 * `docker`, `truncate`, `mkfs.ext4` and `sudo` in the folder `bin`, which ask this same machine. So what one host leaves, the other finds.
 */
export class Town extends Machine {
  boxes = new Map<string, Box>();
  /** Each `create`, `start` and `remove` of a box, whoever asked. A `remove` is there only if there was a box. */
  calls: string[] = [];
  /** Docker gives no answer. */
  isSilent = false;
  /** How long each of these takes, by the name of the call: so many milliseconds, or until this is done. */
  takes: Partial<Record<'create' | 'start' | 'remove', number | Promise<unknown>>> = {};
  private async taking(call: 'create' | 'start' | 'remove'): Promise<void> {
    const it = this.takes[call];
    await (typeof it === 'number' ? new Promise((r) => setTimeout(r, it)) : it);
  }
  /** Called before each of these is done. What it gives is an error of Docker's, in its place. */
  hook: (call: string, name: string) => string | undefined | Promise<string | undefined> = () => undefined;
  /** Called before and after each request to Docker is done, whichever host asks. With true it is not done, or its answer is lost. */
  gate: (when: 'before' | 'after', asked: Asked) => boolean | Promise<boolean> = () => false;
  work: (name: string, body: Body) => Work = () => ({ ms: 50, code: 0, result: Buffer.from('{}') });
  /**
   * What each box has in `/home/tenant/charter-public`, by the name of the box, as the archive that Docker makes of it. Without one there is no such folder. A number is
   * a status, with which Docker says that something went wrong.
   */
  published = new Map<string, Uint8Array | number>();
  /** The boxes that this folder was asked of, in order. */
  copies: string[] = [];
  /** Called before each copy is made. */
  copying: (name: string) => void | Promise<void> = () => undefined;
  /** The most waits for an end that were open at once. */
  mostWaits = 0;
  bin = '';

  static override async start(t: TestContext): Promise<Town> {
    const m = new Town();
    const { socket, asked } = await fakeDocker(t, async (it) => {
      if (await m.gate('before', it)) return { text: '' };
      const said = (await m.before(it, m.asked.length)) ?? (await m.reply(it));
      return (await m.gate('after', it)) ? { text: '' } : said;
    });
    [m.socket, m.asked] = [socket, asked];
    m.bin = mkdtempSync(join(tmpdir(), 'charter-bin-'));
    t.after(() => rmSync(m.bin, { recursive: true, force: true }));
    const script = join(m.bin, 'ask.cjs');
    writeFileSync(script, `#!${process.execPath}
const body = JSON.stringify([require('node:path').basename(process.argv[1]), process.argv.slice(2)]);
const q = require('node:http').request({ socketPath: ${JSON.stringify(socket)}, path: '/cli', method: 'POST', headers: { 'content-length': Buffer.byteLength(body) } }, (r) => {
  let all = '';
  r.on('data', (part) => { all += part; });
  r.on('end', () => { const it = JSON.parse(all); process.stderr.write(it.stderr); process.stdout.write(it.bytes ? Buffer.from(it.bytes, 'base64') : it.stdout, () => { process.exitCode = it.code; }); });
});
q.on('error', (e) => { console.error(String(e)); process.exitCode = 1; });
q.end(body);
`);
    chmodSync(script, 0o755);
    for (const name of ['docker', 'truncate', 'mkfs.ext4', 'sudo']) symlinkSync(script, join(m.bin, name));
    return m;
  }

  /** The names of the boxes that are there, and of those that run. */
  names(isRunning = false): string[] { return [...this.boxes].filter(([, it]) => !isRunning || it.running).map(([name]) => name).sort(); }

  /** As a start of the machine leaves it: no box runs, nothing is attached, and the volumes name the old devices. */
  override reboot(): void {
    super.reboot();
    for (const it of this.boxes.values()) this.end(it, 137);
  }
  private end(it: Box, code: number): void {
    if (it.running) it.code = code;
    it.running = false;
    for (const tell of it.waiting.splice(0)) tell(it.code);
  }
  private hold(): void {
    for (const [name, it] of this.volumes) it.held = [...this.boxes.values()].some((box) => box.body.HostConfig.Mounts?.some((m) => m.Source === name));
    for (const l of this.loops) l.held = [...this.boxes.values()].some((box) => box.running && box.disk === l.ino);
  }

  async create(name: string, body: Body): Promise<string | undefined> {
    this.calls.push(`create ${name}`);
    const bad = await this.hook('create', name);
    if (bad !== undefined) return bad;
    if (this.takes.create) await this.taking('create');
    if (this.boxes.has(name)) return `Conflict. The container name "/${name}" is already in use`;
    for (const m of body.HostConfig.Mounts ?? []) if (m.Type === 'volume' && !this.volumes.has(m.Source)) return `no such volume: ${m.Source}`;
    this.boxes.set(name, { body, running: false, code: 0, waiting: [] });
    return undefined;
  }
  /** Null if there is no such box. */
  async startBox(name: string): Promise<string | null | undefined> {
    this.calls.push(`start ${name}`);
    const bad = await this.hook('start', name);
    if (bad !== undefined) return bad;
    if (this.takes.start) await this.taking('start');
    const it = this.boxes.get(name);
    if (!it) return null;
    if (it.running) return undefined;
    const home = it.body.HostConfig.Mounts?.find((m) => m.Type === 'volume');
    if (home) {
      const device = this.volumes.get(home.Source)?.device;
      const loop = this.loops.find((l) => l.name === device);
      if (!loop) return `error while mounting volume: ${device}: no such device or address`;
      it.disk = loop.ino;
    }
    it.running = true;
    if (home) return undefined;
    const { ms, code, result } = this.work(name, it.body);
    setTimeout(() => {
      if (!it.running) return;
      const out = (it.body.HostConfig as { Binds?: string[] }).Binds?.find((b) => b.endsWith(':/out'))?.slice(0, -5);
      if (result && out && existsSync(out)) writeFileSync(join(out, 'result.json'), result);
      this.end(it, code);
    }, ms).unref();
    return undefined;
  }
  async removeBox(name: string): Promise<string | null | undefined> {
    const it = this.boxes.get(name);
    if (it) this.calls.push(`remove ${name}`);
    const bad = await this.hook('remove', name);
    if (bad !== undefined) return bad;
    if (this.takes.remove) await this.taking('remove');
    if (!it) return null;
    this.end(it, 137);
    this.boxes.delete(name);
    return undefined;
  }
  /** The archive of the published folder, or what Docker says in its place. */
  private async copy(name: string): Promise<{ bytes: Uint8Array } | { status: number; message: string }> {
    this.copies.push(name);
    await this.copying(name);
    if (!this.boxes.has(name)) return { status: 404, message: `No such container: ${name}` };
    const it = this.published.get(name);
    if (it === undefined) return { status: 404, message: `Could not find the file ${PUBLISHED} in container ${name}` };
    return typeof it === 'number' ? { status: it, message: 'something is wrong' } : { bytes: it };
  }
  waitFor(name: string): Promise<number> | null {
    const it = this.boxes.get(name);
    if (!it) return null;
    if (!it.running) return Promise.resolve(it.code);
    const said = new Promise<number>((tell) => it.waiting.push(tell));
    this.mostWaits = Math.max(this.mostWaits, [...this.boxes.values()].reduce((n, box) => n + box.waiting.length, 0));
    return said;
  }

  override async reply(asked: Asked): Promise<Reply> {
    const { method, path, body } = asked;
    if (path === '/cli') return { status: 200, json: await this.cli(...(body as [string, string[]])) };
    // It hangs up, which says as much of a box as a silence does, and sooner.
    if (this.isSilent) return { text: '' };
    this.hold();
    if (path === '/v1.45/info') return { status: 200, json: {} };
    if (path === '/v1.45/containers/json?all=1') return { status: 200, json: [...this.boxes.keys(), ...this.containers.keys()].map((name) => ({ Names: [`/${name}`] })) };
    const [, name = '', action = ''] = /^\/v1\.45\/containers\/(charter-[0-9a-f]{32})(?:[/?](.*))?$/.exec(path) ?? [];
    const made = /^\/v1\.45\/containers\/create\?name=(.*)$/.exec(path)?.[1];
    const said = (bad: string | null | undefined, of: string): Reply => (bad === undefined ? { status: 204 } : bad === null ? noContainer(of) : { status: 500, json: { message: bad } });
    if (made && /^charter-[0-9a-f]{32}$/.test(made)) {
      const bad = await this.create(made, body as Body);
      return bad === undefined ? { status: 201, json: { Id: 'x' } } : { status: 409, json: { message: bad } };
    }
    if (!name) return super.reply(asked);
    if (method === 'DELETE') return said(await this.removeBox(name), name);
    if (action === 'start') return said(await this.startBox(name), name);
    if (action === 'wait') {
      const code = this.waitFor(name);
      return code === null ? noContainer(name) : { status: 200, json: { StatusCode: await code } };
    }
    if (action === `archive?path=${PUBLISHED}`) {
      const it = await this.copy(name);
      return 'bytes' in it ? { status: 200, bytes: it.bytes } : { status: it.status, json: { message: it.message } };
    }
    const it = this.boxes.get(name);
    return it ? { status: 200, json: { State: { Running: it.running } } } : noContainer(name);
  }

  protected override run(body: Body): { code: number; out: string; err: string } {
    // The seed of a home that runs as root.
    if (body.Entrypoint) return { code: 0, out: '', err: '' };
    return super.run(body);
  }

  /** What a command of the host in TypeScript gives. */
  async cli(bin: string, argv: string[]): Promise<Done> {
    this.hold();
    if (bin === 'truncate') return this.tools.truncate(argv, {});
    if (bin === 'mkfs.ext4') return this.tools.mkfs(argv, {});
    if (bin === 'sudo') return this.tools.losetup(argv.slice(2), {});
    if (this.isSilent) return DOWN;
    const [verb, ...rest] = argv as [string, ...string[]];
    const last = argv.at(-1)!;
    const said = (bad: string | null | undefined): Done => (bad === undefined ? OK : { code: 1, stdout: '', stderr: bad ?? `Error response from daemon: No such container: ${last}` });
    if (verb === 'info' || verb === 'run') return OK;
    if (verb === 'volume') return this.docker(argv, {});
    if (verb === 'create') return said(await this.create(argv[argv.indexOf('--name') + 1]!, bodyOf(argv) as never));
    if (verb === 'start') return said(await this.startBox(last));
    if (verb === 'cp' && rest.length === 2 && last === '-' && rest[0]!.endsWith(`:${PUBLISHED}`)) {
      const it = await this.copy(rest[0]!.slice(0, -PUBLISHED.length - 1));
      return 'bytes' in it ? { ...OK, bytes: Buffer.from(it.bytes).toString('base64') } : { code: 1, stdout: '', stderr: `Error response from daemon: ${it.message}` };
    }
    if (verb === 'rm') return said((await this.removeBox(last)) ?? undefined);
    if (verb === 'wait') {
      const code = await this.waitFor(last);
      return code === null ? said(null) : { ...OK, stdout: `${code}\n` };
    }
    if (verb === 'inspect') {
      const it = this.boxes.get(last);
      return it ? { ...OK, stdout: `${it.running}\n` } : { code: 1, stdout: '\n', stderr: `error: no such object: ${last}` };
    }
    throw new Error(`docker ${[verb, ...rest].join(' ')}`);
  }
}

/** Puts the box of a lease there, as a host that ran before would have left it. */
export function plantBox(town: Town, leaseId: string, running: boolean, homeId?: string): void {
  const Mounts = homeId ? [{ Type: 'volume', Source: `charter-home-${homeId}`, Target: '/home/tenant' }] : [];
  const loop = homeId ? town.loops.find((l) => l.name === town.volumes.get(`charter-home-${homeId}`)?.device) : undefined;
  town.boxes.set(`charter-${leaseId}`, { body: { Image: 'x', User: '', Cmd: [], HostConfig: { Mounts } }, running, code: 0, waiting: [], ...(loop ? { disk: loop.ino } : {}) });
}
export const folder = (path: string): string => { mkdirSync(path, { recursive: true }); return path; };
