import type { TestContext } from 'node:test';
import type { Asked, Reply } from './fake-docker.js';
import { noContainer } from './fake-docker.js';
import type { Env } from './boxes.js';
import { IMAGE, OURS, RealMachine } from './real-disks.js';

const BOX = /^charter-[0-9a-f]{32}$/;
interface BoxBody { Image: string; HostConfig: { Binds?: string[]; Mounts?: { Type: string; Source: string; Target: string }[] } & Record<string, unknown> }

/**
 * A real Docker for a whole host, on a machine that has boxes and disks of others. A whole host removes boxes that it does not know, so it must
 * never see one. What stands between them, here and in `RealMachine`:
 *
 *  - A box gets a name of this run, `charter-stage3-t9-box-<lease>-<run>`. **A name that was not made through this object never gets to Docker**: the
 *    answer is that there is no such container.
 *  - The list of containers has those of this run only.
 *  - A volume's name ends with this run, and a box starts only if the device of its volume has a disk of this test behind it at that moment.
 *  - No port, no network but the box's own loopback, and no folder but the test's.
 *
 * The box runs `sleep` in the image of the disk tools, as the image of a home is large and has nothing to add here, and as the
 * user that a home's image names. Its limits, its mounts and its rights are those that the host asks for.
 */
export class RealTown extends RealMachine {
  /** The boxes that were made through this, by the name that the host has for them. */
  readonly made = new Set<string>();

  static override async start(t: TestContext, more: Env = {}): Promise<RealTown> {
    return this.begin(t, more, (dir, run, env) => new RealTown(dir, run, env));
  }

  box(name: string): string { return `${OURS}box-${name.slice('charter-'.length)}-${this.run}`; }

  /** Docker's own words name the box, and the host goes by them. */
  protected override told(text: string): string {
    return super.told(text).replaceAll(new RegExp(`${OURS}box-([0-9a-f]{32})-${this.run}`, 'g'), 'charter-$1');
  }

  /** Why this box is not one for this test, or null. */
  private async badBox(body: BoxBody): Promise<string | null> {
    const { Binds = [], Mounts = [], ...rest } = body.HostConfig;
    if (!/^charter-(home|job-python)$/.test(body.Image)) return 'the image';
    if (Binds.some((it) => !this.isInside(it.split(':')[0]!))) return 'the folder';
    // The host writes out Docker's own defaults, which are none of these.
    const isShared = [rest.PidMode, rest.IpcMode, rest.UTSMode, rest.UsernsMode].some((it) => !['', 'private', undefined].includes(it as string | undefined));
    if (rest.Privileged || isShared || [rest.Devices, rest.VolumesFrom, rest.DeviceRequests].some((it) => it && (it as unknown[]).length > 0)) return 'the rights';
    for (const m of Mounts) {
      if (m.Type !== 'volume' || !/^charter-home-[0-9a-f]{16}$/.test(m.Source)) return 'the mount';
      if (!(await this.isOnOurs(m.Source.slice('charter-home-'.length)))) return 'the device';
    }
    return null;
  }
  /** Whether the volume of this home is on a device that has a disk of this test now. */
  private async isOnOurs(id: string): Promise<boolean> {
    const name = await this.deviceOfVolume(id);
    const device = (await this.devices()).find((d) => d.name === name);
    return device !== undefined && this.isMine(device) && !device.clears;
  }
  private homes = new Map<string, string[]>();

  override async pass(asked: Asked): Promise<Reply> {
    const { method, path, body } = asked;
    if (method === 'GET' && path === '/v1.45/info') return this.send(asked);
    if (method === 'GET' && path === '/v1.45/containers/json?all=1') {
      const all = JSON.parse((await this.answer(asked)).toString()) as { Names?: string[] }[];
      // `told` has given those of this run the names that the host has for them. Another's `charter-..` is not in `made`.
      return { status: 200, json: all.flatMap(({ Names }) => (Names ?? []).flatMap((name) => (this.made.has(name.slice(1)) ? [{ Names: [name] }] : []))) };
    }
    const made = /^\/v1\.45\/containers\/create\?name=(charter-[0-9a-f]{32})$/.exec(path)?.[1];
    if (method === 'POST' && made !== undefined) {
      const bad = await this.badBox(body as BoxBody);
      if (bad !== null) return this.refuse(bad, asked);
      const { HostConfig, ...top } = structuredClone(body as BoxBody) as BoxBody & Record<string, unknown>;
      const mounts = HostConfig.Mounts ?? [];
      this.homes.set(made, mounts.map((m) => m.Source.slice('charter-home-'.length)));
      const { PortBindings: _, Dns: __, ExtraHosts: ___, Runtime: ____, ...host } = HostConfig;
      const { ExposedPorts: _____, ...rest } = top as Record<string, unknown>;
      this.made.add(made);
      return this.send({ method, path: path.replace(made, this.box(made)), body: { ...rest, User: rest.User || '10001:10001', Image: IMAGE, Entrypoint: ['sleep'], Cmd: ['600'], HostConfig: { ...host, NetworkMode: 'none' } } });
    }
    const [, name = '', action = ''] = /^\/v1\.45\/containers\/([^/?]+)(?:\/([a-z]+))?(?:\?[a-z0-9=&]*)?$/.exec(path) ?? [];
    if (!BOX.test(name)) return super.pass(asked);
    if (!this.made.has(name)) return noContainer(name);
    const known = `${method} ${action}`;
    if (!['POST start', 'POST wait', 'GET json', 'DELETE '].includes(known)) return this.refuse('the call', asked);
    const it = { ...asked, path: path.replace(name, this.box(name)) };
    if (known !== 'POST start') return this.send(it);
    // It was looked at when the box was made. Its disk is mounted now, so look again, and let no device go until that is done.
    return this.alone(async () => {
      for (const id of this.homes.get(name) ?? []) if (!(await this.isOnOurs(id))) return this.refuse('the device', asked);
      return this.send(it);
    });
  }
  private async answer(asked: Asked): Promise<Buffer> {
    const said = await this.send(asked);
    if (!('bytes' in said) || said.bytes === undefined) throw new Error('no answer');
    return Buffer.from(said.bytes);
  }

  /** Stops a box of this test, as a start of the machine does. */
  async stop(name: string): Promise<void> {
    if (!this.made.has(name)) throw new Error(`not a box of this test: ${name}`);
    await this.cli(['kill', this.box(name)], {});
  }
  /** What a shell in a box gives. */
  async inside(name: string, script: string): Promise<string> {
    if (!this.made.has(name)) throw new Error(`not a box of this test: ${name}`);
    const { code, stdout, stderr } = await this.cli(['exec', this.box(name), 'sh', '-c', script], {});
    if (code !== 0) throw new Error(stderr);
    return stdout.trim();
  }
}
