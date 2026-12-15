/**
 * Access-control middleware mirroring the FastAPI middleware.
 *
 * The server has no login: it must only be reachable under the configured
 * listen address, must reject cross-origin writes and non-JSON requests, and
 * must never cache responses. CSP keeps the UI same-origin only.
 */

import { isIP } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface AccessOptions {
  /** The address the server was bound to (e.g. 127.0.0.1 or ::). */
  listenHost: string;
  /** Accepted local addresses for loopback clients. */
  extraOrigins?: string[];
}

const LOCAL = new Set(['127.0.0.1', '::1', 'localhost']);

interface Authority {
  hostname: string;
  isIpv6: boolean;
  port: number | null;
}

/**
 * Parse an HTTP authority exactly like `urllib.parse.urlsplit("//" + host)`
 * plus an IP-address check: the login user, path, query and fragment must be
 * absent and the port, when present, must be in range.
 */
function parseAuthority(host: string): Authority | null {
  if (!host || host.endsWith(':')) return null;
  if (host.includes('@') || /[/?#\\]/.test(host)) return null;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) return null;
    const address = host.slice(1, end);
    if (isIP(address) !== 6) return null;
    const rest = host.slice(end + 1);
    let port: number | null = null;
    if (rest !== '') {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      port = Number(rest.slice(1));
    }
    return { hostname: address, isIpv6: true, port };
  }
  const parts = host.split(':');
  if (parts.length > 2) return null;
  const hostname = parts[0] ?? '';
  let port: number | null = null;
  if (parts.length === 2) {
    const raw = parts[1] ?? '';
    if (!/^\d{1,5}$/.test(raw)) return null;
    port = Number(raw);
  }
  if (port !== null && (port < 1 || port > 65535)) return null;
  if (hostname === 'localhost') return { hostname, isIpv6: false, port };
  if (isIP(hostname) === 0) return null;
  return { hostname, isIpv6: false, port };
}

/** Canonical form used to compare a listen address with a request address. */
function canonical(address: string): string {
  return address.toLowerCase();
}

/** Compare an Origin header against the request authority, case-insensitively. */
function sameAuthority(candidate: string, expected: string): boolean {
  return candidate.toLowerCase() === expected.toLowerCase();
}

/** Validate the Host header against the listen address. */
export function hostAllowed(hostHeader: string | undefined, options: AccessOptions): boolean {
  if (!hostHeader) return false;
  const authority = parseAuthority(hostHeader);
  if (authority === null) return false;
  const listen = canonical(options.listenHost);
  const wildcard = listen === '0.0.0.0' || listen === '::';
  const local = authority.hostname === 'localhost' || LOCAL.has(authority.hostname);
  return local || wildcard || canonical(authority.hostname) === listen;
}

/**
 * Headers applied on every response, including static files.
 *
 * Uses the callback form on purpose: returning the payload from an async hook
 * while `reply.sendFile` is streaming leaves the request open.
 */
export function securityHeaders(
  _request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
  done: (error: Error | null, payload?: unknown) => void,
): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
  );
  done(null, payload);
}

export function accessMiddleware(options: AccessOptions) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const hostHeader = request.headers.host;
    if (!hostAllowed(hostHeader, options)) {
      await reply.status(403).send({ detail: '不允许使用此 Host 访问' });
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== '') {
      const expected = `http://${hostHeader ?? ''}`;
      const expectedSecure = `https://${hostHeader ?? ''}`;
      const scheme = request.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      const target = scheme === 'https' ? expectedSecure : expected;
      if (!sameAuthority(origin, target) && !options.extraOrigins?.includes(origin)) {
        await reply.status(403).send({ detail: '不允许跨域访问' });
        return;
      }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const contentType = (request.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '';
      if (contentType !== 'application/json') {
        await reply.status(415).send({ detail: '请求必须使用 JSON' });
        return;
      }
    }
    void reply;
  };
}
