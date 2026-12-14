// Local HTTP CONNECT and SOCKS5 proxies (user/pass auth) plus a target web server, for tests.
import net from 'node:net';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ProxyLog {
  connects: string[];
}

export async function startHttpConnectProxy(user: string, pass: string): Promise<{ port: number; log: ProxyLog; close: () => Promise<void> }> {
  const log: ProxyLog = { connects: [] };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let buf = Buffer.alloc(0);
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const head = buf.subarray(0, end).toString('latin1');
      const rest = buf.subarray(end + 4);
      const [line, ...hdrs] = head.split('\r\n');
      const [verb, authority] = line.split(' ');
      const auth = hdrs.find((h) => /^proxy-authorization:/i.test(h));
      const expected = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
      if (verb !== 'CONNECT') { client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'); return; }
      if (!auth || auth.split(': ')[1] !== expected) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
      log.connects.push(authority);
      const m = /^\[?([^\]]+)\]?:(\d+)$/.exec(authority)!;
      const upstream = net.connect(Number(m[2]), m[1], () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) upstream.write(rest);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.on('error', () => client.destroy());
    };
    client.on('data', onData);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    log,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

export async function startSocks5Proxy(user: string, pass: string): Promise<{ port: number; log: ProxyLog; close: () => Promise<void> }> {
  const log: ProxyLog = { connects: [] };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let stage = 0;
    let buf = Buffer.alloc(0);
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]) {
        const methods = [...buf.subarray(2, 2 + buf[1])];
        buf = buf.subarray(2 + buf[1]);
        if (!methods.includes(2)) { client.end(Buffer.from([5, 0xff])); return; }
        client.write(Buffer.from([5, 2]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 2) {
        const ulen = buf[1];
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen];
        if (buf.length < 3 + ulen + plen) return;
        const u = buf.subarray(2, 2 + ulen).toString();
        const p = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
        buf = buf.subarray(3 + ulen + plen);
        if (u !== user || p !== pass) { client.end(Buffer.from([1, 1])); return; }
        client.write(Buffer.from([1, 0]));
        stage = 2;
      }
      if (stage === 2 && buf.length >= 10) {
        if (buf[3] !== 1) { client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        const host = [...buf.subarray(4, 8)].join('.');
        const port = buf.readUInt16BE(8);
        buf = buf.subarray(10);
        stage = 3;
        client.off('data', onData);
        log.connects.push(`${host}:${port}`);
        const upstream = net.connect(port, host, () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (buf.length) upstream.write(buf);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        upstream.on('error', () => client.destroy());
      }
    };
    client.on('data', onData);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    log,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

/** Target site: /echo, /big (300 KB), /slow (never answers), /redirect, /ip (IP-info JSON), /bin. */
export async function startTarget(): Promise<{ port: number; close: () => Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (url.pathname === '/echo') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Test': 'yes' });
      return res.end(JSON.stringify({ method: req.method, path: url.pathname + url.search, host: req.headers.host, headers: req.headers, body: Buffer.concat(chunks).toString() }));
    }
    if (url.pathname === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('x'.repeat(300 * 1024));
    }
    if (url.pathname === '/slow') return; // never responds
    if (url.pathname === '/redirect') {
      res.writeHead(302, { Location: '/echo?from=redirect' });
      return res.end();
    }
    if (url.pathname === '/ip') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ip: '99.88.77.66', city: 'Dallas', region: 'Texas', country: 'US', org: 'AS7018 AT&T Services, Inc.' }));
    }
    if (url.pathname === '/bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(Buffer.from([0, 1, 2, 255]));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
