// SSRF-hardened HTTP(S) client tunneling through an HTTP CONNECT or SOCKS5 proxy:
// - Resolves both proxy and target hostnames and rejects private/loopback/link-local/CGNAT/metadata IPs
// - Pins tunnel connections to validated IPs (preserving TLS SNI for the real hostname)
// - Never follows redirects automatically
// - Supports optional HTML-to-text / metadata extraction for LLM & browsing agents

import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import type { ParsedProxy } from './format.js';
import {
  AddressPolicy,
  BlockedAddressError,
  Lookup,
  isAllowedPort,
  publicOnly,
  resolveSafe,
  systemLookup,
} from './netguard.js';

export type ExtractMode = 'raw' | 'text' | 'metadata';

export interface FetchOptions {
  url: string;
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  extract?: ExtractMode;
  policy?: AddressPolicy;
  lookup?: Lookup;
  ca?: string | Buffer;
}

export interface FetchResult {
  status: number;
  statusText: string;
  headers: Record<string, string | string[]>;
  body: string;
  bodyEncoding: 'utf8' | 'base64';
  bytes: number;
  truncated: boolean;
  elapsedMs: number;
  redirectLocation: string | null;
  extracted?: {
    title: string | null;
    description: string | null;
    text?: string;
  };
}

const FORBIDDEN_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization',
  'proxy-connection', 'upgrade', 'te', 'trailer', 'keep-alive', 'expect',
]);

export class ProxyFetchError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(new ProxyFetchError('timeout', `${what} timed out after ${ms} ms`));
      }, ms);
    }),
  ]);
}

function connectTcp(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    s.once('connect', () => {
      s.removeAllListeners('error');
      resolve(s);
    });
    s.once('error', (e) => reject(new ProxyFetchError('proxy_unreachable', `Could not connect to proxy: ${e.message}`)));
  });
}

function readUntil(socket: net.Socket, predicate: (buf: Buffer) => number): Promise<{ head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = predicate(buf);
      if (end >= 0) {
        cleanup();
        resolve({ head: buf.subarray(0, end), rest: buf.subarray(end) });
      } else if (buf.length > 65536) {
        cleanup();
        reject(new ProxyFetchError('proxy_protocol', 'Proxy sent an oversized handshake'));
      }
    };
    const onError = (e: Error) => { cleanup(); reject(new ProxyFetchError('proxy_error', e.message)); };
    const onClose = () => { cleanup(); reject(new ProxyFetchError('proxy_closed', 'Proxy closed the connection during handshake')); };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function readBytes(socket: net.Socket, n: number): Promise<Buffer> {
  return readUntil(socket, (b) => (b.length >= n ? n : -1)).then(({ head, rest }) => {
    if (rest.length) socket.unshift(rest);
    return head;
  });
}

async function httpConnectTunnel(proxyIp: string, proxy: ParsedProxy, targetIp: string, targetPort: number): Promise<net.Socket> {
  const socket = await connectTcp(proxyIp, proxy.port);
  const authority = net.isIPv6(targetIp) ? `[${targetIp}]:${targetPort}` : `${targetIp}:${targetPort}`;
  let req = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
  if (proxy.username !== null) {
    req += `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')}\r\n`;
  }
  req += '\r\n';
  socket.write(req);
  const { head, rest } = await readUntil(socket, (b) => {
    const i = b.indexOf('\r\n\r\n');
    return i >= 0 ? i + 4 : -1;
  });
  const statusLine = head.toString('latin1').split('\r\n')[0];
  const code = Number(statusLine.split(' ')[1]);
  if (code !== 200) {
    socket.destroy();
    if (code === 407) {
      throw new ProxyFetchError('proxy_auth_failed', 'Proxy rejected credentials (407). If this order uses IP auth, whitelist your IP or switch it with set_auth.');
    }
    throw new ProxyFetchError('proxy_refused', `Proxy refused CONNECT: ${statusLine}`);
  }
  if (rest.length) socket.unshift(rest);
  return socket;
}

function ipv6Bytes(ip: string): Buffer {
  const [headPart, tailPart] = ip.split('::');
  const head = headPart ? headPart.split(':') : [];
  const tail = tailPart !== undefined && tailPart ? tailPart.split(':') : [];
  const fill = new Array(8 - head.length - tail.length).fill('0');
  const groups = tailPart !== undefined ? [...head, ...fill, ...tail] : head;
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || '0', 16), i * 2));
  return out;
}

async function socks5Tunnel(proxyIp: string, proxy: ParsedProxy, targetIp: string, targetPort: number): Promise<net.Socket> {
  const socket = await connectTcp(proxyIp, proxy.port);
  const withAuth = proxy.username !== null;
  socket.write(Buffer.from(withAuth ? [5, 2, 0, 2] : [5, 1, 0]));
  const greet = await readBytes(socket, 2);
  if (greet[0] !== 5) { socket.destroy(); throw new ProxyFetchError('proxy_protocol', 'Not a SOCKS5 proxy'); }
  if (greet[1] === 2) {
    if (!withAuth) { socket.destroy(); throw new ProxyFetchError('proxy_auth_failed', 'SOCKS5 proxy requires username/password'); }
    const u = Buffer.from(proxy.username!);
    const p = Buffer.from(proxy.password ?? '');
    if (u.length > 255 || p.length > 255) { socket.destroy(); throw new ProxyFetchError('proxy_auth_failed', 'SOCKS5 credentials exceed 255 bytes'); }
    socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
    const auth = await readBytes(socket, 2);
    if (auth[1] !== 0) { socket.destroy(); throw new ProxyFetchError('proxy_auth_failed', 'SOCKS5 proxy rejected credentials'); }
  } else if (greet[1] !== 0) {
    socket.destroy();
    throw new ProxyFetchError('proxy_auth_failed', 'SOCKS5 proxy offered no supported auth method');
  }
  const v6 = net.isIPv6(targetIp);
  const addr = v6 ? Buffer.concat([Buffer.from([4]), ipv6Bytes(targetIp)]) : Buffer.from([1, ...targetIp.split('.').map(Number)]);
  const port = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, port]));
  const head = await readBytes(socket, 4);
  if (head[1] !== 0) { socket.destroy(); throw new ProxyFetchError('proxy_refused', `SOCKS5 connect failed (code ${head[1]})`); }
  const atyp = head[3];
  const restLen = atyp === 1 ? 6 : atyp === 4 ? 18 : (await readBytes(socket, 1))[0] + 2;
  await readBytes(socket, restLen);
  return socket;
}

const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|ld\+json|xhtml\+xml|rss\+xml|atom\+xml)|image\/svg)/i;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

export function extractHtml(html: string, mode: 'text' | 'metadata'): { title: string | null; description: string | null; text?: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) || null : null;
  const descMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  const description = descMatch ? decodeHtmlEntities(descMatch[1].replace(/\s+/g, ' ').trim()) || null : null;
  if (mode === 'metadata') return { title, description };

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article|header|footer)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t\r]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, description, text };
}

export async function fetchViaProxy(proxy: ParsedProxy, opts: FetchOptions): Promise<FetchResult> {
  const policy = opts.policy ?? publicOnly;
  const lookup = opts.lookup ?? systemLookup;
  const method = opts.method ?? 'GET';
  if (!['GET', 'HEAD', 'POST'].includes(method)) throw new ProxyFetchError('bad_method', 'Only GET, HEAD, and POST are allowed');
  let url: URL;
  try {
    url = new URL(opts.url);
  } catch {
    throw new ProxyFetchError('bad_url', 'Invalid target URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ProxyFetchError('bad_url', 'Only http:// and https:// URLs are allowed');
  if (url.username || url.password) throw new ProxyFetchError('bad_url', 'Credentials in target URLs are not allowed');
  const isHttps = url.protocol === 'https:';
  const port = Number(url.port || (isHttps ? 443 : 80));
  if (!isAllowedPort(port)) throw new ProxyFetchError('blocked_port', `Port ${port} is not allowed`);
  if (opts.body !== undefined && Buffer.byteLength(opts.body) > 1024 * 1024) throw new ProxyFetchError('body_too_large', 'Request body cannot exceed 1 MB');

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const started = performance.now();
  const deadline = Date.now() + opts.timeoutMs;
  let socket: net.Socket | null = null;
  const kill = () => socket?.destroy();

  const run = async (): Promise<FetchResult> => {
    const [target, proxyAddr] = await Promise.all([
      resolveSafe(hostname, policy, lookup),
      resolveSafe(proxy.host, policy, lookup),
    ]);
    socket = proxy.protocol === 'socks5'
      ? await socks5Tunnel(proxyAddr.address, proxy, target.address, port)
      : await httpConnectTunnel(proxyAddr.address, proxy, target.address, port);

    let conn: net.Socket = socket;
    if (isHttps) {
      conn = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const t = tls.connect({
          socket: socket!,
          servername: net.isIP(hostname) ? undefined : hostname,
          ALPNProtocols: ['http/1.1'],
          ca: opts.ca,
        });
        t.once('secureConnect', () => resolve(t));
        t.once('error', (e) => reject(new ProxyFetchError('tls_error', `TLS error: ${e.message}`)));
      });
      socket = conn;
    }

    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (compatible; bartproxies-mcp/2.0; +https://bartproxies.com/mcp)',
      Accept: '*/*',
      'Accept-Encoding': 'identity',
    };
    for (const [k, v] of Object.entries(opts.headers || {})) {
      if (FORBIDDEN_HEADERS.has(k.toLowerCase()) || /[\r\n]/.test(String(v)) || /[\r\n:]/.test(k)) continue;
      headers[k] = String(v);
    }
    headers.Host = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    headers.Connection = 'close';
    if (opts.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(opts.body));

    return await new Promise<FetchResult>((resolve, reject) => {
      const req = http.request(
        { method, path: `${url.pathname}${url.search}`, headers, createConnection: () => conn } as http.RequestOptions,
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          let truncated = false;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            const buf = Buffer.concat(chunks);
            const ctype = String(res.headers['content-type'] || '');
            const textual = !ctype || TEXTUAL.test(ctype);
            const status = res.statusCode || 0;
            const body = textual ? buf.toString('utf8') : buf.toString('base64');
            const extractMode = opts.extract ?? 'raw';
            const extracted = textual && extractMode !== 'raw' && /html/i.test(ctype || body.slice(0, 256))
              ? extractHtml(body, extractMode)
              : undefined;
            resolve({
              status,
              statusText: res.statusMessage || '',
              headers: res.headers as Record<string, string | string[]>,
              body: extractMode === 'metadata' && extracted ? '' : extractMode === 'text' && extracted?.text !== undefined ? extracted.text : body,
              bodyEncoding: textual ? 'utf8' : 'base64',
              bytes,
              truncated,
              elapsedMs: Math.round(performance.now() - started),
              redirectLocation: status >= 300 && status < 400 && res.headers.location ? new URL(res.headers.location, url).toString() : null,
              ...(extracted ? { extracted } : {}),
            });
          };
          res.on('data', (c: Buffer) => {
            if (truncated) return;
            const room = opts.maxBytes - bytes;
            if (c.length > room) {
              chunks.push(c.subarray(0, Math.max(0, room)));
              bytes += Math.max(0, room);
              truncated = true;
              finish();
              res.destroy();
              return;
            }
            chunks.push(c);
            bytes += c.length;
          });
          res.on('end', finish);
          res.on('close', finish);
          res.on('error', (e) => (truncated ? finish() : reject(new ProxyFetchError('read_error', e.message))));
        },
      );
      req.on('error', (e: any) => reject(new ProxyFetchError('request_error', e.message || e.code || String(e))));
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  };

  try {
    return await withTimeout(run(), Math.max(1, deadline - Date.now()), 'Proxy request', kill);
  } finally {
    kill();
  }
}

export { BlockedAddressError };
