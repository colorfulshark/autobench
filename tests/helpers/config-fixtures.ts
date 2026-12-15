import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface TarEntry {
  name: string;
  content: string | Buffer;
  mode?: number;
  type?: 'file' | 'dir' | 'symlink' | 'hardlink';
  linkname?: string;
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\0';
}

function header(entry: TarEntry, size: number): Buffer {
  const buffer = Buffer.alloc(512, 0);
  const name = Buffer.from(entry.name, 'utf8');
  name.copy(buffer, 0, 0, Math.min(name.length, 100));
  buffer.write(octal(entry.mode ?? 0o644, 8), 100, 'ascii');
  buffer.write(octal(0, 8), 108, 'ascii');
  buffer.write(octal(0, 8), 116, 'ascii');
  buffer.write(octal(size, 12), 124, 'ascii');
  buffer.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'ascii');
  buffer.write('        ', 148, 'ascii');
  const type =
    entry.type === 'symlink'
      ? '2'
      : entry.type === 'hardlink'
        ? '1'
        : entry.type === 'dir'
          ? '5'
          : '0';
  buffer.write(type, 156, 'ascii');
  if (entry.linkname) {
    Buffer.from(entry.linkname, 'utf8').copy(buffer, 157, 0, 100);
  }
  buffer.write('ustar\0', 257, 'ascii');
  buffer.write('00', 263, 'ascii');
  let checksum = 0;
  for (const byte of buffer) checksum += byte;
  buffer.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return buffer;
}

/** Build a tar archive from entries, mirroring the fixtures used by pytest. */
export async function makeTarArchive(file: string, entries: TarEntry[]): Promise<string> {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
    chunks.push(header(entry, content.length));
    if (content.length > 0) {
      chunks.push(content);
      const padding = (512 - (content.length % 512)) % 512;
      if (padding > 0) chunks.push(Buffer.alloc(padding, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.concat(chunks));
  return file;
}

export interface FixtureConfigOptions {
  sourceArchive?: string;
  sourceSubdir?: string;
}

export function fixtureConfigDocument(options: FixtureConfigOptions = {}): Record<string, unknown> {
  return {
    version: 1,
    machines: [
      {
        id: 'host1',
        ssh: {
          host: 'localhost',
          username: 'bench',
          known_hosts: 'known_hosts',
        },
        systems: [
          {
            id: 'os1',
            boot_entry: '0001',
            env: { SHARED: 'system', SYSTEM_ONLY: 'yes' },
          },
          {
            id: 'os2',
            boot_entry: '0002',
            env: { SHARED: 'other-system' },
          },
        ],
      },
    ],
    benchmarks: [
      {
        id: 'ub',
        source_archive: options.sourceArchive ?? 'source.tar.gz',
        ...(options.sourceSubdir ? { source_subdir: options.sourceSubdir } : {}),
        env: { SHARED: 'benchmark', BENCHMARK_ONLY: 'yes' },
      },
    ],
    policy: {
      state_dir: 'state',
      output_dir: 'output',
      poll_interval: 0.001,
      settle_seconds: 0,
      reconnect_timeout: 0.1,
      boot_timeout: 0.05,
    },
  };
}
