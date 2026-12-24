import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, request, type IncomingHttpHeaders, type RequestListener, type Server } from 'node:http';
import { connect, createServer as listen, type Socket } from 'node:net';
import type { TestContext } from 'node:test';
import { homeJob, normalizeSshKeys } from '../jobs.js';
import { tarOf } from '../publish.js';
import { freePort } from '../rattle-base/serve.js';
import type { Env } from './boxes.js';
import { World, type Kind } from './world.js';

export const DOMAIN = 'homes.example.net';

/** A whole host with web names, and what a test does with its homes. */
export interface WebHost {
  w: World;
  /** Where the names are answered. */
  port: number;
}
/** A paid home that runs. `port` is where its web server is reached on this machine. */
export interface Up { id: string; homeId: string; name: string; port: number }

/** With no `kind` it is not started. */
export async function webHost(t: TestContext, kind: Kind | undefined, args: string[] = [], more: Env = {}, machine?: { socket: string }): Promise<WebHost> {
  const port = await freePort();
  const w = await World.make(t, {
    CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '3', CHARTER_HOME_WEB_DOMAIN: DOMAIN, CHARTER_HOME_WEB_LISTEN_PORT: String(port), ...more,
  }, machine);
  if (kind) await w.start(kind, args);
  return { w, port };
}

/** Other times than a real host has, in milliseconds, and another rate, in bytes a second. */
export const times = ({ answer = 60_000, request: whole = 300_000, taken = 300_000, rate = 8_192, fresh = 10_000, idle = 600_000 } = {}): string[] => ['--test-web', ...[answer, whole, taken, rate, fresh, idle].map(String)];

/** A key for SSH, another for each number under 256. */
export const keyOf = (n: number): string[] =>
  normalizeSshKeys([`ssh-ed25519 ${Buffer.from([0, 0, 0, 11, ...Buffer.from('ssh-ed25519'), 0, 0, 0, 32, ...Array<number>(32).fill(n + 1)]).toString('base64')}`])!;

/** Opens a home and pays its first hour. */
export async function up(w: World, key: number, web?: '0' | 'static'): Promise<Up> {
  const job = homeJob(keyOf(key));
  const { json } = await w.open(web === undefined ? job : { ...job, args: { ...job.args, WEB: web } });
  assert.equal(json.state, 'awaiting_first_tick', JSON.stringify(json) + w.errors);
  assert.equal((await w.tick(json.leaseId, 0)).status, 200);
  const id = json.leaseId as string;
  await w.until('it has its address', () => w.lease(id).access);
  const homeId = w.lease(id).homeId!;
  return { id, homeId, name: `h${homeId}.${DOMAIN}`, port: w.homes().find((it) => it.homeId === homeId)!.port + 1000 };
}

/** What `docker cp` makes of the published folder with these files in it. */
export const archive = (files: Record<string, string | Buffer>): Buffer => tarOf(Object.entries(files).map(([path, data]) => ({ path: `charter-public/${path}`, data: Buffer.from(data) })));

/** The web server in a home. */
export async function serveAt(t: TestContext, port: number, listener: RequestListener): Promise<{ server: Server; stop: () => Promise<void> }> {
  const server = createServer(listener).listen(port, '127.0.0.1');
  await once(server, 'listening');
  const stop = async (): Promise<void> => {
    if (!server.listening) return;
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  };
  t.after(stop);
  return { server, stop };
}

export interface Told { status: number; headers: IncomingHttpHeaders; body: string }
/** One request with this name as its `Host`, as Caddy would send it. */
export function call(port: number, host: string, { method = 'GET', path = '/', body, headers = {} }: { method?: string; path?: string; body?: string | Buffer; headers?: Record<string, string> } = {}): Promise<Told> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host, ...headers }, agent: false }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Sends bytes as they are, and gives all that came until the other side closed, or until `ms`. */
export async function raw(port: number, bytes: string | Buffer, ms = 3_000): Promise<{ text: string; isClosed: boolean }> {
  const socket = connect(port, '127.0.0.1');
  let text = '';
  let isClosed = false;
  socket.on('error', () => undefined);
  socket.on('data', (part: Buffer) => { text += part.toString('latin1'); });
  socket.on('close', () => { isClosed = true; });
  const closed = new Promise((resolve) => socket.on('close', resolve));
  socket.write(bytes);
  let timer: NodeJS.Timeout;
  await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer!);
  socket.destroy();
  return { text, isClosed };
}

/** A server in a home that answers each connection with these bytes, whatever it is asked, and keeps what came. */
export async function rawHome(t: TestContext, port: number, answer: (socket: Socket, got: string) => void): Promise<{ got: string[]; stop: () => Promise<void> }> {
  const got: string[] = [];
  const open = new Set<Socket>();
  const server = listen((socket) => {
    const at = got.push('') - 1;
    open.add(socket);
    let isAnswered = false;
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (part: Buffer) => {
      got[at] += part.toString('latin1');
      if (isAnswered || !got[at]!.includes('\r\n\r\n')) return;
      isAnswered = true;
      answer(socket, got[at]!);
    });
  }).listen(port, '127.0.0.1');
  await once(server, 'listening');
  const stop = async (): Promise<void> => {
    if (!server.listening) return;
    for (const socket of open) socket.destroy();
    server.close();
    await once(server, 'close');
  };
  t.after(stop);
  return { got, stop };
}

/** A number of kB from /proc/<pid>/status. */
export async function memory(pid: number, name: 'VmRSS' | 'VmHWM'): Promise<number> {
  return Number(new RegExp(`${name}:\\s+(\\d+) kB`).exec(await readFile(`/proc/${pid}/status`, 'utf8'))![1]);
}
