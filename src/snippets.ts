// Ready-to-run BartProxies integration code snippet generator.
import type { ParsedProxy } from './format.js';

export type SnippetFramework =
  | 'curl'
  | 'python_requests'
  | 'python_httpx'
  | 'playwright'
  | 'puppeteer'
  | 'browser_use'
  | 'selenium'
  | 'node_fetch'
  | 'scrapy'
  | 'env';

function proxyUrl(p: ParsedProxy): string {
  const scheme = p.protocol === 'socks5' ? 'socks5' : 'http';
  const host = p.host.includes(':') ? `[${p.host}]` : p.host;
  if (p.username !== null) {
    return `${scheme}://${encodeURIComponent(p.username)}:${encodeURIComponent(p.password ?? '')}@${host}:${p.port}`;
  }
  return `${scheme}://${host}:${p.port}`;
}

function serverOnly(p: ParsedProxy): string {
  const scheme = p.protocol === 'socks5' ? 'socks5' : 'http';
  const host = p.host.includes(':') ? `[${p.host}]` : p.host;
  return `${scheme}://${host}:${p.port}`;
}

export function generateSnippet(framework: SnippetFramework, proxy: ParsedProxy, targetUrl = 'https://api.ipify.org?format=json'): {
  framework: SnippetFramework;
  language: string;
  code: string;
  notes: string[];
} {
  const fullUrl = proxyUrl(proxy);
  const server = serverOnly(proxy);
  const hasAuth = proxy.username !== null;

  switch (framework) {
    case 'curl':
      return {
        framework,
        language: 'bash',
        code: `curl -x "${fullUrl}" "${targetUrl}"`,
        notes: [
          proxy.protocol === 'socks5'
            ? 'Use --socks5-hostname or socks5h:// to resolve DNS through the proxy.'
            : 'For HTTPS targets, curl issues an HTTP CONNECT tunnel automatically.',
        ],
      };

    case 'python_requests':
      return {
        framework,
        language: 'python',
        code: [
          'import requests',
          '',
          `PROXY = "${fullUrl}"`,
          'proxies = {"http": PROXY, "https": PROXY}',
          '',
          `res = requests.get("${targetUrl}", proxies=proxies, timeout=30)`,
          'res.raise_for_status()',
          'print(res.status_code, res.text[:300])',
        ].join('\n'),
        notes: proxy.protocol === 'socks5' ? ['Install SOCKS support: pip install "requests[socks]"'] : ['Install: pip install requests'],
      };

    case 'python_httpx':
      return {
        framework,
        language: 'python',
        code: [
          'import httpx',
          '',
          `with httpx.Client(proxy="${fullUrl}", timeout=30.0) as client:`,
          `    res = client.get("${targetUrl}")`,
          '    res.raise_for_status()',
          '    print(res.status_code, res.text[:300])',
        ].join('\n'),
        notes: proxy.protocol === 'socks5' ? ['Install SOCKS support: pip install "httpx[socks]"'] : ['Install: pip install httpx'],
      };

    case 'playwright':
      return {
        framework,
        language: 'typescript',
        code: [
          'import { chromium } from "playwright";',
          '',
          'const browser = await chromium.launch({',
          '  proxy: {',
          `    server: "${server}",`,
          ...(hasAuth ? [`    username: "${proxy.username}",`, `    password: "${proxy.password ?? ''}",`] : []),
          '  },',
          '});',
          'const page = await browser.newPage();',
          `await page.goto("${targetUrl}", { waitUntil: "domcontentloaded" });`,
          'console.log(await page.title());',
          'await browser.close();',
        ].join('\n'),
        notes: ['Tip: On BartProxies ISP or COX IPv6 orders, call set_fingerprint(fingerprint="windows", latency="match") to align your TCP/IP stack with Chromium on Windows.'],
      };

    case 'puppeteer':
      return {
        framework,
        language: 'javascript',
        code: [
          'import puppeteer from "puppeteer";',
          '',
          'const browser = await puppeteer.launch({',
          `  args: ["--proxy-server=${server}"],`,
          '});',
          'const page = await browser.newPage();',
          ...(hasAuth ? [`await page.authenticate({ username: "${proxy.username}", password: "${proxy.password ?? ''}" });`] : []),
          `await page.goto("${targetUrl}", { waitUntil: "domcontentloaded" });`,
          'console.log(await page.title());',
          'await browser.close();',
        ].join('\n'),
        notes: ['Chromium does not support authenticated SOCKS5 directly; use HTTP auth or IP whitelisting (whitelist_ip) for Puppeteer.'],
      };

    case 'browser_use':
      return {
        framework,
        language: 'python',
        code: [
          'from browser_use import Agent, Browser, BrowserConfig, ProxySettings',
          '',
          'browser = Browser(',
          '    config=BrowserConfig(',
          '        proxy=ProxySettings(',
          `            server="${server}",`,
          ...(hasAuth ? [`            username="${proxy.username}",`, `            password="${proxy.password ?? ''}",`] : []),
          '        )',
          '    )',
          ')',
          '# Pass `browser=browser` into Agent(task=..., llm=..., browser=browser)',
        ].join('\n'),
        notes: ['BartProxies dedicated Tier-1 ISP proxies provide unlimited bandwidth and 0 fraud score for long-running browser-use sessions.'],
      };

    case 'selenium':
      return {
        framework,
        language: 'python',
        code: hasAuth
          ? [
              'from seleniumwire import webdriver',
              '',
              'options = {',
              '    "proxy": {',
              `        "http": "${fullUrl}",`,
              `        "https": "${fullUrl}",`,
              '    }',
              '}',
              'driver = webdriver.Chrome(seleniumwire_options=options)',
              `driver.get("${targetUrl}")`,
              'print(driver.title)',
              'driver.quit()',
            ].join('\n')
          : [
              'from selenium import webdriver',
              '',
              'opts = webdriver.ChromeOptions()',
              `opts.add_argument("--proxy-server=${server}")`,
              'driver = webdriver.Chrome(options=opts)',
              `driver.get("${targetUrl}")`,
              'print(driver.title)',
              'driver.quit()',
            ].join('\n'),
        notes: ['Tip: For native Selenium without selenium-wire, switch your BartProxies ISP/IPv6 order to IP whitelist via whitelist_ip.'],
      };

    case 'node_fetch':
      return {
        framework,
        language: 'javascript',
        code: [
          'import { ProxyAgent, fetch } from "undici";',
          '',
          `const dispatcher = new ProxyAgent("${fullUrl}");`,
          `const res = await fetch("${targetUrl}", { dispatcher });`,
          'console.log(res.status, (await res.text()).slice(0, 300));',
        ].join('\n'),
        notes: ['Node 20+: npm i undici'],
      };

    case 'scrapy':
      return {
        framework,
        language: 'python',
        code: [
          'import scrapy',
          '',
          'class BartProxiesSpider(scrapy.Spider):',
          '    name = "bartproxies_example"',
          `    start_urls = ["${targetUrl}"]`,
          '',
          '    def start_requests(self):',
          '        for url in self.start_urls:',
          `            yield scrapy.Request(url, meta={"proxy": "${fullUrl}"})`,
          '',
          '    def parse(self, response):',
          '        yield {"url": response.url, "status": response.status}',
        ].join('\n'),
        notes: ['BartProxies rotating residential or Native COX IPv6 (/64) work cleanly with per-request rotation in Scrapy.'],
      };

    case 'env':
      return {
        framework,
        language: 'bash',
        code: [
          `export HTTP_PROXY="${fullUrl}"`,
          `export HTTPS_PROXY="${fullUrl}"`,
          `export ALL_PROXY="${fullUrl}"`,
        ].join('\n'),
        notes: ['Respected automatically by curl, Python requests/httpx, Go net/http, Git, and most CLI tools.'],
      };
  }
}
