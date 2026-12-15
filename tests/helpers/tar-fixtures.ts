/** Raw tar fixtures for archive safety tests (traversal, links, duplicates). */
export type UnsafeTarKind = 'traversal' | 'symlink' | 'hardlink' | 'duplicate';

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\0';
}

function entry(
  name: string,
  content: string,
  options: { mode?: number; type?: '0' | '1' | '2' | '5'; linkname?: string } = {},
): Buffer {
  const data = Buffer.from(content, 'utf8');
  const buffer = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(buffer, 0, 0, Math.min(Buffer.byteLength(name), 100));
  buffer.write(octal(options.mode ?? 0o644, 8), 100, 'ascii');
  buffer.write(octal(0, 8), 108, 'ascii');
  buffer.write(octal(0, 8), 116, 'ascii');
  buffer.write(octal(data.length, 12), 124, 'ascii');
  buffer.write(octal(0, 12), 136, 'ascii');
  buffer.write('        ', 148, 'ascii');
  buffer.write(options.type ?? '0', 156, 'ascii');
  if (options.linkname) Buffer.from(options.linkname, 'utf8').copy(buffer, 157, 0, 100);
  buffer.write('ustar\0', 257, 'ascii');
  buffer.write('00', 263, 'ascii');
  let checksum = 0;
  for (const byte of buffer) checksum += byte;
  buffer.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  const padded = (512 - (data.length % 512)) % 512;
  return Buffer.concat([buffer, data, Buffer.alloc(padded, 0)]);
}

/** Build one malformed archive used to prove the safety checks still run. */
export function buildUnsafeTar(kind: UnsafeTarKind): Buffer {
  const parts: Buffer[] = [];
  if (kind === 'traversal') {
    parts.push(entry('../escape', ''));
  } else if (kind === 'symlink') {
    parts.push(entry('file', '', { type: '2', linkname: '/etc/passwd' }));
  } else if (kind === 'hardlink') {
    parts.push(entry('file', '', { type: '1', linkname: '/etc/passwd' }));
  } else {
    parts.push(entry('file', ''));
    parts.push(entry('file', ''));
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}
