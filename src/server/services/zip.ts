/** UTF-8 and ZIP64 result archives. Only metadata is held in memory. */
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';

type Entry = { source: string; name: string };

export async function createZip(target: string, entries: Entry[]): Promise<void> {
  const zip = new ZipFile();
  const output = createWriteStream(target, { mode: 0o600 });
  zip.on('error', (error: Error) => output.destroy(error));
  const done = pipeline(zip.outputStream, output);
  try {
    for (const { source, name } of entries) zip.addFile(source, name);
    zip.end();
  } catch (error) {
    output.destroy(error as Error);
  }
  await done;
}

// Keep the synchronous API available to offline callers. The HTTP server
// always awaits createZip directly, without spawning a second runtime.
export function createZipSync(target: string, entries: Entry[]): void {
  execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
    input: JSON.stringify({ target, entries }),
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { readFileSync } = await import('node:fs');
  const { target, entries } = JSON.parse(readFileSync(0, 'utf8')) as {
    target: string;
    entries: Entry[];
  };
  await createZip(target, entries);
}
