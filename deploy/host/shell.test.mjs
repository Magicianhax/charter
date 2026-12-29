// The shell tests of the switch between the two hosts, its watch and the images, so that `npm test` runs them. They use stand-ins and touch nothing real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const has = (program) => spawnSync('sh', ['-c', `command -v ${program}`]).status === 0;
const missing = process.platform !== 'linux' ? 'Linux' : ['jq', 'flock'].find((it) => !has(it));
// On CI they have to run.
const skip = missing && !process.env.CI ? `needs ${missing}` : false;

// In seconds. The first takes 4 minutes, and a CI machine may be slower. The limit is on the program, as one on the test does not end a spawnSync.
for (const [name, limit] of [['switch-host', 900], ['charter-host-watch', 300], ['install-host', 300]]) {
  test(`${name}.test.sh`, { skip }, () => {
    const it = spawnSync('bash', [fileURLToPath(new URL(`./${name}.test.sh`, import.meta.url))], { encoding: 'utf8', timeout: limit * 1000 });
    assert.equal(it.error, undefined);
    assert.equal(it.status, 0, it.stdout.split('\n').filter((line) => !line.startsWith('PASS')).join('\n') + it.stderr);
    assert.match(it.stdout, /^PASS /m);
  });
}
