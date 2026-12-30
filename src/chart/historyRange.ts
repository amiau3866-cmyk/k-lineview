import { getTimeframe, type TimeframeId } from '../data/timeframes';

/** Only 7D and 30D: the feeds cannot serve longer ranges reliably at small timeframes. */
export type HistoryRangeId = '7d' | '30d';

export interface HistoryRangeOption {
  id: HistoryRangeId;
  label: string;
  days: number;
}

export const HISTORY_RANGES: readonly HistoryRangeOption[] = [
  { id: '7d', label: '7D', days: 7 },
  { id: '30d', label: '30D', days: 30 },
];

export const DEFAULT_HISTORY_RANGE: HistoryRangeId = '30d';
/** Overall cap for any range; a source may return fewer (Hyperliquid: 5000/interval). */
export const MAX_HISTORY_BARS = 20_000;

export function isHistoryRangeId(id: unknown): id is HistoryRangeId {
  return id === '7d' || id === '30d';
}

/** Saved ranges from older builds (60d/90d/max) migrate to 30D. */
export function migrateHistoryRange(id: unknown): HistoryRangeId {
  return id === '7d' ? '7d' : DEFAULT_HISTORY_RANGE;
}

/** Bars needed to cover the range at this timeframe, capped at MAX_HISTORY_BARS. */
export function barsForHistoryRange(range: HistoryRangeId, timeframe: TimeframeId): number {
  const option = HISTORY_RANGES.find((r) => r.id === range) ?? HISTORY_RANGES[1];
  const ms = getTimeframe(timeframe)?.ms ?? 3_600_000;
  return Math.min(MAX_HISTORY_BARS, Math.ceil((option.days * 86_400_000) / ms));
}
