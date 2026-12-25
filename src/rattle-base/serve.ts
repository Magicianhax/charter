import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A server, a client and a signer's client on rattle/base (rattle/serve/src/main.rt). x86-64 Linux with AVX2 only. */
export const PROGRAM = fileURLToPath(new URL('../../rattle/bin/base-serve', import.meta.url));

/** How much later than asked something may happen on a busy machine. */
export const SLACK = 4_000;

/** The program that `CADDY` names, or the first `caddy` in PATH. */
export function caddy(): string | undefined {
  return process.env.CADDY ?? process.env.PATH?.split(':').map((folder) => join(folder, 'caddy')).find((file) => existsSync(file));
}

/**
 * A port that nobody has, for a server that may stop and start on it again. Not one that Linux gives out by itself (from 32768 on), nor one of
 * another test process: either could take it in between, and answer in the place of the server. Nor one of a home, or of its web server (22000 to 23099), which a
 * host under test gives out from the first.
 */
let next = 10_000 + (process.pid % 200) * 100;
export async function freePort(): Promise<number> {
  for (;;) {
    const port = next;
    next = port >= 30_999 ? 10_000 : port + 1;
    if (port >= 22_000 && port < 23_100) continue;
    const server = createServer();
    const isFree = await new Promise<boolean>((resolve) => { server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true)); });
    if (!isFree) continue;
    server.close();
    await once(server, 'close');
    return port;
  }
}
