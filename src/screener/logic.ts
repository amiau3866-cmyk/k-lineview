/**
 * Screener core: filters, presets, metrics and the scan itself.
 * Pure where possible so it can be unit tested without the DOM.
 *
 * Workflow (TradingView style, Kandle sources): Screener + Filters -> Scan -> Results.
 * Nothing scans in the background: the panel scans on first open and on Scan clicks only.
 */
import { findSource, hasKey, loadSymbols, offeredSources, sourceMarkets } from '../data/sources';
import { getTimeframe, type TimeframeId } from '../data/timeframes';
import type { Candle, DataSource, MarketType, SymbolMeta } from '../data/types';
import type { KeyValueStorage } from '../store/layout';
import { loadWatchlist } from '../watchlist/store';
import { loadConfig } from '../layout/config';
import { compileScript, type RequestFeeds, type ResolvedRequest } from '../script/engine';
import { sanitizeScripts, type ScriptRecord } from '../script/persist';
import { periodOf, requestKey } from '../script/security';
import { APP } from '../config';
import { YAHOO_PROXY } from '../data/yahoo';

export type ScreenerKind = 'stock' | 'crypto' | 'pine';

export const SCREENER_TITLES: Record<ScreenerKind, string> = {
  stock: 'Stock Screener',
  crypto: 'Crypto Screener',
  pine: 'Pine Screener',
};

/** Markets each screener covers, using Kandle's own market names. */
export const SCREENER_MARKETS: Record<ScreenerKind, readonly MarketType[]> = {
  stock: ['stock', 'etf', 'index'],
  crypto: ['crypto'],
  pine: ['crypto', 'stock', 'etf', 'forex', 'index'],
};

/** Hard cap on symbols scanned per Scan click, whatever the universe size. */
export const SCAN_LIMIT = 20;
/** Closed bars fetched per symbol: enough for price, change and a 20-bar volume average. */
export const SCAN_BARS = 100;
/** Closed bars per symbol for a strategy run: enough warmup for most Pine strategies. */
export const PINE_SCAN_BARS = 1000;
const CONCURRENCY = 6;
const PINE_CONCURRENCY = 3;
/** One symbol (fetch + strategy run) may not hold a scan longer than this. */
export const PINE_SYMBOL_TIMEOUT_MS = 15_000;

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
  /** Technicals (VOL POWER): average volume over the last 30 bars at the chart timeframe (30 sessions on 1D). */
  avgVolume30Min: number | null;
  rsiMin: number | null;
  rsiMax: number | null;
  /** EMA(20) below EMA(8) on closes at the chart timeframe. */
  ema20BelowEma8: boolean;
  /** Strict > for change/volume/avg-volume minimums (TradingView VOL POWER chips). */
  strictMins: boolean;
  /** VOL POWER technicals at the chart timeframe; on 1D include today's delayed daily bar, other timeframes read closed bars. */
  dailyLive: boolean;
  /** Pine only: fresh entry signal on the last closed bar. */
  signal: '' | 'all' | 'long' | 'short';
  /** Pine only: broker position after the last closed bar ('any' = long or short). */
  position: '' | 'any' | 'long' | 'short' | 'flat';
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
    avgVolume30Min: null,
    rsiMin: null,
    rsiMax: null,
    ema20BelowEma8: false,
    strictMins: false,
    dailyLive: false,
    signal: '',
    position: '',
  };
}

export type SortKey = 'symbol' | 'exchange' | 'price' | 'change' | 'volume' | 'volRatio' | 'avgVolume30' | 'rsi' | 'ema8' | 'ema20' | 'signal' | 'position' | 'signalTime';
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

export const PINE_PRESETS: readonly ScreenerPreset[] = [
  { id: 'signal-all', label: 'Signal All', apply: { signal: 'all', position: '' }, sort: { key: 'signalTime', dir: -1 } },
  { id: 'signal-long', label: 'Long', apply: { signal: 'long', position: '' }, sort: { key: 'signalTime', dir: -1 } },
  { id: 'signal-short', label: 'Short', apply: { signal: 'short', position: '' }, sort: { key: 'signalTime', dir: -1 } },
  { id: 'position', label: 'Position', apply: { signal: '', position: 'any' }, sort: { key: 'symbol', dir: 1 } },
];

export const STOCK_PRESETS: readonly ScreenerPreset[] = [
  ...PRESETS,
  {
    id: 'vol-power',
    label: 'VOL POWER',
    apply: {
      watchlistOnly: false,
      exchanges: ['yahoo-bursa'],
      priceMin: 0.3, priceMax: null,
      changeMin: 3, changeMax: null,
      volumeMin: 500_000,
      volRatioMin: null,
      avgVolume30Min: 1_000_000,
      rsiMin: 50, rsiMax: 72,
      ema20BelowEma8: true,
      strictMins: true,
      dailyLive: true,
    },
    sort: { key: 'volume', dir: -1 },
  },
];

export function presetsFor(kind: ScreenerKind): readonly ScreenerPreset[] {
  return kind === 'pine' ? PINE_PRESETS : kind === 'stock' ? STOCK_PRESETS : PRESETS;
}

/** A named filter set the user saved, kept in this browser only. */
export interface SavedScreen {
  name: string;
  kind: ScreenerKind;
  filters: ScreenerFilters;
  sort: SortState;
  /** Pine only: saved strategy record id this screen runs. */
  strategyId?: string;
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
  f.avgVolume30Min = numOrNull(r.avgVolume30Min);
  f.rsiMin = numOrNull(r.rsiMin);
  f.rsiMax = numOrNull(r.rsiMax);
  f.ema20BelowEma8 = r.ema20BelowEma8 === true;
  f.strictMins = r.strictMins === true;
  f.dailyLive = r.dailyLive === true;
  f.signal = r.signal === 'all' || r.signal === 'long' || r.signal === 'short' ? r.signal : '';
  f.position = r.position === 'any' || r.position === 'long' || r.position === 'short' || r.position === 'flat' ? r.position : '';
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
      if (typeof r.name !== 'string' || !r.name || (r.kind !== 'stock' && r.kind !== 'crypto' && r.kind !== 'pine')) return [];
      const sort = r.sort as Partial<SortState> | undefined;
      return [{
        name: r.name.slice(0, 40),
        kind: r.kind,
        filters: sanitizeFilters(r.filters),
        sort: { key: (sort?.key as SortKey) ?? 'symbol', dir: sort?.dir === -1 ? -1 : 1 } as SortState,
        ...(typeof r.strategyId === 'string' && r.strategyId ? { strategyId: r.strategyId } : {}),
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
  /** Technicals at the scan timeframe, present when enough bars were fetched. */
  avgVolume30?: number | null;
  relVolume?: number | null;
  rsi14?: number | null;
  ema8?: number | null;
  ema20?: number | null;
  /** Open time of the last closed bar used. */
  barTime: number;
  /** Pine only: fresh entry signal on the last closed bar, or null. */
  signal?: 'long' | 'short' | null;
  /** Pine only: broker position after the last closed bar. */
  position?: 'long' | 'short' | 'flat';
  /** Pine only: open time of the signal bar, or null when no fresh signal. */
  signalTime?: number | null;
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
  /** Universe actually scanned, e.g. the Bursa roster prefilter. */
  universeNote?: string;
}

function emaLast(values: readonly number[], length: number): number | null {
  if (values.length < length) return null;
  let ema = values.slice(0, length).reduce((a, b) => a + b, 0) / length;
  const k = 2 / (length + 1);
  for (let i = length; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
  return ema;
}

function rsiLast(values: readonly number[], length = 14): number | null {
  if (values.length < length + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= length; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= length;
  loss /= length;
  for (let i = length + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (length - 1) + Math.max(d, 0)) / length;
    loss = (loss * (length - 1) + Math.max(-d, 0)) / length;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

/**
 * Technicals from the bars given (oldest first) at whatever timeframe they
 * are: 30-bar average volume including the last bar (30 sessions on 1D),
 * relative volume against it, Wilder RSI(14) and EMA(8)/EMA(20) seeded
 * with an SMA, matching TradingView definitions.
 */
export function dailyTechnicals(candles: readonly Candle[]): Pick<ScreenerRow, 'avgVolume30' | 'relVolume' | 'rsi14' | 'ema8' | 'ema20'> {
  const closes = candles.map((c) => c.close);
  const last30 = candles.slice(-30);
  const avgVolume30 = last30.length >= 30
    ? last30.reduce((sum, c) => sum + (c.volume || 0), 0) / 30
    : null;
  const volume = candles[candles.length - 1]?.volume || 0;
  return {
    avgVolume30,
    relVolume: avgVolume30 && avgVolume30 > 0 ? volume / avgVolume30 : null,
    rsi14: rsiLast(closes),
    ema8: emaLast(closes, 8),
    ema20: emaLast(closes, 20),
  };
}

/** Metrics from closed bars, oldest first. Null when there is not enough data. */
export function rowFromCandles(candidate: Candidate, candles: readonly Candle[]): ScreenerRow | null {
  if (candles.length < 2) return null;
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  if (!Number.isFinite(last.close) || !prev.close) return null;
  const prior = candles.slice(-21, -1);
  const avg = prior.length > 0 ? prior.reduce((sum, c) => sum + (c.volume || 0), 0) / prior.length : 0;
  const tech = dailyTechnicals(candles);
  return {
    ...tech,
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
  if (f.changeMin !== null && (f.strictMins ? row.change <= f.changeMin : row.change < f.changeMin)) return false;
  if (f.changeMax !== null && row.change > f.changeMax) return false;
  if (f.volumeMin !== null && (f.strictMins ? row.volume <= f.volumeMin : row.volume < f.volumeMin)) return false;
  if (f.avgVolume30Min !== null && (row.avgVolume30 == null || (f.strictMins ? row.avgVolume30 <= f.avgVolume30Min : row.avgVolume30 < f.avgVolume30Min))) return false;
  if (f.rsiMin !== null && (row.rsi14 == null || row.rsi14 < f.rsiMin)) return false;
  if (f.rsiMax !== null && (row.rsi14 == null || row.rsi14 > f.rsiMax)) return false;
  if (f.ema20BelowEma8 && (row.ema8 == null || row.ema20 == null || !(row.ema20 < row.ema8))) return false;
  if (f.volRatioMin !== null && (row.volRatio === null || row.volRatio < f.volRatioMin)) return false;
  if (f.signal === 'all' && !row.signal) return false;
  if ((f.signal === 'long' || f.signal === 'short') && row.signal !== f.signal) return false;
  if (f.position === 'any' && (!row.position || row.position === 'flat')) return false;
  if ((f.position === 'long' || f.position === 'short' || f.position === 'flat') && row.position !== f.position) return false;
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
      case 'avgVolume30': return r.avgVolume30 ?? -Infinity;
      case 'rsi': return r.rsi14 ?? -Infinity;
      case 'ema8': return r.ema8 ?? -Infinity;
      case 'ema20': return r.ema20 ?? -Infinity;
      case 'signal': return r.signal === 'long' ? 1 : r.signal === 'short' ? -1 : 0;
      case 'position': return r.position === 'long' ? 1 : r.position === 'short' ? -1 : 0;
      case 'signalTime': return r.signalTime ?? -Infinity;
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


/** A strategy script saved in this browser (chart layout or extra panes). Source never leaves the device. */
export interface SavedStrategy {
  record: ScriptRecord;
  title: string;
}

/**
 * Strategies the user has saved on a chart in this browser. Indicators and
 * scripts that no longer compile are left out. Nothing is bundled: a fresh
 * browser has none until the user adds a strategy in the Editor.
 */
export function loadSavedStrategies(storage: KeyValueStorage): SavedStrategy[] {
  const records: ScriptRecord[] = [];
  try {
    const raw = storage.getItem(`${APP.id}:layout`);
    const layout = raw ? (JSON.parse(raw) as { scripts?: unknown }) : null;
    records.push(...sanitizeScripts(layout?.scripts));
  } catch {
    // Broken layout JSON: extra panes may still hold strategies.
  }
  for (const pane of loadConfig(storage).panes) records.push(...sanitizeScripts(pane.scripts));
  const seen = new Set<string>();
  const out: SavedStrategy[] = [];
  for (const record of records) {
    const key = JSON.stringify([record.source, record.inputs, record.strategy ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    const compiled = compileScript(record.source);
    if (!compiled.ok || !compiled.engine.isStrategy) continue;
    out.push({ record, title: compiled.engine.meta.title || compiled.engine.meta.shortTitle || record.id });
  }
  return out;
}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)),
  ]);
}

/** Fetches up to `target` closed bars, paging back when a source caps one page below it. */
async function fetchClosedBars(source: DataSource, symbol: string, timeframe: TimeframeId, target: number): Promise<Candle[]> {
  let bars = closedBars(await source.fetchCandles(symbol, timeframe, { limit: target + 1 }), timeframe);
  for (let page = 0; page < 4 && bars.length > 0 && bars.length < target; page++) {
    const before = bars[0].time;
    const older = closedBars(await source.fetchCandles(symbol, timeframe, { before, limit: target + 1 }), timeframe)
      .filter((c) => c.time < before);
    if (older.length === 0) break;
    bars = [...older, ...bars];
  }
  return bars.slice(-target);
}

export interface StrategyOutcome {
  signal: 'long' | 'short' | null;
  position: 'long' | 'short' | 'flat';
  signalTime: number | null;
}

/**
 * Runs one saved strategy on one symbol's closed bars with the same engine,
 * inputs and backtest settings as the chart. Signal is a fresh opening entry
 * order placed on the last closed bar; Position is the broker position after
 * that bar. request.security series are loaded first, closed bars only.
 */
export async function evaluateStrategy(
  record: ScriptRecord,
  candidate: Candidate,
  timeframe: TimeframeId,
  candles: readonly Candle[],
  loadRequest: (req: ResolvedRequest) => Promise<Candle[]> = async (req) => {
    const source = findSource(req.source);
    if (!source) throw new Error(`Unknown data source ${req.source}`);
    return fetchClosedBars(source, req.symbol, req.timeframe, PINE_SCAN_BARS + 500);
  },
): Promise<StrategyOutcome> {
  const compiled = compileScript(record.source);
  if (!compiled.ok) throw new Error(compiled.error.format());
  const engine = compiled.engine;
  if (!engine.isStrategy) throw new Error('Selected script is not a strategy');
  engine.setInputValues(record.inputs);
  if (record.strategy) engine.setStrategySettings(record.strategy);
  const tf = getTimeframe(timeframe)!;
  engine.setSymbol({
    ticker: candidate.meta.symbol,
    period: periodOf(timeframe),
    periodSeconds: tf.ms / 1000,
    mintick: 10 ** -candidate.meta.pricePrecision,
    source: candidate.source.id,
  });
  const loaded = new Map<string, Candle[]>();
  const requests = engine.requests();
  await Promise.all(requests.map(async (req) => {
    loaded.set(requestKey(req), await loadRequest(req));
  }));
  const feeds: RequestFeeds = {
    hasSource: (id) => findSource(id) !== undefined,
    need: () => {},
    series: (req) => {
      const bars = loaded.get(requestKey(req));
      return bars ? { bars: bars.map((c) => ({ timestamp: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })), version: 1 } : null;
    },
  };
  engine.setFeeds(feeds);
  const result = engine.run(candles.map((c) => ({ timestamp: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })));
  if (result.error) throw new Error(result.error.format());
  const report = engine.strategy;
  if (!report) throw new Error('Strategy produced no report');
  const lastBar = candles.length - 1;
  const fresh = [...report.entrySignals].reverse().find((s) => s.bar === lastBar) ?? null;
  const size = report.summary.positionSize;
  return {
    signal: fresh?.direction ?? null,
    position: size > 0 ? 'long' : size < 0 ? 'short' : 'flat',
    signalTime: fresh?.time ?? null,
  };
}

export interface ScanOptions {
  kind: ScreenerKind;
  filters: ScreenerFilters;
  sort: SortState;
  timeframe: TimeframeId;
  storage: KeyValueStorage;
  activeSourceId?: string;
  /** Pine only: the saved strategy to run on every candidate. */
  strategy?: ScriptRecord | null;
  /** Called as each symbol finishes: done of total being fetched. */
  onProgress?: (done: number, total: number) => void;
  /** Return false to abandon the scan (panel closed or a newer scan started). */
  alive?: () => boolean;
}

interface BursaRosterRow { name: string; code: string; price: number; changePct: number; volume: number }

/**
 * Full Bursa roster (name/code/price/change/volume) from the KLSE Screener
 * table via our Cloudflare proxy, so Stock Screener is not limited to the
 * Yahoo popular list. Volume in the table is lots; converted to shares.
 */
export async function fetchBursaRoster(fetchFn: typeof fetch = (input, init) => fetch(input, init)): Promise<BursaRosterRow[]> {
  const res = await fetchFn(`${YAHOO_PROXY}/bursa-roster`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Bursa roster HTTP ${res.status}`);
  const json = (await res.json()) as { rows?: unknown };
  if (!Array.isArray(json.rows)) throw new Error('Bursa roster returned no rows');
  return json.rows.flatMap((r) => {
    const row = r as Partial<BursaRosterRow>;
    return typeof row.code === 'string' && /^\d{4}$/.test(row.code)
      ? [{ name: String(row.name ?? row.code), code: row.code, price: Number(row.price) || 0, changePct: Number(row.changePct) || 0, volume: Number(row.volume) || 0 }]
      : [];
  });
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
  let universeNote: string | undefined;
  // Every screener follows the chart timeframe, VOL POWER included.
  const scanTimeframe: TimeframeId = timeframe;
  const daily = scanTimeframe === '1D';
  const scanCap = filters.dailyLive && kind === 'stock' ? 100 : SCAN_LIMIT;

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
  } else if (kind === 'stock' && allowed.some((x) => x.id === 'yahoo-bursa')) {
    // Full Bursa universe via roster, prefiltered on the roster's own
    // price/change/volume so only plausible counters need Yahoo daily bars.
    try {
      const roster = await fetchBursaRoster();
      const source = allowed.find((x) => x.id === 'yahoo-bursa')!;
      // The roster's change/volume are today's daily figures, so they only
      // prefilter a 1D scan. At other chart timeframes the roster is just
      // the universe: price prefilter (timeframe-independent), then the
      // most active counters first so the scan cap covers plausible matches.
      const pre = daily
        ? roster.filter((r) =>
            (filters.priceMin === null || r.price >= filters.priceMin) &&
            (filters.changeMin === null || (filters.strictMins ? r.changePct > filters.changeMin : r.changePct >= filters.changeMin)) &&
            (filters.volumeMin === null || (filters.strictMins ? r.volume > filters.volumeMin : r.volume >= filters.volumeMin)))
        : roster
            .filter((r) => filters.priceMin === null || r.price >= filters.priceMin)
            .sort((a, b) => b.volume - a.volume);
      universeNote = daily
        ? `Bursa roster ${roster.length.toLocaleString('en-US')} counters · ${pre.length} pass price/change/volume prefilter · daily bars verified on Yahoo (delayed)`
        : `Bursa roster ${roster.length.toLocaleString('en-US')} counters · most active first · ${getTimeframe(scanTimeframe)?.label ?? scanTimeframe} bars verified on Yahoo (delayed)`;
      candidates = pre
        .map((r) => ({
          source,
          meta: {
            symbol: `${r.code}.KL`, base: r.code, quote: 'MYR', pricePrecision: 3, volumePrecision: 0,
            market: 'stock' as const, name: `${r.name} — ${r.code}`, exchange: 'Bursa Malaysia',
          },
        }))
        .filter((c) => passesSecurityFilters(c.meta, filters));
      // Other allowed stock sources still contribute their popular lists.
      const others = allowed.filter((x) => x.id !== 'yahoo-bursa');
      if (others.length > 0) {
        const keep = allowed.splice(0, allowed.length, ...others);
        candidates.push(...await allCandidates());
        allowed.splice(0, allowed.length, ...keep);
      }
    } catch (error) {
      errors.push({ label: 'Bursa roster', message: `${error instanceof Error ? error.message : String(error)} — fell back to popular list` });
      candidates = await allCandidates();
    }
  } else {
    candidates = await allCandidates();
  }

  const total = candidates.length;
  candidates = candidates.slice(0, scanCap);
  const rows: ScreenerRow[] = [];
  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      if (opts.alive && !opts.alive()) return;
      const candidate = candidates[next++];
      try {
        if (kind === 'pine') {
          if (!opts.strategy) throw new Error('No saved strategy selected');
          const strategy = opts.strategy;
          const row = await withTimeout((async () => {
            const candles = await fetchClosedBars(candidate.source, candidate.meta.symbol, timeframe, PINE_SCAN_BARS);
            const base = rowFromCandles(candidate, candles);
            if (!base) return null;
            // Let progress paint between CPU-bound strategy runs.
            await new Promise((resolve) => setTimeout(resolve, 0));
            const outcome = await evaluateStrategy(strategy, candidate, timeframe, candles);
            return { ...base, ...outcome };
          })(), PINE_SYMBOL_TIMEOUT_MS, candidate.meta.symbol);
          if (!row) errors.push({ label: `${candidate.meta.symbol} · ${candidate.source.name}`, message: 'Not enough closed bars' });
          else if (passesMarketFilters(row, filters)) rows.push(row);
        } else {
          const candles = await candidate.source.fetchCandles(candidate.meta.symbol, scanTimeframe, { limit: (filters.dailyLive ? 121 : SCAN_BARS + 1) });
          // VOL POWER on a 1D chart reads today's delayed daily bar like
          // TradingView; every other scan (VOL POWER included) reads closed
          // bars at the chart timeframe.
          const bars = filters.dailyLive && daily
            ? [...candles].sort((a, b) => a.time - b.time).slice(-120)
            : closedBars(candles, scanTimeframe).slice(-(filters.dailyLive ? 120 : SCAN_BARS));
          const row = rowFromCandles(candidate, bars);
          if (!row) errors.push({ label: `${candidate.meta.symbol} · ${candidate.source.name}`, message: 'Not enough closed bars' });
          else if (passesMarketFilters(row, filters)) rows.push(row);
        }
      } catch (error) {
        errors.push({ label: `${candidate.meta.symbol} · ${candidate.source.name}`, message: error instanceof Error ? error.message : String(error) });
      }
      done += 1;
      opts.onProgress?.(done, candidates.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(kind === 'pine' ? PINE_CONCURRENCY : CONCURRENCY, candidates.length) }, worker));

  return {
    rows: sortRows(rows, opts.sort),
    errors,
    candidates: total,
    scanned: candidates.length,
    timeframe: scanTimeframe,
    scannedAt: Date.now(),
    watchlistFallback,
    ...(universeNote ? { universeNote } : {}),
  };
}
