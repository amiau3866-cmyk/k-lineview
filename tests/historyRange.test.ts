import { describe, expect, it } from 'vitest';
import { barsForHistoryRange, isHistoryRangeId, MAX_HISTORY_BARS } from '../src/chart/historyRange';

describe('barsForHistoryRange', () => {
  it('converts days to bars per timeframe', () => {
    expect(barsForHistoryRange('7d', '5m')).toBe(2016);
    expect(barsForHistoryRange('30d', '5m')).toBe(8640);
    expect(barsForHistoryRange('30d', '1h')).toBe(720);
    expect(barsForHistoryRange('90d', '1D')).toBe(90);
  });
  it('caps at MAX_HISTORY_BARS', () => {
    expect(barsForHistoryRange('90d', '1m')).toBe(MAX_HISTORY_BARS);
    expect(barsForHistoryRange('max', '5m')).toBe(MAX_HISTORY_BARS);
  });
  it('validates ids', () => {
    expect(isHistoryRangeId('30d')).toBe(true);
    expect(isHistoryRangeId('1y')).toBe(false);
  });
});
