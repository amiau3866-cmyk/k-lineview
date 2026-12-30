import { describe, expect, it } from 'vitest';
import {
  PRESETS,
  closedBars,
  dailyTechnicals,
  defaultFilters,
  loadSavedScreens,
  passesMarketFilters,
  passesSecurityFilters,
  presetsFor,
  rowFromCandles,
  runScan,
  saveSavedScreens,
  screenerSources,
  sortRows,
  type ScreenerRow,
} from '../src/screener/logic';
import { MemoryStorage } from '../src/store/layout';
import type { Candle, DataSource, SymbolMeta } from '../src/data/types';

const meta = (symbol: string, extra: Partial<SymbolMeta> = {}): SymbolMeta => ({
  symbol, base: symbol.replace(/USDT$/, ''), quote: 'USDT', pricePrecision: 2, volumePrecision: 4, ...extra,
});

const candle = (time: number, close: number, volume = 100): Candle => ({ time, open: close, high: close, low: close, close, volume });

function fakeSource(id: string, symbols: SymbolMeta[], candles: Candle[]): DataSource {
  return {
    id, name: id, timeframes: ['5m'],
    listSymbols: async () => symbols,
    getSymbol: async (s) => symbols.find((x) => x.symbol === s) ?? null,
    fetchCandles: async () => candles,
    subscribe: () => () => {},
  };
}

describe('screener metrics', () => {
  it('computes price, change and volume ratio from closed bars', () => {
    const bars = Array.from({ length: 25 }, (_, i) => candle(i * 300_000, 100, 100));
    bars.push(candle(25 * 300_000, 110, 300));
    const row = rowFromCandles({ source: fakeSource('x', [], []), meta: meta('BTCUSDT') }, bars)!;
    expect(row.price).toBe(110);
    expect(row.change).toBeCloseTo(10);
    expect(row.volume).toBe(300);
    expect(row.volRatio).toBeCloseTo(3);
  });

  it('drops the still-forming bar', () => {
    const now = 10 * 300_000 + 60_000;
    const bars = [candle(8 * 300_000, 1), candle(9 * 300_000, 2), candle(10 * 300_000, 3)];
    expect(closedBars(bars, '5m', now).map((c) => c.close)).toEqual([1, 2]);
  });

  it('drops an unaligned trailing last-price stamp (Yahoo intraday)', () => {
    const bars = [candle(8 * 300_000, 1, 500), candle(9 * 300_000, 2, 600), candle(9 * 300_000 + 290_000, 2, 0)];
    expect(closedBars(bars, '5m', 20 * 300_000).map((c) => c.close)).toEqual([1, 2]);
  });

  it('needs at least two bars', () => {
    expect(rowFromCandles({ source: fakeSource('x', [], []), meta: meta('A') }, [candle(0, 1)])).toBeNull();
  });
});

describe('screener filters', () => {
  const row = (extra: Partial<ScreenerRow>): ScreenerRow => ({
    source: fakeSource('x', [], []), meta: meta('BTCUSDT'),
    price: 100, change: 2, volume: 500, volRatio: 2, barTime: 0, ...extra,
  });

  it('market filters are AND', () => {
    const f = { ...defaultFilters(), priceMin: 50, changeMin: 1, volRatioMin: 1.5 };
    expect(passesMarketFilters(row({}), f)).toBe(true);
    expect(passesMarketFilters(row({ change: 0.5 }), f)).toBe(false);
    expect(passesMarketFilters(row({ volRatio: null }), f)).toBe(false);
  });

  it('security filters match market type, quote and base search', () => {
    const f = { ...defaultFilters(), marketTypes: ['stock' as const], quote: '', base: 'may' };
    expect(passesSecurityFilters(meta('1155.KL', { base: '1155.KL', quote: 'MYR', market: 'stock', name: 'MAYBANK' }), f)).toBe(true);
    expect(passesSecurityFilters(meta('BTCUSDT', { market: 'crypto' }), f)).toBe(false);
    const q = { ...defaultFilters(), quote: 'usdt' };
    expect(passesSecurityFilters(meta('BTCUSDT'), q)).toBe(true);
    expect(passesSecurityFilters(meta('BTCUSDC', { quote: 'USDC' }), q)).toBe(false);
  });

  it('presets cover All, gainers, losers and volume surge', () => {
    expect(PRESETS.map((p) => p.id)).toEqual(['all', 'gainers', 'losers', 'volume']);
    expect(PRESETS.find((p) => p.id === 'volume')!.apply.volRatioMin).toBe(1.5);
  });

  it('sorts by change descending for gainers', () => {
    const rows = [row({ change: 1, meta: meta('A') }), row({ change: 5, meta: meta('B') })];
    expect(sortRows(rows, { key: 'change', dir: -1 }).map((r) => r.meta.symbol)).toEqual(['B', 'A']);
  });
});

describe('saved screens', () => {
  it('round-trips through storage and drops garbage', () => {
    const storage = new MemoryStorage();
    saveSavedScreens(storage, [{ name: 'Mine', kind: 'crypto', filters: { ...defaultFilters(), volRatioMin: 2 }, sort: { key: 'volRatio', dir: -1 } }]);
    const loaded = loadSavedScreens(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].filters.volRatioMin).toBe(2);
    storage.setItem('kandle:screener-screens', '[{"name":1},null]');
    expect(loadSavedScreens(storage)).toEqual([]);
  });
});

describe('screener sources', () => {
  it('crypto uses Kandle crypto sources, stock uses stock sources, CSV excluded', () => {
    const crypto = screenerSources('crypto').map((s) => s.id);
    expect(crypto).toContain('hyperliquid');
    expect(crypto).toContain('binance');
    expect(crypto).not.toContain('yahoo-bursa');
    expect(crypto).not.toContain('csv');
    const stock = screenerSources('stock').map((s) => s.id);
    expect(stock).toContain('yahoo-bursa');
    expect(stock).not.toContain('binance');
    // Keyed sources stay out until a key is saved.
    expect(stock).not.toContain('alpaca');
  });
});

describe('runScan', () => {
  it('scans the watchlist by default and caps at 20 with honest counts', async () => {
    const storage = new MemoryStorage();
    const items = Array.from({ length: 25 }, (_, i) => ({ source: 'binance', symbol: `S${i}USDT` }));
    storage.setItem('kandle:watchlist', JSON.stringify({ version: 1, open: false, items }));
    const aligned = Math.floor(Date.now() / 300_000) * 300_000;
    const bars = Array.from({ length: 30 }, (_, i) => candle(aligned - (30 - i) * 300_000, 100 + i, 100));
    // The real Binance source would hit the network; stub its fetch through the registry object.
    const { getSource } = await import('../src/data/sources');
    const binance = getSource('binance') as unknown as Record<string, unknown>;
    const originalFetch = binance.fetchCandles;
    const originalList = binance.listSymbols;
    binance.fetchCandles = async () => bars;
    binance.listSymbols = async () => items.map((i) => meta(i.symbol));
    try {
      const result = await runScan({
        kind: 'crypto', filters: defaultFilters(), sort: { key: 'symbol', dir: 1 },
        timeframe: '5m', storage,
      });
      expect(result.candidates).toBe(25);
      expect(result.scanned).toBe(20);
      expect(result.rows).toHaveLength(20);
      expect(result.errors).toEqual([]);
    } finally {
      binance.fetchCandles = originalFetch;
      binance.listSymbols = originalList;
    }
  });
});

describe('runScan watchlist fallback', () => {
  it('stock screener falls back to All symbols when the watchlist has no stock rows', async () => {
    const storage = new MemoryStorage();
    // Fresh Kandle watchlist: crypto only.
    storage.setItem('kandle:watchlist', JSON.stringify({
      version: 1, open: false,
      items: [{ source: 'binance', symbol: 'BTCUSDT' }, { source: 'binance', symbol: 'ETHUSDT' }],
    }));
    const aligned = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const bars = Array.from({ length: 30 }, (_, i) => candle(aligned - (30 - i) * 3_600_000, 10 + i / 10, 1000));
    const { getSource } = await import('../src/data/sources');
    const yahoo = getSource('yahoo-bursa') as unknown as Record<string, unknown>;
    const originalFetch = yahoo.fetchCandles;
    const originalList = yahoo.listSymbols;
    yahoo.fetchCandles = async () => bars;
    yahoo.listSymbols = async () => [
      meta('1155.KL', { base: '1155', quote: 'MYR', market: 'stock', name: 'MAYBANK', exchange: 'Bursa Malaysia' }),
      meta('1295.KL', { base: '1295', quote: 'MYR', market: 'stock', name: 'PBBANK', exchange: 'Bursa Malaysia' }),
    ];
    try {
      const result = await runScan({
        kind: 'stock', filters: defaultFilters(), sort: { key: 'symbol', dir: 1 },
        timeframe: '1h', storage,
      });
      expect(result.watchlistFallback).toBe(true);
      expect(result.scanned).toBe(2);
      expect(result.rows.map((r) => r.meta.symbol)).toEqual(['1155.KL', '1295.KL']);
      expect(result.errors).toEqual([]);
    } finally {
      yahoo.fetchCandles = originalFetch;
      yahoo.listSymbols = originalList;
    }
  });
});

describe('top Screener button', () => {
  it('opens the window directly like Scripts, no dropdown menu', async () => {
    const { readFileSync } = await import('node:fs');
    const app = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
    const panel = readFileSync(new URL('../src/screener/panel.ts', import.meta.url), 'utf8');
    // Stock/Crypto/Pine selection lives inside the window; the top button
    // is a plain tb-btn with the radar icon and an active/pressed state.
    expect(app).not.toContain('scr-menu');
    expect(app).not.toContain('toggleScreenerMenu');
    expect(app).toContain("dataset: { action: 'screener' }");
    expect(app).toContain('onclick: () => this.toggleScreener()');
    expect(app).toContain('ICONS.radar');
    // Last-used kind is remembered, including inside-window switches.
    expect(app).toContain('screener-kind');
    expect(app).toContain('onKindChange: (kind) => this.rememberScreenerKind(kind)');
    expect(panel).toContain('opts.onKindChange?.(kind)');
  });
});

describe('pine screener', () => {
  const strategySource = `//@version=5
strategy("K1 - Time Machine", overlay = true)
basis = ta.sma(close, 3)
if ta.crossover(close, basis)
    strategy.entry("Long", strategy.long)
if ta.crossunder(close, basis)
    strategy.entry("Short", strategy.short)
`;
  const record = { id: 'k1-time-machine', source: strategySource, inputs: {} };
  const aligned = Math.floor(Date.now() / 300_000) * 300_000;
  const crossBars = [100, 99, 98, 97, 96, 95, 94, 93, 92, 90, 91, 95]
    .map((close, i, all) => candle(aligned - (all.length - i) * 300_000, close, 100 + i));

  it('presets are Signal All, Long, Short and Position', async () => {
    const { PINE_PRESETS, presetsFor } = await import('../src/screener/logic');
    expect(PINE_PRESETS.map((p) => p.label)).toEqual(['Signal All', 'Long', 'Short', 'Position']);
    expect(presetsFor('pine')[0].apply.signal).toBe('all');
  });

  it('signal is the fresh entry on the last closed bar; position is after that bar', async () => {
    const { evaluateStrategy } = await import('../src/screener/logic');
    const candidate = { source: fakeSource('binance', [], []), meta: meta('BTCUSDT') };
    const outcome = await evaluateStrategy(record, candidate, '5m', crossBars);
    expect(outcome).toEqual({ signal: 'long', position: 'flat', signalTime: crossBars[crossBars.length - 1].time });
    // One more bar: the order filled at its open, so position is long and no fresh signal.
    const next = [...crossBars, candle(crossBars[crossBars.length - 1].time + 300_000, 96, 200)];
    expect(await evaluateStrategy(record, candidate, '5m', next)).toEqual({ signal: null, position: 'long', signalTime: null });
  });

  it('matches the chart engine report on the same BTC bars', async () => {
    const { evaluateStrategy } = await import('../src/screener/logic');
    const { compileScript } = await import('../src/script/engine');
    const compiled = compileScript(strategySource);
    if (!compiled.ok) throw compiled.error;
    compiled.engine.setSymbol({ ticker: 'BTCUSDT', period: '5', periodSeconds: 300, mintick: 0.01, source: 'binance' });
    const run = compiled.engine.run(crossBars.map((c) => ({ timestamp: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })));
    expect(run.error).toBeNull();
    const report = compiled.engine.strategy!;
    const outcome = await evaluateStrategy(record, { source: fakeSource('binance', [], []), meta: meta('BTCUSDT') }, '5m', crossBars);
    expect(report.entrySignals[report.entrySignals.length - 1]).toMatchObject({ bar: crossBars.length - 1, direction: outcome.signal });
    expect(report.summary.positionSize).toBe(0);
    expect(outcome.position).toBe('flat');
  });

  it('loads saved strategies from the browser layout only, indicators excluded', async () => {
    const { loadSavedStrategies } = await import('../src/screener/logic');
    const storage = new MemoryStorage();
    storage.setItem('kandle:layout', JSON.stringify({ scripts: [
      record,
      { id: 'ind', source: '//@version=5\nindicator("X")\nplot(close)\n', inputs: {} },
      { id: 'bad', source: 'strategy(', inputs: {} },
    ] }));
    const loaded = loadSavedStrategies(storage);
    expect(loaded.map((s) => s.title)).toEqual(['K1 - Time Machine']);
  });

  it('scan runs the strategy per watchlist symbol and keeps matches only', async () => {
    const storage = new MemoryStorage();
    storage.setItem('kandle:watchlist', JSON.stringify({
      version: 1, open: false,
      items: [{ source: 'binance', symbol: 'BTCUSDT' }, { source: 'binance', symbol: 'ETHUSDT' }],
    }));
    const flatBars = crossBars.map((c) => ({ ...c, open: 50, high: 50, low: 50, close: 50 }));
    const { getSource } = await import('../src/data/sources');
    const binance = getSource('binance') as unknown as Record<string, unknown>;
    const originalFetch = binance.fetchCandles;
    const originalList = binance.listSymbols;
    const limits: number[] = [];
    binance.fetchCandles = async (symbol: string, _tf: string, opts: { limit: number }) => {
      limits.push(opts.limit);
      return symbol === 'BTCUSDT' ? crossBars : flatBars;
    };
    binance.listSymbols = async () => [meta('BTCUSDT'), meta('ETHUSDT')];
    try {
      const result = await runScan({
        kind: 'pine',
        filters: { ...defaultFilters(), signal: 'all' },
        sort: { key: 'signalTime', dir: -1 },
        timeframe: '5m', storage, strategy: record,
      });
      expect(result.scanned).toBe(2);
      expect(result.rows.map((r) => [r.meta.symbol, r.signal, r.position])).toEqual([['BTCUSDT', 'long', 'flat']]);
      expect(result.errors).toEqual([]);
      expect(Math.min(...limits)).toBeGreaterThanOrEqual(1000);
    } finally {
      binance.fetchCandles = originalFetch;
      binance.listSymbols = originalList;
    }
  });

  it('VOL POWER preset carries the exact TradingView filters', () => {
    const preset = presetsFor('stock').find((x) => x.id === 'vol-power');
    expect(preset?.label).toBe('VOL POWER');
    expect(preset?.apply).toMatchObject({
      watchlistOnly: false, exchanges: ['yahoo-bursa'],
      priceMin: 0.3, changeMin: 3, volumeMin: 500_000,
      avgVolume30Min: 1_000_000, rsiMin: 50, rsiMax: 72,
      ema20BelowEma8: true, strictMins: true, dailyLive: true,
    });
    expect(presetsFor('crypto').some((x) => x.id === 'vol-power')).toBe(false);
  });

  it('VOL POWER follows the chart timeframe instead of forcing 1D', async () => {
    const storage = new MemoryStorage();
    storage.setItem('kandle:watchlist', JSON.stringify({
      version: 1, open: false,
      items: [{ source: 'yahoo-bursa', symbol: '1155.KL' }],
    }));
    const aligned = Math.floor(Date.now() / 300_000) * 300_000;
    const bars = Array.from({ length: 120 }, (_, i) => candle(aligned - (120 - i) * 300_000, 10 + i / 100, 2_000_000));
    const { getSource } = await import('../src/data/sources');
    const yahoo = getSource('yahoo-bursa') as unknown as Record<string, unknown>;
    const originalFetch = yahoo.fetchCandles;
    const fetched: string[] = [];
    yahoo.fetchCandles = async (_symbol: string, tf: string) => { fetched.push(tf); return bars; };
    const preset = presetsFor('stock').find((x) => x.id === 'vol-power')!;
    const filters = {
      ...defaultFilters(), ...preset.apply, watchlistOnly: true,
      priceMin: null, changeMin: null, volumeMin: null, avgVolume30Min: null,
      rsiMin: null, rsiMax: null, ema20BelowEma8: false,
    };
    try {
      const intraday = await runScan({ kind: 'stock', filters, sort: preset.sort, timeframe: '5m', storage });
      expect(fetched).toEqual(['5m']);
      expect(intraday.timeframe).toBe('5m');
      expect(intraday.rows).toHaveLength(1);
      const daily = await runScan({ kind: 'stock', filters, sort: preset.sort, timeframe: '1D', storage });
      expect(fetched).toEqual(['5m', '1D']);
      expect(daily.timeframe).toBe('1D');
    } finally {
      yahoo.fetchCandles = originalFetch;
    }
  });

  it('daily technicals: avg volume 30D, RSI and EMA', () => {
    const bars = Array.from({ length: 60 }, (_, i) => candle(i * 86_400_000, 100 + i, 2_000_000));
    const tech = dailyTechnicals(bars);
    expect(tech.avgVolume30).toBe(2_000_000);
    expect(tech.relVolume).toBe(1);
    expect(tech.rsi14).toBe(100);
    expect(tech.ema8).toBeGreaterThan(tech.ema20!);
  });

  it('strict VOL POWER minimums reject equal change/volume/avg volume', () => {
    const f = { ...defaultFilters(), ...presetsFor('stock').find((x) => x.id === 'vol-power')!.apply };
    const row = {
      source: fakeSource('yahoo-bursa', [], []), meta: meta('5238.KL'),
      price: 0.47, change: 3.3, volume: 6_490_000, volRatio: 0.78,
      avgVolume30: 8_320_000, relVolume: 0.78, rsi14: 52, ema8: 0.462, ema20: 0.461,
      barTime: 0,
    };
    expect(passesMarketFilters(row, f)).toBe(true);
    expect(passesMarketFilters({ ...row, change: 3 }, f)).toBe(false);
    expect(passesMarketFilters({ ...row, volume: 500_000 }, f)).toBe(false);
    expect(passesMarketFilters({ ...row, avgVolume30: 1_000_000 }, f)).toBe(false);
    expect(passesMarketFilters({ ...row, rsi14: 72 }, f)).toBe(true);
    expect(passesMarketFilters({ ...row, ema20: 0.463 }, f)).toBe(false);
  });

  it('saved pine screens keep the strategy id', () => {
    const storage = new MemoryStorage();
    saveSavedScreens(storage, [{
      name: 'Signals', kind: 'pine', strategyId: 'k1-time-machine',
      filters: { ...defaultFilters(), signal: 'all' }, sort: { key: 'signalTime', dir: -1 },
    }]);
    const loaded = loadSavedScreens(storage);
    expect(loaded[0]).toMatchObject({ kind: 'pine', strategyId: 'k1-time-machine' });
    expect(loaded[0].filters.signal).toBe('all');
  });
});
