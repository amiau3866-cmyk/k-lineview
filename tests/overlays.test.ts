import { describe, expect, it } from 'vitest';
import { trendLineFigures } from '../src/chart/trendLine';
import { sanitizeDrawings } from '../src/store/layout';

describe('trend line midpoint', () => {
  const coords = [{ x: 0, y: 100 }, { x: 200, y: 0 }];

  it('shows only the line by default', () => {
    expect(trendLineFigures(coords, undefined).map((f) => f.type)).toEqual(['line']);
    expect(trendLineFigures(coords, {}).map((f) => f.type)).toEqual(['line']);
  });

  it('shows the midpoint marker on hover and when pinned', () => {
    for (const data of [{ _midHover: true }, { midpointAlways: true }]) {
      const figures = trendLineFigures(coords, data);
      expect(figures.map((f) => f.type)).toEqual(['line', 'circle']);
      expect(figures[1].key).toBe('midpoint');
      expect(figures[1].attrs).toMatchObject({ x: 100, y: 50 });
    }
  });

  it('persists midpoint in drawing records', () => {
    const records = sanitizeDrawings([
      { name: 'segment', points: [{ timestamp: 1, value: 2 }, { timestamp: 3, value: 4 }], midpoint: true },
      { name: 'segment', points: [{ timestamp: 1, value: 2 }, { timestamp: 3, value: 4 }], midpoint: 'yes' },
    ]);
    expect(records[0].midpoint).toBe(true);
    expect(records[1].midpoint).toBeUndefined();
  });
});
