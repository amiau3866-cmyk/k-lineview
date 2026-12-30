import type { Candle } from './types';
import type { ClosedTrade, OpenTradeReport } from '../script/strategy';

/** CSV downloads: chart candles and backtest trades, generated in the browser. */

const iso = (t: number) => new Date(t).toISOString();

function cell(value: string | number): string {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const row = (values: Array<string | number>) => values.map(cell).join(',');

export function candlesToCsv(candles: readonly Candle[]): string {
  const lines = ['time,open,high,low,close,volume'];
  for (const c of candles) lines.push(row([iso(c.time), c.open, c.high, c.low, c.close, c.volume]));
  return lines.join('\n') + '\n';
}

export function tradesToCsv(closed: readonly ClosedTrade[], open: readonly OpenTradeReport[] = []): string {
  const lines = [
    'trade,direction,entry_signal,entry_time,entry_price,exit_signal,exit_time,exit_price,qty,profit,profit_percent,commission,bars,run_up,drawdown,status',
  ];
  closed.forEach((t, i) => {
    lines.push(
      row([
        i + 1, t.direction, t.entrySignal, iso(t.entryTime), t.entryPrice,
        t.exitSignal, iso(t.exitTime), t.exitPrice, t.qty, t.pnl, t.pnlPercent,
        t.commission, t.exitBar - t.entryBar, t.runUp, t.drawdown, 'closed',
      ]),
    );
  });
  open.forEach((t, i) => {
    lines.push(
      row([
        closed.length + i + 1, t.direction, t.entrySignal, iso(t.entryTime), t.entryPrice,
        '', '', '', t.qty, t.pnl, t.pnlPercent, t.commission, '', t.runUp, t.drawdown, 'open',
      ]),
    );
  });
  return lines.join('\n') + '\n';
}

/** `BTC-5m-2026-12-30.csv`-style file name; symbol punctuation becomes dashes. */
export function csvFileName(symbol: string, timeframe: string, now = new Date()): string {
  const safe = symbol.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${safe}-${timeframe}-${now.toISOString().slice(0, 10)}.csv`;
}

export function downloadCsv(fileName: string, csv: string): void {
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
