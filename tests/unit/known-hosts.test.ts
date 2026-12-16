import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { readKnownHosts, verifyHostKey } from '../../src/ssh/known_hosts.js';

const root = mkdtempSync(path.join(tmpdir(), 'ab-known-hosts-'));
const file = path.join(root, 'known_hosts');
afterAll(() => rmSync(root, { recursive: true, force: true }));
const key = Buffer.from('test key');
const record = 'ssh-ed25519 ' + key.toString('base64') + ' bench@machine';
function verify(lines: string[], port = 22, alias?: string) {
  writeFileSync(file, lines.join('\n'));
  return verifyHostKey({
    host: 'bench.local',
    alias,
    port,
    entries: readKnownHosts(file),
    keyType: 'ssh-ed25519',
    key,
  }).reason;
}
it('keeps positive and negated patterns on the same line', () => {
  expect(verify(['*.local,!bench.local ' + record])).toBe('unknown');
  expect(verify(['!bench.local,*.local ' + record])).toBe('unknown');
  expect(verify(['!other.local,*.local ' + record])).toBe('match');
});
it('looks up only the selected OS alias, with a scoped port taking precedence', () => {
  const host = 'bench.local ' + record;
  expect(verify([host], 22, 'os1')).toBe('unknown');
  expect(verify([host, 'os1 ' + record], 2222, 'os1')).toBe('match');
  expect(verify([host, '[bench.local]:2222 ssh-ed25519 ZGlmZg=='], 2222)).toBe('mismatch');
  expect(verify(['[os1]:2222 ' + record], 2222, 'os1')).toBe('match');
});
it('checks hashed non-standard ports and rejects revoked and CA-only entries', () => {
  const salt = Buffer.alloc(20, 7);
  const hash = createHmac('sha1', salt).update('[bench.local]:2222').digest('base64');
  const line = '|1|' + salt.toString('base64') + '|' + hash + ' ' + record;
  expect(verify([line], 2222)).toBe('match');
  expect(verify([line], 2223)).toBe('unknown');
  expect(verify(['@cert-authority ' + line], 2222)).toBe('mismatch');
  expect(verify([line, '@revoked ' + line], 2222)).toBe('revoked');
});
