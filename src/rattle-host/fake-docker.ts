import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { execFileExec, type Exec } from '../exec.js';
import { askProgram } from '../rattle-base/check.js';
import { HOST_PROGRAM } from './ask.js';

/** What `charter-host` says of one call to Docker (rattle/host/src/ask_boxes.rt). */
export type Said = { ok: unknown } | { bad: string; why: string };

/** Asks one `charter-host ask` for these calls in turn, at the Docker of this socket. The name of the socket has to end with `.test.sock`. */
export async function callDocker(socket: string, calls: unknown[][], limitMs = 60_000): Promise<Said[]> {
  const got = await askProgram(HOST_PROGRAM, ['ask', '--test-docker', socket], calls.map((call) => ({ op: '0', bytes: Buffer.from(JSON.stringify(call)) })), limitMs);
  return got.map((a, i) => {
    if (!a.ok) throw new Error(`${JSON.stringify(calls[i]).slice(0, 200)}: ${a.bytes}`);
    return JSON.parse(a.bytes.toString()) as Said;
  });
}

export interface Asked { method: string; path: string; body: unknown }
/** `text` is sent as it is. Without `stays` the connection is closed after it. */
export type Reply = { status: number; json?: unknown; bytes?: Uint8Array } | { text: string; stays?: boolean };

/** What Docker says when there is no such container. */
export const noContainer = (name: string): Reply => ({ status: 404, json: { message: `No such container: ${name}` } });
export const VERSION: Reply = { status: 200, json: { ApiVersion: '1.57', MinAPIVersion: '1.40' } };

/** A stand-in for Docker, on a socket of its own until the test ends. `asked` has every request that came. */
export async function fakeDocker(t: TestContext, reply: (asked: Asked) => Reply | Promise<Reply>): Promise<{ socket: string; asked: Asked[]; stop: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'charter-docker-'));
  const socket = join(dir, 'd.test.sock');
  const asked: Asked[] = [];
  const open = new Set<Socket>();
  const server = createServer((c) => {
    open.add(c);
    c.on('close', () => open.delete(c));
    c.on('error', () => {});
    let got = Buffer.alloc(0);
    let isDone = false;
    c.on('data', (part: Buffer) => {
      got = Buffer.concat([got, part]);
      const end = got.indexOf('\r\n\r\n');
      if (isDone || end < 0) return;
      const head = got.subarray(0, end).toString();
      const length = Number(/^content-length: *(\d+)/im.exec(head)?.[1] ?? 0);
      if (got.length < end + 4 + length) return;
      isDone = true;
      const [method, path] = head.split(' ') as [string, string];
      const it = { method, path, body: length > 0 ? (JSON.parse(got.subarray(end + 4).toString()) as unknown) : undefined };
      asked.push(it);
      void Promise.resolve(reply(it)).then((r) => {
        if ('text' in r) {
          c.write(r.text);
          if (!r.stays) c.end();
          return;
        }
        const body = r.bytes ?? Buffer.from(r.json === undefined ? '' : JSON.stringify(r.json));
        c.write(`HTTP/1.1 ${r.status} x\r\n${r.status === 204 || r.status === 304 ? '' : `Content-Length: ${body.length}\r\n`}\r\n`);
        c.end(body);
      });
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  const stop = (): void => {
    for (const c of open) c.destroy();
    server.close();
  };
  t.after(() => { stop(); rmSync(dir, { recursive: true, force: true }); });
  return { socket, asked, stop };
}

/**
 * The real Docker of this machine, for the tests that need `CHARTER_REAL_DOCKER=1`: a link to its socket with a name that `--test-docker` takes, a
 * folder that Docker sees at the same path (`TMPDIR` says where), and the names of what a test makes. All of them go when the test
 * ends, each by its own name, also when it fails. Nothing else on the machine is touched.
 */
export function realDocker(t: TestContext): { socket: string; dir: string; cli: Exec; name: (what: string) => string; volume: (what: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'charter-stage3-t9-'));
  const socket = join(dir, 'real.test.sock');
  symlinkSync('/var/run/docker.sock', socket);
  const cli = execFileExec('docker');
  const run = randomBytes(4).toString('hex');
  const [containers, volumes]: [string[], string[]] = [[], []];
  const named = (list: string[]) => (what: string): string => {
    const name = `charter-stage3-t9-${what}-${run}`;
    list.push(name);
    return name;
  };
  t.after(async () => {
    if (containers.length > 0) await cli(['rm', '-f', ...containers], {});
    if (volumes.length > 0) await cli(['volume', 'rm', '-f', ...volumes], {});
    rmSync(dir, { recursive: true, force: true });
    await nothingLeft(cli, run);
  });
  return { socket, dir, cli, name: named(containers), volume: named(volumes) };
}

/** Fails if Docker still has a container or a volume of this run, or does not say. */
export async function nothingLeft(cli: Exec, run: string): Promise<void> {
  for (const args of [['ps', '-a', '--filter', `name=-${run}`, '--format', '{{.Names}}'], ['volume', 'ls', '--filter', `name=-${run}`, '--format', '{{.Name}}']]) {
    const { code, stdout, stderr } = await cli(args, {});
    if (code !== 0) throw new Error(`docker ${args[0]} ended with ${code}: ${stderr}`);
    if (stdout !== '') throw new Error(`still there: ${stdout}`);
  }
}

/** Why a test with a real Docker is skipped here, or false. */
export const realSkip = (): string | false => (process.env.CHARTER_REAL_DOCKER === '1' ? false : 'needs CHARTER_REAL_DOCKER=1 and the images of a Charter host');
