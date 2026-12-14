// BartProxies MCP Server v2.0: full toolset, resources, and workflow prompts.
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Config } from './config.js';
import { ApiError, BartApi, type FetchLike } from './api.js';
import { recommendSetup, type ProductId, type UseCase } from './catalog-data.js';
import {
  PROXY_FORMATS,
  describeProxy,
  formatProxy,
  formatUsd,
  fromEntry,
  parseProxy,
  type ParsedProxy,
  type ProxyFormat,
  type ProxyProtocol,
} from './format.js';
import { BlockedAddressError, type AddressPolicy, type Lookup } from './netguard.js';
import { fetchViaProxy, ProxyFetchError } from './proxyclient.js';
import { log, redact } from './redact.js';
import { generateSnippet, type SnippetFramework } from './snippets.js';
import { SpendState } from './state.js';

export const VERSION = '2.1.0';

export interface ServerDeps {
  fetchImpl?: FetchLike;
  addressPolicy?: AddressPolicy;
  lookup?: Lookup;
}

const PRODUCTS = ['isp', 'subnet', 'ipv6', 'rotating_residential', 'mobile', 'captcha', 'vps', 'bare_metal'] as const;
const FINGERPRINTS = ['none', 'windows', 'macos', 'linux', 'android', 'ios'] as const;
const LATENCY_MODES = ['match', 'off'] as const;
const SERVER_ACTIONS = ['start', 'stop', 'reboot'] as const;
const USE_CASES = [
  'ai_agent_browsing',
  'web_scraping',
  'multi_account',
  'social_media',
  'sneakers_tickets',
  'serp_seo',
  'ad_verification',
  'geo_testing',
  'ipv6_high_scale',
  'captcha_solving',
  'bot_hosting',
  'general',
] as const;
const SNIPPET_FRAMEWORKS = [
  'curl',
  'python_requests',
  'python_httpx',
  'playwright',
  'puppeteer',
  'browser_use',
  'selenium',
  'node_fetch',
  'scrapy',
  'env',
] as const;

const ORDER_ID_RE = /^\d{6,14}$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

const INSTRUCTIONS = `BartProxies (https://bartproxies.com) provides dedicated Tier-1 Static ISP proxies (US/CA/UK/FR — AT&T, RCN, Cox, Comcast, Verizon/Frontier, Telus ULTRA/V1/V2/V3, DTAG UK, Orange FR; 0 fraud score, 100 Gbps, unlimited bandwidth, OS TCP/IP fingerprint emulation), full /24 ISP subnets, Native COX IPv6 /64 subnets ($34–$750/mo net), non-expiring Rotating Residential (150+ countries) and 4G/5G Mobile proxies, Captcha proxies, AMD EPYC VPS, 100 Gbps Bare Metal servers, and Dedicated Mac mini M4.

Pricing & discount codes:
- Eligible Static ISP, /24 Subnet, Rotating Residential, and 4G/5G Mobile orders & renewals automatically apply BART2026 (50% off) unless overridden by another valid coupon_code (e.g. a sponsor code) or opted out with coupon_code="none".
- Already net-priced products NEVER take the 50% code: Native COX IPv6, Captcha Proxies, VPS (whitelisted server code EPYC50 only), Bare Metal (whitelisted CANADA125 on Canada Metal plan_11 only), Mac Mini, and $4.99 1-hour trials.

Privacy & safety rules:
- Public catalog/stock tools expose boolean availability (in-stock yes/no) ONLY — never BartProxies IP ranges or stock counts.
- Proxy credentials are returned ONLY for orders this authenticated account has already purchased.
- NEVER spend money, switch auth/fingerprints, or reboot servers without the user's explicit go-ahead. Purchasing tools (buy_proxies, extend_order) return a quote preview when confirm is omitted/false; require confirm=true and max_total_usd >= quoted total after user confirmation.`;

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: { code, message: redact(message), ...extra } }, null, 2) }],
  };
}

function fromError(e: unknown): CallToolResult {
  if (e instanceof ApiError) {
    return fail(e.code, e.message, {
      ...(e.status ? { status: e.status } : {}),
      ...e.extra,
      ...(e.outcomeUnknown ? { outcomeUnknown: true } : {}),
    });
  }
  if (e instanceof BlockedAddressError) return fail('blocked_address', e.message);
  if (e instanceof ProxyFetchError) return fail(e.code, e.message);
  log('tool error:', e);
  return fail('error', (e as Error)?.message || String(e));
}

function safe<A>(fn: (args: A) => Promise<CallToolResult>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return await fn(args);
    } catch (e) {
      return fromError(e);
    }
  };
}

export function createServer(cfg: Config, deps: ServerDeps = {}): McpServer {
  const api = new BartApi(cfg, deps.fetchImpl);
  const state = new SpendState(cfg.stateDir, cfg.apiKey);
  const hasKey = Boolean(cfg.apiKey);
  const canWrite = hasKey && !cfg.readOnly;
  const topupPageUrl = `${cfg.siteUrl}/dashboard?topup=1`;
  const devKeysUrl = `${cfg.siteUrl}/dashboard/developers`;

  const server = new McpServer(
    { name: 'bartproxies', title: 'BartProxies', version: VERSION },
    { instructions: INSTRUCTIONS },
  );

  const limitsSnapshot = async () => {
    const sum = await state.summary();
    const dailyRemainingUsd =
      cfg.dailyLimitUsd > 0 ? Math.max(0, Math.round((cfg.dailyLimitUsd - sum.spentLast24hUsd) * 100) / 100) : null;
    return {
      apiKeyConfigured: hasKey,
      readOnly: cfg.readOnly,
      proxyFetchEnabled: !cfg.disableProxyFetch,
      maxOrderUsd: cfg.maxOrderUsd || null,
      dailyLimitUsd: cfg.dailyLimitUsd || null,
      spentLast24hUsd: sum.spentLast24hUsd,
      dailyRemainingUsd,
      pendingTransactions: sum.pending,
    };
  };

  async function resolveProxyTarget(args: {
    proxy?: string;
    order_id?: string;
    proxy_index?: number;
    protocol?: ProxyProtocol;
    country?: string;
    state?: string;
    city?: string;
    asn?: string;
    session?: 'rotating' | 'sticky' | 'custom';
    session_minutes?: number;
  }): Promise<{ parsed: ParsedProxy; source: string }> {
    if (args.proxy) {
      return { parsed: parseProxy(args.proxy, args.protocol ?? 'http'), source: 'direct_proxy_string' };
    }
    if (!args.order_id) {
      throw new Error('Provide either proxy (e.g. host:port:user:pass or http://...) or order_id.');
    }
    if (!hasKey) {
      throw new ApiError(
        401,
        'missing_api_key',
        `Looking up proxies by order_id requires BARTPROXIES_API_KEY. Pass a raw proxy string instead, or create a free key at ${devKeysUrl}.`,
      );
    }
    const res = await api.getProxies(args.order_id, {
      count: args.proxy_index !== undefined ? args.proxy_index + 1 : 1,
      country: args.country,
      state: args.state,
      city: args.city,
      asn: args.asn,
      session: args.session ?? 'sticky',
      sessionMinutes: args.session_minutes,
    });
    const list = Array.isArray(res?.proxies) ? res.proxies : [];
    if (!list.length) throw new Error(`Order ${args.order_id} returned no proxies.`);
    const idx = Math.max(0, Math.min(list.length - 1, args.proxy_index ?? 0));
    const proto: ProxyProtocol = args.protocol ?? (res?.protocol === 'socks5' ? 'socks5' : 'http');
    return { parsed: fromEntry(list[idx], proto), source: `order:${args.order_id}[${idx}]` };
  }

  async function guardAndSpend<T>(opts: {
    tool: string;
    idempotencyKey: string;
    quotedUsd: number;
    maxTotalUsd: number;
    execute: () => Promise<{ orderId: string | null; chargedUsd: number; result: T }>;
  }): Promise<CallToolResult> {
    if (opts.quotedUsd > opts.maxTotalUsd + 1e-9) {
      return fail(
        'exceeds_max_total',
        `Quoted price (${formatUsd(opts.quotedUsd)}) exceeds max_total_usd (${formatUsd(opts.maxTotalUsd)}). Confirm the price with the user before raising max_total_usd.`,
        { quotedUsd: opts.quotedUsd, maxTotalUsd: opts.maxTotalUsd },
      );
    }
    if (cfg.maxOrderUsd > 0 && opts.quotedUsd > cfg.maxOrderUsd + 1e-9) {
      return fail(
        'exceeds_local_order_cap',
        `Quoted price (${formatUsd(opts.quotedUsd)}) exceeds BARTPROXIES_MAX_ORDER_USD (${formatUsd(cfg.maxOrderUsd)}).`,
        { quotedUsd: opts.quotedUsd, maxOrderUsd: cfg.maxOrderUsd },
      );
    }

    const resv = await state.reserve(opts.idempotencyKey, opts.quotedUsd, opts.tool, cfg.dailyLimitUsd);
    if (resv.replay) {
      return ok({
        replayed: true,
        idempotencyKey: opts.idempotencyKey,
        ...(typeof resv.replay.result === 'object' && resv.replay.result ? (resv.replay.result as Record<string, unknown>) : { result: resv.replay.result }),
      });
    }
    if (resv.refused) {
      return fail(
        'daily_limit_exceeded',
        `This order (${formatUsd(opts.quotedUsd)}) would push 24h local spend (${formatUsd(resv.spent)}) over BARTPROXIES_DAILY_LIMIT_USD (${formatUsd(cfg.dailyLimitUsd)}).`,
        { quotedUsd: opts.quotedUsd, spentLast24hUsd: resv.spent, dailyLimitUsd: cfg.dailyLimitUsd },
      );
    }

    try {
      const done = await opts.execute();
      await state.complete(opts.idempotencyKey, done.chargedUsd, done.orderId, done.result);
      return ok({
        replayed: false,
        idempotencyKey: opts.idempotencyKey,
        ...(typeof done.result === 'object' && done.result ? (done.result as Record<string, unknown>) : { result: done.result }),
      });
    } catch (e) {
      if (e instanceof ApiError && e.outcomeUnknown) {
        return fail('outcome_unknown', e.message, {
          idempotencyKey: opts.idempotencyKey,
          retryGuidance: 'Retry with the EXACT SAME idempotency_key or call list_orders before placing a new order.',
        });
      }
      await state.release(opts.idempotencyKey);
      throw e;
    }
  }

  // ===========================================================================
  // 1. ZERO-KEY DISCOVERY, ADVISORY, COUPONS & LINKS
  // ===========================================================================

  server.registerTool(
    'list_products',
    {
      title: 'List BartProxies products, pricing & availability',
      description:
        'Browse BartProxies catalog (Static ISP, /24 Subnets, Native COX IPv6 /64, Rotating Residential, 4G/5G Mobile, Captcha, VPS, Bare Metal, plus Mac Mini & $4.99 Trial discovery). Shows both listPriceUsd and effectivePriceUsd (with automatic BART2026 50% off on eligible lines). Exposes in-stock yes/no ONLY — never IP ranges or stock counts. Works without an API key.',
      inputSchema: {
        product: z.enum(PRODUCTS).optional().describe('Filter to one product line.'),
        available_only: z.boolean().optional().describe('Hide sold-out or out-of-stock packages. Default false.'),
        refresh: z.boolean().optional().describe('Bypass the 60s catalog cache. Default false.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async ({ product, available_only, refresh }) => {
      const catalog = await api.getCatalog(product as ProductId | undefined, Boolean(refresh));
      const products = available_only
        ? catalog.products.map((p) => ({ ...p, packages: p.packages.filter((k) => k.available) })).filter((p) => p.packages.length > 0)
        : catalog.products;
      return ok({
        source: catalog.source,
        fetchedAt: catalog.fetchedAt,
        currency: catalog.currency,
        defaultPromoCode: catalog.defaultPromoCode,
        defaultPromoNote: catalog.defaultPromoNote,
        products,
        ...(!product ? { macMini: catalog.macMini, trial: catalog.trial } : {}),
        paymentMethods: catalog.paymentMethods,
        links: {
          website: cfg.siteUrl,
          mcp: `${cfg.siteUrl}/mcp`,
          developerApi: `${cfg.siteUrl}/developer-api`,
          apiKeys: devKeysUrl,
        },
      });
    }),
  );

  server.registerTool(
    'check_stock',
    {
      title: 'Check live in-stock availability (yes/no only)',
      description: 'Checks live in-stock yes/no status for BartProxies ISP, Subnet, IPv6, Captcha, VPS, and Bare Metal packages. Never exposes IP ranges or raw inventory counts. Works without an API key.',
      inputSchema: {
        product: z.enum(PRODUCTS).optional().describe('Optional product filter.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async ({ product }) => ok(await api.stock(product))),
  );

  server.registerTool(
    'recommend_proxies',
    {
      title: 'Recommend the best BartProxies setup for a workload',
      description:
        'Consultative advisor: matches your use case (AI browsing agents, scraping, multi-account, social media, sneakers/tickets, SERP/SEO, ad verification, geo testing, high-scale IPv6, captcha solving, or bot hosting), geography, scale, and budget to the best BartProxies product with real effective pricing (including BART2026 50% where eligible). Works without an API key.',
      inputSchema: {
        use_case: z.enum(USE_CASES).describe('Primary workload type.'),
        session_needs: z.enum(['static', 'rotating', 'mobile', 'ipv6', 'unsure']).optional().describe('Preferred IP session type.'),
        geography: z.string().max(40).optional().describe('Target region/country (e.g. "US", "CA", "UK", "FR", "global"). Default "US".'),
        scale: z.enum(['trial', 'starter', 'growth', 'bulk']).optional().describe('Expected scale. Default "starter".'),
        budget_usd: z.number().positive().max(1_000_000).optional().describe('Optional monthly/order budget hint in USD.'),
        needs_socks5: z.boolean().optional().describe('True if SOCKS5 is required.'),
        bandwidth_heavy: z.boolean().optional().describe('True if transferring heavy media/pages where unlimited bandwidth saves money.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async (args) => {
      const catalog = await api.getCatalog();
      const rec = recommendSetup(catalog, cfg.siteUrl, {
        useCase: args.use_case as UseCase,
        sessionNeeds: args.session_needs,
        geography: args.geography,
        scale: args.scale,
        budgetUsd: args.budget_usd,
        needsSocks5: args.needs_socks5,
        bandwidthHeavy: args.bandwidth_heavy,
      });
      return ok({
        catalogSource: catalog.source,
        apiKeyConfigured: hasKey,
        recommendation: rec,
        nextStep: hasKey
          ? 'Call quote_order then buy_proxies (with confirm=true and max_total_usd) to buy directly from wallet balance.'
          : `Create a free retail Agent API key ($0 min deposit) at ${devKeysUrl} for autonomous buying, or share recommendation.primary.pageUrl with the user.`,
      });
    }),
  );

  server.registerTool(
    'quote_order',
    {
      title: 'Quote exact BartProxies price (new order or extension + coupon)',
      description:
        'Returns exact USD pricing, live availability, and coupon breakdown for a new order (public) or order extension (pass order_id, requires API key). On eligible ISP/Subnet/Rotating/Mobile plans, BART2026 (50% off) is applied automatically when coupon_code is omitted; pass another coupon_code to override or "none" for list price. IPv6, Captcha, VPS, and Bare Metal reject 50% codes server-side.',
      inputSchema: {
        product: z.enum(PRODUCTS).optional().describe('Product id for a new order.'),
        plan_id: z.string().max(64).optional().describe('planId from list_products (e.g. "plan_7", "plan_ipv6_100").'),
        package_id: z.string().max(64).optional().describe('packageId from list_products (e.g. "monthly_25", "subplan_2").'),
        order_id: z.string().regex(ORDER_ID_RE).optional().describe('Existing orderId to quote an extension/top-up (requires API key).'),
        coupon_code: z.string().max(64).optional().describe('Optional promo code override (omit for automatic BART2026 on eligible lines; pass "none" for list price).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async (args) => {
      if (args.order_id) {
        return ok(await api.quote({ orderId: args.order_id, planId: args.plan_id, packageId: args.package_id, couponCode: args.coupon_code }));
      }
      if (!args.product || !args.plan_id || !args.package_id) {
        return fail('missing_fields', 'Provide product, plan_id, and package_id (or order_id for an extension quote).');
      }
      return ok(await api.quote({ product: args.product, planId: args.plan_id, packageId: args.package_id, couponCode: args.coupon_code }));
    }),
  );

  server.registerTool(
    'preview_coupon',
    {
      title: 'Validate a BartProxies promo/discount code',
      description:
        'Tests whether a BartProxies discount code (e.g. BART2026, EPYC50 on VPS, CANADA125 on Canada Metal plan_11, or a sponsor code) is valid for a given product/plan/package and returns the exact discount and net price. Works without an API key for product-wide codes.',
      inputSchema: {
        coupon_code: z.string().min(1).max(64).describe('Discount code to test.'),
        product: z.enum(PRODUCTS).describe('Product id.'),
        plan_id: z.string().min(1).max(64).describe('planId from list_products.'),
        package_id: z.string().min(1).max(64).describe('packageId from list_products.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async ({ coupon_code, product, plan_id, package_id }) =>
      ok(await api.previewCoupon({ couponCode: coupon_code.trim(), product, planId: plan_id, packageId: package_id })),
    ),
  );

  server.registerTool(
    'list_server_templates',
    {
      title: 'List allowed OS templates for VPS and Bare Metal servers',
      description: 'Returns valid OS template IDs and names required when purchasing a BartProxies VPS or Bare Metal server. Works without an API key.',
      inputSchema: {
        kind: z.enum(['vps', 'bare_metal']).optional().describe('Filter to "vps" or "bare_metal".'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async ({ kind }) => ok(await api.templates(kind))),
  );

  server.registerTool(
    'get_checkout_link',
    {
      title: 'Get direct BartProxies product page & checkout link',
      description: 'Returns the exact BartProxies landing page URL for a product/plan, plus whether BART2026 (50% off) applies at website checkout. Works without an API key.',
      inputSchema: {
        product: z.enum([...PRODUCTS, 'mac_mini', 'trial']).describe('Product line.'),
        plan_id: z.string().max(64).optional().describe('Optional planId (e.g. "plan_15" for Cox, "plan_108" for Telus ULTRA).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    safe(async ({ product, plan_id }) => {
      const base = cfg.siteUrl;
      let url = `${base}/#pricing-section`;
      if (product === 'ipv6') url = `${base}/plans/ipv6`;
      else if (product === 'rotating_residential') url = `${base}/plans/rotating-residential`;
      else if (product === 'captcha') url = `${base}/plans/captcha`;
      else if (product === 'vps') url = `${base}/plans/servers`;
      else if (product === 'bare_metal') url = `${base}/plans/servers?tab=1`;
      else if (product === 'mac_mini') url = `${base}/mac-mini`;
      else if (product === 'subnet') {
        if (plan_id === 'plan_11') url = `${base}/plans/cox`;
        else if (plan_id === 'plan_8') url = `${base}/plans/comcast`;
        else if (plan_id && ['plan_9', 'plan_13', 'plan_14', 'plan_15'].includes(plan_id)) url = `${base}/plans/telus`;
        else url = `${base}/plans/subnet`;
      } else if (product === 'isp') {
        if (plan_id === 'plan_15') url = `${base}/plans/cox`;
        else if (plan_id === 'plan_13') url = `${base}/plans/comcast`;
        else if (plan_id === 'plan_14') url = `${base}/plans/native`;
        else if (plan_id && ['plan_105', 'plan_106', 'plan_107', 'plan_108'].includes(plan_id)) url = `${base}/plans/telus`;
      }
      const eligible50 = ['isp', 'subnet', 'rotating_residential', 'mobile'].includes(product) && plan_id !== 'plan_3' && plan_id !== 'plan_7';
      return ok({
        url,
        topupUrl: topupPageUrl,
        apiKeysUrl: devKeysUrl,
        couponHint: eligible50
          ? 'Use code BART2026 at website checkout for 50% off (auto-applied when buying via MCP/Agent API).'
          : product === 'vps'
            ? 'VPS is already net-priced (EPYC50 applies when active; BART2026 does not apply).'
            : product === 'bare_metal'
              ? 'Bare Metal is already net-priced (CANADA125 applies to Canada Metal plan_11 when active; BART2026 does not apply).'
              : 'Already net-priced — no 50% coupon applies.',
      });
    }),
  );

  server.registerTool(
    'get_spending_limits',
    {
      title: 'Check local MCP spending caps and auth mode',
      description: 'Reports whether BARTPROXIES_API_KEY is configured, read-only mode, local per-order/24h limits, 24h spend, and remaining local allowance.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    safe(async () => ok(await limitsSnapshot())),
  );

  // ===========================================================================
  // 2. FREE DIAGNOSTICS (USER-SUPPLIED IPS/PROXIES ONLY), PROXY EXECUTION & SNIPPETS
  // ===========================================================================

  server.registerTool(
    'audit_proxies',
    {
      title: 'Batch-test up to 10 user-supplied proxies',
      description: 'Tests up to 10 user-supplied proxies (host:port:user:pass, user:pass@host:port, or http/socks5 URLs) via BartProxies public proxy tester for live status, latency (ping), exit IP, country, city, and ISP. Only tests proxies you supply; credentials are never stored. Works without an API key.',
      inputSchema: {
        proxies: z.array(z.string().min(3).max(512)).min(1).max(10).describe('1 to 10 proxy strings to test.'),
        protocol: z.enum(['http', 'https', 'socks4', 'socks5']).optional().describe('Default protocol when string has no scheme. Default "http".'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async ({ proxies, protocol }) => {
      const results = await Promise.all(
        proxies.map(async (raw) => {
          try {
            const p = parseProxy(raw, protocol === 'socks5' ? 'socks5' : 'http');
            const r = await api.testProxyRemote({
              host: p.host,
              port: p.port,
              username: p.username ?? undefined,
              password: p.password ?? undefined,
              protocol: protocol ?? p.protocol,
            });
            return { proxy: describeProxy(p), ...r };
          } catch (e: any) {
            return { proxy: 'invalid_proxy', ok: false, error: redact(e?.message || String(e)) };
          }
        }),
      );
      const working = results.filter((r) => r.ok).length;
      return ok({ total: results.length, working, failed: results.length - working, results });
    }),
  );

  server.registerTool(
    'lookup_ip',
    {
      title: 'RDAP & reverse DNS lookup for a user-supplied public IP',
      description: 'Inspects RDAP registration, owning organization, CIDR block, and reverse DNS for any public IPv4/IPv6 you supply. Rejects private/metadata IPs; never touches BartProxies pools. Works without an API key.',
      inputSchema: { ip: z.string().max(64).describe('Public IPv4 or IPv6 address to inspect.') },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async ({ ip }) => ok(await api.lookupIp(ip.trim()))),
  );

  server.registerTool(
    'check_ip_blacklist',
    {
      title: 'Check a user-supplied public IPv4 against DNSBL blacklists',
      description: 'Checks whether a user-supplied public IPv4 address appears on Spamhaus ZEN, SpamCop, Barracuda, SORBS, or CBL. Works without an API key.',
      inputSchema: { ip: z.string().regex(IPV4_RE).describe('Public IPv4 address to audit.') },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async ({ ip }) => ok(await api.checkIpBlacklist(ip.trim()))),
  );

  server.registerTool(
    'lookup_asn',
    {
      title: 'Look up ASN holder and announced prefixes',
      description: 'Returns organization holder and sample announced prefixes for any user-supplied ASN (e.g. "AS7922") or public IP address. Works without an API key.',
      inputSchema: { query: z.string().min(1).max(64).describe('ASN (e.g. "AS7922") or public IP.') },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe(async ({ query }) => ok(await api.lookupAsn(query.trim()))),
  );

  if (!cfg.disableProxyFetch) {
    server.registerTool(
      'check_proxy',
      {
        title: 'Test a single proxy directly (exit IP, geo, latency, optional DNSBL)',
        description: 'Connects directly through a raw proxy string or one of YOUR OWN paid BartProxies orders to verify reachability, exit IP, geo/ASN, latency, and optional blacklist check. SSRF-protected.',
        inputSchema: {
          proxy: z.string().max(512).optional().describe('Raw proxy string (works without API key).'),
          order_id: z.string().regex(ORDER_ID_RE).optional().describe('Your paid BartProxies order_id (requires API key).'),
          proxy_index: z.number().int().min(0).max(9999).optional().describe('0-based index for static orders. Default 0.'),
          protocol: z.enum(['http', 'socks5']).optional().describe('Override protocol when string has no scheme.'),
          country: z.string().max(10).optional().describe('Rotating/mobile order: country code.'),
          city: z.string().max(64).optional().describe('Rotating/mobile order: city name/code.'),
          check_blacklist: z.boolean().optional().describe('Also run DNSBL check on exit IPv4. Default false.'),
        },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async (args) => {
        const { parsed, source } = await resolveProxyTarget(args);
        const res = await fetchViaProxy(parsed, {
          url: cfg.ipEchoUrl,
          method: 'GET',
          timeoutMs: Math.min(cfg.fetchTimeoutMs, 20_000),
          maxBytes: 32_768,
          policy: deps.addressPolicy,
          lookup: deps.lookup,
        });
        let geo: Record<string, unknown> = {};
        try { geo = JSON.parse(res.body); } catch { geo = { raw: res.body.slice(0, 300) }; }
        const exitIp = typeof geo.ip === 'string' ? geo.ip : null;
        const blacklist = args.check_blacklist && exitIp && IPV4_RE.test(exitIp)
          ? await api.checkIpBlacklist(exitIp).catch((e) => ({ error: redact(e) }))
          : undefined;
        return ok({
          ok: res.status >= 200 && res.status < 300,
          source,
          proxy: describeProxy(parsed),
          status: res.status,
          latencyMs: res.elapsedMs,
          exitIp,
          geo,
          ...(blacklist ? { blacklist } : {}),
        });
      }),
    );

    server.registerTool(
      'proxy_fetch',
      {
        title: 'Fetch a URL through a proxy (SSRF-guarded)',
        description:
          'Makes an HTTP(S) GET, HEAD, or POST request through a raw proxy string or your own paid BartProxies order (ISP, Subnet, COX IPv6, Rotating Residential, Mobile). Supports extract="raw"|"text"|"metadata" to return clean readable text/title for LLMs. Blocks private/loopback/metadata IPs after DNS resolution and never auto-follows redirects.',
        inputSchema: {
          url: z.string().url().describe('Target http:// or https:// URL.'),
          method: z.enum(['GET', 'HEAD', 'POST']).optional().describe('HTTP method. Default GET.'),
          headers: z.record(z.string(), z.string()).optional().describe('Optional HTTP headers.'),
          body: z.string().optional().describe('Optional POST body (max 1 MB).'),
          extract: z.enum(['raw', 'text', 'metadata']).optional().describe('HTML handling: "raw", "text" (clean readable text), or "metadata" (title + description).'),
          proxy: z.string().max(512).optional().describe('Raw proxy string (no key needed).'),
          order_id: z.string().regex(ORDER_ID_RE).optional().describe('Your paid BartProxies order_id (requires API key).'),
          proxy_index: z.number().int().min(0).max(9999).optional().describe('Static order: 0-based index. Default 0.'),
          protocol: z.enum(['http', 'socks5']).optional().describe('Override protocol.'),
          country: z.string().max(10).optional().describe('Rotating/mobile: 2-letter ISO country code.'),
          state: z.string().max(64).optional().describe('Rotating: state code.'),
          city: z.string().max(64).optional().describe('Rotating/mobile: city.'),
          asn: z.string().max(12).optional().describe('Rotating: ASN number.'),
          session: z.enum(['rotating', 'sticky', 'custom']).optional().describe('IPv6/rotating/mobile session type. Default "sticky".'),
          session_minutes: z.number().int().min(1).max(1440).optional().describe('Custom session TTL in minutes.'),
          timeout_ms: z.number().int().min(1000).max(120000).optional().describe('Optional timeout override in ms.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      safe(async (args) => {
        const { parsed, source } = await resolveProxyTarget(args);
        const res = await fetchViaProxy(parsed, {
          url: args.url,
          method: args.method ?? 'GET',
          headers: args.headers,
          body: args.body,
          extract: args.extract ?? 'raw',
          timeoutMs: Math.min(args.timeout_ms ?? cfg.fetchTimeoutMs, cfg.fetchTimeoutMs),
          maxBytes: cfg.fetchMaxBytes,
          policy: deps.addressPolicy,
          lookup: deps.lookup,
        });
        return ok({ source, proxy: describeProxy(parsed), ...res });
      }),
    );
  }

  server.registerTool(
    'generate_code_snippet',
    {
      title: 'Generate ready-to-run BartProxies integration code',
      description: 'Generates copy-paste integration snippets for curl, Python requests/httpx, Playwright, Puppeteer, browser-use, Selenium, Node undici fetch, Scrapy, or shell env vars — wired to a raw proxy string, your paid order, or a starter placeholder.',
      inputSchema: {
        framework: z.enum(SNIPPET_FRAMEWORKS).describe('Target language/framework.'),
        proxy: z.string().max(512).optional().describe('Raw proxy string.'),
        order_id: z.string().regex(ORDER_ID_RE).optional().describe('Your paid BartProxies order_id (requires API key).'),
        proxy_index: z.number().int().min(0).max(9999).optional().describe('Static order: 0-based index.'),
        protocol: z.enum(['http', 'socks5']).optional().describe('Proxy protocol.'),
        target_url: z.string().url().optional().describe('Example target URL.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    safe(async (args) => {
      let parsed: ParsedProxy;
      let usingPlaceholder = false;
      if (args.proxy || args.order_id) {
        parsed = (await resolveProxyTarget(args)).parsed;
      } else {
        usingPlaceholder = true;
        parsed = {
          protocol: args.protocol ?? 'http',
          host: 'proxy.bartproxies.com',
          port: 8080,
          username: 'YOUR_BART_USERNAME',
          password: 'YOUR_BART_PASSWORD',
        };
      }
      return ok({ ...generateSnippet(args.framework as SnippetFramework, parsed, args.target_url), usingPlaceholder });
    }),
  );

  // ===========================================================================
  // 3. AUTHENTICATED READ TOOLS (requires BARTPROXIES_API_KEY)
  // ===========================================================================

  if (hasKey) {
    server.registerTool(
      'get_balance',
      {
        title: 'Get BartProxies wallet balance & key limits',
        description: 'Returns your wallet balance, per-key server limits, today spend, top-up link, and local MCP spending caps.',
        inputSchema: {},
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async () => {
        const [bal, localLimits] = await Promise.all([api.balance(), limitsSnapshot()]);
        return ok({ ...bal, localLimits });
      }),
    );

    server.registerTool(
      'get_transactions',
      {
        title: 'Get BartProxies wallet transaction history',
        description: 'Returns recent wallet credits, debits, and refunds.',
        inputSchema: { limit: z.number().int().min(1).max(200).optional().describe('Max entries (1–200, default 50).') },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ limit }) => ok(await api.transactions(limit))),
    );

    server.registerTool(
      'get_topup_link',
      {
        title: 'Get link to add funds to BartProxies wallet',
        description: 'Returns the dashboard Add Balance URL so the user can top up by card (Stripe) or crypto.',
        inputSchema: {},
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async () => ok(await api.topup())),
    );

    server.registerTool(
      'list_orders',
      {
        title: 'List all BartProxies orders on your account',
        description: 'Lists every proxy and server order on your account (both website and Agent API orders), newest first, with expiry alerts.',
        inputSchema: {
          product: z.enum([...PRODUCTS, 'mac_mini']).optional().describe('Filter by product.'),
        },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ product }) => {
        const res = await api.listOrders(product);
        const orders = Array.isArray(res?.orders) ? res.orders : [];
        const expiringSoonCount = orders.filter((o: any) => o.expiringSoon && !o.expired).length;
        return ok({ orders, expiringSoonCount });
      }),
    );

    server.registerTool(
      'get_order',
      {
        title: 'Get live status, expiry, usage, auth & fingerprint of one order',
        description: 'Returns live upstream status for one of your paid orders (ISP/Subnet/IPv6/Captcha real expiry + auth + OS fingerprint/latency; Rotating/Mobile GB used & left; VPS/Bare Metal live power state & IP).',
        inputSchema: { order_id: z.string().regex(ORDER_ID_RE).describe('Numeric orderId from list_orders or buy_proxies.') },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ order_id }) => ok(await api.getOrder(order_id))),
    );

    server.registerTool(
      'get_proxies',
      {
        title: 'Get proxy credentials for YOUR OWN paid order',
        description:
          'Returns proxies for an order you already paid for. Static ISP/Subnet/Captcha: all assigned IPs. Native COX IPv6: rotating endpoint or up to 1,000 unique sticky /64 session lines. Rotating Residential/Mobile: geo-targeted rotating or sticky gateway endpoints. Supports host:port:user:pass, user:pass@host:port, url, playwright, or json output.',
        inputSchema: {
          order_id: z.string().regex(ORDER_ID_RE).describe('Your paid proxy orderId.'),
          format: z.enum(PROXY_FORMATS).optional().describe('Output format. Default "host:port:user:pass".'),
          count: z.number().int().min(1).max(1000).optional().describe('IPv6 sticky or rotating/mobile: number of lines to generate (1–1000).'),
          country: z.string().max(10).optional().describe('Rotating/mobile: 2-letter ISO code (e.g. "US", "GB") or "global".'),
          state: z.string().max(64).optional().describe('Rotating: state/region.'),
          city: z.string().max(64).optional().describe('Rotating/mobile: city.'),
          asn: z.string().max(12).optional().describe('Rotating: ASN number.'),
          session: z.enum(['rotating', 'sticky', 'custom']).optional().describe('IPv6 (rotating|sticky) or rotating/mobile (rotating|sticky|custom).'),
          session_minutes: z.number().int().min(1).max(1440).optional().describe('Rotating/mobile custom session TTL in minutes.'),
        },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async (args) => {
        const res = await api.getProxies(args.order_id, {
          count: args.count,
          country: args.country,
          state: args.state,
          city: args.city,
          asn: args.asn,
          session: args.session,
          sessionMinutes: args.session_minutes,
        });
        const proto: ProxyProtocol = res?.protocol === 'socks5' ? 'socks5' : 'http';
        const fmt: ProxyFormat = args.format ?? 'host:port:user:pass';
        const formatted = (Array.isArray(res?.proxies) ? res.proxies : []).map((e: any) => formatProxy(fromEntry(e, proto), fmt));
        return ok({ ...res, format: fmt, proxies: formatted });
      }),
    );

    server.registerTool(
      'get_server_status',
      {
        title: 'Get live power state and IP of your VPS or Bare Metal server',
        description: 'Returns live power state and primary IP for one of your paid VPS or Bare Metal orders.',
        inputSchema: { order_id: z.string().regex(ORDER_ID_RE).describe('Your paid VPS or Bare Metal orderId.') },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ order_id }) => ok(await api.getServerStatus(order_id))),
    );

    server.registerTool(
      'get_billing_settings',
      {
        title: 'Get wallet balance, saved cards, Auto Top-Up settings & caps',
        description: 'Returns your current wallet balance, masked saved Stripe cards (brand, last4, expiry), Auto Top-Up settings (enabled, mode, trigger, per-charge/daily/monthly caps), today/month top-up spend, and available top-up methods (card link, saved card, crypto, x402).',
        inputSchema: {},
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async () => ok(await api.getBilling())),
    );

    server.registerTool(
      'list_payment_methods',
      {
        title: 'List saved Stripe cards on your account',
        description: 'Lists masked saved Stripe cards (id, brand, last4, expMonth, expYear, isDefault). Never exposes raw card numbers or PII.',
        inputSchema: {},
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async () => ok(await api.listPaymentMethods())),
    );

    server.registerTool(
      'check_topup_status',
      {
        title: 'Check settlement status of a card or crypto wallet top-up',
        description: 'Checks live settlement status of a card (pi_...) or crypto (24-char orderId) top-up from create_topup_payment and returns updated wallet balance.',
        inputSchema: { payment_id: z.string().min(4).max(128).describe('Payment ID returned by create_topup_payment.') },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ payment_id }) => ok(await api.getTopupStatus(payment_id))),
    );
  }

  // ===========================================================================
  // 4. AUTHENTICATED SPENDING & MUTATING TOOLS (authenticated + NOT read-only)
  // ===========================================================================

  if (canWrite) {
    server.registerTool(
      'buy_proxies',
      {
        title: 'Buy BartProxies proxies or servers from wallet balance',
        description:
          'Purchases Static ISP, /24 Subnet, Native COX IPv6 /64, Rotating Residential, Mobile, Captcha, VPS, or Bare Metal from your BartProxies wallet balance. Automatically applies BART2026 (50% off) on eligible ISP/Subnet/Rotating/Mobile plans unless overridden by coupon_code. SAFETY: Without confirm=true, returns a live quote preview without spending. With confirm=true, requires max_total_usd >= quoted total and enforces local + server spend caps and Idempotency-Key.',
        inputSchema: {
          product: z.enum(PRODUCTS).describe('Product line.'),
          plan_id: z.string().min(1).max(64).describe('planId from list_products (e.g. "plan_7", "plan_ipv6_100").'),
          package_id: z.string().min(1).max(64).describe('packageId from list_products (e.g. "monthly_25", "subplan_2").'),
          coupon_code: z.string().max(64).optional().describe('Optional promo code override (omit for auto BART2026 on eligible plans; "EPYC50" for VPS; "CANADA125" for CA Metal plan_11; "none" for list price).'),
          template_id: z.number().int().positive().optional().describe('Required for vps and bare_metal: OS template ID from list_server_templates.'),
          auto_renew: z.boolean().optional().describe('Optional: enable wallet auto-renew (24h before expiry) on eligible >=7d plans. Omit to use account default.'),
          max_total_usd: z.number().positive().optional().describe('Required with confirm=true: hard USD ceiling.'),
          confirm: z.boolean().optional().describe('Must be true to actually debit wallet and provision. Omit/false for dry-run quote.'),
          idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional().describe('Optional idempotency key (auto-generated if omitted). Reuse on retries.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      safe(async (args) => {
        const quote = await api.quote({
          product: args.product,
          planId: args.plan_id,
          packageId: args.package_id,
          couponCode: args.coupon_code,
        });
        const totalUsd = Number(quote.totalUsd);

        if (!args.confirm) {
          const [bal, limits] = await Promise.all([api.balance().catch(() => null), limitsSnapshot()]);
          return ok({
            dryRun: true,
            message: 'Quote preview only — nothing purchased. Confirm item, coupon, and totalUsd with the user, then call buy_proxies again with confirm=true and max_total_usd >= totalUsd.',
            quote,
            ...(bal ? { walletBalanceUsd: bal.balanceUsd, balanceSufficient: bal.balanceUsd >= totalUsd, topupUrl: bal.topupUrl } : {}),
            localLimits: limits,
          });
        }
        if (args.max_total_usd === undefined) return fail('missing_max_total', 'max_total_usd is required when confirm=true.');
        if (!quote.purchasable) return fail('unavailable', quote.reason || 'That package is currently unavailable.');
        if ((args.product === 'vps' || args.product === 'bare_metal') && !args.template_id) {
          return fail('template_required', `template_id is required to purchase a ${args.product}. Call list_server_templates(kind="${args.product}") first.`);
        }

        const idemKey = args.idempotency_key || `mcp-buy-${randomUUID()}`;
        return guardAndSpend({
          tool: 'buy_proxies',
          idempotencyKey: idemKey,
          quotedUsd: totalUsd,
          maxTotalUsd: args.max_total_usd,
          execute: async () => {
            const res = await api.createOrder(
              {
                product: args.product,
                planId: args.plan_id,
                packageId: args.package_id,
                couponCode: args.coupon_code,
                templateId: args.template_id,
                autoRenew: args.auto_renew,
                maxTotalUsd: args.max_total_usd,
              },
              idemKey,
            );
            return {
              orderId: res?.order?.orderId ?? null,
              chargedUsd: Number(res?.chargedUsd ?? totalUsd),
              result: res,
            };
          },
        });
      }),
    );

    server.registerTool(
      'extend_order',
      {
        title: 'Extend a monthly order (+30d) or top up residential/mobile GB',
        description:
          'Extends an existing ISP, Subnet, COX IPv6, Captcha, VPS, or Bare Metal order by another period, or adds GB to a Rotating Residential/Mobile order from wallet balance. Automatically keeps BART2026 50% off on eligible lines. Without confirm=true, returns a dry-run renewal quote only.',
        inputSchema: {
          order_id: z.string().regex(ORDER_ID_RE).describe('OrderId to extend/top-up.'),
          plan_id: z.string().max(64).optional().describe('Rotating/mobile only: optional planId override.'),
          package_id: z.string().max(64).optional().describe('Rotating/mobile only: optional GB packageId to add.'),
          coupon_code: z.string().max(64).optional().describe('Optional promo code override.'),
          max_total_usd: z.number().positive().optional().describe('Required with confirm=true: hard USD ceiling.'),
          confirm: z.boolean().optional().describe('Must be true to actually charge and extend.'),
          idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional().describe('Optional idempotency key.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      safe(async (args) => {
        const dry = await api.extendOrder(args.order_id, {
          planId: args.plan_id,
          packageId: args.package_id,
          couponCode: args.coupon_code,
          dryRun: true,
        });
        const quote = dry.quote;
        const totalUsd = Number(quote.totalUsd);

        if (!args.confirm) {
          const [bal, limits] = await Promise.all([api.balance().catch(() => null), limitsSnapshot()]);
          return ok({
            dryRun: true,
            message: 'Extension preview only — not charged. Confirm with user then call extend_order with confirm=true and max_total_usd >= totalUsd.',
            quote,
            ...(bal ? { walletBalanceUsd: bal.balanceUsd, balanceSufficient: bal.balanceUsd >= totalUsd, topupUrl: bal.topupUrl } : {}),
            localLimits: limits,
          });
        }
        if (args.max_total_usd === undefined) return fail('missing_max_total', 'max_total_usd is required when confirm=true.');

        const idemKey = args.idempotency_key || `mcp-ext-${randomUUID()}`;
        return guardAndSpend({
          tool: 'extend_order',
          idempotencyKey: idemKey,
          quotedUsd: totalUsd,
          maxTotalUsd: args.max_total_usd,
          execute: async () => {
            const res = await api.extendOrder(
              args.order_id,
              {
                planId: args.plan_id,
                packageId: args.package_id,
                couponCode: args.coupon_code,
                maxTotalUsd: args.max_total_usd,
                dryRun: false,
              },
              idemKey,
            );
            return { orderId: args.order_id, chargedUsd: Number(res?.chargedUsd ?? totalUsd), result: res };
          },
        });
      }),
    );

    server.registerTool(
      'set_auth',
      {
        title: 'Switch ISP/Subnet/IPv6/Captcha auth to HTTP user:pass or SOCKS5',
        description: 'Generates fresh HTTP(S) ("user") or SOCKS5 ("socks") username/password credentials on an existing ISP, Subnet, IPv6, or Captcha order.',
        inputSchema: {
          order_id: z.string().regex(ORDER_ID_RE).describe('Your paid orderId.'),
          auth_type: z.enum(['user', 'socks']).describe('"user" for HTTP(S) or "socks" for SOCKS5.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      safe(async ({ order_id, auth_type }) => ok(await api.setAuth(order_id, { authType: auth_type }))),
    );

    server.registerTool(
      'whitelist_ip',
      {
        title: 'Switch ISP/Subnet/IPv6/Captcha order to IP whitelist authentication',
        description: 'Switches your paid ISP, Subnet, IPv6, or Captcha order to IP-whitelisted auth with 1 to 20 IPv4 addresses (replaces existing whitelist).',
        inputSchema: {
          order_id: z.string().regex(ORDER_ID_RE).describe('Your paid orderId.'),
          ips: z.array(z.string().regex(IPV4_RE)).min(1).max(20).describe('1 to 20 IPv4 addresses to authorize.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ order_id, ips }) => ok(await api.setAuth(order_id, { authType: 'ip', ips }))),
    );

    server.registerTool(
      'set_fingerprint',
      {
        title: 'Set OS TCP/IP fingerprint emulation & latency matching (ISP / Subnet / IPv6)',
        description:
          'Configures BartProxies OS TCP/IP fingerprint emulation (windows, macos, linux, android, ios, or none) and/or latency matching (match or off) on your paid ISP, Subnet, or COX IPv6 order without dropping open connections or changing credentials.',
        inputSchema: {
          order_id: z.string().regex(ORDER_ID_RE).describe('Your paid ISP, Subnet, or IPv6 orderId.'),
          fingerprint: z.enum(FINGERPRINTS).optional().describe('OS TCP/IP stack profile to emulate.'),
          latency: z.enum(LATENCY_MODES).optional().describe('Latency matching mode ("match" or "off").'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ order_id, fingerprint, latency }) => {
        if (!fingerprint && !latency) return fail('bad_request', 'Provide fingerprint and/or latency.');
        return ok(await api.setFingerprint(order_id, { fingerprint, latency }));
      }),
    );

    server.registerTool(
      'control_server_power',
      {
        title: 'Start, stop, or reboot your VPS or Bare Metal server',
        description: 'Sends a start, stop, or reboot power action to one of your paid BartProxies VPS or Bare Metal servers. Requires confirm=true.',
        inputSchema: {
          order_id: z.string().regex(ORDER_ID_RE).describe('Your paid VPS or Bare Metal orderId.'),
          action: z.enum(SERVER_ACTIONS).describe('"start", "stop", or "reboot".'),
          confirm: z.boolean().describe('Must be true to execute the power action.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      safe(async ({ order_id, action, confirm }) => {
        if (!confirm) return fail('confirmation_required', `Confirm with the user before sending "${action}" to server ${order_id}, then pass confirm=true.`);
        return ok(await api.controlServerPower(order_id, action));
      }),
    );

    server.registerTool(
      'set_auto_renew',
      {
        title: 'Enable or disable wallet auto-renew on a paid order',
        description: 'Toggles BartProxies wallet auto-renew (automatically renews 24 hours before expiry from wallet balance, synced with your Dashboard toggle) on any 7+ day non-subscription ISP, /24 Subnet, COX IPv6, Captcha, VPS, or Bare Metal order.',
        inputSchema: {
          order_id: z.string().regex(ORDER_ID_RE).describe('Paid orderId from list_orders.'),
          enabled: z.boolean().describe('true to enable wallet auto-renew, false to turn it off.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ order_id, enabled }) => ok(await api.setAutoRenew(order_id, enabled))),
    );

    server.registerTool(
      'get_add_card_link',
      {
        title: 'Generate a 1-click PCI-safe Stripe link to save a card',
        description: 'Generates a 60-minute secure BartProxies + Stripe Elements URL where the user saves their card directly with Stripe (NEVER ask for card numbers in chat). Can optionally pre-check Auto Top-Up with suggested caps.',
        inputSchema: {
          enable_auto_topup: z.boolean().optional().describe('Pre-check "Enable Auto Top-Up with this card" on the hosted card page.'),
          mode: z.enum(['fixed_amount', 'exact_shortfall']).optional(),
          topup_amount_usd: z.number().min(5).max(1000).optional(),
          max_single_topup_usd: z.number().min(5).max(1000).optional(),
          daily_limit_usd: z.number().min(5).max(5000).optional(),
          monthly_limit_usd: z.number().min(5).max(25000).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      safe(async (args) => ok(await api.createAddCardLink({
        enableAutoTopup: args.enable_auto_topup === true,
        autoTopupDefaults: (args.mode || args.topup_amount_usd || args.max_single_topup_usd || args.daily_limit_usd || args.monthly_limit_usd)
          ? {
            mode: args.mode,
            topupAmountUsd: args.topup_amount_usd,
            maxSingleTopupUsd: args.max_single_topup_usd,
            dailyLimitUsd: args.daily_limit_usd,
            monthlyLimitUsd: args.monthly_limit_usd,
          }
          : null,
      }))),
    );

    server.registerTool(
      'manage_payment_method',
      {
        title: 'Set default saved card or remove a saved card',
        description: 'Switches the default saved Stripe card or removes a card from your account (requires confirm=true to remove).',
        inputSchema: {
          action: z.enum(['set_default', 'remove']),
          payment_method_id: z.string().regex(/^pm_[A-Za-z0-9_]{6,100}$/).describe('Stripe payment method ID (pm_...) from list_payment_methods.'),
          confirm: z.boolean().optional().describe('Must be true when action="remove".'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      safe(async ({ action, payment_method_id, confirm }) => {
        if (action === 'set_default') return ok(await api.setDefaultPaymentMethod(payment_method_id));
        if (!confirm) return fail('confirmation_required', 'Confirm with the user before removing a saved card, then pass confirm=true.');
        return ok(await api.removePaymentMethod(payment_method_id, true));
      }),
    );

    server.registerTool(
      'configure_auto_topup',
      {
        title: 'Enable, disable, or tune Auto Top-Up settings and spend caps',
        description: 'Controls Auto Top-Up settings (on/off, fixed_amount vs exact_shortfall, topup_amount_usd, max_single_topup_usd, daily_limit_usd, monthly_limit_usd, trigger_below_usd, default_payment_method_id). Enabling requires a saved card and confirm=true after user approval.',
        inputSchema: {
          auto_topup_enabled: z.boolean().optional(),
          mode: z.enum(['fixed_amount', 'exact_shortfall']).optional(),
          topup_amount_usd: z.number().min(5).max(1000).optional(),
          max_single_topup_usd: z.number().min(5).max(1000).optional(),
          daily_limit_usd: z.number().min(5).max(5000).optional(),
          monthly_limit_usd: z.number().min(5).max(25000).optional(),
          trigger_below_usd: z.number().min(0).max(500).optional(),
          default_payment_method_id: z.string().max(100).optional(),
          default_auto_renew_new_orders: z.boolean().optional().describe('If true, new eligible >=7d MCP orders automatically enable wallet auto-renew.'),
          confirm: z.boolean().optional().describe('Required (true) when enabling auto_topup_enabled=true.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      safe(async (args) => ok(await api.updateBillingSettings({
        ...(args.auto_topup_enabled !== undefined ? { autoTopupEnabled: args.auto_topup_enabled } : {}),
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.topup_amount_usd !== undefined ? { topupAmountUsd: args.topup_amount_usd } : {}),
        ...(args.max_single_topup_usd !== undefined ? { maxSingleTopupUsd: args.max_single_topup_usd } : {}),
        ...(args.daily_limit_usd !== undefined ? { dailyLimitUsd: args.daily_limit_usd } : {}),
        ...(args.monthly_limit_usd !== undefined ? { monthlyLimitUsd: args.monthly_limit_usd } : {}),
        ...(args.trigger_below_usd !== undefined ? { triggerBelowUsd: args.trigger_below_usd } : {}),
        ...(args.default_payment_method_id !== undefined ? { defaultPaymentMethodId: args.default_payment_method_id } : {}),
        ...(args.default_auto_renew_new_orders !== undefined ? { defaultAutoRenewNewOrders: args.default_auto_renew_new_orders } : {}),
        confirm: args.confirm === true,
      }))),
    );

    server.registerTool(
      'create_topup_payment',
      {
        title: 'Top up BartProxies wallet via 1-click card link, crypto invoice, or saved card',
        description: 'Tops up your wallet ($5–$1000). method="card" returns a 1-click Stripe payment page (Card, Apple Pay, Google Pay, Link, CashApp). method="crypto" returns a live crypto payment URL + direct on-chain deposit address (USDC on POLYGON/ARBITRUM/ETH/BSC/AVALANCHE, USDT on TRON/ARBITRUM/SOL/POLYGON/BSC/ETH/TON, BTC, ETH, SOL, LTC, XMR). method="saved_card" charges your default saved card off-session (dry-run preview unless confirm=true AND max_total_usd >= amount_usd).',
        inputSchema: {
          amount_usd: z.number().min(5).max(1000).describe('Top-up amount in USD ($5–$1000).'),
          method: z.enum(['card', 'crypto', 'saved_card']).optional().describe('Default "card".'),
          currency: z.string().max(16).optional().describe('For crypto: USDT, USDC, BTC, ETH, SOL, LTC, XMR, etc.'),
          network: z.string().max(24).optional().describe('For crypto: POLYGON, ARBITRUM, TRON, SOL, ETH, BSC, TON, AVALANCHE, BTC, LTC, XMR, etc.'),
          save_card: z.boolean().optional().describe('For card: save card on Stripe for future instant/auto top-ups (default true).'),
          payment_method_id: z.string().max(100).optional().describe('For saved_card: optional specific pm_... ID.'),
          confirm: z.boolean().optional().describe('Required (true) to execute method="saved_card".'),
          max_total_usd: z.number().positive().optional().describe('Required (>= amount_usd) to execute method="saved_card".'),
          idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      safe(async (args) => {
        const method = args.method ?? 'card';
        const idemKey = args.idempotency_key || `mcp-topup-${randomUUID()}`;
        return ok(await api.createTopupPayment(
          {
            amountUsd: args.amount_usd,
            method,
            currency: args.currency,
            network: args.network,
            saveCard: args.save_card !== false,
            paymentMethodId: args.payment_method_id,
            confirm: args.confirm === true,
            maxTotalUsd: args.max_total_usd,
          },
          method === 'saved_card' && args.confirm === true ? idemKey : undefined,
        ));
      }),
    );
  }

  // ===========================================================================
  // 5. MCP RESOURCES
  // ===========================================================================

  server.registerResource(
    'catalog',
    'bartproxies://catalog',
    { title: 'Live BartProxies Catalog', description: 'Live products, effective pricing (incl. BART2026 50% on eligible lines), and boolean availability.', mimeType: 'application/json' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(await api.getCatalog(), null, 2) }] }),
  );

  server.registerResource(
    'pricing',
    'bartproxies://pricing',
    { title: 'BartProxies Pricing & BART2026 Rules', description: 'Summary of BartProxies list vs effective prices and coupon eligibility by product.', mimeType: 'text/markdown' },
    async (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'text/markdown',
        text: [
          '# BartProxies Pricing & Standard 50% Promo (`BART2026`)',
          '',
          '## Auto-applies `BART2026` (50% off) via MCP/Agent API',
          '- **Static ISP Fresh** (AT&T, RCN, Cox, Comcast, Verizon/Frontier, Telus ULTRA/V1/V2/V3, DTAG UK, Orange FR): $75/$145/$280 list -> **$37.50 / $72.50 / $140** (25/50/100 IPs, 30 days, unlimited bandwidth)',
          '- **Full /24 ISP Subnets**: $800/$1,600/$3,200 list -> **$400 / $800 / $1,600** (255/510/1,020 IPs, 30 days)',
          '- **Rotating Residential** (150+ countries, non-expiring GB): $30–$16,000 list -> **$15 (2 GB) to $8,000 (10 TB)**',
          '- **4G/5G Mobile** (non-expiring GB): $40–$21,000 list -> **$20 (2 GB) to $10,500 (10 TB)**',
          '',
          '## Already Net-Priced (NO 50% Code Applies)',
          '- **Native COX IPv6 /64** (18 quintillion IPs, Ashburn VA): **$34 (10 Mbps) to $750 (1 Gbps)/mo**',
          '- **AMD EPYC VPS** (Ashburn VA): **$20 (4c/8G), $50 (12c/16G), $90 (32c/32G)/mo** (`EPYC50` accepted when active)',
          '- **100 Gbps Bare Metal** (Ashburn VA & Toronto CA): **$125 / $160 / $400/mo** (`CANADA125` on CA Metal `plan_11` only)',
          '- **Captcha Proxies**: **$28 / $54 / $100** (25/50/100 IPs)',
          '- **Dedicated Mac mini M4**: **$400 / $549 / $649** (3 months, manual provisioning on bartproxies.com/mac-mini)',
          '- **1-Hour Paid Trial**: **$4.99** (5 ISP IPs or 100 MB rotating)',
        ].join('\n'),
      }],
    }),
  );

  server.registerResource(
    'coupons',
    'bartproxies://coupons',
    { title: 'BartProxies Coupon Policy', description: 'Exact server-side coupon rules for every BartProxies product line.', mimeType: 'application/json' },
    async (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify({
          defaultPromoCode: 'BART2026',
          autoAppliedOn: ['isp', 'subnet', 'rotating_residential', 'mobile'],
          whitelistOnly: { vps: ['EPYC50', 'guest'], bare_metal: ['CANADA125 (plan_11 only)', 'guest'] },
          noCouponsAllowed: ['ipv6', 'captcha', 'mac_mini', 'trial', 'topup', 'datacenter/plan_3 (AT&T Native)'],
        }, null, 2),
      }],
    }),
  );

  server.registerResource(
    'quickstart',
    'bartproxies://quickstart',
    { title: 'BartProxies MCP Quickstart', description: 'Setup guide, safety model, and privacy guarantees.', mimeType: 'text/markdown' },
    async (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'text/markdown',
        text: [
          '# BartProxies MCP Quickstart',
          '',
          `1. **Zero-key mode:** Works immediately for catalog, recommendations, coupon previews, user-supplied proxy/IP diagnostics, and code snippets.`,
          `2. **Autonomous mode:** Create a free retail Agent API key (\`bpk_...\`, $0 minimum deposit) at ${devKeysUrl} and top up wallet balance at ${topupPageUrl}.`,
          `3. **Privacy:** Public tools NEVER expose BartProxies IP ranges or stock counts. Credentials are returned ONLY for orders your account paid for.`,
          `4. **Safety:** Every purchase requires \`confirm: true\`, \`max_total_usd\`, and an \`Idempotency-Key\`, guarded by both local and server-side spend caps.`,
        ].join('\n'),
      }],
    }),
  );

  // ===========================================================================
  // 6. WORKFLOW PROMPTS
  // ===========================================================================

  server.registerPrompt(
    'recommend-proxies',
    {
      title: 'Recommend the best BartProxies setup',
      description: 'Consultative advisor workflow for matching a user workload to the right BartProxies product and effective price.',
      argsSchema: { workload: z.string().describe('Describe the user task, target geography, and scale.') },
    },
    ({ workload }) => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Use recommend_proxies and list_products to advise on the optimal BartProxies setup for: ${workload}. Always clearly show real effective prices (noting automatic BART2026 50% off on eligible lines vs net pricing on COX IPv6/Servers/Captcha).`,
        },
      }],
    }),
  );

  server.registerPrompt(
    'buy-and-verify-proxies',
    {
      title: 'Quote, confirm, buy, and verify BartProxies proxies',
      description: 'Safe end-to-end purchase workflow with explicit price confirmation, verification, and code snippet generation.',
      argsSchema: {
        request: z.string().describe('What the user wants to buy (product, carrier/speed, quantity/GB, optional coupon).'),
        framework: z.string().optional().describe('Optional target framework (playwright, python_requests, curl, etc.).'),
      },
    },
    ({ request, framework }) => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Follow this safe purchase workflow for "${request}": 1) Call list_products & quote_order (checking stock and effective price after BART2026 or any requested coupon). 2) Present the exact plan, coupon applied, and total USD to the user and ask for explicit approval before calling buy_proxies with confirm=true and max_total_usd. 3) After purchase, call get_proxies, verify proxy 0 with check_proxy, and generate a ${framework || 'playwright'} snippet with generate_code_snippet.`,
        },
      }],
    }),
  );

  server.registerPrompt(
    'setup-antidetect-fingerprint',
    {
      title: 'Configure OS TCP/IP fingerprint & latency matching',
      description: 'Configure BartProxies OS fingerprint emulation on an existing ISP, Subnet, or COX IPv6 order to match an anti-detect browser profile.',
      argsSchema: {
        order_id: z.string().describe('Paid ISP, Subnet, or IPv6 orderId.'),
        target_os: z.string().describe('Target OS profile (windows, macos, linux, android, ios).'),
      },
    },
    ({ order_id, target_os }) => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Inspect order ${order_id} with get_order, confirm with the user, then call set_fingerprint(order_id="${order_id}", fingerprint="${target_os.toLowerCase()}", latency="match") and verify the updated credentials with get_proxies.`,
        },
      }],
    }),
  );

  server.registerPrompt(
    'audit-proxy-health',
    {
      title: 'Audit proxies for reachability, latency & DNSBL reputation',
      description: 'Batch-test user-supplied proxies and check exit IPv4 addresses against public DNSBL blacklists.',
      argsSchema: { proxies: z.string().describe('Newline- or comma-separated list of proxies to audit.') },
    },
    ({ proxies }) => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Test these proxies using audit_proxies and run check_ip_blacklist on every working exit IPv4, summarizing working/failed counts, latency, geo, and blacklist reputation:\n${proxies}`,
        },
      }],
    }),
  );

  server.registerPrompt(
    'renew-expiring-orders',
    {
      title: 'Review and renew expiring BartProxies orders',
      description: 'Find orders expiring within 5 days, preview renewal costs (including BART2026 50% on eligible lines), and ask before charging.',
      argsSchema: {},
    },
    () => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: 'Call list_orders and get_balance. For every active order expiring within 5 days (expiringSoon=true), call extend_order with confirm=false to preview exact renewal cost. Present a clear table and ask for explicit approval before renewing any order.',
        },
      }],
    }),
  );

  server.registerPrompt(
    'setup-auto-topup',
    {
      title: 'Add a card & configure BartProxies Auto Top-Up safely',
      description: 'Guide the user through saving a Stripe card via 1-click PCI-safe link and setting Auto Top-Up spend caps.',
      argsSchema: {},
    },
    () => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: 'Call get_billing_settings first. If no saved card exists, call get_add_card_link(enable_auto_topup=true) and send the secure Stripe-hosted BartProxies URL to the user (never ask for raw card numbers in chat). Once saved, confirm mode (fixed_amount vs exact_shortfall) and per-charge/daily/monthly caps with the user, then call configure_auto_topup with confirm=true.',
        },
      }],
    }),
  );

  return server;
}
