// Proxy string parsing, formatting, and money display helpers.
import type { ProxyEntry } from './api.js';

export type ProxyProtocol = 'http' | 'socks5';

export interface ParsedProxy {
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username: string | null;
  password: string | null;
}

export const PROXY_FORMATS = ['host:port:user:pass', 'user:pass@host:port', 'url', 'playwright', 'json'] as const;
export type ProxyFormat = (typeof PROXY_FORMATS)[number];

export function centsToUsd(cents: number): number {
  return Math.round(Number(cents)) / 100;
}

export function formatUsd(usd: number): string {
  return `$${Number(usd).toFixed(2)}`;
}

function validPort(p: number): boolean {
  return Number.isInteger(p) && p > 0 && p < 65536;
}

/**
 * Accepts "host:port", "host:port:user:pass", "user:pass@host:port",
 * "http://user:pass@host:port", and "socks5://user:pass@host:port".
 */
export function parseProxy(input: string, defaultProtocol: ProxyProtocol = 'http'): ParsedProxy {
  const s = String(input || '').trim();
  if (!s) throw new Error('Empty proxy string');
  const scheme = /^([a-z0-9]+):\/\//i.exec(s);
  if (scheme) {
    const proto = scheme[1].toLowerCase();
    if (!['http', 'https', 'socks5', 'socks5h', 'socks'].includes(proto)) {
      throw new Error(`Unsupported proxy scheme "${proto}" (use http:// or socks5://)`);
    }
    const u = new URL(s.replace(/^socks5h?:|^socks:|^https:/i, 'http:'));
    const port = Number(u.port || (proto === 'http' || proto === 'https' ? 80 : 1080));
    if (!validPort(port)) throw new Error('Invalid proxy port');
    return {
      protocol: proto === 'http' || proto === 'https' ? 'http' : 'socks5',
      host: u.hostname.replace(/^\[|\]$/g, ''),
      port,
      username: u.username ? decodeURIComponent(u.username) : null,
      password: u.password ? decodeURIComponent(u.password) : null,
    };
  }
  const at = s.lastIndexOf('@');
  if (at > 0 && /^[^:@\s]+:\d{1,5}$/.test(s.slice(at + 1))) {
    const cred = s.slice(0, at);
    const hp = s.slice(at + 1);
    const ci = cred.indexOf(':');
    const [host, portStr] = hp.split(':');
    const port = Number(portStr);
    if (!host || !validPort(port) || ci < 0) throw new Error('Expected user:pass@host:port');
    return { protocol: defaultProtocol, host, port, username: cred.slice(0, ci), password: cred.slice(ci + 1) };
  }
  const parts = s.split(':');
  const port = Number(parts[1]);
  if (parts.length < 2 || !parts[0] || !validPort(port)) throw new Error('Expected host:port or host:port:user:pass');
  if (parts.length === 2) return { protocol: defaultProtocol, host: parts[0], port, username: null, password: null };
  if (parts.length < 4) throw new Error('Expected host:port:user:pass');
  return { protocol: defaultProtocol, host: parts[0], port, username: parts[2], password: parts.slice(3).join(':') };
}

export function fromEntry(e: ProxyEntry, protocol: ProxyProtocol): ParsedProxy {
  return { protocol, host: e.host, port: e.port, username: e.username, password: e.password };
}

export function formatProxy(p: ParsedProxy, format: ProxyFormat): string | Record<string, unknown> | ParsedProxy {
  const hasCreds = p.username !== null && p.password !== null;
  const hostFmt = p.host.includes(':') ? `[${p.host}]` : p.host;
  switch (format) {
    case 'host:port:user:pass':
      return hasCreds ? `${p.host}:${p.port}:${p.username}:${p.password}` : `${p.host}:${p.port}`;
    case 'user:pass@host:port':
      return hasCreds ? `${p.username}:${p.password}@${hostFmt}:${p.port}` : `${hostFmt}:${p.port}`;
    case 'url':
      return `${p.protocol}://${hasCreds ? `${encodeURIComponent(p.username!)}:${encodeURIComponent(p.password!)}@` : ''}${hostFmt}:${p.port}`;
    case 'playwright':
      return {
        server: `${p.protocol}://${hostFmt}:${p.port}`,
        ...(hasCreds ? { username: p.username, password: p.password } : {}),
      };
    case 'json':
    default:
      return p;
  }
}

/** Redacted display string for tool output (never includes password). */
export function describeProxy(p: ParsedProxy): string {
  const hostFmt = p.host.includes(':') ? `[${p.host}]` : p.host;
  return `${p.protocol}://${p.username ? `${p.username}@` : ''}${hostFmt}:${p.port}`;
}
