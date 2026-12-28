import { describe, expect, it } from 'vitest';
import { HyperliquidSource, parseHyperliquidCandle, parseHyperliquidMeta, parseHyperliquidStream } from '../src/data/hyperliquid';
import { fakeSockets } from './helpers';

const CANDLE = { t: 1798434000000, T: 1798437599999, s: 'xyz:GOLD', i: '1h', o: '3618.0', c: '3607.8', h: '3619.5', l: '3599.6', v: '136.3339', n: 530 };

describe('Hyperliquid parsing', () => {
  it('parses candle rows', () => {
    expect(parseHyperliquidCandle(CANDLE)).toEqual({ time: 1798434000000, open: 3618, high: 3619.5, low: 3599.6, close: 3607.8, volume: 136.3339 });
    expect(() => parseHyperliquidCandle({ t: 1, o: 'x', h: '1', l: '1', c: '1', v: '1' })).toThrow();
  });

  it('lists main and builder-dex perps, skipping delisted', () => {
    const meta = { universe: [{ name: 'BTC', szDecimals: 5 }, { name: 'MATIC', szDecimals: 1, isDelisted: true }] };
    expect(parseHyperliquidMeta(meta)).toEqual([
      { symbol: 'BTC', base: 'BTC', quote: 'USDC', pricePrecision: 2, volumePrecision: 5, market: 'crypto', exchange: undefined },
    ]);
    expect(parseHyperliquidMeta({ universe: [{ name: 'xyz:GOLD', szDecimals: 4 }] })[0]).toMatchObject({ symbol: 'xyz:GOLD', base: 'GOLD', exchange: 'xyz' });
  });

  it('only accepts stream pushes for the subscribed coin and interval', () => {
    expect(parseHyperliquidStream({ channel: 'candle', data: CANDLE }, 'xyz:GOLD', '1h')).toHaveLength(1);
    expect(parseHyperliquidStream({ channel: 'candle', data: CANDLE }, 'BTC', '1h')).toEqual([]);
    expect(parseHyperliquidStream({ channel: 'pong' }, 'xyz:GOLD', '1h')).toEqual([]);
  });
});

describe('Hyperliquid source', () => {
  it('fetches a candle snapshot window ending before `before`', async () => {
    const bodies: unknown[] = [];
    const source = new HyperliquidSource({
      now: () => 1798441200000,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify([CANDLE]), { status: 200 });
      },
    });
    const candles = await source.fetchCandles('xyz:GOLD', '1h', { limit: 10, before: 1798437600000 });
    expect(candles).toHaveLength(1);
    expect(bodies[0]).toEqual({
      type: 'candleSnapshot',
      req: { coin: 'xyz:GOLD', interval: '1h', startTime: 1798437600000 - 1 - 11 * 3_600_000, endTime: 1798437599999 },
    });
  });

  it('subscribes to the candle websocket', () => {
    const { factory, sockets } = fakeSockets();
    const source = new HyperliquidSource({ webSocketFactory: factory });
    const seen: number[] = [];
    const off = source.subscribe('BTC', '5m', (c) => seen.push(c.close));
    sockets[0].open();
    expect(JSON.parse(sockets[0].sent[0])).toEqual({ method: 'subscribe', subscription: { type: 'candle', coin: 'BTC', interval: '5m' } });
    sockets[0].receive(JSON.stringify({ channel: 'candle', data: { ...CANDLE, s: 'BTC', i: '5m' } }));
    expect(seen).toEqual([3607.8]);
    off();
  });
});
