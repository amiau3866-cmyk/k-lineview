import { describe, expect, it } from 'vitest';
import { HyperliquidArchiveSource, mergeCandles, parseArchiveCandles } from '../src/data/hyperliquidArchive';
import { candlesToCsv, csvFileName, tradesToCsv } from '../src/data/csvExport';
import type { Candle } from '../src/data/types';
import type { ClosedTrade } from '../src/script/strategy';

const c = (time: number, close = time): Candle => ({ time, open: close, high: close + 1, low: close - 1, close, volume: 2 });

describe('Hyperliquid Archive parsing and merging', () => {
  it('parses archive candle payloads sorted by time', () => {
    expect(parseArchiveCandles({ candles: [c(300_000), c(0)] }).map((x) => x.time)).toEqual([0, 300_000]);
    expect(() => parseArchiveCandles({})).toThrow();
    expect(() => parseArchiveCandles({ candles: [{ time: 0, open: 'x', high: 1, low: 1, close: 1, volume: 1 }] })).toThrow();
  });

  it('merges by time with the fresh copy winning', () => {
    const merged = mergeCandles([c(0, 10), c(300_000, 20)], [c(300_000, 21), c(600_000, 22)]);
    expect(merged.map((x) => [x.time, x.close])).toEqual([
      [0, 10],
      [300_000, 21],
      [600_000, 22],
    ]);
  });
});

describe('Hyperliquid Archive source', () => {
  const archiveFetch = (rows: Candle[], urls: string[]) => async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify({ candles: rows }), { status: 200 });
  };

  it('lists only the archived symbols', async () => {
    const source = new HyperliquidArchiveSource({ fetch: archiveFetch([], []) });
    expect((await source.listSymbols()).map((s) => s.symbol)).toEqual(['BTC', 'ETH', 'xyz:GOLD']);
    expect(await source.getSymbol('SOL')).toBeNull();
  });

  it('latest page merges live bars on top of the archive', async () => {
    const urls: string[] = [];
    const source = new HyperliquidArchiveSource({
      fetch: archiveFetch([c(0, 10), c(300_000, 20)], urls),
      now: () => 900_000,
      live: {
        fetchCandles: async () => [c(300_000, 21), c(600_000, 22)],
        subscribe: () => () => undefined,
      },
    });
    const candles = await source.fetchCandles('BTC', '5m', { limit: 10 });
    expect(candles.map((x) => x.close)).toEqual([10, 21, 22]);
    expect(urls[0]).toContain('/api/candles?symbol=BTC&timeframe=5m&limit=10');
  });

  it('older pages come from the archive alone, before the cursor', async () => {
    const urls: string[] = [];
    let liveCalls = 0;
    const source = new HyperliquidArchiveSource({
      fetch: archiveFetch([c(0), c(300_000), c(600_000)], urls),
      live: {
        fetchCandles: async () => {
          liveCalls += 1;
          return [];
        },
        subscribe: () => () => undefined,
      },
    });
    const candles = await source.fetchCandles('ETH', '1h', { limit: 5000, before: 600_000 });
    expect(candles.map((x) => x.time)).toEqual([0, 300_000]);
    expect(urls[0]).toContain('before=600000');
    expect(liveCalls).toBe(0);
  });

  it('falls back to archived bars when live fails, and to live when archive fails', async () => {
    const liveDown = new HyperliquidArchiveSource({
      fetch: archiveFetch([c(0, 10)], []),
      live: {
        fetchCandles: async () => {
          throw new Error('down');
        },
        subscribe: () => () => undefined,
      },
    });
    expect((await liveDown.fetchCandles('BTC', '5m', { limit: 5 })).map((x) => x.close)).toEqual([10]);

    const archiveDown = new HyperliquidArchiveSource({
      fetch: async () => {
        throw new Error('down');
      },
      live: { fetchCandles: async () => [c(0, 99)], subscribe: () => () => undefined },
    });
    expect((await archiveDown.fetchCandles('BTC', '5m', { limit: 5 })).map((x) => x.close)).toEqual([99]);
  });
});

describe('CSV export', () => {
  it('writes candle CSV with ISO times', () => {
    expect(candlesToCsv([c(0, 10)])).toBe(
      'time,open,high,low,close,volume\n1970-01-01T00:00:00.000Z,10,11,9,10,2\n',
    );
  });

  it('writes backtest trades CSV, quoting signals with commas', () => {
    const trade: ClosedTrade = {
      entryId: 'L', entrySignal: 'Long, entry', direction: 'long', qty: 0.5,
      entryBar: 10, entryTime: 0, entryPrice: 100, runUp: 5, drawdown: 2,
      exitId: 'X', exitSignal: 'Exit', exitBar: 22, exitTime: 3_600_000, exitPrice: 110,
      pnl: 4.9, pnlPercent: 9.8, commission: 0.1,
    };
    const csv = tradesToCsv([trade]);
    expect(csv.split('\n')[0]).toContain('entry_time');
    expect(csv).toContain('"Long, entry"');
    expect(csv).toContain(',12,5,2,closed');
  });

  it('makes safe file names', () => {
    expect(csvFileName('xyz:GOLD', '1h', new Date('2026-12-30T00:00:00Z'))).toBe('xyz-GOLD-1h-2026-12-30.csv');
  });
});
