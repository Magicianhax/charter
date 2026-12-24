// The shell tests of the switch between the two hosts, its watch and the images, so that `npm test` runs them. They use stand-ins and touch nothing real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const has = (program) => spawnSync('sh', ['-c', `command -v ${program}`]).status === 0;
const missing = process.platform !== 'linux' ? 'Linux' : ['jq', 'flock'].find((it) => !has(it));
// On CI they have to run.
const skip = missing && !process.env.CI ? `needs ${missing}` : false;

for (const name of ['switch-host', 'charter-host-watch', 'install-host']) {
  test(`${name}.test.sh`, { skip, timeout: 300_000 }, () => {
    const it = spawnSync('bash', [fileURLToPath(new URL(`./${name}.test.sh`, import.meta.url))], { encoding: 'utf8' });
    assert.equal(it.status, 0, it.stdout.split('\n').filter((line) => !line.startsWith('PASS')).join('\n') + it.stderr);
    assert.match(it.stdout, /^PASS /m);
  });
}
