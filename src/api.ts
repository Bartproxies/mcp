// HTTP client for BartProxies Agent API v1 (/api/agent/v1) and public proxy tester (/api/proxy-tester/test).
import type { Config } from './config.js';
import { buildBundledCatalog, type ProductId, type PublicCatalog } from './catalog-data.js';
import { redact } from './redact.js';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
    public outcomeUnknown = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ProxyEntry {
  host: string;
  port: number;
  username: string | null;
  password: string | null;
}

export type FetchLike = typeof fetch;

const RETRYABLE_STATUSES = new Set([408, 429, 502, 503, 504]);

export class BartApi {
  private readonly fetchFn: FetchLike;
  private catalogCache: { value: PublicCatalog; expiresAt: number } | null = null;

  constructor(private cfg: Config, fetchFn: FetchLike = fetch) {
    this.fetchFn = fetchFn;
  }

  get hasKey(): boolean {
    return Boolean(this.cfg.apiKey);
  }

  private async call<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    opts: {
      base?: 'api' | 'site';
      body?: unknown;
      query?: Record<string, string | number | undefined>;
      auth?: boolean;
      idempotencyKey?: string;
      money?: boolean;
      timeoutMs?: number;
      maxRetries?: number;
    } = {},
  ): Promise<T> {
    const origin = opts.base === 'site' ? this.cfg.siteUrl : this.cfg.apiUrl;
    const url = new URL(`${origin}${path.startsWith('/') ? path : `/${path}`}`);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'bartproxies-mcp/2.0 (+https://bartproxies.com/mcp)',
    };
    if (opts.auth) {
      if (!this.cfg.apiKey) {
        throw new ApiError(
          401,
          'missing_api_key',
          `This tool requires BARTPROXIES_API_KEY (bpk_...). Create a free retail key ($0 min deposit) at ${this.cfg.siteUrl}/dashboard/developers.`,
        );
      }
      headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    } else if (this.cfg.apiKey && opts.base !== 'site') {
      headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    }
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
    let bodyStr: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(opts.body);
    }

    const canRetry = method === 'GET' || Boolean(opts.idempotencyKey);
    const maxAttempts = canRetry ? Math.max(1, (opts.maxRetries ?? 1) + 1) : 1;
    const timeoutMs = opts.timeoutMs ?? this.cfg.requestTimeoutMs;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.fetchFn(url.toString(), {
          method,
          headers,
          ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          signal: controller.signal,
        });
        clearTimeout(timer);
        const text = await res.text();
        let json: any = null;
        if (text) {
          try {
            json = JSON.parse(text);
          } catch {
            json = { raw: text.slice(0, 400) };
          }
        }

        if (opts.base === 'site') {
          if (res.ok) return json as T;
          throw new ApiError(res.status, `http_${res.status}`, redact(json?.error || json?.message || `HTTP ${res.status}`));
        }

        if (res.ok && json?.ok) return json.data as T;

        if (attempt < maxAttempts && RETRYABLE_STATUSES.has(res.status)) {
          const retryAfter = Number(res.headers.get('retry-after')) || 0;
          await new Promise((r) => setTimeout(r, Math.min(2500, retryAfter ? retryAfter * 1000 : 350 * attempt)));
          continue;
        }

        const err = json?.error || {};
        const code = String(err.code || `http_${res.status}`);
        const msg = redact(err.message || json?.message || `BartProxies API returned HTTP ${res.status}`);
        const extra: Record<string, unknown> = { ...err };
        delete extra.code;
        delete extra.message;
        throw new ApiError(res.status, code, msg, extra, code === 'outcome_unknown');
      } catch (e: any) {
        clearTimeout(timer);
        if (e instanceof ApiError) throw e;
        if (attempt < maxAttempts && !opts.money) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
          continue;
        }
        const msg = e?.name === 'AbortError'
          ? `Request to BartProxies timed out after ${timeoutMs} ms`
          : `Network error talking to BartProxies: ${redact(e?.message || String(e))}`;
        throw new ApiError(
          0,
          opts.money ? 'outcome_unknown' : 'network_error',
          opts.money
            ? `${msg}. Outcome is uncertain — retry with the SAME idempotency_key or call list_orders before placing a new order.`
            : msg,
          {},
          Boolean(opts.money),
        );
      }
    }
    throw new ApiError(0, 'network_error', 'Request failed after retries');
  }

  // ---------------------------------------------------------------------------
  // Public discovery & diagnostics
  // ---------------------------------------------------------------------------
  async getCatalog(product?: ProductId, forceRefresh = false): Promise<PublicCatalog> {
    const now = Date.now();
    if (!product && !forceRefresh && this.catalogCache && this.catalogCache.expiresAt > now) {
      return this.catalogCache.value;
    }
    try {
      const data = await this.call<any>('GET', '/catalog', { query: product ? { product } : undefined, timeoutMs: 10_000, maxRetries: 0 });
      if (data && Array.isArray(data.products)) {
        const base = buildBundledCatalog(this.cfg.siteUrl);
        const live: PublicCatalog = {
          ...base,
          ...data,
          source: 'live_api',
          fetchedAt: new Date().toISOString(),
        };
        if (!product) this.catalogCache = { value: live, expiresAt: now + 60_000 };
        return live;
      }
    } catch {
      // Fall back gracefully when offline or before Agent API deploy
    }
    const fallback = buildBundledCatalog(this.cfg.siteUrl);
    if (product) {
      return { ...fallback, products: fallback.products.filter((p) => p.product === product) };
    }
    this.catalogCache = { value: fallback, expiresAt: now + 30_000 };
    return fallback;
  }

  stock(product?: string) {
    return this.call<{ stockKnown: Record<string, boolean> | boolean; packages: any[] }>('GET', '/stock', { query: { product } });
  }

  quote(body: Record<string, unknown>) {
    return this.call<any>('POST', '/quote', { body, auth: Boolean(body.orderId) });
  }

  previewCoupon(body: { couponCode: string; product: string; planId: string; packageId: string }) {
    return this.call<any>('POST', '/coupon-preview', { body });
  }

  templates(kind?: 'vps' | 'bare_metal') {
    return this.call<any>('GET', '/templates', { query: kind ? { kind } : undefined });
  }

  lookupIp(ip?: string) {
    return this.call<any>('GET', '/tools/ip-lookup', { query: ip ? { ip } : undefined });
  }

  checkIpBlacklist(ip?: string) {
    return this.call<any>('GET', '/tools/ip-blacklist', { query: ip ? { ip } : undefined });
  }

  lookupAsn(query?: string) {
    return this.call<any>('GET', '/tools/asn-lookup', { query: query ? { q: query } : undefined });
  }

  /** Tests one user-supplied proxy via BartProxies' public /api/proxy-tester/test endpoint. */
  testProxyRemote(body: { host: string; port: number; username?: string; password?: string; protocol?: string }) {
    return this.call<any>('POST', '/api/proxy-tester/test', { base: 'site', body, timeoutMs: 15_000, maxRetries: 0 });
  }

  // ---------------------------------------------------------------------------
  // Authenticated account, orders, proxies, fingerprint & servers
  // ---------------------------------------------------------------------------
  balance() {
    return this.call<any>('GET', '/balance', { auth: true });
  }

  transactions(limit?: number) {
    return this.call<{ transactions: any[] }>('GET', '/transactions', { auth: true, query: { limit } });
  }

  topup() {
    return this.call<{ url: string; instructions: string }>('GET', '/topup', { auth: true });
  }

  listOrders(product?: string) {
    return this.call<{ orders: any[] }>('GET', '/orders', { auth: true, query: { product } });
  }

  getOrder(orderId: string) {
    return this.call<any>('GET', `/orders/${encodeURIComponent(orderId)}`, { auth: true });
  }

  getProxies(
    orderId: string,
    opts?: { count?: number; country?: string; state?: string; city?: string; asn?: string; session?: string; sessionMinutes?: number },
  ) {
    return this.call<any>('GET', `/orders/${encodeURIComponent(orderId)}/proxies`, { auth: true, query: opts as any });
  }

  createOrder(
    body: { product: string; planId: string; packageId: string; couponCode?: string; templateId?: number; maxTotalUsd?: number; autoRenew?: boolean },
    idempotencyKey: string,
  ) {
    return this.call<any>('POST', '/orders', { auth: true, body, idempotencyKey, money: true, timeoutMs: 75_000 });
  }

  extendOrder(
    orderId: string,
    body: { planId?: string; packageId?: string; couponCode?: string; maxTotalUsd?: number; dryRun?: boolean },
    idempotencyKey?: string,
  ) {
    return this.call<any>('POST', `/orders/${encodeURIComponent(orderId)}/extend`, {
      auth: true,
      body,
      idempotencyKey,
      money: !body.dryRun,
      timeoutMs: 75_000,
    });
  }

  setAutoRenew(orderId: string, enabled: boolean) {
    return this.call<any>('POST', `/orders/${encodeURIComponent(orderId)}/auto-renew`, { auth: true, body: { enabled } });
  }

  setAuth(orderId: string, body: { authType: 'user' | 'socks' | 'ip'; ips?: string[] }) {
    return this.call<any>('POST', `/orders/${encodeURIComponent(orderId)}/auth`, { auth: true, body });
  }

  setFingerprint(orderId: string, body: { fingerprint?: string; latency?: string }) {
    return this.call<any>('POST', `/orders/${encodeURIComponent(orderId)}/fingerprint`, { auth: true, body });
  }

  getServerStatus(orderId: string) {
    return this.call<any>('GET', `/orders/${encodeURIComponent(orderId)}/server`, { auth: true });
  }

  controlServerPower(orderId: string, action: 'start' | 'stop' | 'reboot') {
    return this.call<any>('POST', `/orders/${encodeURIComponent(orderId)}/power`, { auth: true, body: { action } });
  }

  // ---------------------------------------------------------------------------
  // Authenticated billing, saved Stripe cards, Auto Top-Up & card/crypto topups
  // ---------------------------------------------------------------------------
  getBilling() {
    return this.call<any>('GET', '/billing', { auth: true });
  }

  listPaymentMethods() {
    return this.call<any>('GET', '/billing/payment-methods', { auth: true });
  }

  createAddCardLink(body: { enableAutoTopup?: boolean; autoTopupDefaults?: Record<string, unknown> | null }) {
    return this.call<any>('POST', '/billing/payment-methods/add-link', { auth: true, body });
  }

  setDefaultPaymentMethod(paymentMethodId: string) {
    return this.call<any>('POST', '/billing/payment-methods/default', { auth: true, body: { paymentMethodId } });
  }

  removePaymentMethod(paymentMethodId: string, confirm: boolean) {
    return this.call<any>('DELETE', `/billing/payment-methods/${encodeURIComponent(paymentMethodId)}`, {
      auth: true,
      body: { confirm },
    });
  }

  updateBillingSettings(body: Record<string, unknown>) {
    return this.call<any>('PATCH', '/billing/settings', { auth: true, body });
  }

  createTopupPayment(body: Record<string, unknown>, idempotencyKey?: string) {
    return this.call<any>('POST', '/billing/topup', {
      auth: true,
      body,
      idempotencyKey,
      money: body.method === 'saved_card' && body.confirm === true,
      timeoutMs: 45_000,
    });
  }

  getTopupStatus(paymentId: string) {
    return this.call<any>('GET', `/billing/topup/${encodeURIComponent(paymentId)}`, { auth: true });
  }
}
