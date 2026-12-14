// Keeps API keys and proxy passwords out of logs and error messages.
const secrets = new Set<string>();

export function registerSecret(value: string | null | undefined): void {
  if (value && value.length >= 6) secrets.add(value);
}

export function redact(text: string): string {
  let out = String(text);
  for (const s of secrets) out = out.split(s).join('[redacted]');
  return out
    .replace(/bpk_[A-Za-z0-9]{8,}/g, 'bpk_[redacted]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^\s:@/]+):([^\s@/]+)@/gi, '$1$2:[redacted]@')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    .replace(/("?(?:password|pass|apiKey|api_key|authorization)"?\s*[:=]\s*"?)[^\s",}]+/gi, '$1[redacted]');
}

/** stderr logger (stdout belongs to the stdio MCP transport). */
export function log(...parts: unknown[]): void {
  const line = parts.map((p) => (p instanceof Error ? p.message : typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  process.stderr.write(`[bartproxies-mcp] ${redact(line)}\n`);
}
