import { describe, expect, it } from 'vitest';
import {
  PRESETS,
  closedBars,
  defaultFilters,
  loadSavedScreens,
  passesMarketFilters,
  passesSecurityFilters,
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

describe('top Screener menu', () => {
  it('uses main-bundle popover classes, not the lazy panel CSS', async () => {
    const { readFileSync } = await import('node:fs');
    const app = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
    const panelCss = readFileSync(new URL('../src/screener/screener.css', import.meta.url), 'utf8');
    // The panel chunk loads only after a menu pick; if the menu relied on
    // its CSS the first click would show an unpositioned menu at page end.
    expect(app).toContain("class: 'popover tb-menu scr-menu'");
    expect(panelCss).not.toContain('.scr-menu');
  });
});
