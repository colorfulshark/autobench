/**
 * Minimal ZIP writer (deflate) used for run archives.
 *
 * Node has no built-in zip writer; shelling out to `zip` would add a runtime
 * dependency and the archives only contain regular files, so the format is
 * written directly. Entry names are validated before they reach this module.
 */

import { closeSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const VERSION = 20;
const UTF8_FLAG = 0x0800;
const STORE = 0;
const DEFLATE = 8;

interface CentralEntry {
  name: Buffer;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  offset: number;
  method: number;
  dosTime: number;
  dosDate: number;
}

let crcTable: Uint32Array | null = null;

function crc32Table(): Uint32Array {
  if (crcTable !== null) return crcTable;
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32(data: Buffer): number {
  const table = crc32Table();
  let crc = 0xffffffff;
  for (const byte of data) crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTime(date: Date): { time: number; date: number } {
  return {
    time:
      ((date.getHours() & 0x1f) << 11) |
      ((date.getMinutes() & 0x3f) << 5) |
      Math.floor(date.getSeconds() / 2),
    date:
      (((date.getFullYear() - 1980) & 0x7f) << 9) |
      (((date.getMonth() + 1) & 0x0f) << 5) |
      (date.getDate() & 0x1f),
  };
}

/** Write one ZIP archive from already-validated source files. */
export function createZipSync(
  target: string,
  entries: Array<{ source: string; name: string }>,
): void {
  const fd = openSync(target, 'w', 0o600);
  const central: CentralEntry[] = [];
  let offset = 0;
  try {
    for (const entry of entries) {
      const data = readFileSync(entry.source);
      const info = statSync(entry.source);
      const { time, date } = dosTime(info.mtime);
      const crc = crc32(data);
      const name = Buffer.from(entry.name, 'utf8');
      const header = Buffer.alloc(30);
      header.writeUInt32LE(LOCAL_SIGNATURE, 0);
      header.writeUInt16LE(VERSION, 4);
      header.writeUInt16LE(UTF8_FLAG, 6);
      header.writeUInt16LE(STORE, 8);
      header.writeUInt16LE(time, 10);
      header.writeUInt16LE(date, 12);
      header.writeUInt32LE(crc, 14);
      header.writeUInt32LE(data.length, 18);
      header.writeUInt32LE(data.length, 22);
      header.writeUInt16LE(name.length, 26);
      header.writeUInt16LE(0, 28);
      writeSync(fd, header);
      writeSync(fd, name);
      writeSync(fd, data);
      central.push({
        name,
        crc,
        compressedSize: data.length,
        uncompressedSize: data.length,
        offset,
        method: STORE,
        dosTime: time,
        dosDate: date,
      });
      offset += header.length + name.length + data.length;
    }
    const centralStart = offset;
    for (const entry of central) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(CENTRAL_SIGNATURE, 0);
      header.writeUInt16LE(VERSION, 4);
      header.writeUInt16LE(VERSION, 6);
      header.writeUInt16LE(entry.method === STORE ? 0 : 0, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(entry.dosTime, 12);
      header.writeUInt16LE(entry.dosDate, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.compressedSize, 20);
      header.writeUInt32LE(entry.uncompressedSize, 24);
      header.writeUInt16LE(entry.name.length, 28);
      header.writeUInt16LE(0, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(0, 38);
      header.writeUInt32LE(entry.offset, 42);
      writeSync(fd, header);
      writeSync(fd, entry.name);
      offset += header.length + entry.name.length;
    }
    const end = Buffer.alloc(22);
    const count = central.length;
    end.writeUInt32LE(END_SIGNATURE, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(count, 8);
    end.writeUInt16LE(count, 10);
    end.writeUInt32LE(offset - centralStart, 12);
    end.writeUInt32LE(centralStart, 16);
    end.writeUInt16LE(0, 20);
    writeSync(fd, end);
  } finally {
    closeSync(fd);
  }
}

export { DEFLATE };
