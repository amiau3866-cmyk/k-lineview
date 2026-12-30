import { describe, expect, it } from 'vitest';
import { YahooBursaSource, normalizeYahooSymbol, parseYahooChart, parseYahooSearch } from '../src/data/yahoo';

const CHART = {
  chart: {
    result: [{
      meta: { symbol: '1155.KL', exchangeTimezoneName: 'Asia/Kuala_Lumpur' },
      // 2026-12-28 09:00 MYT = 01:00 UTC, then a null bar, then next day
      timestamp: [1798429200, 1798515600, 1798602000],
      indicators: { quote: [{ open: [10.1, null, 10.2], high: [10.18, null, 10.3], low: [10.04, null, 10.15], close: [10.12, null, 10.25], volume: [7593600, null, 1000] }] },
    }],
    error: null,
  },
};

describe('Yahoo Bursa parsing', () => {
  it('normalizes codes and names', () => {
    expect(normalizeYahooSymbol('1155')).toBe('1155.KL');
    expect(normalizeYahooSymbol('1155.kl')).toBe('1155.KL');
    expect(normalizeYahooSymbol('MAYBANK')).toBe('1155.KL');
    expect(normalizeYahooSymbol('^KLSE')).toBe('^KLSE');
  });

  it('parses chart payload, drops null bars, stamps daily at UTC midnight', () => {
    const candles = parseYahooChart(CHART, '1D');
    expect(candles).toHaveLength(2);
    expect(candles[0]).toEqual({ time: Date.UTC(2026, 11, 28), open: 10.1, high: 10.18, low: 10.04, close: 10.12, volume: 7593600 });
    expect(() => parseYahooChart({ chart: { result: null, error: { description: 'No data found' } } }, '1D')).toThrow('No data found');
  });

  it('keeps only Bursa rows from search', () => {
    const found = parseYahooSearch({ quotes: [
      { symbol: '1155.KL', exchange: 'KLS', quoteType: 'EQUITY', longname: 'Malayan Banking Berhad' },
      { symbol: 'BNII.JK', exchange: 'JKT', quoteType: 'EQUITY', longname: 'Bank Maybank Indonesia' },
      { symbol: '^KLSE', exchange: 'KLS', quoteType: 'INDEX', shortname: 'FTSE Bursa Malaysia KLCI' },
    ] });
    expect(found.map((s) => s.symbol)).toEqual(['1155.KL', '^KLSE']);
    expect(found[0]).toMatchObject({ base: '1155', quote: 'MYR', market: 'stock', name: 'Malayan Banking Berhad' });
    expect(found[1].market).toBe('index');
  });
});

describe('Yahoo Bursa source', () => {
  it('uses the own Cloudflare proxy first (Yahoo has no CORS), then remembers the route', async () => {
    const urls: string[] = [];
    const source = new YahooBursaSource({
      now: () => 1798441200000,
      fetch: async (url) => {
        urls.push(url);
        if (!url.includes('tukang-yahoo-proxy.pages.dev')) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify(CHART), { status: 200 });
      },
    });
    const candles = await source.fetchCandles('1155', '1D', { limit: 10 });
    expect(candles).toHaveLength(2);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('tukang-yahoo-proxy.pages.dev/v8/finance/chart/1155.KL');
    urls.length = 0;
    await source.fetchCandles('1155.KL', '1D', { limit: 10 });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('tukang-yahoo-proxy.pages.dev');
  });

  it('falls through to public proxies when the own proxy is down', async () => {
    const urls: string[] = [];
    const source = new YahooBursaSource({
      now: () => 1798441200000,
      fetch: async (url) => {
        urls.push(url);
        if (!url.includes('allorigins')) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ contents: JSON.stringify(CHART) }), { status: 200 });
      },
    });
    expect(await source.fetchCandles('1155', '1D', { limit: 10 })).toHaveLength(2);
    expect(urls[0]).toContain('tukang-yahoo-proxy.pages.dev');
    expect(urls[2]).toContain('api.allorigins.win/get');
  });

  it('returns empty instead of asking Yahoo for intraday history it does not serve', async () => {
    let calls = 0;
    const source = new YahooBursaSource({
      now: () => 1798441200000,
      fetch: async () => { calls++; return new Response('{}', { status: 200 }); },
    });
    // 30 days ago at 1m: Yahoo only serves the last 7 days.
    expect(await source.fetchCandles('1155.KL', '1m', { limit: 100, before: 1798441200000 - 30 * 86_400_000 })).toEqual([]);
    expect(calls).toBe(0);
  });

  it('search by code keeps Yahoo company name over the nameless direct row', async () => {
    const source = new YahooBursaSource({
      fetch: async (url) => {
        if (!url.includes('/v1/finance/search')) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ quotes: [
          { symbol: '0216.KL', exchange: 'KLS', quoteType: 'EQUITY', shortname: 'SPRING', longname: 'Spring Art Holdings Berhad' },
        ] }), { status: 200 });
      },
    });
    const found = await source.search('0216');
    expect(found[0]).toMatchObject({ symbol: '0216.KL', name: 'Spring Art Holdings Berhad' });
    const meta = await source.getSymbol('0216');
    expect(meta?.name).toBe('Spring Art Holdings Berhad');
  });

  it('getSymbol falls back to the Bursa roster counter name', async () => {
    const source = new YahooBursaSource({
      fetch: async (url) => {
        if (url.includes('/bursa-roster')) {
          return new Response(JSON.stringify({ rows: [{ name: 'CAPITALA', code: '5099', price: 0.195, changePct: -4.9, volume: 17811300 }] }), { status: 200 });
        }
        if (url.includes('/v1/finance/search')) return new Response(JSON.stringify({ quotes: [] }), { status: 200 });
        throw new TypeError('Failed to fetch');
      },
    });
    expect((await source.getSymbol('5099'))?.name).toBe('CAPITALA');
    // Search API down: direct code row still gets the roster name.
    const down = new YahooBursaSource({
      fetch: async (url) => {
        if (url.includes('/bursa-roster')) {
          return new Response(JSON.stringify({ rows: [{ name: 'CAPITALA', code: '5099', price: 0.195, changePct: -4.9, volume: 17811300 }] }), { status: 200 });
        }
        throw new TypeError('Failed to fetch');
      },
    });
    expect((await down.search('5099'))[0]).toMatchObject({ symbol: '5099.KL', name: 'CAPITALA' });
  });

  it('search by code works even when every proxy is down', async () => {
    const source = new YahooBursaSource({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
    const found = await source.search('1155');
    expect(found[0].symbol).toBe('1155.KL');
    const byName = await source.search('maybank');
    expect(byName.some((s) => s.symbol === '1155.KL')).toBe(true);
  });
});
