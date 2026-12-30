import { bucketStart, resampleCandles, type TimeframeId } from './timeframes';
import { ProviderError } from './http';
import { dayStartInZone, startPolling } from './live';
import type { Candle, DataSource, FetchCandlesOptions, FetchLike, SubscribeOptions, SymbolMeta } from './types';

/**
 * Yahoo Finance Bursa Malaysia (.KL) — unofficial, delayed, no key.
 * Yahoo sends no CORS headers, so browser requests go through our own
 * Cloudflare proxy first (worker/yahoo-proxy.js, Bursa chart/search
 * whitelist), then direct, then public CORS proxies as last resort.
 * Data is delayed/end-of-day quality, not a live feed; chart polls 1/min.
 */

/** Own Cloudflare Pages proxy (tukang-yahoo-proxy); path+query mirror Yahoo. */
export const YAHOO_PROXY = 'https://tukang-yahoo-proxy.pages.dev';

const INTERVALS: Partial<Record<TimeframeId, string>> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '1h',
  '1D': '1d',
  '1W': '1wk',
};

/** How far back Yahoo serves each interval; older period1 is a 422. */
const MAX_AGE_DAYS: Record<string, number> = { '1m': 7, '5m': 60, '15m': 60, '30m': 60, '1h': 730, '1d': 36500, '1wk': 36500 };

const DAY = 86_400_000;
const TIME_ZONE = 'Asia/Kuala_Lumpur';

/** Well-known counters so search works even when the proxy chain is down. */
export const YAHOO_POPULAR: SymbolMeta[] = [
  ['^KLSE', 'FTSE Bursa Malaysia KLCI', 'index'],
  ['1155.KL', 'MAYBANK — Malayan Banking', 'stock'],
  ['1295.KL', 'PBBANK — Public Bank', 'stock'],
  ['1023.KL', 'CIMB — CIMB Group', 'stock'],
  ['5347.KL', 'TENAGA — Tenaga Nasional', 'stock'],
  ['5225.KL', 'IHH — IHH Healthcare', 'stock'],
  ['5183.KL', 'PCHEM — Petronas Chemicals', 'stock'],
  ['6012.KL', 'MAXIS — Maxis', 'stock'],
  ['6947.KL', 'CELCOMDIGI — CelcomDigi', 'stock'],
  ['2445.KL', 'KLK — Kuala Lumpur Kepong', 'stock'],
  ['1961.KL', 'IOICORP — IOI Corporation', 'stock'],
].map(([symbol, name, market]) => ({
  symbol,
  base: symbol.replace(/\.KL$/, ''),
  quote: 'MYR',
  pricePrecision: 3,
  volumePrecision: 0,
  market: market as SymbolMeta['market'],
  name,
  exchange: 'Bursa Malaysia',
}));

const NAME_TO_CODE: Record<string, string> = {
  MAYBANK: '1155.KL', PBBANK: '1295.KL', CIMB: '1023.KL', TENAGA: '5347.KL',
  IHH: '5225.KL', PCHEM: '5183.KL', MAXIS: '6012.KL', CELCOMDIGI: '6947.KL',
  KLK: '2445.KL', IOICORP: '1961.KL', KLCI: '^KLSE',
};

/** "1155", "1155.KL", "MAYBANK" -> the Yahoo symbol. */
export function normalizeYahooSymbol(input: string): string {
  const s = input.trim().toUpperCase();
  if (NAME_TO_CODE[s]) return NAME_TO_CODE[s];
  if (/^\d{3,4}$/.test(s)) return `${s}.KL`;
  return s;
}

function meta(symbol: string, name?: string, market: SymbolMeta['market'] = 'stock'): SymbolMeta {
  return {
    symbol,
    base: symbol.replace(/\.KL$/, ''),
    quote: 'MYR',
    pricePrecision: 3,
    volumePrecision: 0,
    market,
    name,
    exchange: 'Bursa Malaysia',
  };
}

interface YahooQuoteRow {
  symbol?: string;
  exchange?: string;
  quoteType?: string;
  shortname?: string;
  longname?: string;
}

/** Yahoo search rows -> Bursa-only SymbolMeta (exchange KLS / .KL / ^KLSE). */
export function parseYahooSearch(json: unknown): SymbolMeta[] {
  const quotes = (json as { quotes?: YahooQuoteRow[] })?.quotes;
  if (!Array.isArray(quotes)) return [];
  const out: SymbolMeta[] = [];
  for (const q of quotes) {
    if (!q?.symbol) continue;
    const bursa = q.exchange === 'KLS' || q.symbol.endsWith('.KL') || q.symbol === '^KLSE';
    if (!bursa) continue;
    const market = q.quoteType === 'INDEX' ? 'index' : q.quoteType === 'ETF' ? 'etf' : 'stock';
    out.push(meta(q.symbol, q.longname ?? q.shortname, market));
  }
  return out;
}

export interface BursaRosterRow { name: string; code: string; price: number; changePct: number; volume: number }

let rosterCache: Promise<BursaRosterRow[]> | null = null;

/**
 * Full Bursa roster (counter name/code/price/change/volume) from the KLSE
 * Screener table via our Cloudflare proxy. Cached for the page session;
 * a failed fetch clears the cache so the next caller retries.
 */
export function fetchBursaRoster(fetchFn: FetchLike = (input, init) => fetch(input, init)): Promise<BursaRosterRow[]> {
  rosterCache ??= (async () => {
    const res = await fetchFn(`${YAHOO_PROXY}/bursa-roster`, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Bursa roster HTTP ${res.status}`);
    const json = (await res.json()) as { rows?: unknown };
    if (!Array.isArray(json.rows)) throw new Error('Bursa roster returned no rows');
    return json.rows.flatMap((r) => {
      const row = r as Partial<BursaRosterRow>;
      return typeof row.code === 'string' && /^\d{3,4}$/.test(row.code)
        ? [{ name: String(row.name ?? row.code), code: row.code, price: Number(row.price) || 0, changePct: Number(row.changePct) || 0, volume: Number(row.volume) || 0 }]
        : [];
    });
  })().catch((error: unknown) => {
    rosterCache = null;
    throw error;
  });
  return rosterCache;
}

/** Counter name for a Bursa code from the roster, e.g. "5099" -> "CAPITALA". */
export async function bursaRosterName(code: string, fetchFn?: FetchLike): Promise<string | undefined> {
  try {
    const rows = await fetchBursaRoster(fetchFn);
    return rows.find((r) => r.code === code)?.name;
  } catch {
    return undefined;
  }
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** Chart API payload -> candles. Null bars dropped; daily/weekly stamped at UTC midnight of the MYT date. */
export function parseYahooChart(json: unknown, timeframe: TimeframeId): Candle[] {
  const result = (json as { chart?: { result?: unknown[]; error?: { description?: string } } })?.chart;
  const first = result?.result?.[0] as {
    timestamp?: number[];
    indicators?: { quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }[] };
  } | undefined;
  if (!first) {
    throw new ProviderError(result?.error?.description ?? 'Yahoo returned no data for this symbol', 'not-found');
  }
  const quote = first.indicators?.quote?.[0];
  const stamps = first.timestamp ?? [];
  if (!quote) return [];
  const candles: Candle[] = [];
  for (let i = 0; i < stamps.length; i++) {
    const [o, h, l, c] = [quote.open?.[i], quote.high?.[i], quote.low?.[i], quote.close?.[i]];
    if (o == null || h == null || l == null || c == null) continue;
    let time = stamps[i] * 1000;
    if (timeframe === '1D') time = dayStartInZone(time, TIME_ZONE);
    if (timeframe === '1W') time = bucketStart('1W', dayStartInZone(time, TIME_ZONE));
    const candle: Candle = {
      time,
      open: round4(o), high: round4(h), low: round4(l), close: round4(c),
      volume: quote.volume?.[i] ?? 0,
    };
    if (Object.values(candle).every(Number.isFinite)) candles.push(candle);
  }
  candles.sort((a, b) => a.time - b.time);
  // Daily/weekly normalisation can collide stamps; keep the last of each bucket.
  return candles.filter((c, i) => i === candles.length - 1 || candles[i + 1].time !== c.time);
}

/** Calendar days to ask for so `limit` bars fit, counting nights/weekends (Bursa ~6.5 h session). */
export function yahooLookbackDays(timeframe: TimeframeId, limit: number): number {
  if (timeframe === '1D') return Math.ceil(limit * 1.5) + 10;
  if (timeframe === '1W') return limit * 7 + 14;
  const barsPerDay = Math.max(1, Math.floor(390 / (({ '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240 } as Record<string, number>)[timeframe] ?? 60)));
  return Math.ceil(limit / barsPerDay) * 2 + 7;
}

export interface YahooOptions {
  fetch?: FetchLike;
  now?: () => number;
}

export class YahooBursaSource implements DataSource {
  readonly id = 'yahoo-bursa';
  readonly name = 'Yahoo Bursa';
  readonly timeframes: readonly TimeframeId[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1D', '1W'];
  readonly markets = ['stock', 'index', 'etf'] as const;
  readonly freshness = 'delayed' as const;
  readonly note = 'Bursa Malaysia via Yahoo Finance (.KL), unofficial and delayed — not live. Intraday history: 1m 7 days, 5m–30m 60 days, 1H 2 years; daily/weekly long history.';

  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  /** Index of the proxy route that last worked, so dead routes are not retried every request. */
  private route = 0;

  constructor(options: YahooOptions = {}) {
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
  }

  private routes(url: string): { url: string; unwrap: boolean }[] {
    const enc = encodeURIComponent(url);
    const parsed = new URL(url);
    return [
      { url: `${YAHOO_PROXY}${parsed.pathname}${parsed.search}`, unwrap: false },
      { url, unwrap: false },
      { url: `https://api.allorigins.win/get?url=${enc}`, unwrap: true },
      { url: `https://api.allorigins.win/raw?url=${enc}`, unwrap: false },
      { url: `https://api.codetabs.com/v1/proxy?quest=${enc}`, unwrap: false },
    ];
  }

  private async getJson(url: string): Promise<unknown> {
    const routes = this.routes(url);
    let lastError: unknown = null;
    // Two rounds: the public proxies are flaky (allorigins 522s come and go).
    for (let i = 0; i < routes.length * 2; i++) {
      const idx = (this.route + i) % routes.length;
      const route = routes[idx];
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 10_000) : null;
        let res: Response;
        try {
          res = await this.fetchFn(route.url, controller ? { signal: controller.signal } : undefined);
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        let json: unknown = await res.json();
        if (route.unwrap) {
          const contents = (json as { contents?: string })?.contents;
          if (typeof contents !== 'string') throw new Error('Proxy returned no contents');
          json = JSON.parse(contents);
        }
        this.route = idx;
        return json;
      } catch (error) {
        lastError = error;
      }
    }
    throw new ProviderError(
      `Yahoo Bursa could not be reached (${lastError instanceof Error ? lastError.message : 'network error'}). Yahoo blocks direct browser requests, so this source goes through a CORS proxy, which may be down or rate-limited. Try again shortly.`,
      'network',
    );
  }

  async listSymbols(): Promise<SymbolMeta[]> {
    return YAHOO_POPULAR;
  }

  async search(query: string): Promise<SymbolMeta[]> {
    const q = query.trim();
    if (!q) return YAHOO_POPULAR;
    const local = YAHOO_POPULAR.filter(
      (s) => s.symbol.toUpperCase().includes(q.toUpperCase()) || (s.name ?? '').toUpperCase().includes(q.toUpperCase()),
    );
    const direct = normalizeYahooSymbol(q);
    const directMeta = /^\d{3,4}\.KL$/.test(direct) || direct === '^KLSE'
      ? [YAHOO_POPULAR.find((s) => s.symbol === direct) ?? meta(direct, direct === '^KLSE' ? 'FTSE Bursa Malaysia KLCI' : undefined, direct === '^KLSE' ? 'index' : 'stock')]
      : [];
    try {
      const json = await this.getJson(
        `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=20&newsCount=0`,
      );
      const found = parseYahooSearch(json);
      // A nameless direct-code row must not shadow Yahoo's named row.
      const merged = [...found, ...directMeta, ...local];
      const deduped = merged.filter((s, i) => merged.findIndex((x) => x.symbol === s.symbol) === i);
      // Direct code first when the query is that code.
      return directMeta.length > 0
        ? [...deduped.filter((s) => s.symbol === direct), ...deduped.filter((s) => s.symbol !== direct)]
        : deduped;
    } catch {
      // Search API down via proxies: direct code entry and popular names still work.
      if (directMeta[0] && !directMeta[0].name) {
        directMeta[0] = { ...directMeta[0], name: await bursaRosterName(direct.replace(/\.KL$/, ''), this.fetchFn) };
      }
      const merged = [...directMeta, ...local];
      if (merged.length > 0) return merged;
      throw new ProviderError('Yahoo search unreachable — try typing the Bursa code directly, e.g. 1155', 'network');
    }
  }

  async getSymbol(symbol: string): Promise<SymbolMeta | null> {
    const normalized = normalizeYahooSymbol(symbol);
    const popular = YAHOO_POPULAR.find((s) => s.symbol === normalized);
    if (popular) return popular;
    if (normalized === '^KLSE') return meta(normalized, 'FTSE Bursa Malaysia KLCI', 'index');
    if (!/^\d{3,4}\.KL$/.test(normalized)) return null;
    // Company name: Yahoo search longname first, roster counter name as
    // fallback, so the chart header is never a bare code when either answers.
    const code = normalized.replace(/\.KL$/, '');
    const fromSearch = await Promise.race([
      this.search(code).then((rows) => rows.find((r) => r.symbol === normalized)?.name).catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3000)),
    ]);
    return meta(normalized, fromSearch ?? (await bursaRosterName(code, this.fetchFn)));
  }

  async fetchCandles(symbol: string, timeframe: TimeframeId, options: FetchCandlesOptions = {}): Promise<Candle[]> {
    const limit = Math.max(1, options.limit ?? 500);
    if (timeframe === '4h') {
      const hourly = await this.fetchCandles(symbol, '1h', { before: options.before, limit: limit * 4 + 4 });
      const resampled = resampleCandles(hourly, '4h');
      return resampled.filter((c) => options.before === undefined || c.time < options.before).slice(-limit);
    }
    const interval = INTERVALS[timeframe]!;
    const end = options.before !== undefined ? options.before - 1 : this.now();
    const floor = this.now() - MAX_AGE_DAYS[interval] * DAY;
    if (end <= floor) return []; // Yahoo serves nothing older for this interval
    const start = Math.max(floor, end - yahooLookbackDays(timeframe, limit) * DAY);
    const sym = normalizeYahooSymbol(symbol);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${Math.floor(start / 1000)}&period2=${Math.floor(end / 1000) + 1}&interval=${interval}`;
    const candles = parseYahooChart(await this.getJson(url), timeframe);
    return candles.filter((c) => options.before === undefined || c.time < options.before).slice(-limit);
  }

  subscribe(symbol: string, timeframe: TimeframeId, onCandle: (candle: Candle) => void, options: SubscribeOptions = {}): () => void {
    // No stream: poll the latest bars once a minute (data is delayed anyway).
    return startPolling({
      intervalMs: 60_000,
      poll: () => this.fetchCandles(symbol, timeframe, { limit: 5 }),
      onCandle,
      onStatus: options.onStatus,
      onError: options.onError,
    });
  }
}
