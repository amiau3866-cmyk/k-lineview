import { getTimeframe, type TimeframeId } from '../data/timeframes';

export type HistoryRangeId = '7d' | '30d' | '60d' | '90d' | 'max';

export interface HistoryRangeOption {
  id: HistoryRangeId;
  label: string;
  days: number | null;
}

export const HISTORY_RANGES: readonly HistoryRangeOption[] = [
  { id: '7d', label: '7D', days: 7 },
  { id: '30d', label: '30D', days: 30 },
  { id: '60d', label: '60D', days: 60 },
  { id: '90d', label: '90D', days: 90 },
  { id: 'max', label: 'Max', days: null },
];

export const DEFAULT_HISTORY_RANGE: HistoryRangeId = '30d';
/** Overall cap for Max (and any range); a source may return fewer (Hyperliquid: 5000/interval). */
export const MAX_HISTORY_BARS = 20_000;

export function isHistoryRangeId(id: unknown): id is HistoryRangeId {
  return typeof id === 'string' && HISTORY_RANGES.some((r) => r.id === id);
}

/** Bars needed to cover the range at this timeframe, capped at MAX_HISTORY_BARS. */
export function barsForHistoryRange(range: HistoryRangeId, timeframe: TimeframeId): number {
  const option = HISTORY_RANGES.find((r) => r.id === range);
  if (!option || option.days === null) return MAX_HISTORY_BARS;
  const ms = getTimeframe(timeframe)?.ms ?? 3_600_000;
  return Math.min(MAX_HISTORY_BARS, Math.ceil((option.days * 86_400_000) / ms));
}
