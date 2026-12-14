// Local mock of BartProxies Agent API v1 + /api/proxy-tester/test for tests and `npm run mock`.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildBundledCatalog, type CatalogPackage } from '../../src/catalog-data.js';

export const MOCK_KEY = 'bpk_TestKey000000000000000000000000000000000';
export const MOCK_RO_KEY = 'bpk_ReadOnly00000000000000000000000000000000';

export interface MockOptions {
  balanceUsd?: number;
  proxyHost?: string;
  proxyPort?: number;
  proxyUser?: string;
  proxyPass?: string;
}

export class MockAgentApi {
  server: Server | null = null;
  baseUrl = '';
  siteUrl = '';
  balanceUsd: number;
  orders = new Map<string, any>();
  idempotency = new Map<string, { fp: string; response: any }>();
  transactions: any[] = [];
  nextOrderId = 1760000001;
  failNextProvision = false;
  private proxyInfo: { host: string; port: number; user: string; pass: string };

  constructor(opts: MockOptions = {}) {
    this.balanceUsd = opts.balanceUsd ?? 500;
    this.proxyInfo = {
      host: opts.proxyHost ?? '198.51.100.10',
      port: opts.proxyPort ?? 8080,
      user: opts.proxyUser ?? 'bartuser',
      pass: opts.proxyPass ?? 'bartpass',
    };
    this.transactions.push({ at: new Date().toISOString(), type: 'credit', amountUsd: this.balanceUsd, description: 'Initial wallet deposit' });
  }

  private findPkg(product: string, planId: string, packageId: string): CatalogPackage | undefined {
    const cat = buildBundledCatalog(this.siteUrl || 'https://bartproxies.com');
    const prod = cat.products.find((p) => p.product === product);
    return prod?.packages.find((k) => k.planId === planId && k.packageId === packageId);
  }

  private priceWithCoupon(pkg: CatalogPackage, couponCode?: string) {
    const raw = couponCode === undefined || couponCode === null ? null : String(couponCode).trim();
    if (raw === '' || raw?.toLowerCase() === 'none') {
      return { ok: true as const, couponApplied: null, auto: false, pct: 0, discUsd: 0, totalUsd: pkg.listPriceUsd };
    }
    if (raw === null) {
      if (pkg.couponPolicy === 'standard' && pkg.defaultCoupon) {
        return { ok: true as const, couponApplied: pkg.defaultCoupon, auto: true, pct: pkg.discountPercent, discUsd: pkg.discountUsd, totalUsd: pkg.effectivePriceUsd };
      }
      return { ok: true as const, couponApplied: null, auto: false, pct: 0, discUsd: 0, totalUsd: pkg.listPriceUsd };
    }
    const upper = raw.toUpperCase();
    if (pkg.couponPolicy === 'none') {
      return { ok: false as const, reason: 'Discounts cannot be used on this product — it is already priced net.' };
    }
    if (pkg.couponPolicy === 'whitelist') {
      if (upper === 'EPYC50' && pkg.product === 'vps') {
        const disc = Math.round(pkg.listPriceCents * 0.5) / 100;
        return { ok: true as const, couponApplied: 'EPYC50', auto: false, pct: 50, discUsd: disc, totalUsd: pkg.listPriceUsd - disc };
      }
      if (upper === 'CANADA125' && pkg.product === 'bare_metal' && pkg.planId === 'plan_11') {
        return { ok: true as const, couponApplied: 'CANADA125', auto: false, pct: 21.9, discUsd: 35, totalUsd: Math.max(0.5, pkg.listPriceUsd - 35) };
      }
      return { ok: false as const, reason: 'Discounts cannot be used on this server plan — it is already discounted.' };
    }
    if (upper === 'BART2026' || upper === 'SPONSOR50') {
      const disc = Math.round(pkg.listPriceCents * 0.5) / 100;
      return { ok: true as const, couponApplied: upper, auto: false, pct: 50, discUsd: disc, totalUsd: pkg.listPriceUsd - disc };
    }
    return { ok: false as const, reason: 'Invalid coupon code.' };
  }

  private send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  }

  private async readJson(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const txt = Buffer.concat(chunks).toString('utf8').trim();
    return txt ? JSON.parse(txt) : {};
  }

  private authKey(req: IncomingMessage): { ok: boolean; readOnly: boolean } | null {
    const h = req.headers.authorization || '';
    const key = h.startsWith('Bearer ') ? h.slice(7).trim() : (req.headers['x-api-key'] as string || '').trim();
    if (!key) return null;
    if (key === MOCK_KEY) return { ok: true, readOnly: false };
    if (key === MOCK_RO_KEY) return { ok: true, readOnly: true };
    return { ok: false, readOnly: true };
  }

  async start(): Promise<string> {
    this.server = createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const p = u.pathname;
        const method = req.method || 'GET';

        // Public proxy tester endpoint on site origin
        if (p === '/api/proxy-tester/test' && method === 'POST') {
          const body = await this.readJson(req);
          if (String(body.host).includes('fail')) return this.send(res, 200, { ok: false, error: 'Connection refused' });
          return this.send(res, 200, { ok: true, ping: 42, ip: '203.0.113.55', country: 'United States', countryCode: 'US', city: 'Ashburn', isp: 'Test ISP', protocol: body.protocol || 'http' });
        }

        const apiPrefix = '/api/agent/v1';
        if (!p.startsWith(apiPrefix)) return this.send(res, 404, { ok: false, error: { code: 'not_found', message: 'Not found' } });
        const sub = p.slice(apiPrefix.length) || '/';

        // Public endpoints
        if (sub === '/catalog' && method === 'GET') {
          const cat = buildBundledCatalog(this.siteUrl);
          const filter = u.searchParams.get('product');
          return this.send(res, 200, {
            ok: true,
            data: { ...cat, products: filter ? cat.products.filter((x) => x.product === filter) : cat.products },
          });
        }
        if (sub === '/stock' && method === 'GET') {
          const cat = buildBundledCatalog(this.siteUrl);
          const filter = u.searchParams.get('product');
          const packages = cat.products
            .filter((x) => !filter || x.product === filter)
            .flatMap((x) => x.packages.map((k) => ({ product: x.product, planId: k.planId, packageId: k.packageId, planName: k.planName, available: k.available, unavailableReason: k.unavailableReason })));
          return this.send(res, 200, { ok: true, data: { stockKnown: { proxies: true, vps: true, bare_metal: true }, packages } });
        }
        if (sub === '/templates' && method === 'GET') {
          return this.send(res, 200, {
            ok: true,
            data: {
              vps: [{ id: 101, name: 'Ubuntu 22.04', kind: 'vps' }, { id: 102, name: 'Windows Server 2022', kind: 'vps' }],
              bare_metal: [{ id: 201, name: 'Ubuntu 22.04 LTS', kind: 'bare_metal' }, { id: 202, name: 'Windows Server 2022', kind: 'bare_metal' }],
            },
          });
        }
        if (sub === '/tools/ip-lookup' && method === 'GET') {
          const ip = u.searchParams.get('ip') || '8.8.8.8';
          return this.send(res, 200, { ok: true, data: { ip, ipVersion: 4, reverseDns: ['dns.google'], network: { name: 'GOOGLE', country: 'US', organization: 'Google LLC', cidrs: ['8.8.8.0/24'] } } });
        }
        if (sub === '/tools/ip-blacklist' && method === 'GET') {
          const ip = u.searchParams.get('ip') || '8.8.8.8';
          return this.send(res, 200, { ok: true, data: { ip, reputation: 'clean', listedCount: 0, checkedCount: 5, checks: [] } });
        }
        if (sub === '/tools/asn-lookup' && method === 'GET') {
          return this.send(res, 200, { ok: true, data: { asn: 'AS7922', holder: 'COMCAST-7922', announced: true, prefixCount: 10, samplePrefixes: ['73.0.0.0/8'] } });
        }
        if (sub === '/coupon-preview' && method === 'POST') {
          const body = await this.readJson(req);
          const pkg = this.findPkg(body.product, body.planId, body.packageId);
          if (!pkg) return this.send(res, 404, { ok: false, error: { code: 'unknown_package', message: 'Package not found' } });
          const pr = this.priceWithCoupon(pkg, body.couponCode);
          return this.send(res, 200, {
            ok: true,
            data: pr.ok
              ? { valid: true, couponCode: pr.couponApplied, couponPolicy: pkg.couponPolicy, product: pkg.product, planId: pkg.planId, packageId: pkg.packageId, planName: pkg.planName, listPriceUsd: pkg.listPriceUsd, discountPercent: pr.pct, discountUsd: pr.discUsd, finalPriceUsd: pr.totalUsd }
              : { valid: false, couponCode: body.couponCode, couponPolicy: pkg.couponPolicy, product: pkg.product, planId: pkg.planId, packageId: pkg.packageId, planName: pkg.planName, listPriceUsd: pkg.listPriceUsd, reason: pr.reason },
          });
        }
        if (sub === '/quote' && method === 'POST') {
          const body = await this.readJson(req);
          if (body.orderId) {
            const auth = this.authKey(req);
            if (!auth || !auth.ok) return this.send(res, 401, { ok: false, error: { code: 'missing_api_key', message: 'Auth required' } });
            const ord = this.orders.get(String(body.orderId));
            if (!ord) return this.send(res, 404, { ok: false, error: { code: 'order_not_found', message: 'Order not found' } });
            const pkg = this.findPkg(ord.product, body.planId || ord.planId, body.packageId || ord.packageId)!;
            const pr = this.priceWithCoupon(pkg, body.couponCode);
            if (!pr.ok) return this.send(res, 400, { ok: false, error: { code: 'invalid_coupon', message: pr.reason } });
            return this.send(res, 200, {
              ok: true,
              data: { type: 'extend', orderId: ord.orderId, product: ord.product, planId: pkg.planId, packageId: pkg.packageId, planName: pkg.planName, listPriceUsd: pkg.listPriceUsd, couponApplied: pr.couponApplied, couponAutoApplied: pr.auto, discountPercent: pr.pct, discountUsd: pr.discUsd, totalUsd: pr.totalUsd, currency: 'USD' },
            });
          }
          const pkg = this.findPkg(body.product, body.planId, body.packageId);
          if (!pkg) return this.send(res, 404, { ok: false, error: { code: 'unknown_package', message: 'Package not found' } });
          const pr = this.priceWithCoupon(pkg, body.couponCode);
          if (!pr.ok) return this.send(res, 400, { ok: false, error: { code: 'invalid_coupon', message: pr.reason } });
          return this.send(res, 200, {
            ok: true,
            data: { type: 'new_order', ...pkg, listPriceUsd: pkg.listPriceUsd, couponApplied: pr.couponApplied, couponAutoApplied: pr.auto, discountPercent: pr.pct, discountUsd: pr.discUsd, totalUsd: pr.totalUsd, currency: 'USD', purchasable: pkg.available, reason: null },
          });
        }

        // Authenticated endpoints
        const auth = this.authKey(req);
        if (!auth) return this.send(res, 401, { ok: false, error: { code: 'missing_api_key', message: 'Missing key' } });
        if (!auth.ok) return this.send(res, 401, { ok: false, error: { code: 'invalid_api_key', message: 'Invalid key' } });

        if (sub === '/balance' && method === 'GET') {
          return this.send(res, 200, { ok: true, data: { balanceUsd: this.balanceUsd, currency: 'USD', topupUrl: `${this.siteUrl}/dashboard?topup=1`, key: { canPurchase: !auth.readOnly, maxOrderUsd: 500, dailyLimitUsd: 2000, spentTodayUsd: 0 } } });
        }
        if (sub === '/transactions' && method === 'GET') {
          return this.send(res, 200, { ok: true, data: { transactions: this.transactions } });
        }
        if (sub === '/topup' && method === 'GET') {
          return this.send(res, 200, { ok: true, data: { url: `${this.siteUrl}/dashboard?topup=1`, instructions: 'Top up via Stripe or crypto.' } });
        }
        if (sub === '/orders' && method === 'GET') {
          const filter = u.searchParams.get('product');
          const list = [...this.orders.values()].filter((o) => !filter || o.product === filter);
          return this.send(res, 200, { ok: true, data: { orders: list } });
        }
        if (sub === '/orders' && method === 'POST') {
          if (auth.readOnly) return this.send(res, 403, { ok: false, error: { code: 'key_read_only', message: 'Read-only key' } });
          const idem = String(req.headers['idempotency-key'] || '');
          if (idem.length < 8) return this.send(res, 400, { ok: false, error: { code: 'idempotency_key_required', message: 'Idempotency-Key required' } });
          const body = await this.readJson(req);
          const fp = JSON.stringify(body);
          const hit = this.idempotency.get(idem);
          if (hit) {
            if (hit.fp !== fp) return this.send(res, 422, { ok: false, error: { code: 'idempotency_conflict', message: 'Conflict' } });
            return this.send(res, 200, { ok: true, data: { ...hit.response, replayed: true } });
          }
          const pkg = this.findPkg(body.product, body.planId, body.packageId);
          if (!pkg) return this.send(res, 404, { ok: false, error: { code: 'unknown_package', message: 'Package not found' } });
          const pr = this.priceWithCoupon(pkg, body.couponCode);
          if (!pr.ok) return this.send(res, 400, { ok: false, error: { code: 'invalid_coupon', message: pr.reason } });
          if (body.maxTotalUsd && pr.totalUsd > body.maxTotalUsd) return this.send(res, 409, { ok: false, error: { code: 'price_exceeds_max', message: 'Exceeds maxTotalUsd' } });
          if (this.balanceUsd < pr.totalUsd) return this.send(res, 402, { ok: false, error: { code: 'insufficient_balance', message: 'Insufficient balance' } });
          if (this.failNextProvision) {
            this.failNextProvision = false;
            return this.send(res, 502, { ok: false, error: { code: 'provisioning_failed', message: 'Upstream failed; wallet refunded', refunded: true } });
          }
          this.balanceUsd = Math.round((this.balanceUsd - pr.totalUsd) * 100) / 100;
          const orderId = String(this.nextOrderId++);
          const ord: any = {
            orderId,
            product: pkg.product,
            planId: pkg.planId,
            packageId: pkg.packageId,
            planName: pkg.planName,
            createdAt: new Date().toISOString(),
            billing: 'one_time',
            paidUsd: pr.totalUsd,
            couponCode: pr.couponApplied,
            renewals: 0,
            source: 'agent_api',
            status: 'active',
            authType: 'user',
            whitelistedIps: [],
            fingerprint: 'none',
            latency: 'off',
            ...(pkg.proxies ? { proxies: pkg.proxies } : {}),
            ...(pkg.gb ? { gbPurchased: pkg.gb, limitGb: pkg.gb, usedGb: 0, remainingGb: pkg.gb } : {}),
            ...(pkg.product === 'vps' || pkg.product === 'bare_metal' ? { server: { serverName: `bart-${orderId}`, state: 'RUNNING', primaryIP: '198.51.100.77' } } : {}),
          };
          this.orders.set(orderId, ord);
          this.transactions.unshift({ at: new Date().toISOString(), type: 'debit', amountUsd: pr.totalUsd, description: `Payment of ${pkg.planName}` });
          const response = { order: ord, listPriceUsd: pkg.listPriceUsd, couponApplied: pr.couponApplied, discountUsd: pr.discUsd, chargedUsd: pr.totalUsd };
          this.idempotency.set(idem, { fp, response });
          return this.send(res, 201, { ok: true, data: response });
        }

        const m = sub.match(/^\/orders\/(\d+)(?:\/(proxies|extend|auto-renew|auth|fingerprint|server|power))?$/);
        if (m) {
          const [, orderId, action] = m;
          const ord = this.orders.get(orderId);
          if (!ord) return this.send(res, 404, { ok: false, error: { code: 'order_not_found', message: 'Order not found' } });

          if (!action && method === 'GET') return this.send(res, 200, { ok: true, data: ord });
          if (action === 'proxies' && method === 'GET') {
            if (ord.product === 'ipv6') {
              const session = u.searchParams.get('session') === 'sticky' ? 'sticky' : 'rotating';
              const count = session === 'sticky' ? Math.max(1, Number(u.searchParams.get('count')) || 1) : 1;
              const proxies = Array.from({ length: count }, (_, i) => ({
                host: this.proxyInfo.host,
                port: this.proxyInfo.port,
                username: session === 'sticky' ? `${this.proxyInfo.user}_session_s${i}` : this.proxyInfo.user,
                password: this.proxyInfo.pass,
              }));
              return this.send(res, 200, { ok: true, data: { orderId, product: 'ipv6', subnetSize: '/64', session, protocol: ord.authType === 'socks' ? 'socks5' : 'http', authType: ord.authType, fingerprint: ord.fingerprint, latency: ord.latency, proxies } });
            }
            const proxies = [{ host: this.proxyInfo.host, port: this.proxyInfo.port, username: ord.authType === 'ip' ? null : this.proxyInfo.user, password: ord.authType === 'ip' ? null : this.proxyInfo.pass }];
            return this.send(res, 200, { ok: true, data: { orderId, product: ord.product, protocol: ord.authType === 'socks' ? 'socks5' : 'http', authType: ord.authType, whitelistedIps: ord.whitelistedIps, fingerprint: ord.fingerprint, latency: ord.latency, proxies } });
          }
          if (action === 'extend' && method === 'POST') {
            const body = await this.readJson(req);
            const pkg = this.findPkg(ord.product, body.planId || ord.planId, body.packageId || ord.packageId)!;
            const pr = this.priceWithCoupon(pkg, body.couponCode);
            if (!pr.ok) return this.send(res, 400, { ok: false, error: { code: 'invalid_coupon', message: pr.reason } });
            const quote = { type: 'extend', orderId, product: ord.product, planId: pkg.planId, packageId: pkg.packageId, planName: pkg.planName, listPriceUsd: pkg.listPriceUsd, couponApplied: pr.couponApplied, discountUsd: pr.discUsd, totalUsd: pr.totalUsd, currency: 'USD' };
            if (body.dryRun) return this.send(res, 200, { ok: true, data: { quote } });
            if (auth.readOnly) return this.send(res, 403, { ok: false, error: { code: 'key_read_only', message: 'Read-only key' } });
            this.balanceUsd = Math.round((this.balanceUsd - pr.totalUsd) * 100) / 100;
            ord.renewals += 1;
            return this.send(res, 200, { ok: true, data: { orderId, quote, couponApplied: pr.couponApplied, chargedUsd: pr.totalUsd } });
          }
          if (action === 'auto-renew' && method === 'POST') {
            const body = await this.readJson(req);
            ord.autoRenew = { mode: 'wallet', eligible: true, enabled: body.enabled === true, status: body.enabled ? 'active' : 'disabled' };
            return this.send(res, 200, { ok: true, data: { orderId, product: ord.product, autoRenew: ord.autoRenew } });
          }
          if (action === 'auth' && method === 'POST') {
            const body = await this.readJson(req);
            ord.authType = body.authType;
            ord.whitelistedIps = body.authType === 'ip' ? (body.ips || []) : [];
            return this.send(res, 200, { ok: true, data: { orderId, product: ord.product, protocol: ord.authType === 'socks' ? 'socks5' : 'http', authType: ord.authType, whitelistedIps: ord.whitelistedIps, proxies: [] } });
          }
          if (action === 'fingerprint' && method === 'POST') {
            const body = await this.readJson(req);
            if (body.fingerprint) ord.fingerprint = body.fingerprint;
            if (body.latency) ord.latency = body.latency;
            return this.send(res, 200, { ok: true, data: { orderId, product: ord.product, fingerprint: ord.fingerprint, latency: ord.latency } });
          }
          if (action === 'server' && method === 'GET') {
            return this.send(res, 200, { ok: true, data: { orderId, product: ord.product, serverName: ord.server?.serverName, state: ord.server?.state || 'RUNNING', primaryIP: ord.server?.primaryIP || null } });
          }
          if (action === 'power' && method === 'POST') {
            const body = await this.readJson(req);
            if (ord.server) ord.server.state = body.action === 'stop' ? 'STOPPED' : 'RUNNING';
            return this.send(res, 200, { ok: true, data: { orderId, product: ord.product, action: body.action, status: 'requested' } });
          }
        }

        if (sub === '/billing' && method === 'GET') {
          return this.send(res, 200, {
            ok: true,
            data: {
              walletBalanceUsd: this.balanceUsd,
              settings: { autoTopupEnabled: false, mode: 'fixed_amount', topupAmountUsd: 50, maxSingleTopupUsd: 100, dailyLimitUsd: 250, monthlyLimitUsd: 1000, allowAgentSettingsControl: true },
              cards: [{ id: 'pm_mock_4242', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2029, isDefault: true }],
              defaultPaymentMethodId: 'pm_mock_4242',
            },
          });
        }
        if (sub === '/billing/payment-methods' && method === 'GET') {
          return this.send(res, 200, { ok: true, data: { cards: [{ id: 'pm_mock_4242', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2029, isDefault: true }], defaultPaymentMethodId: 'pm_mock_4242' } });
        }
        if (sub === '/billing/payment-methods/add-link' && method === 'POST') {
          const body = await this.readJson(req);
          return this.send(res, 201, { ok: true, data: { mode: 'add_card', url: `${this.siteUrl}/pay/agent/mocktoken123`, enableAutoTopup: body.enableAutoTopup === true } });
        }
        if (sub === '/billing/settings' && method === 'PATCH') {
          const body = await this.readJson(req);
          if (body.autoTopupEnabled === true && body.confirm !== true) {
            return this.send(res, 400, { ok: false, error: { code: 'confirmation_required', message: 'confirm required' } });
          }
          return this.send(res, 200, { ok: true, data: { walletBalanceUsd: this.balanceUsd, settings: { autoTopupEnabled: body.autoTopupEnabled === true, mode: body.mode || 'fixed_amount', topupAmountUsd: body.topupAmountUsd || 50 } } });
        }
        if (sub === '/billing/topup' && method === 'POST') {
          const body = await this.readJson(req);
          if (body.method === 'crypto') {
            return this.send(res, 201, { ok: true, data: { method: 'crypto', status: 'pending', paymentId: 'abcdef0123456789abcdef01', amountUsd: body.amountUsd, currency: body.currency || 'USDC', network: body.network || 'POLYGON', address: '0xMockPolygonAddress', url: 'https://pay.example/crypto' } });
          }
          if (body.method === 'saved_card' && body.confirm === true) {
            this.balanceUsd = Math.round((this.balanceUsd + Number(body.amountUsd)) * 100) / 100;
            return this.send(res, 201, { ok: true, data: { status: 'succeeded', method: 'saved_card', paymentId: 'pi_mock_001', chargedUsd: Number(body.amountUsd), walletBalanceUsd: this.balanceUsd } });
          }
          return this.send(res, 201, { ok: true, data: { method: 'card', status: 'pending', paymentId: 'pi_mock_link', amountUsd: body.amountUsd, url: `${this.siteUrl}/pay/agent/mocktopup123` } });
        }
        const topupM = sub.match(/^\/billing\/topup\/([^/]+)$/);
        if (topupM && method === 'GET') {
          return this.send(res, 200, { ok: true, data: { paymentId: topupM[1], status: 'paid', walletBalanceUsd: this.balanceUsd } });
        }

        return this.send(res, 404, { ok: false, error: { code: 'not_found', message: `Unhandled ${method} ${sub}` } });
      } catch (e: any) {
        this.send(res, 500, { ok: false, error: { code: 'internal_error', message: e?.message || String(e) } });
      }
    });

    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    const port = (this.server.address() as AddressInfo).port;
    this.siteUrl = `http://127.0.0.1:${port}`;
    this.baseUrl = `${this.siteUrl}/api/agent/v1`;
    return this.baseUrl;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise((r) => this.server!.close(r));
    this.server = null;
  }
}
