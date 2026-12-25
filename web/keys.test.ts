import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeCodeLink, parseSshKeys, sshLine } from './keys.js';

const ED = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl you@host';
// Real keys (ssh-keygen): the blob check needs a real wire-format payload, not just the right shape.
const EC = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBMbZ5xVLmb2Ms642vHBVD0Vowo7o58tn22VwfSR/UAMuHsQlakALoGBfFg7f/ENjCm1+6ZtsfjYGAoWX5tT39rY= test@charter';
const RSA = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCr83iBTs4zK5k9NijZZCP1YyXUWr9pRwPYh9+Ysb0LPHUrgcKG5JTbp4vlKf/STTQYZd2/Qp7vRtqGKI9EQjukPyMA9OY5BZBsb/MDLh3UIsCvdvTLhirEwnC2Xgb51lcb8eML61rchsSU15DVGFrM+bJL6szllEPuRTy3l+01XXNlwGY8Apta3gVgNO0cF3UxBfdj0QzDxew2w5+JTn5+TLN4PFDsNH/tkePIB2pvX7snhBu9ErnWYpfiDyTsASmHYZwfY8gfv8qk1d26rZKq1gKYrKPdbPNbIRNPq/kc5fQ8y5IEPkP3gByUur5rowMvp9segCMADdmd2Sc5ZAfr test@charter';

test('parseSshKeys accepts one key per line and names the bad line', () => {
  assert.deepEqual(parseSshKeys(`\n  ${ED}  \n\n${EC}\n`), [ED, EC], 'blank lines skipped, lines trimmed');
  assert.deepEqual(parseSshKeys(`${RSA} a comment with spaces`), [`${RSA} a comment with spaces`]);
  assert.equal(parseSshKeys(''), 'Paste at least one SSH public key.');
  assert.equal(parseSshKeys(' \n \n'), 'Paste at least one SSH public key.');
  assert.equal(parseSshKeys(Array(9).fill(ED).join('\n')), 'At most 8 keys.');
  assert.deepEqual(parseSshKeys(Array(8).fill(ED).join('\n')), Array(8).fill(ED));
  // The line number counts the lines as pasted, blank ones included.
  assert.equal(parseSshKeys(`${ED}\n\nssh-dss AAAAB3NzaC1kc3M=`), 'Line 3 is not an SSH public key.');
  assert.equal(parseSshKeys('-----BEGIN OPENSSH PRIVATE KEY-----'), 'Line 1 is not an SSH public key.');
  assert.equal(parseSshKeys('sk-ssh-ed25519@openssh.com AAAA'), 'Line 1 is not an SSH public key.');
  assert.equal(parseSshKeys(`ssh-ed25519 ${'A'.repeat(1024)}`), 'Line 1 is not an SSH public key.', 'over 1024 bytes');
  assert.equal(parseSshKeys('ssh-ed25519 AAAA you@hést'), 'Line 1 is not an SSH public key.', 'non-ASCII comment');
});

test('parseSshKeys refuses a base64 payload that is not an SSH key blob', () => {
  // The browser must not pass a line the door then refuses (#44): same blob rules as src/jobs.ts.
  assert.equal(parseSshKeys('ssh-ed25519 AAAA'), 'Line 1 is not an SSH public key.', 'not a wire-format blob');
  assert.equal(
    parseSshKeys('ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTY='),
    'Line 1 is not an SSH public key.',
    'an ECDSA key with no point',
  );
  assert.equal(parseSshKeys('ssh-rsa AAAAB3NzaC1yc2E='), 'Line 1 is not an SSH public key.', 'an RSA key with no mpints');
  assert.equal(
    parseSshKeys('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAQQD/AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQED'),
    'Line 1 is not an SSH public key.',
    'a 512-bit RSA modulus sshd would refuse',
  );
  assert.deepEqual(parseSshKeys(RSA), [RSA], 'a real 2048-bit RSA key still passes');
  const field = (b: Uint8Array) => {
    const h = new Uint8Array(4 + b.length);
    new DataView(h.buffer).setUint32(0, b.length);
    h.set(b, 4);
    return h;
  };
  const rsa = (e: Uint8Array, n: Uint8Array) => {
    const type = field(new TextEncoder().encode('ssh-rsa'));
    const blob = new Uint8Array(type.length + 4 + e.length + 4 + n.length);
    blob.set(type, 0);
    blob.set(field(e), type.length);
    blob.set(field(n), type.length + 4 + e.length);
    let bin = '';
    for (const x of blob) bin += String.fromCharCode(x);
    return 'ssh-rsa ' + btoa(bin);
  };
  const n1024 = new Uint8Array(129);
  n1024[1] = 0x80;
  n1024[128] = 1;
  const evenN = new Uint8Array(n1024);
  evenN[128] = 0;
  assert.equal(parseSshKeys(rsa(Uint8Array.of(1), n1024)), 'Line 1 is not an SSH public key.', 'an RSA exponent of 1');
  assert.equal(parseSshKeys(rsa(Uint8Array.of(2), n1024)), 'Line 1 is not an SSH public key.', 'an even RSA exponent');
  assert.equal(parseSshKeys(rsa(Uint8Array.of(1, 0, 1), evenN)), 'Line 1 is not an SSH public key.', 'an even 1024-bit RSA modulus');
  assert.equal(
    parseSshKeys('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl='),
    'Line 1 is not an SSH public key.',
    'non-canonical base64',
  );
});

test('sshLine gives the exact line for a plain access and nothing for anything else', () => {
  const host = `${'a2'.repeat(28)}.anyone`;
  const ok = { ssh: { host, port: 22, user: 'tenant' } };
  assert.equal(sshLine(ok), `ssh -o ProxyCommand="nc -x 127.0.0.1:<your Anyone SOCKS port> %h %p" tenant@${host}`);
  for (const bad of [
    { ssh: { ...ok.ssh, host: `${'a'.repeat(55)}.anyone` } },
    { ssh: { ...ok.ssh, host: 'foo.anyone' } },
    { ssh: { ...ok.ssh, host: `${'a'.repeat(56)}.anyone; rm -rf ~` } },
    { ssh: { ...ok.ssh, user: 'ten ant' } },
    { ssh: { ...ok.ssh, user: 'root' } },
    { ssh: { ...ok.ssh, port: 22.5 } },
    { ssh: { ...ok.ssh, port: 2222 } },
    { ssh: { ...ok.ssh, port: '22' } },
    { ssh: null },
    {},
    null,
    undefined,
    'ssh tenant@x.anyone',
  ]) assert.equal(sshLine(bad), undefined, JSON.stringify(bad));
});

test('public access prints ssh -p', () => {
  assert.equal(sshLine({ ssh: { host: '37.27.86.235', port: 22003, user: 'tenant' } }), 'ssh -p 22003 tenant@37.27.86.235');
  assert.equal(sshLine({ ssh: { host: 'homes.example.com', port: 22, user: 'tenant' } }), 'ssh -p 22 tenant@homes.example.com');
});

test('a non-public ssh target prints no line', () => {
  for (const host of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '0.0.0.0', 'localhost', 'router.local', '127.1', '0x7f.0.0.1', '0x7f.1', '0xa9.0xfe.0xa9.0xfe']) {
    assert.equal(sshLine({ ssh: { host, port: 22, user: 'tenant' } }), undefined, host);
  }
  // A hex-looking label beside a real name is still a DNS name, not an inet_aton address.
  assert.equal(sshLine({ ssh: { host: '0x7f.example.com', port: 22, user: 'tenant' } }), 'ssh -p 22 tenant@0x7f.example.com');
});

test('a public host with a bad port or user is pending', () => {
  assert.equal(sshLine({ ssh: { host: '37.27.86.235', port: 0, user: 'tenant' } }), undefined);
  assert.equal(sshLine({ ssh: { host: '37.27.86.235', port: 65536, user: 'tenant' } }), undefined);
  assert.equal(sshLine({ ssh: { host: '37.27.86.235', port: 22003, user: 'root' } }), undefined);
  assert.equal(sshLine({ ssh: { host: 'a b', port: 22003, user: 'tenant' } }), undefined);
  assert.equal(sshLine({ ssh: { host: '-oProxyCommand=x', port: 22003, user: 'tenant' } }), undefined);
});

test('claudeCodeLink opens a plain public home in Claude Code and gives nothing otherwise', () => {
  assert.equal(
    claudeCodeLink({ ssh: { host: '37.27.86.235', port: 22006, user: 'tenant' } }),
    'claude://code/new?ssh_host=tenant%4037.27.86.235&ssh_port=22006&ssh_folder=%7E',
  );
  assert.equal(
    claudeCodeLink({ ssh: { host: 'homes.example.com', port: 22, user: 'tenant' } }),
    'claude://code/new?ssh_host=tenant%40homes.example.com&ssh_port=22&ssh_folder=%7E',
  );
  for (const bad of [
    { ssh: { host: `${'a2'.repeat(28)}.anyone`, port: 22, user: 'tenant' } },
    { ssh: { host: '37.27.86.235', port: 22006, user: 'root' } },
    { ssh: { host: '-oProxyCommand=x', port: 22006, user: 'tenant' } },
    { ssh: { host: '37.27.86.235', port: 0, user: 'tenant' } },
    null,
    undefined,
  ]) assert.equal(claudeCodeLink(bad), undefined, JSON.stringify(bad));
});
