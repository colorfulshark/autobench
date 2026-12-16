import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { atomicUpload, atomicUploadBytes } from '../../src/ssh/remote.js';
import { RemoteClient, parseRemoteReply } from '../../src/ssh/client.js';
import { shellJoin, shellQuote } from '../../src/shared/shell.js';
import { AuthenticationFailed, ConnectionLost, RemoteError } from '../../src/shared/errors.js';
import {
  machineFor,
  policyFor,
  startSshFixture,
  type FixtureServer,
} from '../helpers/ssh-fixture.js';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let server: FixtureServer;
let source: string;

beforeAll(async () => {
  server = await startSshFixture();
  const { readFileSync } = await import('node:fs');
  source = readFileSync(path.join(process.cwd(), 'remote', 'remote_runner.py'), 'utf8');
}, 60_000);

afterAll(async () => {
  await server?.stop();
});

function client(options: Parameters<typeof machineFor>[1] = {}, stateDir?: string): RemoteClient {
  const machine = machineFor(server, options);
  return new RemoteClient(
    {
      machine,
      system: null,
      policy: policyFor(stateDir ?? mkdtempSync(path.join(tmpdir(), 'ab-state-'))),
    },
    source,
  );
}

describe('shell quoting', () => {
  it('round-trips shell literals', () => {
    const argv = ['python3', '-c', source, 'probe', '{"a": "b c"}'];
    const joined = shellJoin(argv);
    expect(joined.startsWith('python3 -c ')).toBe(true);
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote('')).toBe("''");
    expect(shellQuote('a/b_c-d.e')).toBe('a/b_c-d.e');
  });
});

describe('SSH authentication', () => {
  it('connects with a public key and runs the remote helper', async () => {
    const connection = await client().connection();
    try {
      const result = await connection.exec('echo hello');
      expect(result.stdout.trim()).toBe('hello');
      expect(result.code).toBe(0);
    } finally {
      connection.close();
    }
  }, 30_000);

  it('handles additional transport errors while a ready client is closing', async () => {
    const connection = await client().connection();
    try {
      const closed = new Promise<void>((resolve) => connection.client.once('close', resolve));
      connection.client.emit('error', new Error('transport failed'));
      connection.client.emit('error', new Error('socket cleanup failed'));
      await closed;
    } finally {
      connection.close();
    }
  }, 5000);

  it('connects with a password', async () => {
    const connection = await client({ password: 'correct-password' }).connection();
    try {
      expect((await connection.exec('true')).code).toBe(0);
    } finally {
      connection.close();
    }
  }, 30_000);

  it('rejects a bad password without leaking it', async () => {
    try {
      await client({ password: 'wrong-password-1234' }).connection();
      throw new Error('expected authentication failure');
    } catch (error) {
      expect(error).toBeInstanceOf(AuthenticationFailed);
      expect(String(error)).not.toContain('wrong-password-1234');
    }
  }, 30_000);

  it('rejects an unknown host key', async () => {
    const machine = machineFor(server);
    const stateDir = mkdtempSync(path.join(tmpdir(), 'ab-state-'));
    const emptyKnown = path.join(stateDir, 'known_hosts');
    writeFileSync(emptyKnown, '');
    machine.ssh.known_hosts = emptyKnown;
    const remote = new RemoteClient({ machine, system: null, policy: policyFor(stateDir) }, source);
    await expect(remote.connection()).rejects.toBeInstanceOf(AuthenticationFailed);
  }, 30_000);

  it('connects when host key verification is disabled', async () => {
    const machine = machineFor(server, { verifyHostKey: false });
    const stateDir = mkdtempSync(path.join(tmpdir(), 'ab-state-'));
    machine.ssh.known_hosts = path.join(stateDir, 'missing-known-hosts');
    const remote = new RemoteClient({ machine, system: null, policy: policyFor(stateDir) }, source);
    const connection = await remote.connection();
    connection.close();
  }, 30_000);
});

describe('remote helper RPC', () => {
  it('reports a login banner as a remote error, not a lost connection', () => {
    expect(() =>
      parseRemoteReply({ stdout: 'login banner', stderr: '', code: 0 }, 'probe', 'host'),
    ).toThrow(RemoteError);
    expect(() => parseRemoteReply({ stdout: '', stderr: '', code: null }, 'probe', 'host')).toThrow(
      ConnectionLost,
    );
    expect(() => parseRemoteReply({ stdout: '', stderr: '', code: 0 }, 'switch', 'host')).toThrow(
      /reboot acknowledgement/,
    );
    expect(() =>
      parseRemoteReply({ stdout: '{"ok":true}', stderr: '', code: 0 }, 'switch', 'host'),
    ).toThrow(/reboot acknowledgement/);
    expect(() =>
      parseRemoteReply(
        { stdout: '{"ok":false,"error":"BootNext conflict"}', stderr: '', code: 1 },
        'switch',
        'host',
      ),
    ).toThrow('BootNext conflict');
  });
});

it('tries subsequent configured keys and atomically replaces a staged upload', async () => {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const other = path.join(server.workspace, 'other-key');
  writeFileSync(other, key.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
  const remote = client();
  remote.ssh.client_keys = [other, server.privateKey];
  const conn = await remote.connection();
  try {
    const data = Buffer.alloc(2 * 1024 * 1024 + 3, 65);
    const local = path.join(server.workspace, 'input');
    const target = path.join(server.root, 'nested', 'job', 'runner.py');
    writeFileSync(local, data);
    await atomicUpload(conn, local, target);
    expect(readFileSync(target).equals(data)).toBe(true);
    await atomicUploadBytes(conn, Buffer.from('new'), target);
    expect(readFileSync(target, 'utf8')).toBe('new');
  } finally {
    conn.close();
  }
});

it('rejects interrupted and subsequent SFTP requests when the transport closes', async () => {
  const conn = await client().connection();
  const sftp = await conn.sftp();
  try {
    const file = path.join(server.root, 'partial.bin');
    writeFileSync(file, Buffer.alloc(3 * 1024 * 1024));
    const read = sftp.downloadRange(file, 0, 3 * 1024 * 1024, () => conn.close());
    await expect(read).rejects.toBeInstanceOf(ConnectionLost);
    await expect(sftp.writeFile(file, Buffer.from('stale'))).rejects.toBeInstanceOf(ConnectionLost);
  } finally {
    await sftp.close();
    conn.close();
  }
}, 5000);
