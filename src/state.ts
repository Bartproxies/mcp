// Local spending ledger: enforces BARTPROXIES_DAILY_LIMIT_USD across calls and across
// processes (several MCP clients can run this server at once), plus a cache of finished
// purchases by idempotency key so a retried tool call never buys twice.
//
// File: <stateDir>/state-<sha256(apiKey)[0:16]>.json   Lock: <file>.lock (mkdir-based).
import { mkdir, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LedgerEntry {
  /** idempotency key of the purchase */
  id: string;
  at: number;
  usd: number;
  tool: string;
  status: 'pending' | 'done';
  orderId?: string | null;
  /** cached tool result (no proxy passwords) for replays */
  result?: unknown;
}

interface StateFile {
  version: 1;
  ledger: LedgerEntry[];
}

export class SpendState {
  readonly file: string;
  private lockDir: string;

  constructor(stateDir: string, apiKey: string | null) {
    const tag = createHash('sha256').update(apiKey || 'no-key').digest('hex').slice(0, 16);
    this.file = join(stateDir, `state-${tag}.json`);
    this.lockDir = `${this.file}.lock`;
  }

  private async read(): Promise<StateFile> {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      if (data && Array.isArray(data.ledger)) return data;
    } catch {
      /* missing or corrupt: start fresh */
    }
    return { version: 1, ledger: [] };
  }

  private async write(s: StateFile): Promise<void> {
    const now = Date.now();
    // keep 48 h of history: enough for the rolling 24 h window and 24 h replays
    s.ledger = s.ledger.filter((e) => now - e.at < 2 * DAY_MS);
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(s, null, 1), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  /** Run fn while holding the lock (stale locks older than 30 s are broken). */
  async withLock<T>(fn: (s: StateFile) => Promise<T> | T): Promise<T> {
    await mkdir(join(this.file, '..'), { recursive: true, mode: 0o700 });
    const start = Date.now();
    for (;;) {
      try {
        await mkdir(this.lockDir);
        break;
      } catch (e: any) {
        if (e.code !== 'EEXIST') throw e;
        try {
          const st = await stat(this.lockDir);
          if (Date.now() - st.mtimeMs > 30000) await rm(this.lockDir, { recursive: true, force: true });
        } catch {
          /* lock vanished */
        }
        if (Date.now() - start > 10000) throw new Error('Could not lock the spending state file');
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    try {
      const s = await this.read();
      const out = await fn(s);
      await this.write(s);
      return out;
    } finally {
      await rm(this.lockDir, { recursive: true, force: true });
    }
  }

  async find(id: string): Promise<LedgerEntry | undefined> {
    const s = await this.read();
    return s.ledger.find((e) => e.id === id && Date.now() - e.at < DAY_MS);
  }

  /** USD counted against the daily limit: everything (pending or done) in the last 24 h. */
  static spentLast24h(s: StateFile, now = Date.now()): number {
    return Math.round(s.ledger.filter((e) => now - e.at < DAY_MS).reduce((sum, e) => sum + e.usd, 0) * 100) / 100;
  }

  async summary(): Promise<{ spentLast24hUsd: number; pending: number }> {
    const s = await this.read();
    return { spentLast24hUsd: SpendState.spentLast24h(s), pending: s.ledger.filter((e) => e.status === 'pending' && Date.now() - e.at < DAY_MS).length };
  }

  /**
   * Reserve `usd` under idempotency key `id` if the daily limit allows.
   * Returns { replay } if this key already finished, { reserved } on success,
   * or { refused, spent } when the limit would be exceeded.
   */
  async reserve(id: string, usd: number, tool: string, dailyLimitUsd: number): Promise<{ replay?: LedgerEntry; pending?: LedgerEntry; reserved?: true; refused?: true; spent: number }> {
    return this.withLock((s) => {
      const now = Date.now();
      const existing = s.ledger.find((e) => e.id === id && now - e.at < DAY_MS);
      const spent = SpendState.spentLast24h(s, now);
      if (existing?.status === 'done') return { replay: existing, spent };
      if (existing?.status === 'pending') return { pending: existing, spent }; // retry of an unfinished call: already counted
      if (dailyLimitUsd > 0 && spent + usd > dailyLimitUsd + 1e-9) return { refused: true, spent };
      s.ledger.push({ id, at: now, usd, tool, status: 'pending' });
      return { reserved: true, spent: spent + usd };
    });
  }

  /** Mark a reservation as done with the amount actually charged. */
  async complete(id: string, usd: number, orderId: string | null, result: unknown): Promise<void> {
    await this.withLock((s) => {
      const e = s.ledger.find((x) => x.id === id);
      if (e) Object.assign(e, { status: 'done', usd, orderId, result });
      else s.ledger.push({ id, at: Date.now(), usd, tool: 'unknown', status: 'done', orderId, result });
    });
  }

  /** Drop a reservation for a purchase that definitely did not charge. */
  async release(id: string): Promise<void> {
    await this.withLock((s) => {
      s.ledger = s.ledger.filter((x) => !(x.id === id && x.status === 'pending'));
    });
  }
}
