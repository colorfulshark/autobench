/**
 * YAML document files used by the configuration editor.
 *
 * Saves are atomic (temp file + fsync + rename), serialized per process and
 * guarded by a content revision so a stale browser tab can never overwrite an
 * externally edited configuration.
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigFileConflict } from '../../shared/errors.js';
import { parseYaml, stringifyDocument, YamlConfigError } from '../../core/config/yaml.js';

export function revisionOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface ParsedDocument {
  document: Record<string, unknown>;
  text: string;
}

/**
 * Parse a YAML document into JSON-compatible data, rejecting cycles, non-string
 * keys and unstructured scalars exactly like the Python `parse_document`.
 */
export function parseDocument(text: string): Record<string, unknown> {
  const parsed = parseYaml(text);
  const value = parsed.document;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new YamlConfigError('YAML 顶层必须是映射对象');
  }
  validateStructure(value, new Set());
  // NaN and Infinity cannot round-trip through JSON; reject them explicitly.
  try {
    JSON.stringify(value);
  } catch {
    throw new YamlConfigError('配置仅支持可序列化的值');
  }
  return value as Record<string, unknown>;
}

function validateStructure(value: unknown, ancestors: Set<object>): void {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new YamlConfigError('配置不支持循环 YAML 引用');
    ancestors.add(value);
    for (const item of value) validateStructure(item, ancestors);
    ancestors.delete(value);
    return;
  }
  if (typeof value === 'object' && value !== null) {
    if (ancestors.has(value)) throw new YamlConfigError('配置不支持循环 YAML 引用');
    ancestors.add(value);
    for (const [key, item] of Object.entries(value)) {
      if (typeof key !== 'string') throw new YamlConfigError('配置字段名必须是字符串');
      validateStructure(item, ancestors);
    }
    ancestors.delete(value);
    return;
  }
  if (value === null) return;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return;
  throw new YamlConfigError('配置仅支持字符串、数字、布尔值、列表、映射和 null');
}

export interface LoadedDocument {
  path: string;
  text: string;
  revision: string;
  document: Record<string, unknown> | null;
  parse_error: string | null;
}

export class ConfigFiles {
  readonly baseDir: string;
  private saveTail: Promise<void> = Promise.resolve();

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  /** Resolve a user-supplied path against the server base directory. */
  path(value: string | null | undefined): string {
    if (value === undefined || value === null || !String(value).trim()) {
      throw new InvalidConfigPath('请填写配置文件路径');
    }
    const expanded = String(value).replace(/^~(?=\/|$)/, process.env.HOME ?? '~');
    return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(this.baseDir, expanded));
  }

  async load(value: string, expectedRevision?: string | null): Promise<LoadedDocument> {
    const resolved = this.path(value);
    let text: string;
    try {
      // Decode bytes directly: newline conversion would hide external CRLF edits.
      text = await readFile(resolved, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR') {
        throw Object.assign(new Error(`配置文件不存在：${resolved}`), { code: 'ENOENT' });
      }
      throw error;
    }
    const current = revisionOf(text);
    if (
      expectedRevision !== undefined &&
      expectedRevision !== null &&
      expectedRevision !== current
    ) {
      throw new ConfigFileConflict('配置已被外部修改，请重新加载或另存为');
    }
    let document: Record<string, unknown> | null = null;
    let parseError: string | null = null;
    try {
      document = parseDocument(text);
    } catch (error) {
      if (error instanceof YamlConfigError) {
        parseError =
          error.line !== undefined && error.column !== undefined
            ? `YAML 格式错误：第 ${error.line} 行，第 ${error.column} 列`
            : '配置结构错误，请在 YAML 源码中修正';
      } else {
        parseError = '配置结构错误，请在 YAML 源码中修正';
      }
    }
    return {
      path: resolved,
      text,
      revision: current,
      document,
      parse_error: parseError,
    };
  }

  async save(
    value: string,
    text: string,
    expectedRevision: string | null,
  ): Promise<LoadedDocument> {
    const document = parseDocument(text);
    const resolved = this.path(value);
    await this.serialize(async () => {
      const current = existsSync(resolved) ? revisionOf(await readFile(resolved, 'utf8')) : null;
      if (current !== expectedRevision) {
        throw new ConfigFileConflict('目标文件已存在或已被外部修改，请重新加载或另存为');
      }
      const directory = path.dirname(resolved);
      const temporary = path.join(directory, `.${path.basename(resolved)}.${process.pid}.tmp`);
      try {
        const fd = openSync(temporary, 'w', 0o600);
        try {
          writeSync(fd, text);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        // Recheck immediately before committing the captured document.
        const latest = existsSync(resolved) ? revisionOf(await readFile(resolved, 'utf8')) : null;
        if (latest !== current) {
          throw new ConfigFileConflict('配置已被外部修改，请重新加载或另存为');
        }
        renameSync(temporary, resolved);
        const directoryFd = openSync(directory, 'r');
        try {
          fsyncSync(directoryFd);
        } finally {
          closeSync(directoryFd);
        }
      } finally {
        rmSync(temporary, { force: true });
      }
    });
    return {
      path: resolved,
      text,
      revision: revisionOf(text),
      document,
      parse_error: null,
    };
  }

  private serialize(operation: () => Promise<void>): Promise<void> {
    const run = this.saveTail.then(operation, operation);
    this.saveTail = run.catch(() => undefined);
    return run;
  }
}

export class InvalidConfigPath extends Error {}

/** Render a document with `init_command` blocks kept readable. */
export function renderDocument(document: Record<string, unknown>): string {
  return stringifyDocument(document, { literalPaths: ['init_command'] });
}

/** Create a temporary file with private permissions and return its path. */
export function temporaryFile(prefix: string, contents: string | Buffer): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  const file = path.join(directory, 'payload');
  writeFileSyncPrivate(file, contents);
  return file;
}

function writeFileSyncPrivate(file: string, contents: string | Buffer): void {
  const fd = openSync(file, 'w', 0o600);
  try {
    if (typeof contents === 'string') writeSync(fd, contents);
    else writeSync(fd, contents.subarray(0));
  } finally {
    closeSync(fd);
  }
}

export { writeFile };
