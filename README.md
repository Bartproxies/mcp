# BartProxies MCP Server (`@bartproxies/mcp`)

[![BartProxies MCP server](https://glama.ai/mcp/servers/Bartproxies/mcp/badges/score.svg)](https://glama.ai/mcp/servers/Bartproxies/mcp)

Official Model Context Protocol (MCP) server for [BartProxies](https://bartproxies.com) — Tier-1 Static ISP proxies (US, CA, UK, FR), full `/24` ISP subnets, Native COX IPv6 `/64`, non-expiring Rotating Residential & 4G/5G Mobile proxies, Captcha proxies, AMD EPYC VPS, and 100 Gbps Bare Metal servers.

- **Zero-key mode out of the box** — 15 tools work immediately without an API key: live catalog, boolean stock checks, workload recommendations, exact quotes, coupon previews, server OS templates, user-supplied proxy/IP/DNSBL/ASN diagnostics, SSRF-guarded `proxy_fetch`, and code snippets for 10 frameworks.
- **Autonomous retail mode (`bpk_...` key, \$0 min deposit)** — add a free retail Agent API key from [bartproxies.com/dashboard/developers](https://bartproxies.com/dashboard/developers) to check wallet balance, buy & extend proxies/servers, fetch credentials for your own paid orders, switch HTTP/SOCKS5/IP whitelist auth, toggle **OS TCP/IP fingerprint emulation & latency matching**, and manage server power.
- **Automatic `BART2026` (50% off) on eligible lines** — Static ISP, `/24` Subnets, Rotating Residential, and 4G/5G Mobile automatically apply `BART2026` (50% off) unless overridden by another valid `coupon_code` (or `"none"`). Already net-priced lines (Native COX IPv6, Captcha, VPS, Bare Metal, Mac Mini, \$4.99 Trial) reject 50% codes server-side.
- **Strict IP-range privacy** — public catalog and stock endpoints expose in-stock `available: true|false` **only** — never BartProxies IP ranges, CIDRs, upstream hostnames, or raw stock counts. Credentials are returned **only** for orders the authenticated account has already purchased.

---

## Quick Start

### 0. Instant Hosted Remote MCP (Zero Install)

Connect directly over Streamable HTTP without installing anything:

```bash
# Zero-key discovery, quotes, BART2026 coupon checks & IP/DNSBL/ASN diagnostics
claude mcp add --transport http bartproxies https://bartproxies.com/api/mcp/public

# Authenticated autonomous wallet ordering, credentials, OS fingerprinting & servers
claude mcp add --transport http bartproxies https://bartproxies.com/api/mcp \
  --header "Authorization: Bearer bpk_your_key_here"

# OpenAI Codex CLI (hosted HTTP)
export BARTPROXIES_API_KEY="bpk_your_key_here"
codex mcp add bartproxies --url https://bartproxies.com/api/mcp \
  --bearer-token-env-var BARTPROXIES_API_KEY
```

**ChatGPT Web (Settings -> Apps & Connectors -> Developer Mode -> Create)**
- **Authenticated (OAuth 2.1):** URL `https://bartproxies.com/api/mcp`, Authentication: **OAuth** (sign in with BartProxies and choose your spending caps).
- **Zero-key:** URL `https://bartproxies.com/api/mcp/public`, Authentication: **No authentication**.

### 1. Local CLI — Zero-key install (adds local `proxy_fetch`, `check_proxy` & `audit_proxies`)

**Claude Code**
```bash
claude mcp add bartproxies -- npx -y github:Bartproxies/mcp
```

**Claude Desktop / Cursor / Windsurf (`mcpServers`)**
```json
{
  "mcpServers": {
    "bartproxies": {
      "command": "npx",
      "args": ["-y", "github:Bartproxies/mcp"]
    }
  }
}
```

**VS Code (`.vscode/mcp.json`)**
```json
{
  "servers": {
    "bartproxies": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "github:Bartproxies/mcp"]
    }
  }
}
```

### 2. Full autonomous mode (with wallet buying & order management)

Create a retail Agent API key (`bpk_...`) at **https://bartproxies.com/dashboard/developers** (or Dashboard -> Profile -> Agent API) with optional server-side per-order and daily USD spend caps, then pass `BARTPROXIES_API_KEY`:

```json
{
  "mcpServers": {
    "bartproxies": {
      "command": "npx",
      "args": ["-y", "github:Bartproxies/mcp"],
      "env": {
        "BARTPROXIES_API_KEY": "bpk_your_key_here",
        "BARTPROXIES_MAX_ORDER_USD": "50",
        "BARTPROXIES_DAILY_LIMIT_USD": "200"
      }
    }
  }
}
```

For read-only monitoring (balance, orders, credentials, zero spending or mutations), set `"BARTPROXIES_READ_ONLY": "true"` or pass `--read-only`.

### 3. Streamable HTTP transport (self-hosted or remote)

```bash
# Stateful HTTP (binds each session to caller's Authorization: Bearer bpk_... or x-api-key)
npx -y github:Bartproxies/mcp --http --host 127.0.0.1 --port 3333

# Multi-tenant stateless HTTP (disables direct proxy_fetch egress on shared hosts)
npx -y github:Bartproxies/mcp --http --stateless --no-proxy-fetch --host 0.0.0.0 --port 3333
```

Endpoints served in HTTP mode:
- `POST/GET/DELETE /mcp` — MCP Streamable HTTP endpoint
- `GET /healthz` — health check
- `GET /.well-known/mcp-server-card.json` — MCP server metadata

---

## Pricing & Standard 50% Discount (`BART2026`)

BartProxies lists standard proxy lines at list price with `BART2026` (50% off) always active. When quoting, buying, or extending via MCP:

| Product Line | List Price | Auto-Applied Coupon | Effective Price | Notes |
|---|---|---|---|---|
| **Static ISP** (AT&T, RCN, Cox, Comcast, Verizon/Frontier, Telus ULTRA/V1–V3, DTAG UK, Orange FR) | \$75 / \$145 / \$280 | `BART2026` (50% off) | **\$37.50 / \$72.50 / \$140** (25/50/100 IPs, 30d) | Unlimited bandwidth, 100 Gbps, OS fingerprint emulation |
| **Full `/24` ISP Subnets** (255 / 510 / 1,020 IPs) | \$800 / \$1,600 / \$3,200 | `BART2026` (50% off) | **\$400 / \$800 / \$1,600** (30d) | Full dedicated `/24` blocks |
| **Rotating Residential** (150+ countries) | \$30–\$16,000 | `BART2026` (50% off) | **\$15 (2 GB) to \$8,000 (10 TB)** | Non-expiring traffic, country/state/city/ASN targeting |
| **4G/5G Mobile** (non-expiring GB) | \$40–\$21,000 | `BART2026` (50% off) | **\$20 (2 GB) to \$10,500 (10 TB)** | Real carrier mobile IPs |
| **Native COX IPv6 `/64`** (18 quintillion IPs, Ashburn VA) | **\$34–\$750/mo** | None (net-priced) | **\$34 (10 Mbps) to \$750 (1 Gbps)** | 50% codes blocked server-side |
| **AMD EPYC VPS** (Ashburn VA) | **\$20 / \$50 / \$90/mo** | Whitelist only (`EPYC50`) | **\$20 / \$50 / \$90/mo** | 50% codes blocked server-side |
| **100 Gbps Bare Metal** (Ashburn VA / Toronto CA) | **\$125 / \$160 / \$400/mo** | Whitelist only (`CANADA125` on CA Metal `plan_11`) | **\$125 / \$160 / \$400/mo** | 50% codes blocked server-side |
| **Captcha Proxies** (25 / 50 / 100 IPs) | **\$28 / \$54 / \$100** | None (net-priced) | **\$28 / \$54 / \$100** | 50% codes blocked server-side |
| **Dedicated Mac mini M4** & **\$4.99 1-Hour Trial** | **\$400–\$649** / **\$4.99** | None (website checkout) | Same | Discovery + checkout link only |

Pass any other valid `coupon_code` (such as a sponsor code) to override `BART2026`, or pass `coupon_code: "none"` for list price.

---

## Tools Reference (36 Tools)

### Zero-Key Discovery & Advisory (8 tools)
| Tool | Description |
|---|---|
| `list_products` | Live catalog with list vs effective pricing (`BART2026` breakdown) and boolean `available` status (never IP ranges or counts). |
| `check_stock` | Live in-stock `true/false` check across ISP, Subnet, IPv6, Captcha, VPS, and Bare Metal. |
| `recommend_proxies` | Consultative advisor matching workload, geography, scale, and budget to the best product & effective price. |
| `quote_order` | Exact USD pricing + coupon breakdown for a new order (public) or order extension (with `order_id` + API key). |
| `preview_coupon` | Test any coupon (`BART2026`, `EPYC50`, `CANADA125`, sponsor codes) against a specific product/plan/package. |
| `list_server_templates` | Valid OS template IDs required when ordering VPS or Bare Metal servers. |
| `get_checkout_link` | Direct BartProxies product page URL + website coupon hint. |
| `get_spending_limits` | Local MCP auth mode, per-order cap, 24h rolling spend, and remaining allowance. |

### Free Diagnostics, Execution & Code Generation (7 tools)
| Tool | Description |
|---|---|
| `audit_proxies` | Batch-test 1–10 user-supplied proxies for reachability, latency, exit IP, country, city, and ISP. |
| `lookup_ip` | RDAP registration, owning org, CIDR, and reverse DNS for any user-supplied public IPv4/IPv6. |
| `check_ip_blacklist` | DNSBL reputation audit (Spamhaus ZEN, SpamCop, Barracuda, SORBS, CBL) for a user-supplied public IPv4. |
| `lookup_asn` | Organization holder and sample announced prefixes for a user-supplied ASN or public IP. |
| `check_proxy` | Direct reachability, exit IP, geo, latency, and optional DNSBL check via a raw proxy string or your own paid order. |
| `proxy_fetch` | SSRF-guarded HTTP(S) `GET`/`HEAD`/`POST` through a raw proxy or your own paid order, with `extract: "raw" \| "text" \| "metadata"`. |
| `generate_code_snippet` | Copy-paste snippets for `curl`, `python_requests`, `python_httpx`, `playwright`, `puppeteer`, `browser_use`, `selenium`, `node_fetch`, `scrapy`, and `env`. |

### Authenticated Read Tools (10 tools — requires `BARTPROXIES_API_KEY`)
| Tool | Description |
|---|---|
| `get_balance` | Wallet balance, per-key server caps, today's spend, top-up link, and local caps. |
| `get_transactions` | Recent wallet credits, debits, and refunds. |
| `get_topup_link` | Dashboard Add Balance URL (`?topup=1`) for Stripe card or crypto deposits. |
| `get_billing_settings` | Wallet balance, masked saved Stripe cards, Auto Top-Up settings, daily/monthly spend caps, and supported payment methods (card, saved_card, crypto, x402). |
| `list_payment_methods` | List saved Stripe cards (`brand`, `last4`, expiry, default flag — never raw card numbers). |
| `check_topup_status` | Live settlement status of a card (`pi_...`) or crypto (`orderId`) wallet top-up + updated balance. |
| `list_orders` | All orders on your account (both website & Agent API orders) with `expiringSoon` flags. |
| `get_order` | Live upstream status, real expiry, GB used/left, auth type, OS fingerprint, or server power/IP. |
| `get_proxies` | Credentials for **your own paid order** (ISP/Subnet/Captcha list, up to 1,000 IPv6 sticky `/64` lines, or geo-targeted rotating/mobile gateways) in 6 formats. |
| `get_server_status` | Live power state and primary IP of your paid VPS or Bare Metal server. |

### Authenticated Spend, Billing & Management Tools (11 tools — hidden in `--read-only`)
| Tool | Description |
|---|---|
| `buy_proxies` | Buy ISP, Subnet, COX IPv6, Rotating Residential, Mobile, Captcha, VPS, or Bare Metal from wallet balance (supports `auto_renew` and triggers Auto Top-Up if enabled). Dry-run preview unless `confirm: true` + `max_total_usd`. |
| `extend_order` | Extend a monthly order (+30d) or top up residential/mobile GB (triggers Auto Top-Up if enabled). Dry-run preview unless `confirm: true` + `max_total_usd`. |
| `set_auto_renew` | Enable or disable wallet auto-renew (24h before expiry, synced with Dashboard) on any 7+ day ISP, Subnet, COX IPv6, Captcha, VPS, or Bare Metal order. |
| `get_add_card_link` | Generate a 1-click PCI-safe Stripe hosted link (`bartproxies.com/pay/agent/...`) so the user can save a card directly with Stripe (never in chat) and optionally enable Auto Top-Up. |
| `manage_payment_method` | Switch default saved card (`set_default`) or detach a card (`remove`, requires `confirm: true`). |
| `configure_auto_topup` | Enable/disable Auto Top-Up, switch mode (`fixed_amount` vs `exact_shortfall`), and set per-charge/daily/monthly USD limits (`confirm: true` required to enable; respects Dashboard-only lock). |
| `create_topup_payment` | Top up wallet via 1-click Stripe card link (`method: "card"`), live Cryptomus crypto URL + direct on-chain deposit address (`method: "crypto"`, e.g. Base USDC, USDT, SOL, BTC), or instant off-session saved card (`method: "saved_card"`, `confirm: true` + `max_total_usd`). |
| `set_auth` | Generate fresh HTTP(S) (`user`) or SOCKS5 (`socks`) credentials on an ISP/Subnet/IPv6/Captcha order. |
| `whitelist_ip` | Switch an ISP/Subnet/IPv6/Captcha order to IP-whitelist auth (1–20 IPv4 addresses). |
| `set_fingerprint` | Set OS TCP/IP fingerprint emulation (`windows`, `macos`, `linux`, `android`, `ios`, `none`) and/or latency matching (`match`, `off`) on ISP, Subnet, or IPv6 orders. |
| `control_server_power` | Send `start`, `stop`, or `reboot` to your paid VPS or Bare Metal server (`confirm: true` required). |

### MCP Resources (4) & Workflow Prompts (6)
- **Resources:** `bartproxies://catalog`, `bartproxies://pricing`, `bartproxies://coupons`, `bartproxies://quickstart`
- **Prompts:** `recommend-proxies`, `buy-and-verify-proxies`, `setup-antidetect-fingerprint`, `audit-proxy-health`, `renew-expiring-orders`, `setup-auto-topup`

---

## Safety & Privacy Architecture

1. **Zero IP-range leakage:** Public endpoints never expose IP blocks, CIDRs, internal server hostnames, or raw stock counts — only `available: true|false`.
2. **Two-phase spending confirmation:** `buy_proxies` and `extend_order` always return a live dry-run quote unless `confirm: true` AND `max_total_usd >= quoted total` are supplied.
3. **Dual spend caps (local + server):** Enforces `BARTPROXIES_MAX_ORDER_USD` / `BARTPROXIES_DAILY_LIMIT_USD` locally (persisted in `~/.bartproxies-mcp`) AND server-side per-key caps in BartProxies RTDB.
4. **Idempotency & crash safety:** Every debit carries an `Idempotency-Key` stored both locally and server-side so network timeouts or retries never double-charge; upstream provisioning failures automatically refund the wallet.
5. **SSRF & credential hygiene:** `proxy_fetch` and `check_proxy` resolve DNS and block loopback, RFC1918, CGNAT, link-local, cloud metadata (`169.254.169.254`), and private IPv6 destinations, never auto-follow redirects, cap response size, and redact keys/passwords from errors and stderr logs.

---

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `BARTPROXIES_API_KEY` | *(unset)* | Optional `bpk_...` retail Agent API key. |
| `BARTPROXIES_SITE_URL` | `https://bartproxies.com` | Base website URL. |
| `BARTPROXIES_API_URL` | `https://bartproxies.com/api/agent/v1` | Agent API v1 base URL. |
| `BARTPROXIES_MAX_ORDER_USD` | `50` | Local max USD per single purchase (`0` disables). |
| `BARTPROXIES_DAILY_LIMIT_USD` | `200` | Local rolling 24h spend limit (`0` disables). |
| `BARTPROXIES_READ_ONLY` | `false` | Hide all spending & mutating tools. |
| `BARTPROXIES_DISABLE_PROXY_FETCH` | `false` | Disable `proxy_fetch` and `check_proxy` (recommended on shared hosts). |
| `BARTPROXIES_STATE_DIR` | `~/.bartproxies-mcp` | Local spend ledger & idempotency store. |
| `BARTPROXIES_API_TIMEOUT_MS` | `60000` | API request timeout (ms). |
| `BARTPROXIES_FETCH_TIMEOUT_MS` | `30000` | `proxy_fetch` timeout (max 120000 ms). |
| `BARTPROXIES_FETCH_MAX_BYTES` | `204800` | Max response body read by `proxy_fetch` (max 5 MB). |

---

## Glama MCP Server Listing

View [BartProxies MCP Server on Glama](https://glama.ai/mcp/servers/Bartproxies/mcp) to browse all available tools, check the quality score, or test the server online with [MCP Inspector](https://glama.ai/mcp/inspector).

---

## Development

```bash
npm install
npm test        # compiles TypeScript and runs unit, tool, proxyclient, and stdio/HTTP e2e tests
npm run smoke   # live read-only smoke test against https://bartproxies.com (or BARTPROXIES_SITE_URL)
```

## License

MIT — see [LICENSE](./LICENSE).
