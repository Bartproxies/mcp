// Bundled BartProxies catalog fallback & consultative proxy advisor.
// Live GET /api/agent/v1/catalog ALWAYS takes precedence; this bundled snapshot is used
// seamlessly if the live API isn't deployed yet or is momentarily unreachable.
// ZERO IP ranges, CIDRs, ASNs, internal servernames, or raw stock numbers are ever included.

export type ProductId =
  | 'isp'
  | 'subnet'
  | 'ipv6'
  | 'rotating_residential'
  | 'mobile'
  | 'captcha'
  | 'vps'
  | 'bare_metal';

export type UseCase =
  | 'ai_agent_browsing'
  | 'web_scraping'
  | 'multi_account'
  | 'social_media'
  | 'sneakers_tickets'
  | 'serp_seo'
  | 'ad_verification'
  | 'geo_testing'
  | 'ipv6_high_scale'
  | 'captcha_solving'
  | 'bot_hosting'
  | 'general';

export interface CatalogPackage {
  product: ProductId;
  planId: string;
  packageId: string;
  planName: string;
  description?: string | null;
  priceCents: number;
  priceUsd: number;
  listPriceCents: number;
  listPriceUsd: number;
  couponPolicy: 'standard' | 'whitelist' | 'none';
  defaultCoupon: string | null;
  discountPercent: number;
  discountUsd: number;
  effectivePriceCents: number;
  effectivePriceUsd: number;
  effectiveUnitPriceUsd?: number;
  validityHours: number | null;
  validityDays: number | null;
  available: boolean;
  unavailableReason: string | null;
  unit: string;
  proxies?: number;
  gb?: number;
  mbps?: number;
  speedLabel?: string;
  subnetSize?: string;
  cpu?: number | null;
  ramGb?: number | null;
  diskGb?: number | null;
  region?: string;
  location?: string;
  unitPriceUsd?: number | null;
  pageUrl?: string;
}

export interface CatalogProduct {
  product: ProductId;
  title: string;
  summary: string;
  billing: string;
  packages: CatalogPackage[];
}

export interface PublicCatalog {
  source: 'live_api' | 'bundled_fallback';
  fetchedAt: string;
  currency: 'USD';
  defaultPromoCode: string | null;
  defaultPromoNote: string | null;
  products: CatalogProduct[];
  macMini: Array<{
    product: 'mac_mini';
    planId: string;
    packageId: string;
    planName: string;
    priceUsd: number;
    validityDays: number;
    couponPolicy: 'none';
    purchasableViaApi: false;
    available: boolean;
    checkoutUrl: string;
  }>;
  trial: {
    priceUsd: number;
    billing: 'one_time';
    purchasableViaApi: false;
    options: Array<{ id: string; label: string }>;
    checkoutUrl: string;
  };
  paymentMethods: {
    wallet: string;
    card: string;
    crypto: string;
  };
}

function stdPkg(
  product: ProductId,
  planId: string,
  packageId: string,
  planName: string,
  listUsd: number,
  extra: Partial<CatalogPackage>,
): CatalogPackage {
  const listCents = Math.round(listUsd * 100);
  const effCents = Math.round(listCents * 0.5);
  const effUsd = effCents / 100;
  const count = extra.proxies ?? extra.gb ?? 1;
  return {
    product,
    planId,
    packageId,
    planName,
    priceCents: listCents,
    priceUsd: listUsd,
    listPriceCents: listCents,
    listPriceUsd: listUsd,
    couponPolicy: 'standard',
    defaultCoupon: 'BART2026',
    discountPercent: 50,
    discountUsd: (listCents - effCents) / 100,
    effectivePriceCents: effCents,
    effectivePriceUsd: effUsd,
    effectiveUnitPriceUsd: Math.round((effUsd / count) * 1000) / 1000,
    unitPriceUsd: Math.round((listUsd / count) * 1000) / 1000,
    validityHours: product === 'rotating_residential' || product === 'mobile' ? null : 720,
    validityDays: product === 'rotating_residential' || product === 'mobile' ? null : 30,
    available: true,
    unavailableReason: null,
    unit: extra.gb ? 'GB' : 'proxy',
    ...extra,
  };
}

function netPkg(
  product: ProductId,
  planId: string,
  packageId: string,
  planName: string,
  netUsd: number,
  policy: 'none' | 'whitelist',
  extra: Partial<CatalogPackage>,
): CatalogPackage {
  const cents = Math.round(netUsd * 100);
  return {
    product,
    planId,
    packageId,
    planName,
    priceCents: cents,
    priceUsd: netUsd,
    listPriceCents: cents,
    listPriceUsd: netUsd,
    couponPolicy: policy,
    defaultCoupon: null,
    discountPercent: 0,
    discountUsd: 0,
    effectivePriceCents: cents,
    effectivePriceUsd: netUsd,
    validityHours: 720,
    validityDays: 30,
    available: true,
    unavailableReason: null,
    unit: 'server',
    ...extra,
  };
}

export function buildBundledCatalog(siteUrl = 'https://bartproxies.com'): PublicCatalog {
  const base = siteUrl.replace(/\/$/, '');
  const ispCarriers: Array<[string, string, string, string]> = [
    ['plan_7', 'AT&T FRESH ISP', 'US', `${base}/#pricing-section`],
    ['plan_99', 'RCN FRESH ISP', 'US', `${base}/#pricing-section`],
    ['plan_15', 'COX ISP', 'US', `${base}/plans/cox`],
    ['plan_13', 'Comcast Native', 'US', `${base}/plans/comcast`],
    ['plan_14', 'Verizon/Frontier ISP', 'US', `${base}/plans/native`],
    ['plan_108', 'Telus ULTRA', 'CA', `${base}/plans/telus`],
    ['plan_105', 'TELUS V1', 'CA', `${base}/plans/telus`],
    ['plan_100', 'DTAG FRESH ISP', 'UK', `${base}/#pricing-section`],
    ['plan_101', 'ORANGE FRESH ISP', 'FR', `${base}/#pricing-section`],
  ];

  const ispPackages: CatalogPackage[] = [];
  for (const [planId, planName, region, pageUrl] of ispCarriers) {
    ispPackages.push(
      stdPkg('isp', planId, 'monthly_25', planName, 75, { proxies: 25, region, pageUrl }),
      stdPkg('isp', planId, 'monthly_50', planName, 145, { proxies: 50, region, pageUrl }),
      stdPkg('isp', planId, 'monthly_100', planName, 280, { proxies: 100, region, pageUrl }),
    );
  }

  const subnetCarriers: Array<[string, string, string, string]> = [
    ['plan_2', 'AT&T SUBNET FRESH', 'US', `${base}/plans/subnet`],
    ['plan_4', 'RCN SUBNET FRESH', 'US', `${base}/plans/subnet`],
    ['plan_11', 'COX NATIVE', 'US', `${base}/plans/cox`],
    ['plan_8', 'Comcast Native', 'US', `${base}/plans/comcast`],
    ['plan_10', 'Verizon/Frontier ISP', 'US', `${base}/plans/subnet`],
    ['plan_15', 'Telus ULTRA', 'CA', `${base}/plans/telus`],
    ['plan_5', 'DTAG SUBNET FRESH', 'UK', `${base}/plans/subnet`],
    ['plan_6', 'ORANGE SUBNET FRESH', 'FR', `${base}/plans/subnet`],
  ];

  const subnetPackages: CatalogPackage[] = [];
  for (const [planId, planName, region, pageUrl] of subnetCarriers) {
    subnetPackages.push(
      stdPkg('subnet', planId, '2monthly_25', planName, 800, { proxies: 255, region, pageUrl }),
      stdPkg('subnet', planId, '2monthly_50', planName, 1600, { proxies: 510, region, pageUrl }),
      stdPkg('subnet', planId, '2monthly_100', planName, 3200, { proxies: 1020, region, pageUrl }),
    );
  }

  const ipv6Tiers: Array<[number, number]> = [
    [10, 34], [50, 119], [100, 215], [250, 349], [500, 539], [750, 659], [1000, 750],
  ];
  const ipv6Packages = ipv6Tiers.map(([mbps, price]) =>
    netPkg('ipv6', `plan_ipv6_${mbps}`, `monthly_${mbps}`, 'Native COX IPv6', price, 'none', {
      mbps,
      speedLabel: mbps >= 1000 ? `${mbps / 1000} Gbps` : `${mbps} Mbps`,
      proxies: 1,
      subnetSize: '/64',
      location: 'Ashburn, VA',
      unit: 'Mbps',
      unitPriceUsd: Math.round((price / mbps) * 100) / 100,
      pageUrl: `${base}/plans/ipv6`,
    }),
  );

  const rotatingPackages: CatalogPackage[] = [
    ['subplan_1', 2, 30], ['subplan_2', 5, 50], ['subplan_3', 10, 90], ['subplan_4', 25, 200],
    ['subplan_5', 50, 350], ['subplan_6', 100, 600], ['subplan_7', 250, 1300],
    ['subplan_8', 500, 2000], ['subplan_9', 1000, 3000], ['subplan_10', 2500, 6000],
    ['subplan_11', 5000, 10000], ['subplan_12', 10000, 16000],
  ].map(([sk, gb, list]) =>
    stdPkg('rotating_residential', 'plan_1', sk as string, 'BART Rotating Residential', list as number, {
      gb: gb as number,
      pageUrl: `${base}/plans/rotating-residential`,
    }),
  );

  const mobilePackages: CatalogPackage[] = [
    ['subplan_1', 2, 40], ['subplan_2', 5, 70], ['subplan_3', 10, 130], ['subplan_4', 25, 300],
    ['subplan_5', 50, 500], ['subplan_6', 100, 900], ['subplan_7', 250, 1800],
    ['subplan_8', 500, 2800], ['subplan_9', 1000, 4200], ['subplan_10', 2500, 8400],
    ['subplan_11', 5000, 13000], ['subplan_12', 10000, 21000],
  ].map(([sk, gb, list]) =>
    stdPkg('mobile', 'plan_1', sk as string, 'BART Mobile Residential', list as number, {
      gb: gb as number,
      pageUrl: `${base}/#pricing-section`,
    }),
  );

  const captchaPackages: CatalogPackage[] = [
    netPkg('captcha', 'plan_1', 'monthly_25', 'Captcha Proxies', 28, 'none', { proxies: 25, unit: 'proxy', unitPriceUsd: 1.12, pageUrl: `${base}/plans/captcha` }),
    netPkg('captcha', 'plan_1', 'monthly_50', 'Captcha Proxies', 54, 'none', { proxies: 50, unit: 'proxy', unitPriceUsd: 1.08, pageUrl: `${base}/plans/captcha` }),
    netPkg('captcha', 'plan_1', 'monthly_100', 'Captcha Proxies', 100, 'none', { proxies: 100, unit: 'proxy', unitPriceUsd: 1, pageUrl: `${base}/plans/captcha` }),
  ];

  const vpsPackages: CatalogPackage[] = [
    netPkg('vps', 'plan_1', 'monthly_25', 'Bart 4 EPYC Cores', 20, 'whitelist', { cpu: 4, ramGb: 8, diskGb: 100, location: 'Ashburn, VA', pageUrl: `${base}/plans/servers` }),
    netPkg('vps', 'plan_3', 'monthly_25', 'Bart 12 EPYC Cores', 50, 'whitelist', { cpu: 12, ramGb: 16, diskGb: 150, location: 'Ashburn, VA', pageUrl: `${base}/plans/servers` }),
    netPkg('vps', 'plan_6', 'monthly_25', 'Bart 32 EPYC Cores', 90, 'whitelist', { cpu: 32, ramGb: 32, diskGb: 200, location: 'Ashburn, VA', pageUrl: `${base}/plans/servers` }),
  ];

  const bareMetalPackages: CatalogPackage[] = [
    netPkg('bare_metal', 'plan_12', 'monthly_25', 'Bart Metal Servers (6c/32G US)', 125, 'whitelist', { cpu: 6, ramGb: 32, location: 'Ashburn, VA', pageUrl: `${base}/plans/servers?tab=1` }),
    netPkg('bare_metal', 'plan_7', 'monthly_25', 'Bart Metal Servers (28c/64G US)', 160, 'whitelist', { cpu: 28, ramGb: 64, location: 'Ashburn, VA', pageUrl: `${base}/plans/servers?tab=1` }),
    netPkg('bare_metal', 'plan_11', 'monthly_25', 'Canada Resi Metal (28c/32G CA)', 160, 'whitelist', { cpu: 28, ramGb: 32, location: 'Toronto, CA', pageUrl: `${base}/plans/servers?tab=1` }),
    netPkg('bare_metal', 'plan_19', 'monthly_25', 'Bart Metal Servers (28c/256G US)', 400, 'whitelist', { cpu: 28, ramGb: 256, location: 'Ashburn, VA', pageUrl: `${base}/plans/servers?tab=1` }),
  ];

  return {
    source: 'bundled_fallback',
    fetchedAt: new Date().toISOString(),
    currency: 'USD',
    defaultPromoCode: 'BART2026',
    defaultPromoNote:
      'BART2026 (50% off) is automatically applied on eligible ISP, Subnet, Rotating Residential, and Mobile orders & renewals. IPv6, Captcha, VPS, Bare Metal, Mac Mini, and Trials are already priced net.',
    products: [
      {
        product: 'isp',
        title: 'Static Residential ISP Proxies',
        summary: 'Dedicated static residential ISP proxies on Tier-1 carriers (AT&T, RCN, Cox, Comcast, Verizon/Frontier, Telus, DTAG UK, Orange FR). 0 fraud score, 100 Gbps, unlimited bandwidth, OS fingerprint emulation.',
        billing: '30-day period (extendable with same IPs)',
        packages: ispPackages,
      },
      {
        product: 'subnet',
        title: 'Dedicated /24 ISP Subnets',
        summary: 'Exclusive full /24 ISP subnets (255, 510, or 1,020 dedicated static IPs), unlimited bandwidth, renewable with same IPs.',
        billing: '30-day period (extendable with same IPs)',
        packages: subnetPackages,
      },
      {
        product: 'ipv6',
        title: 'Native COX IPv6 Proxies (/64 Dedicated Subnet)',
        summary: 'Virgin IPv6 from COX Telecom (Ashburn, VA). Dedicated /64 subnet (18 quintillion unique IPs), rotating or sticky sessions, unlimited bandwidth, HTTP & SOCKS5, OS fingerprint emulation. Priced net by speed (10 Mbps – 1 Gbps).',
        billing: '30-day period (extendable)',
        packages: ipv6Packages,
      },
      {
        product: 'rotating_residential',
        title: 'Rotating Residential Proxies',
        summary: 'Real-user rotating residential IPs across 150+ countries with country/state/city/ASN targeting and sticky sessions. Traffic never expires.',
        billing: 'Pay per GB (non-expiring)',
        packages: rotatingPackages,
      },
      {
        product: 'mobile',
        title: '4G/5G Mobile Proxies',
        summary: 'Real 4G/5G mobile carrier IPs with country/city targeting and sticky sessions. Traffic never expires.',
        billing: 'Pay per GB (non-expiring)',
        packages: mobilePackages,
      },
      {
        product: 'captcha',
        title: 'Captcha Proxies',
        summary: 'High-concurrency proxies tuned for captcha solvers (10 Gbps, unlimited bandwidth). Already net-priced.',
        billing: '30-day period (extendable)',
        packages: captchaPackages,
      },
      {
        product: 'vps',
        title: 'AMD EPYC VPS Servers',
        summary: 'Windows & Linux AMD EPYC VPS servers in Ashburn, VA in the same data center as BartProxies ISP networks.',
        billing: '30-day period (extendable)',
        packages: vpsPackages,
      },
      {
        product: 'bare_metal',
        title: 'Dedicated Bare Metal Servers',
        summary: '100 Gbps bare-metal servers in Ashburn, VA and Toronto, CA with automated OS installation and power control.',
        billing: '30-day period (extendable)',
        packages: bareMetalPackages,
      },
    ],
    macMini: [
      { product: 'mac_mini', planId: 'plan_13', packageId: '3month_16gb', planName: 'Dedicated Mac mini M4 — 10 Cores x 16 GB RAM', priceUsd: 400, validityDays: 90, couponPolicy: 'none', purchasableViaApi: false, available: true, checkoutUrl: `${base}/mac-mini` },
      { product: 'mac_mini', planId: 'plan_14', packageId: '3month_24gb', planName: 'Dedicated Mac mini M4 — 10 Cores x 24 GB RAM', priceUsd: 549, validityDays: 90, couponPolicy: 'none', purchasableViaApi: false, available: true, checkoutUrl: `${base}/mac-mini` },
      { product: 'mac_mini', planId: 'plan_15', packageId: '3month_32gb', planName: 'Dedicated Mac mini M4 — 10 Cores x 32 GB RAM', priceUsd: 649, validityDays: 90, couponPolicy: 'none', purchasableViaApi: false, available: true, checkoutUrl: `${base}/mac-mini` },
    ],
    trial: {
      priceUsd: 4.99,
      billing: 'one_time',
      purchasableViaApi: false,
      options: [
        { id: 'isp', label: '1-Hour ISP Trial (5 dedicated static IPs)' },
        { id: 'rotating_residential', label: 'Rotating Residential Trial (100 MB)' },
      ],
      checkoutUrl: `${base}/#pricing-section`,
    },
    paymentMethods: {
      wallet: 'Prepaid BartProxies wallet balance (Agent API)',
      card: 'Visa, Mastercard, American Express via Stripe',
      crypto: 'USDT, USDC, BTC, ETH, SOL, LTC, BNB, BCH, XMR',
    },
  };
}

export function recommendSetup(
  catalog: PublicCatalog,
  siteUrl: string,
  opts: {
    useCase: UseCase;
    sessionNeeds?: 'static' | 'rotating' | 'mobile' | 'ipv6' | 'unsure';
    geography?: string;
    scale?: 'trial' | 'starter' | 'growth' | 'bulk';
    budgetUsd?: number;
    needsSocks5?: boolean;
    bandwidthHeavy?: boolean;
  },
) {
  const geo = (opts.geography || 'US').toUpperCase();
  const scale = opts.scale || 'starter';
  const base = siteUrl.replace(/\/$/, '');

  const findProduct = (id: ProductId) => catalog.products.find((p) => p.product === id);
  const pickPkg = (id: ProductId, filter?: (p: CatalogPackage) => boolean): CatalogPackage | null => {
    const prod = findProduct(id);
    if (!prod) return null;
    const avail = prod.packages.filter((p) => p.available && (!filter || filter(p)));
    const pool = avail.length ? avail : prod.packages.filter((p) => !filter || filter(p));
    if (!pool.length) return null;
    if (opts.budgetUsd) {
      const under = pool.filter((p) => p.effectivePriceUsd <= opts.budgetUsd!);
      if (under.length) return under[under.length - 1];
    }
    if (scale === 'bulk') return pool[pool.length - 1];
    if (scale === 'growth' && pool.length >= 2) return pool[Math.min(1, pool.length - 1)];
    return pool[0];
  };

  let targetProduct: ProductId = 'isp';
  let rationale = '';

  if (opts.useCase === 'bot_hosting') {
    targetProduct = scale === 'bulk' ? 'bare_metal' : 'vps';
    rationale = 'Dedicated Ashburn VA AMD EPYC VPS or 100 Gbps Bare Metal hosted in the same data center as BartProxies ISP networks (~1–20ms latency).';
  } else if (opts.useCase === 'captcha_solving') {
    targetProduct = 'captcha';
    rationale = 'BartProxies Captcha Proxies are already net-priced ($28 for 25 IPs) and tuned for high-concurrency captcha solving.';
  } else if (opts.useCase === 'ipv6_high_scale' || opts.sessionNeeds === 'ipv6') {
    targetProduct = 'ipv6';
    rationale = 'Native COX IPv6 gives you a dedicated /64 subnet (18 quintillion virgin IPv6 addresses) with unlimited bandwidth, sticky or rotating sessions, HTTP/SOCKS5, and OS fingerprint emulation — priced net by speed from $34/mo.';
  } else if (opts.sessionNeeds === 'mobile' || (opts.useCase === 'social_media' && !opts.bandwidthHeavy)) {
    targetProduct = 'mobile';
    rationale = 'Real 4G/5G carrier mobile IPs carry the highest trust score for strict social platforms, with non-expiring GB and automatic 50% off via BART2026.';
  } else if (
    opts.sessionNeeds === 'rotating' ||
    opts.useCase === 'ad_verification' ||
    opts.useCase === 'geo_testing' ||
    (opts.useCase === 'web_scraping' && !opts.bandwidthHeavy && !opts.needsSocks5) ||
    !['US', 'CA', 'UK', 'GB', 'FR'].includes(geo)
  ) {
    targetProduct = 'rotating_residential';
    rationale = 'Rotating Residential covers 150+ countries with country/state/city/ASN targeting and non-expiring GB (50% off automatically via BART2026).';
  } else if (scale === 'bulk' && ['multi_account', 'sneakers_tickets', 'serp_seo', 'ai_agent_browsing', 'general'].includes(opts.useCase)) {
    targetProduct = 'subnet';
    rationale = 'A full dedicated /24 ISP subnet (255 IPs) gives you an exclusive clean range with unlimited bandwidth, 0 fraud score, and 50% off via BART2026 ($400/mo).';
  } else {
    targetProduct = 'isp';
    rationale = 'Dedicated Tier-1 Static ISP proxies deliver 0 fraud score, 100 Gbps ports, unlimited bandwidth, HTTP/SOCKS5, OS TCP/IP fingerprint emulation, and automatic 50% off via BART2026 ($37.50 for 25 IPs).';
  }

  const regionMatch = geo === 'GB' ? 'UK' : ['US', 'CA', 'UK', 'FR'].includes(geo) ? geo : 'US';
  const primary = pickPkg(targetProduct, (p) => (p.region ? p.region === regionMatch : true)) || pickPkg(targetProduct);

  const alternatives: Array<{ label: string; product: string; effectivePriceUsd: number; pageUrl: string; reason: string }> = [];
  if (scale === 'trial') {
    alternatives.push({
      label: 'BartProxies $4.99 1-Hour Paid Trial',
      product: 'trial',
      effectivePriceUsd: 4.99,
      pageUrl: `${base}/#pricing-section`,
      reason: 'Test 5 dedicated ISP proxies for 1 hour or 100 MB rotating residential before committing.',
    });
  }
  if (targetProduct !== 'ipv6') {
    const v6 = pickPkg('ipv6');
    if (v6) {
      alternatives.push({
        label: `${v6.planName} (${v6.speedLabel})`,
        product: 'ipv6',
        effectivePriceUsd: v6.effectivePriceUsd,
        pageUrl: v6.pageUrl || `${base}/plans/ipv6`,
        reason: 'If your targets support IPv6, a /64 gives 18 quintillion virgin IPs with unlimited bandwidth starting at $34/mo net.',
      });
    }
  }
  if (targetProduct !== 'isp') {
    const isp = pickPkg('isp', (p) => p.region === regionMatch);
    if (isp) {
      alternatives.push({
        label: `${isp.planName} (${isp.proxies} IPs)`,
        product: 'isp',
        effectivePriceUsd: isp.effectivePriceUsd,
        pageUrl: isp.pageUrl || `${base}/#pricing-section`,
        reason: 'Unlimited bandwidth static ISP IPs with OS fingerprint emulation ($37.50 for 25 IPs with BART2026).',
      });
    }
  }

  return {
    useCase: opts.useCase,
    geography: geo,
    scale,
    rationale,
    primary: primary
      ? {
          product: primary.product,
          planId: primary.planId,
          packageId: primary.packageId,
          planName: primary.planName,
          listPriceUsd: primary.listPriceUsd,
          couponPolicy: primary.couponPolicy,
          defaultCoupon: primary.defaultCoupon,
          effectivePriceUsd: primary.effectivePriceUsd,
          available: primary.available,
          pageUrl: primary.pageUrl || `${base}/#pricing-section`,
        }
      : null,
    alternatives,
  };
}
