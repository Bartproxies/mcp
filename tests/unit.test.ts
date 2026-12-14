import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { parseProxy, formatProxy, describeProxy } from '../src/format.js';
import { isPublicAddress, isAllowedPort } from '../src/netguard.js';
import { redact } from '../src/redact.js';
import { SpendState } from '../src/state.js';
import { buildBundledCatalog, recommendSetup } from '../src/catalog-data.js';
import { generateSnippet } from '../src/snippets.js';

test('config validation', () => {
  const c = loadConfig({});
  assert.equal(c.apiKey, null);
  assert.equal(c.siteUrl, 'https://bartproxies.com');
  assert.equal(c.apiUrl, 'https://bartproxies.com/api/agent/v1');
  assert.equal(c.maxOrderUsd, 50);
  assert.equal(c.dailyLimitUsd, 200);
  assert.throws(() => loadConfig({ BARTPROXIES_API_URL: 'http://evil.example.com/api' }), /https/);
  assert.equal(loadConfig({ BARTPROXIES_API_URL: 'http://127.0.0.1:3000/api/agent/v1' }).apiUrl, 'http://127.0.0.1:3000/api/agent/v1');
});

test('proxy parsing & formatting (incl. playwright & masking)', () => {
  const p = parseProxy('1.2.3.4:8080:user1:p@ss:word');
  assert.equal(formatProxy(p, 'host:port:user:pass'), '1.2.3.4:8080:user1:p@ss:word');
  assert.equal(formatProxy(p, 'user:pass@host:port'), 'user1:p@ss:word@1.2.3.4:8080');
  assert.deepEqual(formatProxy(p, 'playwright'), { server: 'http://1.2.3.4:8080', username: 'user1', password: 'p@ss:word' });
  assert.equal(describeProxy(p), 'http://user1@1.2.3.4:8080');
  assert.equal(describeProxy(p).includes('p@ss'), false);
});

test('netguard & secret redaction', () => {
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('127.0.0.1'), false);
  assert.equal(isPublicAddress('169.254.169.254'), false);
  assert.equal(isPublicAddress('fd00:ec2::254'), false);
  assert.equal(isAllowedPort(443), true);
  assert.equal(isAllowedPort(25), false);
  const s = redact('Authorization: Bearer bpk_SecretKey123456789012345678901234567890 failed');
  assert.equal(s.includes('SecretKey'), false);
});

test('bundled catalog has accurate BART2026 vs net pricing and zero IP ranges or discontinued carriers', () => {
  const cat = buildBundledCatalog();
  const text = JSON.stringify(cat);
  assert.equal(/\bt[\s-]*mobile\b|\bsprint\b/i.test(text), false, 'Must not contain excluded legacy carriers');
  assert.equal(/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(text), false, 'Must not expose any IPv4 addresses or ranges');
  const isp = cat.products.find((p) => p.product === 'isp')!.packages[0];
  assert.equal(isp.listPriceUsd, 75);
  assert.equal(isp.effectivePriceUsd, 37.5);
  assert.equal(isp.defaultCoupon, 'BART2026');
  const ipv6 = cat.products.find((p) => p.product === 'ipv6')!.packages[0];
  assert.equal(ipv6.effectivePriceUsd, 34);
  assert.equal(ipv6.defaultCoupon, null);
  assert.equal(ipv6.couponPolicy, 'none');

  const recV6 = recommendSetup(cat, 'https://bartproxies.com', { useCase: 'ipv6_high_scale' });
  assert.equal(recV6.primary?.product, 'ipv6');
  const recIsp = recommendSetup(cat, 'https://bartproxies.com', { useCase: 'ai_agent_browsing', geography: 'US' });
  assert.equal(recIsp.primary?.product, 'isp');
  assert.equal(recIsp.primary?.effectivePriceUsd, 37.5);
});

test('snippet generator includes BartProxies OS fingerprint tip', () => {
  const snip = generateSnippet('playwright', parseProxy('198.51.100.1:8080:u:p'));
  assert.ok(snip.code.includes('chromium.launch'));
  assert.ok(snip.notes[0].includes('set_fingerprint'));
});

test('SpendState tracks rolling 24h cap and idempotent replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bart-state-'));
  try {
    const st = new SpendState(dir, 'bpk_test');
    const r1 = await st.reserve('k1', 40, 'buy_proxies', 50);
    assert.equal(r1.reserved, true);
    const r2 = await st.reserve('k2', 20, 'buy_proxies', 50);
    assert.equal(r2.refused, true);
    await st.complete('k1', 37.5, '123', { ok: true });
    const replay = await st.reserve('k1', 40, 'buy_proxies', 50);
    assert.deepEqual(replay.replay?.result, { ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
