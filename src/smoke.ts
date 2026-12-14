// Read-only smoke test for @bartproxies/mcp (zero spending tools loaded).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from './config.js';
import { createServer } from './server.js';

async function main() {
  const cfg = loadConfig(process.env);
  cfg.readOnly = true; // Never allow spending in smoke tests!
  const server = createServer(cfg);
  const client = new Client({ name: 'bart-smoke', version: '2.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  console.log(`Loaded ${names.length} read-only tools: ${names.join(', ')}`);
  if (names.includes('buy_proxies') || names.includes('extend_order')) {
    throw new Error('Spending tools must not be loaded in read-only mode');
  }

  const catRes = await client.callTool({ name: 'list_products', arguments: {} });
  const cat = JSON.parse((catRes.content as any)[0].text);
  console.log(`Catalog (${cat.source}): ${cat.products.length} product lines, default promo=${cat.defaultPromoCode}`);

  const recRes = await client.callTool({ name: 'recommend_proxies', arguments: { use_case: 'ai_agent_browsing', geography: 'US' } });
  const rec = JSON.parse((recRes.content as any)[0].text);
  console.log(`Recommendation: ${rec.recommendation.primary?.planName} @ $${rec.recommendation.primary?.effectivePriceUsd}`);

  if (cfg.apiKey) {
    const balRes = await client.callTool({ name: 'get_balance', arguments: {} });
    const bal = JSON.parse((balRes.content as any)[0].text);
    console.log(`Authenticated balance: $${bal.balanceUsd} USD`);
  } else {
    console.log('No BARTPROXIES_API_KEY set — zero-key smoke checks passed.');
  }

  await client.close();
  await server.close();
}

main().catch((e) => {
  console.error('Smoke test failed:', e);
  process.exit(1);
});
