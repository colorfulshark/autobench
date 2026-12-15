/**
 * Known-hosts parsing and host key verification compatible with AsyncSSH.
 *
 * Only the `known_hosts` formats AsyncSSH accepted are supported: plain,
 * hashed (`|1|salt|hash`) and wildcard/negated host patterns, optional
 * `@cert-authority`/`@revoked` markers and IPv6 bracketed hosts with ports.
 */

import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ParsedKey } from 'ssh2';

export interface KnownHostEntry {
  hosts: string[];
  keyType: string;
  key: Buffer;
  marker: 'cert-authority' | 'revoked' | null;
  hashed: boolean;
}

export interface HostPattern {
  patterns: string[];
  negations: string[];
}

const HASHED_PREFIX = /^\|1\|([^|]+)\|([^|]+)$/;

/** Parse a `known_hosts` file into entries, skipping comments and blank lines. */
export function readKnownHosts(file: string): KnownHostEntry[] {
  const text = readFileSync(file, 'utf8');
  const entries: KnownHostEntry[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let fields = line.split(/\s+/);
    let marker: KnownHostEntry['marker'] = null;
    if (fields[0]?.startsWith('@')) {
      const value = fields[0].slice(1);
      if (value !== 'cert-authority' && value !== 'revoked') continue;
      marker = value;
      fields = fields.slice(1);
    }
    if (fields.length < 3) continue;
    const [hostField, keyType, ...rest] = fields;
    if (!hostField || !keyType || rest.length === 0) continue;
    const encoded = rest.join(' ');
    const decoded = decodeKeyBlob(encoded);
    if (decoded === null) continue;
    const hashed = HASHED_PREFIX.test(hostField);
    entries.push({
      hosts: hashed ? [hostField] : splitHostList(hostField),
      keyType,
      key: decoded,
      marker,
      hashed,
    });
  }
  return entries;
}

function decodeKeyBlob(base64: string): Buffer | null {
  try {
    return Buffer.from(base64, 'base64');
  } catch {
    return null;
  }
}

export function splitHostList(field: string): string[] {
  return field.split(',').filter((item) => item !== '');
}

export interface VerificationOptions {
  /** Host name to match ("host", "host:port" or "[v6]:port"). */
  host: string;
  /** Alternative alias configured for the machine (host_key_alias). */
  alias?: string | null;
  port: number;
  keyType: string;
  /** Raw key blob as received from the server. */
  key: Buffer;
  entries: KnownHostEntry[];
}

export interface VerificationResult {
  ok: boolean;
  reason: 'match' | 'mismatch' | 'unknown' | 'revoked';
  message: string;
}

/**
 * Verify a server key blob against parsed known_hosts entries, following the
 * OpenSSH matching rules (a hostname matches if any pattern matches and no
 * negated pattern matches).
 */
export function verifyHostKey(options: VerificationOptions): VerificationResult {
  const candidates = candidateNames(options.host, options.alias ?? null, options.port);
  const relevant = options.entries.filter((entry) =>
    entry.hosts.some((host) => matchesEntry(host, entry.hashed, candidates)),
  );
  if (relevant.length === 0) {
    return {
      ok: false,
      reason: 'unknown',
      message: 'Host key verification failed: no matching known_hosts entry',
    };
  }
  for (const entry of relevant) {
    if (entry.marker === 'revoked' && sameKeyMaterial(entry.key, options.key)) {
      return {
        ok: false,
        reason: 'revoked',
        message: 'Host key verification failed: the server key is revoked',
      };
    }
  }
  const matches = relevant.filter(
    (entry) => entry.keyType === options.keyType && sameKeyMaterial(entry.key, options.key),
  );
  if (matches.length > 0) return { ok: true, reason: 'match', message: 'Host key verified' };
  return {
    ok: false,
    reason: 'mismatch',
    message: 'Host key verification failed: the server key does not match known_hosts',
  };
}

function sameKeyMaterial(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && left.equals(right);
}

function candidateNames(host: string, alias: string | null, port: number): string[] {
  const names = new Set<string>();
  for (const base of [alias, host]) {
    if (!base) continue;
    const normalized = base.replace(/^\[(.*)\]$/, '$1');
    names.add(normalized);
    if (port !== 22) names.add(`[${normalized}]:${port}`);
    // AsyncSSH also accepted the plain name when the port is non-default.
    if (port !== 22) names.add(normalized);
  }
  return [...names];
}

function matchesEntry(pattern: string, hashed: boolean, candidates: string[]): boolean {
  if (hashed) {
    const match = HASHED_PREFIX.exec(pattern);
    if (!match) return false;
    const salt = Buffer.from(match[1] ?? '', 'base64');
    const expected = match[2] ?? '';
    for (const candidate of candidates) {
      const digest = createHmac('sha1', salt).update(candidate).digest('base64');
      if (digest === expected) return true;
    }
    return false;
  }
  const patterns = splitHostList(pattern);
  let positive = false;
  for (const item of patterns) {
    if (item.startsWith('!')) {
      if (matchesGlob(item.slice(1), candidates)) return false;
      continue;
    }
    if (matchesGlob(item, candidates)) positive = true;
  }
  return positive;
}

function matchesGlob(pattern: string, candidates: string[]): boolean {
  const regex = globToRegExp(pattern);
  return candidates.some((candidate) => regex.test(candidate));
}

function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (const char of pattern) {
    if (char === '*') out += '.*';
    else if (char === '?') out += '.';
    else out += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  out += '$';
  return new RegExp(out, 'i');
}

/** Fingerprint (SHA-256) of a host key for user-facing diagnostics. */
export function keyFingerprint(key: ParsedKey | Buffer): string {
  const blob = Buffer.isBuffer(key) ? key : key.getPublicSSH();
  const digest = createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}
