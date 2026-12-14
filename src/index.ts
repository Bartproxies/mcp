#!/usr/bin/env node
// BartProxies MCP Server CLI entry point (stdio by default, or Streamable HTTP via --http).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { createServer, VERSION } from './server.js';
import { startHttp } from './http.js';
import { log } from './redact.js';

function parseArgs(argv: string[]) {
  let http = false;
  let stateless = false;
  let host = process.env.BARTPROXIES_HTTP_HOST || '127.0.0.1';
  let port = Number(process.env.PORT || 3333);
  let path = '/mcp';
  let readOnly = false;
  let noProxyFetch = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--http') http = true;
    else if (a === '--stateless') stateless = true;
    else if (a === '--read-only') readOnly = true;
    else if (a === '--no-proxy-fetch') noProxyFetch = true;
    else if (a === '--host' && argv[i + 1]) host = argv[++i];
    else if (a === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else if (a === '--path' && argv[i + 1]) path = argv[++i];
    else if (a === '--version' || a === '-v') {
      process.stdout.write(`@bartproxies/mcp ${VERSION}\n`);
      process.exit(0);
    } else if (a === '--help' || a === '-h') {
      process.stdout.write(
        [
          `BartProxies MCP Server v${VERSION} (@bartproxies/mcp)`,
          '',
          'Usage:',
          '  bartproxies-mcp [options]',
          '',
          'Options:',
          '  --http             Serve Streamable HTTP instead of stdio',
          '  --stateless        Stateless multi-tenant HTTP mode (requires --http)',
          '  --host <addr>      HTTP bind address (default 127.0.0.1)',
          '  --port <num>       HTTP port (default 3333 or $PORT)',
          '  --path <path>      HTTP MCP path (default /mcp)',
          '  --read-only        Disable all spending & mutating tools',
          '  --no-proxy-fetch   Disable direct proxy_fetch / check_proxy egress (recommended when hosted)',
          '  -v, --version      Print version',
          '  -h, --help         Show help',
          '',
          'Environment:',
          '  BARTPROXIES_API_KEY              Optional bpk_... key from https://bartproxies.com/dashboard/developers',
          '  BARTPROXIES_MAX_ORDER_USD        Max USD per single order (default 50; 0 = unlimited)',
          '  BARTPROXIES_DAILY_LIMIT_USD      Rolling 24h local spend limit (default 200; 0 = unlimited)',
          '  BARTPROXIES_READ_ONLY            true to remove spending/mutating tools',
          '  BARTPROXIES_DISABLE_PROXY_FETCH  true to disable direct proxy_fetch / check_proxy',
        ].join('\n') + '\n',
      );
      process.exit(0);
    }
  }
  return { http, stateless, host, port, path, readOnly, noProxyFetch };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig(process.env);
  if (args.readOnly) cfg.readOnly = true;
  if (args.noProxyFetch) cfg.disableProxyFetch = true;

  if (args.http) {
    const server = await startHttp(cfg, { host: args.host, port: args.port, path: args.path, stateless: args.stateless });
    log(`BartProxies MCP v${VERSION} listening on http://${args.host}:${args.port}${args.path} (${args.stateless ? 'stateless' : 'stateful'}${cfg.disableProxyFetch ? ', no-proxy-fetch' : ''})`);
    const shutdown = () => server.close(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const mcp = createServer(cfg);
  const transport = new StdioServerTransport();
  await mcp.connect(transport);
}

main().catch((e) => {
  log('fatal:', e);
  process.exit(1);
});
