import { getTimeframe, type TimeframeId } from './timeframes';
import { HyperliquidSource } from './hyperliquid';
import { ProviderError } from './http';
import type { Candle, DataSource, FetchCandlesOptions, FetchLike, SubscribeOptions, SymbolMeta } from './types';

/**
 * Hyperliquid Archive: our own Cloudflare copy of Hyperliquid 5m candles,
 * kept because Hyperliquid only serves the most recent ~5000 bars per
 * timeframe (5m ≈ 17 days). Larger timeframes are resampled from the stored
 * 5m bars by the archive Worker. The archive is collected daily, so the
 * latest bars are merged live from Hyperliquid on top (dedupe by time,
 * live wins) and the stream is Hyperliquid's own.
 */

export const ARCHIVE_BASE = 'https://tukang-hl-archive.tukanglabs.workers.dev';
export const ARCHIVE_SYMBOLS = ['BTC', 'ETH', 'xyz:GOLD'] as const;
export const ARCHIVE_TIMEFRAMES: readonly TimeframeId[] = ['5m', '15m', '30m', '1h', '4h', '1D', '1W'];
const MAX_LIMIT = 20_000;

export function parseArchiveCandles(json: unknown): Candle[] {
  const rows = (json as { candles?: unknown })?.candles;
  if (!Array.isArray(rows)) throw new Error('Unexpected candle payload from the archive');
  return rows
    .map((r) => {
      const c = r as Partial<Candle>;
      const candle: Candle = {
        time: Number(c.time),
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
        volume: Number(c.volume),
      };
      if (!Object.values(candle).every(Number.isFinite)) throw new Error('Archive candle contains non-numeric values');
      return candle;
    })
    .sort((a, b) => a.time - b.time);
}

/** Merge two candle lists by time; `fresh` wins on duplicate timestamps. */
export function mergeCandles(base: readonly Candle[], fresh: readonly Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of base) byTime.set(c.time, c);
  for (const c of fresh) byTime.set(c.time, c);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

function metaFor(symbol: string): SymbolMeta {
  return {
    symbol,
    base: symbol.includes(':') ? symbol.slice(symbol.indexOf(':') + 1) : symbol,
    quote: 'USDC',
    pricePrecision: 2,
    volumePrecision: 5,
    market: 'crypto',
    exchange: symbol.includes(':') ? symbol.slice(0, symbol.indexOf(':')) : undefined,
  };
}

export interface HyperliquidArchiveOptions {
  fetch?: FetchLike;
  base?: string;
  /** Live source merged on top; injectable for tests. */
  live?: Pick<DataSource, 'fetchCandles' | 'subscribe'>;
  now?: () => number;
}

export class HyperliquidArchiveSource implements DataSource {
  readonly id = 'hyperliquid-archive';
  readonly name = 'Hyperliquid Archive';
  readonly timeframes = ARCHIVE_TIMEFRAMES;
  readonly markets = ['crypto'] as const;
  readonly freshness = 'live' as const;
  readonly note =
    'Own Cloudflare archive of Hyperliquid 5m candles (BTC, ETH, xyz:GOLD), collected daily and resampled to larger timeframes, so history grows past Hyperliquid\u2019s 5000-bar limit. Latest bars merge live from Hyperliquid.';

  private readonly fetchFn: FetchLike;
  private readonly base: string;
  private readonly live: Pick<DataSource, 'fetchCandles' | 'subscribe'>;
  private readonly now: () => number;

  constructor(options: HyperliquidArchiveOptions = {}) {
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.base = options.base ?? ARCHIVE_BASE;
    this.live = options.live ?? new HyperliquidSource();
    this.now = options.now ?? Date.now;
  }

  async listSymbols(): Promise<SymbolMeta[]> {
    return ARCHIVE_SYMBOLS.map(metaFor);
  }

  async getSymbol(symbol: string): Promise<SymbolMeta | null> {
    const found = ARCHIVE_SYMBOLS.find((s) => s.toUpperCase() === symbol.toUpperCase());
    return found ? metaFor(found) : null;
  }

  private async archiveCandles(symbol: string, timeframe: TimeframeId, options: FetchCandlesOptions): Promise<Candle[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 500, MAX_LIMIT));
    const params = new URLSearchParams({ symbol, timeframe, limit: String(limit) });
    if (options.before !== undefined) params.set('before', String(options.before));
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/api/candles?${params}`);
    } catch {
      throw new ProviderError('Hyperliquid Archive could not be reached. Check your connection or try again.', 'network');
    }
    if (!res.ok) throw new ProviderError(`Hyperliquid Archive responded ${res.status}`, res.status >= 500 ? 'server' : 'bad-request', res.status);
    const candles = parseArchiveCandles(await res.json());
    return options.before === undefined ? candles : candles.filter((c) => c.time < options.before!);
  }

  async fetchCandles(symbol: string, timeframe: TimeframeId, options: FetchCandlesOptions = {}): Promise<Candle[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 500, MAX_LIMIT));
    // Older pages come from the archive alone; only the latest page merges live bars.
    if (options.before !== undefined) return this.archiveCandles(symbol, timeframe, options);

    let archived: Candle[] = [];
    try {
      archived = await this.archiveCandles(symbol, timeframe, options);
    } catch {
      archived = [];
    }
    const ms = getTimeframe(timeframe)!.ms;
    const lastArchived = archived[archived.length - 1]?.time;
    const liveLimit =
      lastArchived === undefined
        ? Math.min(limit, 5000)
        : Math.min(5000, Math.max(3, Math.ceil((this.now() - lastArchived) / ms) + 2));
    try {
      const live = await this.live.fetchCandles(symbol, timeframe, { limit: liveLimit });
      return mergeCandles(archived, live).slice(-limit);
    } catch (error) {
      if (archived.length > 0) return archived.slice(-limit);
      throw error;
    }
  }

  subscribe(symbol: string, timeframe: TimeframeId, onCandle: (candle: Candle) => void, options: SubscribeOptions = {}): () => void {
    return this.live.subscribe(symbol, timeframe, onCandle, options);
  }
}
