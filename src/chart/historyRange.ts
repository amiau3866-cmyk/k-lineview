import { getTimeframe, type TimeframeId } from '../data/timeframes';

/**
 * 7D / 30D / All. All asks for the maximum the feed serves (capped at
 * MAX_HISTORY_BARS); the loaded bars and date range are shown so the user
 * knows how much data actually landed.
 */
export type HistoryRangeId = '7d' | '30d' | 'all';

export interface HistoryRangeOption {
  id: HistoryRangeId;
  label: string;
  /** Null for All: no day limit, the feed decides. */
  days: number | null;
}

export const HISTORY_RANGES: readonly HistoryRangeOption[] = [
  { id: '7d', label: '7D', days: 7 },
  { id: '30d', label: '30D', days: 30 },
  { id: 'all', label: 'All', days: null },
];

export const DEFAULT_HISTORY_RANGE: HistoryRangeId = '30d';
/** Overall cap for any range; a source may return fewer (Hyperliquid: 5000/interval). */
export const MAX_HISTORY_BARS = 20_000;

export function isHistoryRangeId(id: unknown): id is HistoryRangeId {
  return id === '7d' || id === '30d' || id === 'all';
}

/** Saved ranges from older builds: max meant All; 60d/90d migrate to 30D. */
export function migrateHistoryRange(id: unknown): HistoryRangeId {
  if (id === '7d') return '7d';
  if (id === 'all' || id === 'max') return 'all';
  return DEFAULT_HISTORY_RANGE;
}

/** Bars needed to cover the range at this timeframe, capped at MAX_HISTORY_BARS. */
export function barsForHistoryRange(range: HistoryRangeId, timeframe: TimeframeId): number {
  const option = HISTORY_RANGES.find((r) => r.id === range) ?? HISTORY_RANGES[1];
  if (option.days === null) return MAX_HISTORY_BARS;
  const ms = getTimeframe(timeframe)?.ms ?? 3_600_000;
  return Math.min(MAX_HISTORY_BARS, Math.ceil((option.days * 86_400_000) / ms));
}
