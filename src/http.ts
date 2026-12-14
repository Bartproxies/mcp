// Streamable HTTP MCP transport supporting both:
//   - Stateful sessions (default): each MCP session binds to the caller's bpk_... key
//   - Stateless mode (--stateless): fresh McpServer per POST for horizontal scaling / remote connectors
//
// Also serves GET /healthz and GET /.well-known/mcp-server-card.json.
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Config } from './config.js';
import { createServer, VERSION, type ServerDeps } from './server.js';
import { log } from './redact.js';

export interface HttpOptions {
  host: string;
  port: number;
  path?: string;
  stateless?: boolean;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function keyFrom(req: IncomingMessage): string | null {
  const authz = req.headers.authorization;
  if (authz && /^Bearer\s+/i.test(authz)) return authz.replace(/^Bearer\s+/i, '').trim() || null;
  const x = req.headers['x-api-key'];
  return typeof x === 'string' && x.trim() ? x.trim() : null;
}

const tag = (key: string | null) => createHash('sha256').update(key || '').digest('hex').slice(0, 16);

async function readBody(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

function setCors(res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, mcp-session-id, mcp-protocol-version');
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  setCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

export function startHttp(cfg: Config, opts: HttpOptions, deps: ServerDeps = {}): Promise<Server> {
  const path = opts.path || '/mcp';
  const loopback = LOOPBACK.has(opts.host);
  const stateless = Boolean(opts.stateless);
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; keyTag: string; lastUsed: number }>();
  let allowedHosts: string[] | undefined;

  const reaper = setInterval(() => {
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [id, s] of sessions.entries()) {
      if (s.lastUsed < cutoff) {
        s.transport.close().catch(() => {});
        sessions.delete(id);
      }
    }
  }, 10 * 60 * 1000);
  reaper.unref();

  const httpServer = createHttpServer(async (req, res) => {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/healthz') {
        return sendJson(res, 200, {
          ok: true,
          service: 'bartproxies-mcp',
          version: VERSION,
          mode: stateless ? 'stateless' : 'stateful',
          activeSessions: sessions.size,
        });
      }
      if (url.pathname === '/.well-known/mcp-server-card.json') {
        return sendJson(res, 200, {
          name: 'com.bartproxies/mcp',
          title: 'BartProxies',
          version: VERSION,
          description: 'Browse, quote, purchase, test, and manage BartProxies ISP, /24 Subnet, COX IPv6 /64, Rotating Residential, Mobile proxies, and VPS/Bare Metal servers.',
          websiteUrl: `${cfg.siteUrl}/mcp`,
          endpoint: path,
          transport: 'streamable-http',
          authentication: {
            optional: true,
            schemes: ['bearer', 'x-api-key'],
            description: 'Optional bpk_... Agent API key ($0 min deposit) for autonomous wallet purchases & order management. Discovery, coupon previews, and diagnostic tools work without a key.',
          },
        });
      }
      if (url.pathname !== path) return sendJson(res, 404, { error: 'Not found', mcpEndpoint: path, healthz: '/healthz' });

      const headerKey = keyFrom(req);
      const key = headerKey || (loopback ? cfg.apiKey : null);

      if (stateless) {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed in stateless mode' }, id: null });
        }
        const body = await readBody(req);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableDnsRebindingProtection: Boolean(allowedHosts),
          allowedHosts,
        });
        const server = createServer({ ...cfg, apiKey: key }, deps);
        await server.connect(transport);
        res.on('close', () => {
          transport.close().catch(() => {});
          server.close().catch(() => {});
        });
        await transport.handleRequest(req, res, body);
        return;
      }

      const sessionId = req.headers['mcp-session-id'];
      const sid = Array.isArray(sessionId) ? sessionId[0] : sessionId;
      if (sid) {
        const s = sessions.get(sid);
        if (!s) return sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
        if (s.keyTag !== tag(key)) return sendJson(res, 403, { jsonrpc: '2.0', error: { code: -32003, message: 'API key does not match this session' }, id: null });
        s.lastUsed = Date.now();
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        return await s.transport.handleRequest(req, res, body);
      }

      if (req.method !== 'POST') return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Missing mcp-session-id' }, id: null });
      const body = await readBody(req);
      if (!isInitializeRequest(body)) return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'First request must be initialize' }, id: null });

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableDnsRebindingProtection: Boolean(allowedHosts),
        allowedHosts,
        onsessioninitialized: (id) => { sessions.set(id, { transport, keyTag: tag(key), lastUsed: Date.now() }); },
        onsessionclosed: (id) => { sessions.delete(id); },
      });
      transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
      const server = createServer({ ...cfg, apiKey: key }, deps);
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e: any) {
      log('http error:', e);
      if (!res.headersSent) {
        const status = typeof e?.status === 'number' ? e.status : 500;
        sendJson(res, status, {
          jsonrpc: '2.0',
          error: { code: -32603, message: status === 413 ? 'Body too large' : status === 400 ? 'Invalid JSON' : 'Internal error' },
          id: null,
        });
      }
    }
  });

  httpServer.on('close', () => {
    clearInterval(reaper);
    for (const s of sessions.values()) s.transport.close().catch(() => {});
    sessions.clear();
  });

  return new Promise((resolve) => {
    httpServer.listen(opts.port, opts.host, () => {
      const port = (httpServer.address() as AddressInfo).port;
      if (loopback) allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
      resolve(httpServer);
    });
  });
}
