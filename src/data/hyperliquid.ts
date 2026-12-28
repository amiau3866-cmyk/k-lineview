import { getTimeframe, type TimeframeId } from './timeframes';
import { defaultWebSocketFactory, openManagedSocket } from './socket';
import { ProviderError, RateLimiter, RateLimitError, parseRetryAfter } from './http';
import type { Candle, DataSource, FetchCandlesOptions, FetchLike, SubscribeOptions, SymbolMeta, WebSocketFactory } from './types';

/**
 * Hyperliquid perpetuals (public info API + websocket). No key needed, and the API
 * sends CORS headers, so the browser talks to it directly — no CCXT backend.
 * Main-dex coins are plain names (BTC, ETH); builder-dex coins keep their prefix
 * (xyz:GOLD). Quotes are USDC.
 */

const INTERVALS: Record<TimeframeId, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '1h',
  '4h': '4h',
  '1D': '1d',
  '1W': '1w',
};

/** candleSnapshot returns at most the most recent 5000 bars of an interval. */
export const HYPERLIQUID_MAX_LIMIT = 5000;

export function hyperliquidInterval(timeframe: TimeframeId): string {
  return INTERVALS[timeframe];
}

interface HyperliquidCandle {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
}

export function parseHyperliquidCandle(row: unknown): Candle {
  const r = row as HyperliquidCandle | null;
  if (!r || typeof r !== 'object') throw new Error('Unexpected candle row from Hyperliquid');
  const candle: Candle = {
    time: Number(r.t),
    open: Number(r.o),
    high: Number(r.h),
    low: Number(r.l),
    close: Number(r.c),
    volume: Number(r.v),
  };
  if (!Object.values(candle).every(Number.isFinite)) throw new Error('Candle row from Hyperliquid contains non-numeric values');
  return candle;
}

/** A websocket push: { channel: 'candle', data: { t, o, h, l, c, v, s, i } }. */
export function parseHyperliquidStream(message: unknown, coin: string, interval: string): Candle[] {
  const msg = message as { channel?: string; data?: Record<string, unknown> };
  if (!msg || msg.channel !== 'candle' || !msg.data) return [];
  if (msg.data.s !== coin || msg.data.i !== interval) return [];
  try {
    return [parseHyperliquidCandle(msg.data)];
  } catch {
    return [];
  }
}

interface HyperliquidAsset {
  name: string;
  szDecimals: number;
  isDelisted?: boolean;
}

export function parseHyperliquidMeta(json: unknown): SymbolMeta[] {
  const universe = (json as { universe?: HyperliquidAsset[] })?.universe;
  if (!Array.isArray(universe)) throw new Error('Unexpected meta payload from Hyperliquid');
  return universe
    .filter((a) => a && typeof a.name === 'string' && !a.isDelisted)
    .map((a) => ({
      symbol: a.name,
      base: a.name.includes(':') ? a.name.slice(a.name.indexOf(':') + 1) : a.name,
      quote: 'USDC',
      pricePrecision: 2,
      volumePrecision: Number.isFinite(a.szDecimals) ? a.szDecimals : 4,
      market: 'crypto' as const,
      exchange: a.name.includes(':') ? a.name.slice(0, a.name.indexOf(':')) : undefined,
    }));
}

export interface HyperliquidOptions {
  fetch?: FetchLike;
  webSocketFactory?: WebSocketFactory;
  restBase?: string;
  wsUrl?: string;
  now?: () => number;
}

export class HyperliquidSource implements DataSource {
  readonly id = 'hyperliquid';
  readonly name = 'Hyperliquid';
  readonly timeframes: readonly TimeframeId[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1D', '1W'];
  readonly markets = ['crypto'] as const;
  readonly freshness = 'live' as const;
  readonly note = 'Perpetuals, USDC quoted. History is the most recent 5000 bars per timeframe.';

  private readonly fetchFn: FetchLike;
  private readonly wsFactory: WebSocketFactory;
  private readonly restBase: string;
  private readonly wsUrl: string;
  private readonly limiter: RateLimiter;
  private readonly now: () => number;
  private symbolsPromise: Promise<SymbolMeta[]> | null = null;

  constructor(options: HyperliquidOptions = {}) {
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.restBase = options.restBase ?? 'https://api.hyperliquid.xyz';
    this.wsUrl = options.wsUrl ?? 'wss://api.hyperliquid.xyz/ws';
    this.limiter = new RateLimiter({ now: options.now });
    this.now = options.now ?? Date.now;
  }

  private async info(body: Record<string, unknown>): Promise<unknown> {
    this.limiter.take();
    let res: Response;
    try {
      res = await this.fetchFn(`${this.restBase}/info`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new ProviderError('Hyperliquid could not be reached. Check your connection or try again.', 'network');
    }
    let parsed: unknown = null;
    try {
      const text = await res.text();
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (res.status === 429) {
      const seconds = this.limiter.backoff(parseRetryAfter(res.headers?.get?.('retry-after')));
      throw new RateLimitError(seconds);
    }
    if (!res.ok) throw new ProviderError(`Hyperliquid responded ${res.status}`, res.status >= 500 ? 'server' : 'bad-request', res.status);
    this.limiter.success();
    return parsed;
  }

  async listSymbols(): Promise<SymbolMeta[]> {
    if (!this.symbolsPromise) {
      this.symbolsPromise = (async () => {
        const [main, xyz] = await Promise.all([
          this.info({ type: 'meta' }),
          // Builder dex; if it ever goes away the main list still loads.
          this.info({ type: 'meta', dex: 'xyz' }).catch(() => null),
        ]);
        const symbols = parseHyperliquidMeta(main);
        if (xyz) symbols.push(...parseHyperliquidMeta(xyz));
        return symbols.sort((a, b) => a.symbol.localeCompare(b.symbol));
      })().catch((error: unknown) => {
        this.symbolsPromise = null;
        throw error;
      });
    }
    return this.symbolsPromise;
  }

  async getSymbol(symbol: string): Promise<SymbolMeta | null> {
    try {
      const symbols = await this.listSymbols();
      return symbols.find((s) => s.symbol.toUpperCase() === symbol.toUpperCase()) ?? null;
    } catch {
      return null;
    }
  }

  async fetchCandles(symbol: string, timeframe: TimeframeId, options: FetchCandlesOptions = {}): Promise<Candle[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 500, HYPERLIQUID_MAX_LIMIT));
    const ms = getTimeframe(timeframe)!.ms;
    const endTime = options.before !== undefined ? options.before - 1 : this.now();
    // One extra bar of slack: candleSnapshot only returns bars inside the window.
    const startTime = endTime - (limit + 1) * ms;
    const json = await this.info({
      type: 'candleSnapshot',
      req: { coin: symbol, interval: hyperliquidInterval(timeframe), startTime, endTime },
    });
    if (!Array.isArray(json)) throw new Error('Unexpected candle payload from Hyperliquid');
    const before = options.before;
    return json
      .map(parseHyperliquidCandle)
      .filter((c) => before === undefined || c.time < before)
      .sort((a, b) => a.time - b.time)
      .slice(-limit);
  }

  subscribe(symbol: string, timeframe: TimeframeId, onCandle: (candle: Candle) => void, options: SubscribeOptions = {}): () => void {
    const interval = hyperliquidInterval(timeframe);
    return openManagedSocket({
      url: this.wsUrl,
      factory: this.wsFactory,
      onStatus: options.onStatus,
      // Hyperliquid closes connections that stay quiet for about 60 s.
      heartbeat: { intervalMs: 30_000, message: JSON.stringify({ method: 'ping' }) },
      onOpen: (ws) => ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'candle', coin: symbol, interval } })),
      onMessage: (data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          return;
        }
        for (const candle of parseHyperliquidStream(parsed, symbol, interval)) onCandle(candle);
      },
    });
  }
}
