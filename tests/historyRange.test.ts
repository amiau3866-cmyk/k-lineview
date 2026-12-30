import { describe, expect, it } from 'vitest';
import { barsForHistoryRange, isHistoryRangeId, migrateHistoryRange, MAX_HISTORY_BARS } from '../src/chart/historyRange';

describe('barsForHistoryRange', () => {
  it('converts days to bars per timeframe', () => {
    expect(barsForHistoryRange('7d', '5m')).toBe(2016);
    expect(barsForHistoryRange('30d', '5m')).toBe(8640);
    expect(barsForHistoryRange('30d', '1h')).toBe(720);
    expect(barsForHistoryRange('30d', '1D')).toBe(30);
  });
  it('caps at MAX_HISTORY_BARS', () => {
    expect(barsForHistoryRange('30d', '1m')).toBe(MAX_HISTORY_BARS);
  });
  it('only 7d and 30d are valid; old ranges migrate to 30d', () => {
    expect(isHistoryRangeId('7d')).toBe(true);
    expect(isHistoryRangeId('30d')).toBe(true);
    expect(isHistoryRangeId('60d')).toBe(false);
    expect(isHistoryRangeId('max')).toBe(false);
    expect(migrateHistoryRange('60d')).toBe('30d');
    expect(migrateHistoryRange('90d')).toBe('30d');
    expect(migrateHistoryRange('max')).toBe('30d');
    expect(migrateHistoryRange('7d')).toBe('7d');
    expect(migrateHistoryRange(undefined)).toBe('30d');
  });
});
