/**
 * Screener core: filters, presets, metrics and the scan itself.
 * Pure where possible so it can be unit tested without the DOM.
 *
 * Workflow (TradingView style, Kandle sources): Screener + Filters -> Scan -> Results.
 * Nothing scans in the background: the panel scans on first open and on Scan clicks only.
 */
import { hasKey, loadSymbols, offeredSources, sourceMarkets } from '../data/sources';
import { getTimeframe, type TimeframeId } from '../data/timeframes';
import type { Candle, DataSource, MarketType, SymbolMeta } from '../data/types';
import type { KeyValueStorage } from '../store/layout';
import { loadWatchlist } from '../watchlist/store';
import { APP } from '../config';

export type ScreenerKind = 'stock' | 'crypto';

export const SCREENER_TITLES: Record<ScreenerKind, string> = {
  stock: 'Stock Screener',
  crypto: 'Crypto Screener',
};

/** Markets each screener covers, using Kandle's own market names. */
export const SCREENER_MARKETS: Record<ScreenerKind, readonly MarketType[]> = {
  stock: ['stock', 'etf', 'index'],
  crypto: ['crypto'],
};

/** Hard cap on symbols scanned per Scan click, whatever the universe size. */
export const SCAN_LIMIT = 20;
/** Closed bars fetched per symbol: enough for price, change and a 20-bar volume average. */
export const SCAN_BARS = 100;
const CONCURRENCY = 6;

export interface ScreenerFilters {
  /** Restrict to the one Kandle watchlist. Default on. */
  watchlistOnly: boolean;
  /** Source ids (the Exchange filter). Empty means every source of this screener. */
  exchanges: string[];
  /** Market types. Empty means all markets of this screener. */
  marketTypes: MarketType[];
  /** Quote currency, exact match ignoring case. Empty means any. */
  quote: string;
  /** Base / symbol / name search text. Empty means any. */
  base: string;
  priceMin: number | null;
  priceMax: number | null;
  changeMin: number | null;
  changeMax: number | null;
  volumeMin: number | null;
  /** Last bar volume divided by the average of the previous 20 bars. */
  volRatioMin: number | null;
}

export function defaultFilters(): ScreenerFilters {
  return {
    watchlistOnly: true,
    exchanges: [],
    marketTypes: [],
    quote: '',
    base: '',
    priceMin: null,
    priceMax: null,
    changeMin: null,
    changeMax: null,
    volumeMin: null,
    volRatioMin: null,
  };
}

export type SortKey = 'symbol' | 'exchange' | 'price' | 'change' | 'volume' | 'volRatio';
export interface SortState {
  key: SortKey;
  dir: 1 | -1;
}

export interface ScreenerPreset {
  id: string;
  label: string;
  /** Filter changes on top of the current source/watchlist choices. */
  apply: Partial<ScreenerFilters>;
  sort: SortState;
}

export const PRESETS: readonly ScreenerPreset[] = [
  { id: 'all', label: 'All', apply: { priceMin: null, priceMax: null, changeMin: null, changeMax: null, volumeMin: null, volRatioMin: null }, sort: { key: 'symbol', dir: 1 } },
  { id: 'gainers', label: 'Top gainers', apply: { changeMin: 0, volRatioMin: null }, sort: { key: 'change', dir: -1 } },
  { id: 'losers', label: 'Top losers', apply: { changeMax: 0, volRatioMin: null }, sort: { key: 'change', dir: 1 } },
  { id: 'volume', label: 'Volume surge', apply: { volRatioMin: 1.5 }, sort: { key: 'volRatio', dir: -1 } },
];

/** A named filter set the user saved, kept in this browser only. */
export interface SavedScreen {
  name: string;
  kind: ScreenerKind;
  filters: ScreenerFilters;
  sort: SortState;
}

const savedKey = () => `${APP.id}:screener-screens`;

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function sanitizeFilters(raw: unknown): ScreenerFilters {
  const f = defaultFilters();
  if (!raw || typeof raw !== 'object') return f;
  const r = raw as Record<string, unknown>;
  f.watchlistOnly = r.watchlistOnly !== false;
  f.exchanges = Array.isArray(r.exchanges) ? r.exchanges.filter((x): x is string => typeof x === 'string') : [];
  f.marketTypes = Array.isArray(r.marketTypes)
    ? r.marketTypes.filter((x): x is MarketType => x === 'crypto' || x === 'stock' || x === 'etf' || x === 'forex' || x === 'index')
    : [];
  f.quote = typeof r.quote === 'string' ? r.quote : '';
  f.base = typeof r.base === 'string' ? r.base : '';
  f.priceMin = numOrNull(r.priceMin);
  f.priceMax = numOrNull(r.priceMax);
  f.changeMin = numOrNull(r.changeMin);
  f.changeMax = numOrNull(r.changeMax);
  f.volumeMin = numOrNull(r.volumeMin);
  f.volRatioMin = numOrNull(r.volRatioMin);
  return f;
}

export function loadSavedScreens(storage: KeyValueStorage): SavedScreen[] {
  try {
    const raw = storage.getItem(savedKey());
    const list = raw ? (JSON.parse(raw) as unknown) : null;
    if (!Array.isArray(list)) return [];
    return list.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const r = entry as Record<string, unknown>;
      if (typeof r.name !== 'string' || !r.name || (r.kind !== 'stock' && r.kind !== 'crypto')) return [];
      const sort = r.sort as Partial<SortState> | undefined;
      return [{
        name: r.name.slice(0, 40),
        kind: r.kind,
        filters: sanitizeFilters(r.filters),
        sort: { key: (sort?.key as SortKey) ?? 'symbol', dir: sort?.dir === -1 ? -1 : 1 } as SortState,
      }];
    });
  } catch {
    return [];
  }
}

export function saveSavedScreens(storage: KeyValueStorage, screens: SavedScreen[]): void {
  try {
    storage.setItem(savedKey(), JSON.stringify(screens));
  } catch {
    // Storage full or blocked; saved screens are a convenience.
  }
}

/** Sources this screener may use: Kandle's offered sources covering its markets, keyed ones only with a key. */
export function screenerSources(kind: ScreenerKind, activeSourceId = ''): DataSource[] {
  const markets = SCREENER_MARKETS[kind];
  return offeredSources(activeSourceId).filter(
    (s) => !s.local && sourceMarkets(s).some((m) => markets.includes(m)) && hasKey(s),
  );
}

export interface Candidate {
  source: DataSource;
  meta: SymbolMeta;
}

export interface ScreenerRow extends Candidate {
  price: number;
  /** Percent change of the last closed bar against the previous close, at the chart timeframe. */
  change: number;
  volume: number;
  volRatio: number | null;
  /** Open time of the last closed bar used. */
  barTime: number;
}

export interface ScanError {
  label: string;
  message: string;
}

export interface ScanResult {
  rows: ScreenerRow[];
  errors: ScanError[];
  /** Candidates after the security filters, before the scan cap. */
  candidates: number;
  /** Symbols actually fetched (capped at SCAN_LIMIT). */
  scanned: number;
  timeframe: TimeframeId;
  scannedAt: number;
  /** Watchlist had no rows for this screener, so the scan used All symbols instead. */
  watchlistFallback: boolean;
}

/** Metrics from closed bars, oldest first. Null when there is not enough data. */
export function rowFromCandles(candidate: Candidate, candles: readonly Candle[]): ScreenerRow | null {
  if (candles.length < 2) return null;
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  if (!Number.isFinite(last.close) || !prev.close) return null;
  const prior = candles.slice(-21, -1);
  const avg = prior.length > 0 ? prior.reduce((sum, c) => sum + (c.volume || 0), 0) / prior.length : 0;
  return {
    ...candidate,
    price: last.close,
    change: ((last.close - prev.close) / prev.close) * 100,
    volume: last.volume || 0,
    volRatio: avg > 0 ? (last.volume || 0) / avg : null,
    barTime: last.time,
  };
}

/** Drops the still-forming last bar, so every row reads closed bars only. */
export function closedBars(candles: readonly Candle[], timeframe: TimeframeId, now = Date.now()): Candle[] {
  const ms = getTimeframe(timeframe)?.ms ?? 3_600_000;
  const sorted = [...candles].sort((a, b) => a.time - b.time);
  while (sorted.length > 0 && sorted[sorted.length - 1].time + ms > now) sorted.pop();
  // Some feeds (Yahoo intraday) append an unaligned last-price stamp with zero
  // volume; it is not a bar. Intraday bars start on the timeframe boundary.
  if (ms < 86_400_000) {
    while (sorted.length > 0 && sorted[sorted.length - 1].time % ms !== 0) sorted.pop();
  }
  return sorted;
}

/** The market-data filters, applied after fetching. All conditions must pass (AND). */
export function passesMarketFilters(row: ScreenerRow, f: ScreenerFilters): boolean {
  if (f.priceMin !== null && row.price < f.priceMin) return false;
  if (f.priceMax !== null && row.price > f.priceMax) return false;
  if (f.changeMin !== null && row.change < f.changeMin) return false;
  if (f.changeMax !== null && row.change > f.changeMax) return false;
  if (f.volumeMin !== null && row.volume < f.volumeMin) return false;
  if (f.volRatioMin !== null && (row.volRatio === null || row.volRatio < f.volRatioMin)) return false;
  return true;
}

/** The security filters, applied to symbol metadata before fetching. */
export function passesSecurityFilters(meta: SymbolMeta, f: ScreenerFilters): boolean {
  if (f.marketTypes.length > 0 && meta.market && !f.marketTypes.includes(meta.market)) return false;
  if (f.quote && meta.quote.toUpperCase() !== f.quote.trim().toUpperCase()) return false;
  if (f.base) {
    const q = f.base.trim().toUpperCase();
    const hay = `${meta.symbol} ${meta.base} ${meta.name ?? ''}`.toUpperCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

export function sortRows(rows: ScreenerRow[], sort: SortState): ScreenerRow[] {
  const value = (r: ScreenerRow): number | string => {
    switch (sort.key) {
      case 'exchange': return r.meta.exchange ?? r.source.name;
      case 'price': return r.price;
      case 'change': return r.change;
      case 'volume': return r.volume;
      case 'volRatio': return r.volRatio ?? -Infinity;
      default: return r.meta.symbol;
    }
  };
  return [...rows].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    const cmp = typeof va === 'string' ? va.localeCompare(String(vb)) : va - (vb as number);
    return cmp * sort.dir || a.meta.symbol.localeCompare(b.meta.symbol);
  });
}

export interface ScanOptions {
  kind: ScreenerKind;
  filters: ScreenerFilters;
  sort: SortState;
  timeframe: TimeframeId;
  storage: KeyValueStorage;
  activeSourceId?: string;
  /** Called as each symbol finishes: done of total being fetched. */
  onProgress?: (done: number, total: number) => void;
  /** Return false to abandon the scan (panel closed or a newer scan started). */
  alive?: () => boolean;
}

/**
 * Builds the candidate list, fetches ~100 closed bars for at most SCAN_LIMIT symbols
 * with limited concurrency, and returns matching rows plus honest counts and errors.
 */
export async function runScan(opts: ScanOptions): Promise<ScanResult> {
  const { kind, filters, timeframe, storage } = opts;
  const sources = screenerSources(kind, opts.activeSourceId ?? '');
  const byId = new Map(sources.map((s) => [s.id, s]));
  const allowed = filters.exchanges.length > 0 ? sources.filter((s) => filters.exchanges.includes(s.id)) : sources;
  const errors: ScanError[] = [];
  let candidates: Candidate[] = [];
  let watchlistFallback = false;

  const allCandidates = async (): Promise<Candidate[]> => {
    const out: Candidate[] = [];
    for (const source of allowed) {
      try {
        const list = await loadSymbols(source, storage);
        for (const meta of list) {
          // A source may cover several markets (Twelve Data): keep this screener's rows.
          if (meta.market && !SCREENER_MARKETS[kind].includes(meta.market)) continue;
          if (passesSecurityFilters(meta, filters)) out.push({ source, meta });
        }
      } catch (error) {
        errors.push({ label: source.name, message: error instanceof Error ? error.message : String(error) });
      }
    }
    out.sort((a, b) => a.meta.symbol.localeCompare(b.meta.symbol) || a.source.name.localeCompare(b.source.name));
    return out;
  };

  if (filters.watchlistOnly) {
    const items = loadWatchlist(storage).items.filter((i) => byId.has(i.source));
    for (const item of items) {
      const source = byId.get(item.source)!;
      if (filters.exchanges.length > 0 && !filters.exchanges.includes(source.id)) continue;
      let meta: SymbolMeta | null = null;
      try {
        meta = (await loadSymbols(source, storage)).find((s) => s.symbol === item.symbol) ?? (await source.getSymbol(item.symbol));
      } catch {
        meta = null;
      }
      // A watchlist row whose metadata cannot be loaded still scans by symbol.
      meta ??= { symbol: item.symbol, base: item.symbol, quote: '', pricePrecision: 2, volumePrecision: 4 };
      if (passesSecurityFilters(meta, filters)) candidates.push({ source, meta });
    }
    // A fresh Kandle watchlist is crypto-only, so Stock Screener would scan
    // nothing and look broken. With no watchlist rows for this screener at
    // all, fall back to All symbols (the popular list for stocks).
    if (items.length === 0) {
      watchlistFallback = true;
      candidates = await allCandidates();
    }
  } else {
    candidates = await allCandidates();
  }

  const total = candidates.length;
  candidates = candidates.slice(0, SCAN_LIMIT);
  const rows: ScreenerRow[] = [];
  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      if (opts.alive && !opts.alive()) return;
      const candidate = candidates[next++];
      try {
        const candles = await candidate.source.fetchCandles(candidate.meta.symbol, timeframe, { limit: SCAN_BARS + 1 });
        const row = rowFromCandles(candidate, closedBars(candles, timeframe).slice(-SCAN_BARS));
        if (!row) errors.push({ label: `${candidate.meta.symbol} · ${candidate.source.name}`, message: 'Not enough closed bars' });
        else if (passesMarketFilters(row, filters)) rows.push(row);
      } catch (error) {
        errors.push({ label: `${candidate.meta.symbol} · ${candidate.source.name}`, message: error instanceof Error ? error.message : String(error) });
      }
      done += 1;
      opts.onProgress?.(done, candidates.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, worker));

  return {
    rows: sortRows(rows, opts.sort),
    errors,
    candidates: total,
    scanned: candidates.length,
    timeframe,
    scannedAt: Date.now(),
    watchlistFallback,
  };
}
