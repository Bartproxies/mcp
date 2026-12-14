import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchViaProxy, extractHtml } from '../src/proxyclient.js';
import { parseProxy } from '../src/format.js';
import { BlockedAddressError } from '../src/netguard.js';
import { startHttpConnectProxy, startSocks5Proxy, startTarget } from './mock/mock-proxy.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import type { AddressInfo } from 'node:net';

const allowLoopback = { allow: (ip: string) => ip === '127.0.0.1' };
const base = { timeoutMs: 5000, maxBytes: 200 * 1024 };

test('proxy client: HTTP CONNECT, SOCKS5, HTML extraction, caps, redirects, auth errors, SSRF', async (t) => {
  const target = await startTarget();
  const hp = await startHttpConnectProxy('alice', 's3cret');
  const sp = await startSocks5Proxy('bob', 'pw');
  t.after(async () => { await target.close(); await hp.close(); await sp.close(); });
  const T = `http://127.0.0.1:${target.port}`;
  const httpProxy = parseProxy(`127.0.0.1:${hp.port}:alice:s3cret`);
  const socksProxy = parseProxy(`socks5://bob:pw@127.0.0.1:${sp.port}`);

  await t.test('GET through HTTP CONNECT, tunnel pinned to resolved IP', async () => {
    const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
    const r = await fetchViaProxy(httpProxy, { ...base, url: `http://site.test:${target.port}/echo?x=1`, policy: allowLoopback, lookup });
    assert.equal(r.status, 200);
    const echo = JSON.parse(r.body);
    assert.equal(echo.path, '/echo?x=1');
    assert.equal(echo.host, `site.test:${target.port}`);
    assert.equal(hp.log.connects.at(-1), `127.0.0.1:${target.port}`);
  });

  await t.test('POST through SOCKS5 with forbidden headers dropped', async () => {
    const r = await fetchViaProxy(socksProxy, { ...base, url: `${T}/echo`, method: 'POST', body: '{"a":1}', headers: { 'Content-Type': 'application/json', 'X-Mine': '1', Host: 'evil', 'Proxy-Authorization': 'x' }, policy: allowLoopback });
    const echo = JSON.parse(r.body);
    assert.equal(echo.method, 'POST');
    assert.equal(echo.body, '{"a":1}');
    assert.equal(echo.headers['proxy-authorization'], undefined);
  });

  await t.test('HTML text and metadata extraction for LLM agents', () => {
    const html = '<html><head><title>Bart Test</title><meta name="description" content="Proxy page"><script>evil()</script></head><body><h1>Hello</h1><p>World</p></body></html>';
    const text = extractHtml(html, 'text');
    assert.equal(text.title, 'Bart Test');
    assert.equal(text.description, 'Proxy page');
    assert.equal(text.text?.includes('evil'), false);
    assert.ok(text.text?.includes('Hello'));
    const meta = extractHtml(html, 'metadata');
    assert.equal(meta.text, undefined);
  });

  await t.test('body capped, binary base64, redirects not followed, timeout', async () => {
    const big = await fetchViaProxy(httpProxy, { ...base, url: `${T}/big`, policy: allowLoopback });
    assert.equal(big.truncated, true);
    assert.equal(big.bytes, 200 * 1024);

    const bin = await fetchViaProxy(httpProxy, { ...base, url: `${T}/bin`, policy: allowLoopback });
    assert.equal(bin.bodyEncoding, 'base64');

    const red = await fetchViaProxy(httpProxy, { ...base, url: `${T}/redirect`, policy: allowLoopback });
    assert.equal(red.status, 302);
    assert.equal(red.redirectLocation, `${T}/echo?from=redirect`);

    await assert.rejects(fetchViaProxy(httpProxy, { ...base, timeoutMs: 300, url: `${T}/slow`, policy: allowLoopback }), /timed out/);
  });

  await t.test('wrong proxy credentials & SSRF blocks', async () => {
    await assert.rejects(fetchViaProxy(parseProxy(`127.0.0.1:${hp.port}:alice:wrong`), { ...base, url: `${T}/echo`, policy: allowLoopback }), /407/);
    await assert.rejects(fetchViaProxy(parseProxy(`socks5://bob:nope@127.0.0.1:${sp.port}`), { ...base, url: `${T}/echo`, policy: allowLoopback }), /rejected credentials/);

    const before = hp.log.connects.length;
    await assert.rejects(fetchViaProxy(httpProxy, { ...base, url: `${T}/echo` }), BlockedAddressError);
    const publicProxy = parseProxy('8.8.8.8:3128:a:b');
    await assert.rejects(fetchViaProxy(publicProxy, { ...base, url: 'http://169.254.169.254/latest/meta-data/' }), BlockedAddressError);
    await assert.rejects(fetchViaProxy(publicProxy, { ...base, url: 'http://[fd00:ec2::254]/' }), BlockedAddressError);
    await assert.rejects(fetchViaProxy(publicProxy, { ...base, url: 'http://metadata.test/', lookup: async () => [{ address: '169.254.169.254', family: 4 }] }), BlockedAddressError);
    assert.equal(hp.log.connects.length, before);
  });

  await t.test('HTTPS certificate verification through tunnel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bp-tls-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=site.test',
      '-addext', 'subjectAltName=DNS:site.test', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
    const cert = readFileSync(join(dir, 'c.pem'));
    const srv = https.createServer({ key: readFileSync(join(dir, 'k.pem')), cert }, (req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(`tls ok ${req.headers.host}`); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
    try {
      const r = await fetchViaProxy(httpProxy, { ...base, url: `https://site.test:${port}/`, policy: allowLoopback, lookup, ca: cert });
      assert.equal(r.body, `tls ok site.test:${port}`);
      await assert.rejects(fetchViaProxy(httpProxy, { ...base, url: `https://other.test:${port}/`, policy: allowLoopback, lookup, ca: cert }), /TLS error/);
    } finally {
      srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }
  });

  await t.test('only http(s), allowed ports and methods', async () => {
    const p = parseProxy('8.8.8.8:3128');
    await assert.rejects(fetchViaProxy(p, { ...base, url: 'file:///etc/passwd' }), /Only http/);
    await assert.rejects(fetchViaProxy(p, { ...base, url: 'http://example.com:25/' }), /Port 25/);
    await assert.rejects(fetchViaProxy(p, { ...base, url: 'http://u:p@example.com/' }), /Credentials in target URLs/);
    await assert.rejects(fetchViaProxy(p, { ...base, url: 'http://example.com/', method: 'DELETE' as any }), /Only GET/);
  });
});
