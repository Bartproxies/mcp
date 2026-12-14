import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig } from '../src/config.js';
import { startHttp } from '../src/http.js';
import { MockAgentApi, MOCK_KEY } from './mock/mock-api.js';

test('E2E transports: stdio, stateful Streamable HTTP, and stateless Streamable HTTP', async (t) => {
  const mock = new MockAgentApi({ balanceUsd: 200 });
  const apiUrl = await mock.start();
  const stateDir = mkdtempSync(join(tmpdir(), 'bart-e2e-'));
  t.after(async () => {
    await mock.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  await t.test('stdio transport end-to-end', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(process.cwd(), 'dist/src/index.js')],
      env: {
        ...process.env,
        BARTPROXIES_SITE_URL: mock.siteUrl,
        BARTPROXIES_API_URL: apiUrl,
        BARTPROXIES_API_KEY: MOCK_KEY,
        BARTPROXIES_STATE_DIR: stateDir,
      },
    });
    const client = new Client({ name: 'e2e-stdio', version: '1.0' });
    await client.connect(transport);
    const res = await client.callTool({ name: 'get_balance', arguments: {} });
    const data = JSON.parse((res.content as any)[0].text);
    assert.equal(data.balanceUsd, 200);
    await client.close();
  });

  await t.test('stateful Streamable HTTP + healthz + well-known card', async () => {
    const cfg = loadConfig({ BARTPROXIES_SITE_URL: mock.siteUrl, BARTPROXIES_API_URL: apiUrl, BARTPROXIES_STATE_DIR: stateDir });
    const srv = await startHttp(cfg, { host: '127.0.0.1', port: 0, stateless: false });
    const port = (srv.address() as AddressInfo).port;
    try {
      const hz = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
      assert.equal(hz.ok, true);
      assert.equal(hz.service, 'bartproxies-mcp');

      const card = await fetch(`http://127.0.0.1:${port}/.well-known/mcp-server-card.json`).then((r) => r.json());
      assert.equal(card.name, 'com.bartproxies/mcp');

      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${MOCK_KEY}` } },
      });
      const client = new Client({ name: 'e2e-http', version: '1.0' });
      await client.connect(transport);
      const res = await client.callTool({ name: 'list_products', arguments: { product: 'ipv6' } });
      const data = JSON.parse((res.content as any)[0].text);
      assert.equal(data.products[0].product, 'ipv6');
      await client.close();
    } finally {
      srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }
  });

  await t.test('stateless Streamable HTTP (--stateless --no-proxy-fetch)', async () => {
    const cfg = loadConfig({
      BARTPROXIES_SITE_URL: mock.siteUrl,
      BARTPROXIES_API_URL: apiUrl,
      BARTPROXIES_DISABLE_PROXY_FETCH: 'true',
      BARTPROXIES_STATE_DIR: stateDir,
    });
    const srv = await startHttp(cfg, { host: '127.0.0.1', port: 0, stateless: true });
    const port = (srv.address() as AddressInfo).port;
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
      const client = new Client({ name: 'e2e-stateless', version: '1.0' });
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map((x) => x.name);
      assert.ok(names.includes('list_products'));
      assert.equal(names.includes('proxy_fetch'), false, 'no-proxy-fetch disables egress tool');
      const res = await client.callTool({ name: 'quote_order', arguments: { product: 'isp', plan_id: 'plan_7', package_id: 'monthly_25' } });
      const data = JSON.parse((res.content as any)[0].text);
      assert.equal(data.totalUsd, 37.5);
      assert.equal(data.couponApplied, 'BART2026');
      await client.close();
    } finally {
      srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }
  });
});
