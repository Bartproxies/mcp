import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Config {
  /** Optional retail Agent API key (bpk_...). Without it, zero-key discovery & diagnostic tools work. */
  apiKey: string | null;
  siteUrl: string;
  apiUrl: string;
  maxOrderUsd: number;
  dailyLimitUsd: number;
  readOnly: boolean;
  disableProxyFetch: boolean;
  stateDir: string;
  ipEchoUrl: string;
  requestTimeoutMs: number;
  fetchTimeoutMs: number;
  fetchMaxBytes: number;
}

export const DEFAULT_SITE_URL = 'https://bartproxies.com';
export const DEFAULT_API_URL = 'https://bartproxies.com/api/agent/v1';

function num(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

function bool(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value || '').trim());
}

function assertSafeOrigin(raw: string, envName: string): string {
  const clean = raw.replace(/\/+$/, '');
  const u = new URL(clean);
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error(`${envName} must use https (http is only allowed for localhost)`);
  }
  return clean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const siteUrl = assertSafeOrigin(env.BARTPROXIES_SITE_URL || DEFAULT_SITE_URL, 'BARTPROXIES_SITE_URL');
  const apiUrl = assertSafeOrigin(
    env.BARTPROXIES_API_URL || (env.BARTPROXIES_SITE_URL ? `${siteUrl}/api/agent/v1` : DEFAULT_API_URL),
    'BARTPROXIES_API_URL',
  );
  const key = (env.BARTPROXIES_API_KEY || '').trim();
  return {
    apiKey: key || null,
    siteUrl,
    apiUrl,
    maxOrderUsd: num(env.BARTPROXIES_MAX_ORDER_USD, 50, 'BARTPROXIES_MAX_ORDER_USD'),
    dailyLimitUsd: num(env.BARTPROXIES_DAILY_LIMIT_USD, 200, 'BARTPROXIES_DAILY_LIMIT_USD'),
    readOnly: bool(env.BARTPROXIES_READ_ONLY),
    disableProxyFetch: bool(env.BARTPROXIES_DISABLE_PROXY_FETCH),
    stateDir: env.BARTPROXIES_STATE_DIR || join(homedir(), '.bartproxies-mcp'),
    ipEchoUrl: env.BARTPROXIES_IP_ECHO_URL || 'https://ipinfo.io/json',
    requestTimeoutMs: num(env.BARTPROXIES_API_TIMEOUT_MS, 60000, 'BARTPROXIES_API_TIMEOUT_MS'),
    fetchTimeoutMs: Math.min(num(env.BARTPROXIES_FETCH_TIMEOUT_MS, 30000, 'BARTPROXIES_FETCH_TIMEOUT_MS'), 120000),
    fetchMaxBytes: Math.min(num(env.BARTPROXIES_FETCH_MAX_BYTES, 200 * 1024, 'BARTPROXIES_FETCH_MAX_BYTES'), 5 * 1024 * 1024),
  };
}
