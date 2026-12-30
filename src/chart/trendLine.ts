import type { OverlayFigure } from 'klinecharts';

/** Trend line extended data: midpoint always shown (persisted), hover is transient. */
export interface TrendLineData {
  midpointAlways?: boolean;
  _midHover?: boolean;
}

const ACCENT = '#2f80ed';

/** Trend line figures: the line, plus a midpoint marker while hovered or pinned on. */
export function trendLineFigures(
  coordinates: Array<{ x: number; y: number }>,
  data: TrendLineData | undefined,
): OverlayFigure[] {
  if (coordinates.length !== 2) return [];
  const [a, b] = coordinates;
  const figures: OverlayFigure[] = [{ type: 'line', attrs: { coordinates } }];
  if (data?.midpointAlways || data?._midHover) {
    figures.push({
      key: 'midpoint',
      type: 'circle',
      attrs: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, r: 6 },
      styles: { style: 'stroke_fill', color: ACCENT, borderColor: '#ffffff', borderSize: 1.5 },
    });
  }
  return figures;
}
