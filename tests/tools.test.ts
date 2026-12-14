import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { MockAgentApi, MOCK_KEY } from './mock/mock-api.js';

function parseResult(res: any): any {
  const text = res.content?.[0]?.text || '';
  return JSON.parse(text);
}

test('MCP tools: zero-key discovery, coupons, purchasing, IPv6, OS fingerprint, servers, safety & resources', async (t) => {
  const mock = new MockAgentApi({ balanceUsd: 500 });
  const apiUrl = await mock.start();
  const stateDir = mkdtempSync(join(tmpdir(), 'bart-tools-'));
  t.after(async () => {
    await mock.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  // 1. Zero-key mode
  await t.test('zero-key mode exposes discovery & diagnostic tools and hides spending tools', async () => {
    const cfg = loadConfig({ BARTPROXIES_SITE_URL: mock.siteUrl, BARTPROXIES_API_URL: apiUrl, BARTPROXIES_STATE_DIR: stateDir });
    const server = createServer(cfg);
    const client = new Client({ name: 'test-nokey', version: '1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const { tools } = await client.listTools();
    const names = tools.map((x) => x.name);
    assert.ok(names.includes('list_products'));
    assert.ok(names.includes('recommend_proxies'));
    assert.ok(names.includes('quote_order'));
    assert.ok(names.includes('preview_coupon'));
    assert.ok(names.includes('audit_proxies'));
    assert.ok(names.includes('lookup_ip'));
    assert.ok(names.includes('check_ip_blacklist'));
    assert.equal(names.includes('buy_proxies'), false);
    assert.equal(names.includes('get_proxies'), false);

    // Catalog shows BART2026 50% on ISP ($37.50) and net on IPv6 ($34)
    const cat = parseResult(await client.callTool({ name: 'list_products', arguments: {} }));
    assert.equal(cat.source, 'live_api');
    const isp = cat.products.find((p: any) => p.product === 'isp').packages[0];
    assert.equal(isp.effectivePriceUsd, 37.5);
    assert.equal(isp.defaultCoupon, 'BART2026');

    // Preview coupon: BART2026 valid on ISP, REJECTED on IPv6 and VPS; EPYC50 valid on VPS!
    const ispCpn = parseResult(await client.callTool({ name: 'preview_coupon', arguments: { coupon_code: 'BART2026', product: 'isp', plan_id: 'plan_7', package_id: 'monthly_25' } }));
    assert.equal(ispCpn.valid, true);
    assert.equal(ispCpn.finalPriceUsd, 37.5);

    const v6Cpn = parseResult(await client.callTool({ name: 'preview_coupon', arguments: { coupon_code: 'BART2026', product: 'ipv6', plan_id: 'plan_ipv6_100', package_id: 'monthly_100' } }));
    assert.equal(v6Cpn.valid, false);

    const vpsCpn = parseResult(await client.callTool({ name: 'preview_coupon', arguments: { coupon_code: 'EPYC50', product: 'vps', plan_id: 'plan_1', package_id: 'monthly_25' } }));
    assert.equal(vpsCpn.valid, true);
    assert.equal(vpsCpn.finalPriceUsd, 10);

    // Audit user-supplied proxies
    const audit = parseResult(await client.callTool({ name: 'audit_proxies', arguments: { proxies: ['198.51.100.1:8080:u:p', 'fail.test:8080:u:p'] } }));
    assert.equal(audit.working, 1);
    assert.equal(audit.failed, 1);

    // Resources & prompts
    const { resources } = await client.listResources();
    assert.equal(resources.length, 4);
    const { prompts } = await client.listPrompts();
    assert.equal(prompts.length, 6);

    await client.close();
    await server.close();
  });

  // 2. Authenticated mode
  await t.test('authenticated mode buys ISP (with BART2026), IPv6 (net), VPS (with EPYC50), sets OS fingerprint & controls server', async () => {
    const cfg = loadConfig({
      BARTPROXIES_SITE_URL: mock.siteUrl,
      BARTPROXIES_API_URL: apiUrl,
      BARTPROXIES_API_KEY: MOCK_KEY,
      BARTPROXIES_MAX_ORDER_USD: '250',
      BARTPROXIES_DAILY_LIMIT_USD: '400',
      BARTPROXIES_STATE_DIR: stateDir,
    });
    const server = createServer(cfg);
    const client = new Client({ name: 'test-auth', version: '1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    // Dry-run buy_proxies (confirm omitted) -> preview only, balance untouched
    const preview = parseResult(await client.callTool({ name: 'buy_proxies', arguments: { product: 'isp', plan_id: 'plan_7', package_id: 'monthly_25' } }));
    assert.equal(preview.dryRun, true);
    assert.equal(preview.quote.totalUsd, 37.5);
    assert.equal(preview.quote.couponApplied, 'BART2026');
    assert.equal(mock.balanceUsd, 500);

    // Confirmed buy ISP -> charges $37.50 (BART2026 auto-applied)
    const buyIsp = parseResult(await client.callTool({
      name: 'buy_proxies',
      arguments: { product: 'isp', plan_id: 'plan_7', package_id: 'monthly_25', confirm: true, max_total_usd: 40, idempotency_key: 'test-isp-0001' },
    }));
    assert.equal(buyIsp.chargedUsd, 37.5);
    assert.equal(buyIsp.couponApplied, 'BART2026');
    const ispOrderId = buyIsp.order.orderId;

    // Replay same idempotency_key -> no double charge
    const replay = parseResult(await client.callTool({
      name: 'buy_proxies',
      arguments: { product: 'isp', plan_id: 'plan_7', package_id: 'monthly_25', confirm: true, max_total_usd: 40, idempotency_key: 'test-isp-0001' },
    }));
    assert.equal(replay.replayed, true);
    assert.equal(mock.balanceUsd, 462.5);

    // OS TCP/IP fingerprint & latency matching on ISP order
    const fp = parseResult(await client.callTool({
      name: 'set_fingerprint',
      arguments: { order_id: ispOrderId, fingerprint: 'windows', latency: 'match' },
    }));
    assert.equal(fp.fingerprint, 'windows');
    assert.equal(fp.latency, 'match');

    // Buy COX IPv6 (net price $34, NO 50% coupon) + generate 3 sticky /64 sessions
    const buyV6 = parseResult(await client.callTool({
      name: 'buy_proxies',
      arguments: { product: 'ipv6', plan_id: 'plan_ipv6_10', package_id: 'monthly_10', confirm: true, max_total_usd: 35, idempotency_key: 'test-ipv6-0001' },
    }));
    assert.equal(buyV6.chargedUsd, 34);
    assert.equal(buyV6.couponApplied, null);
    const v6Proxies = parseResult(await client.callTool({
      name: 'get_proxies',
      arguments: { order_id: buyV6.order.orderId, session: 'sticky', count: 3, format: 'playwright' },
    }));
    assert.equal(v6Proxies.proxies.length, 3);
    assert.ok(v6Proxies.proxies[0].username.includes('_session_'));

    // Buy VPS with EPYC50 ($10) + power control
    const buyVps = parseResult(await client.callTool({
      name: 'buy_proxies',
      arguments: { product: 'vps', plan_id: 'plan_1', package_id: 'monthly_25', coupon_code: 'EPYC50', template_id: 101, confirm: true, max_total_usd: 15, idempotency_key: 'test-vps-0001' },
    }));
    assert.equal(buyVps.chargedUsd, 10);
    const pwr = parseResult(await client.callTool({
      name: 'control_server_power',
      arguments: { order_id: buyVps.order.orderId, action: 'reboot', confirm: true },
    }));
    assert.equal(pwr.status, 'requested');

    // Extend ISP order -> keeps BART2026 50% off ($37.50)
    const ext = parseResult(await client.callTool({
      name: 'extend_order',
      arguments: { order_id: ispOrderId, confirm: true, max_total_usd: 40, idempotency_key: 'test-ext-0001' },
    }));
    assert.equal(ext.chargedUsd, 37.5);
    assert.equal(ext.couponApplied, 'BART2026');

    // Billing, 1-click add-card link, Auto Top-Up config & crypto/saved_card topups
    const bill = parseResult(await client.callTool({ name: 'get_billing_settings', arguments: {} }));
    assert.equal(bill.cards[0].last4, '4242');
    const addLink = parseResult(await client.callTool({ name: 'get_add_card_link', arguments: { enable_auto_topup: true, topup_amount_usd: 50 } }));
    assert.ok(String(addLink.url).includes('/pay/agent/'));
    const autoCfg = parseResult(await client.callTool({ name: 'configure_auto_topup', arguments: { auto_topup_enabled: true, mode: 'exact_shortfall', confirm: true } }));
    assert.equal(autoCfg.settings.autoTopupEnabled, true);
    const cryptoTopup = parseResult(await client.callTool({ name: 'create_topup_payment', arguments: { amount_usd: 37.5, method: 'crypto', currency: 'USDC', network: 'POLYGON' } }));
    assert.equal(cryptoTopup.currency, 'USDC');
    assert.equal(cryptoTopup.network, 'POLYGON');
    assert.ok(cryptoTopup.address);
    const cardCharge = parseResult(await client.callTool({ name: 'create_topup_payment', arguments: { amount_usd: 25, method: 'saved_card', confirm: true, max_total_usd: 25, idempotency_key: 'test-topup-0001' } }));
    assert.equal(cardCharge.status, 'succeeded');
    const topupSt = parseResult(await client.callTool({ name: 'check_topup_status', arguments: { payment_id: cardCharge.paymentId } }));
    assert.equal(topupSt.status, 'paid');

    // Toggle wallet auto-renew on ISP order
    const arOn = parseResult(await client.callTool({ name: 'set_auto_renew', arguments: { order_id: ispOrderId, enabled: true } }));
    assert.equal(arOn.autoRenew.enabled, true);
    const arOff = parseResult(await client.callTool({ name: 'set_auto_renew', arguments: { order_id: ispOrderId, enabled: false } }));
    assert.equal(arOff.autoRenew.enabled, false);

    await client.close();
    await server.close();
  });
});
