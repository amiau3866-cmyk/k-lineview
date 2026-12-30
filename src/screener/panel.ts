/**
 * The screener panel, docked under the chart like the Strategy window.
 * Screener + Filters -> Scan -> Results. First open scans once; after that
 * only the Scan button scans. No refresh rate, no background work.
 */
import { displayName } from '../data/search';
import { getTimeframe, type TimeframeId } from '../data/timeframes';
import type { MarketType, SymbolMeta } from '../data/types';
import type { KeyValueStorage } from '../store/layout';
import { h, ICONS } from '../ui/dom';
import {
  PRESETS,
  SCAN_LIMIT,
  SCREENER_MARKETS,
  SCREENER_TITLES,
  defaultFilters,
  loadSavedScreens,
  runScan,
  saveSavedScreens,
  screenerSources,
  sortRows,
  type SavedScreen,
  type ScanResult,
  type ScreenerFilters,
  type ScreenerKind,
  type SortKey,
  type SortState,
} from './logic';
import './screener.css';

export interface ScreenerPanelOptions {
  storage: KeyValueStorage;
  /** The chart timeframe; the screener always follows it. */
  timeframe: () => TimeframeId;
  activeSource: () => string;
  onPick: (sourceId: string, meta: SymbolMeta) => void;
  toast: (message: string, kind?: 'info' | 'error') => void;
  onVisibilityChange?: (open: boolean) => void;
}

export interface ScreenerPanel {
  root: HTMLElement;
  open(kind: ScreenerKind): void;
  close(): void;
  isOpen(): boolean;
  /** Chart timeframe changed: results no longer match it. */
  markStale(): void;
}

interface KindState {
  filters: ScreenerFilters;
  sort: SortState;
  presetId: string;
  result: ScanResult | null;
  stale: boolean;
  scannedOnce: boolean;
}

const MARKET_LABELS: Record<MarketType, string> = {
  crypto: 'Crypto',
  stock: 'Stock',
  etf: 'ETF',
  forex: 'Forex',
  index: 'Index',
};

function compactVolume(v: number): string {
  if (!Number.isFinite(v) || v === 0) return '—';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return v.toFixed(abs < 10 ? 2 : 0);
}

export function createScreenerPanel(opts: ScreenerPanelOptions): ScreenerPanel {
  const states: Record<ScreenerKind, KindState> = {
    stock: { filters: defaultFilters(), sort: { key: 'symbol', dir: 1 }, presetId: 'all', result: null, stale: false, scannedOnce: false },
    crypto: { filters: defaultFilters(), sort: { key: 'symbol', dir: 1 }, presetId: 'all', result: null, stale: false, scannedOnce: false },
  };
  let kind: ScreenerKind = 'crypto';
  let saved = loadSavedScreens(opts.storage);
  let scanSeq = 0;
  let scanning = false;

  const title = h('span', { class: 'scr-title' });
  const switchBtns: Record<ScreenerKind, HTMLButtonElement> = {
    stock: h('button', { class: 'scr-switch-btn', type: 'button', onclick: () => panel.open('stock') }, 'Stock') as HTMLButtonElement,
    crypto: h('button', { class: 'scr-switch-btn', type: 'button', onclick: () => panel.open('crypto') }, 'Crypto') as HTMLButtonElement,
  };
  const switcher = h('div', { class: 'scr-switch', role: 'group', 'aria-label': 'Screener type' },
    switchBtns.stock,
    switchBtns.crypto,
    h('button', { class: 'scr-switch-btn', type: 'button', disabled: true, title: 'Pine Screener — coming later' }, 'Pine'),
  );
  const tfLabel = h('span', { class: 'scr-tf muted' });
  const status = h('span', { class: 'scr-status muted', 'aria-live': 'polite' });
  const scanBtn = h('button', { class: 'btn btn-primary scr-scan', type: 'button' }, 'Scan') as HTMLButtonElement;
  const closeBtn = h('button', { class: 'icon-btn scr-close', title: 'Close screener', 'aria-label': 'Close screener', html: ICONS.close });
  const presetRow = h('div', { class: 'scr-chips', role: 'group', 'aria-label': 'Preset screens' });
  const watchSelect = h('select', { class: 'scr-select', 'aria-label': 'Watchlist filter', title: 'Watchlist filter' },
    h('option', { value: 'watchlist' }, 'Watchlist'),
    h('option', { value: 'all' }, 'All symbols'),
  ) as HTMLSelectElement;
  const addFilterBtn = h('button', { class: 'scr-chip scr-add', type: 'button' }, '+ Add filter');
  const filterChips = h('div', { class: 'scr-chips scr-filter-chips' });
  const progress = h('div', { class: 'scr-progress', hidden: true }, h('div', { class: 'scr-progress-bar' }));
  const body = h('div', { class: 'scr-body' });
  const resize = h('div', { class: 'scr-resize', title: 'Drag to resize', role: 'separator', 'aria-orientation': 'horizontal' });

  const root = h(
    'section',
    { class: 'screener-panel', hidden: true, 'aria-label': 'Screener' },
    resize,
    h('header', { class: 'scr-head' }, title, switcher, tfLabel, h('span', { class: 'spacer' }), status, scanBtn, closeBtn),
    h('div', { class: 'scr-tools' }, presetRow),
    h('div', { class: 'scr-tools' }, watchSelect, filterChips, addFilterBtn),
    progress,
    body,
  );
  root.style.height = `${Math.min(340, Math.max(200, Math.floor(window.innerHeight * 0.45)))}px`;

  const state = () => states[kind];

  // ------------------------------------------------------------------ rendering

  function renderHead(): void {
    title.textContent = SCREENER_TITLES[kind];
    for (const k of ['stock', 'crypto'] as const) {
      switchBtns[k].classList.toggle('active', k === kind);
      switchBtns[k].setAttribute('aria-pressed', String(k === kind));
    }
    tfLabel.textContent = `Timeframe: ${getTimeframe(opts.timeframe())?.label ?? opts.timeframe()} (chart)`;
    watchSelect.value = state().filters.watchlistOnly ? 'watchlist' : 'all';
    scanBtn.disabled = scanning;
    scanBtn.textContent = scanning ? 'Scanning…' : 'Scan';
  }

  function renderPresets(): void {
    const chips: HTMLElement[] = PRESETS.map((preset) =>
      h('button', {
        class: `scr-chip${state().presetId === preset.id ? ' active' : ''}`,
        type: 'button',
        onclick: () => {
          const s = state();
          s.filters = { ...s.filters, ...preset.apply };
          s.sort = { ...preset.sort };
          s.presetId = preset.id;
          s.stale = s.result !== null;
          renderAll();
        },
      }, preset.label),
    );
    for (const screen of saved.filter((s) => s.kind === kind)) {
      chips.push(
        h('span', { class: `scr-chip scr-saved${state().presetId === `saved:${screen.name}` ? ' active' : ''}` },
          h('button', {
            class: 'scr-saved-name', type: 'button', title: `Saved screen: ${screen.name}`,
            onclick: () => {
              const s = state();
              s.filters = { ...screen.filters, exchanges: [...screen.filters.exchanges], marketTypes: [...screen.filters.marketTypes] };
              s.sort = { ...screen.sort };
              s.presetId = `saved:${screen.name}`;
              s.stale = s.result !== null;
              renderAll();
            },
          }, screen.name),
          h('button', {
            class: 'scr-chip-x', type: 'button', 'aria-label': `Delete saved screen ${screen.name}`, title: 'Delete saved screen',
            onclick: () => {
              saved = saved.filter((s) => !(s.kind === kind && s.name === screen.name));
              saveSavedScreens(opts.storage, saved);
              renderPresets();
            },
          }, '×'),
        ),
      );
    }
    chips.push(h('button', { class: 'scr-chip scr-save', type: 'button', title: 'Save current filters as a screen', onclick: saveCurrent }, 'Save screen'));
    presetRow.replaceChildren(...chips);
  }

  function saveCurrent(): void {
    const name = window.prompt('Save screen as')?.trim();
    if (!name) return;
    const s = state();
    const screen: SavedScreen = {
      name: name.slice(0, 40),
      kind,
      filters: { ...s.filters, exchanges: [...s.filters.exchanges], marketTypes: [...s.filters.marketTypes] },
      sort: { ...s.sort },
    };
    saved = [...saved.filter((x) => !(x.kind === kind && x.name === screen.name)), screen];
    saveSavedScreens(opts.storage, saved);
    s.presetId = `saved:${screen.name}`;
    renderPresets();
    opts.toast(`Saved screen "${screen.name}"`);
  }

  interface Chip { label: string; clear: () => void }
  function activeChips(): Chip[] {
    const f = state().filters;
    const chips: Chip[] = [];
    const sources = screenerSources(kind, opts.activeSource());
    for (const id of f.exchanges) {
      chips.push({ label: sources.find((s) => s.id === id)?.name ?? id, clear: () => { f.exchanges = f.exchanges.filter((x) => x !== id); } });
    }
    for (const m of f.marketTypes) {
      chips.push({ label: MARKET_LABELS[m], clear: () => { f.marketTypes = f.marketTypes.filter((x) => x !== m); } });
    }
    if (f.quote) chips.push({ label: `Quote ${f.quote.toUpperCase()}`, clear: () => { f.quote = ''; } });
    if (f.base) chips.push({ label: `Base ${f.base}`, clear: () => { f.base = ''; } });
    const numeric: Array<[keyof ScreenerFilters, string]> = [
      ['priceMin', 'Price ≥'], ['priceMax', 'Price ≤'],
      ['changeMin', 'Chg % ≥'], ['changeMax', 'Chg % ≤'],
      ['volumeMin', 'Volume ≥'], ['volRatioMin', 'Vol × avg ≥'],
    ];
    for (const [key, label] of numeric) {
      const v = f[key] as number | null;
      if (v !== null) chips.push({ label: `${label} ${v}`, clear: () => { (f[key] as number | null) = null; } });
    }
    return chips;
  }

  function renderChips(): void {
    filterChips.replaceChildren(
      ...activeChips().map((chip) =>
        h('span', { class: 'scr-chip active scr-filter-chip' }, chip.label,
          h('button', {
            class: 'scr-chip-x', type: 'button', 'aria-label': `Remove filter ${chip.label}`,
            onclick: () => {
              chip.clear();
              state().presetId = 'custom';
              state().stale = state().result !== null;
              renderAll();
            },
          }, '×'),
        ),
      ),
    );
  }

  function renderBody(): void {
    const s = state();
    const result = s.result;
    if (!result) {
      body.replaceChildren(h('p', { class: 'scr-empty muted' }, scanning ? 'Scanning…' : 'Press Scan to run the screener.'));
      status.textContent = '';
      return;
    }
    const tf = getTimeframe(result.timeframe)?.label ?? result.timeframe;
    const capped = result.candidates > result.scanned ? ` of ${result.candidates.toLocaleString('en-US')} candidates (top ${SCAN_LIMIT})` : '';
    status.textContent =
      `${result.rows.length} matched · scanned ${result.scanned}${capped} · ${tf} · ` +
      new Date(result.scannedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) +
      (s.stale ? ' · settings changed — Scan again' : '');

    const columns: Array<{ key: SortKey; label: string; numeric?: boolean }> = [
      { key: 'symbol', label: `Symbol ${result.rows.length}` },
      { key: 'exchange', label: 'Exchange' },
      { key: 'price', label: 'Price', numeric: true },
      { key: 'change', label: `Chg % ${tf}`, numeric: true },
      { key: 'volume', label: 'Volume', numeric: true },
      { key: 'volRatio', label: 'Vol × avg', numeric: true },
    ];
    const head = h('tr', {}, ...columns.map((col) => {
      const active = s.sort.key === col.key;
      return h('th', { class: col.numeric ? 'num' : '' },
        h('button', {
          class: `scr-th${active ? ' active' : ''}`, type: 'button',
          title: `Sort by ${col.label}`,
          onclick: () => {
            s.sort = active ? { key: col.key, dir: s.sort.dir === 1 ? -1 : 1 } : { key: col.key, dir: col.numeric ? -1 : 1 };
            if (s.result) s.result = { ...s.result, rows: sortRows(s.result.rows, s.sort) };
            renderBody();
          },
        }, col.label + (active ? (s.sort.dir === 1 ? ' ↑' : ' ↓') : '')),
      );
    }));
    const rows = result.rows.map((row) => {
      const name = row.meta.name && row.meta.name !== row.meta.base ? row.meta.name : '';
      return h('tr', {
        class: 'scr-row', tabindex: '0', title: `Open ${displayName(row.meta)} on ${row.source.name}`,
        onclick: () => opts.onPick(row.source.id, row.meta),
        onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') opts.onPick(row.source.id, row.meta); },
      },
        h('td', { class: 'scr-symbol' },
          h('span', { class: 'scr-symbol-pill' }, displayName(row.meta)),
          name ? h('span', { class: 'scr-symbol-name muted' }, name) : null,
        ),
        h('td', {}, row.meta.exchange ?? row.source.name),
        h('td', { class: 'num' }, row.price.toFixed(row.meta.pricePrecision)),
        h('td', { class: `num ${row.change >= 0 ? 'up' : 'down'}` }, `${row.change >= 0 ? '+' : ''}${row.change.toFixed(2)}%`),
        h('td', { class: 'num' }, compactVolume(row.volume)),
        h('td', { class: 'num' }, row.volRatio === null ? '—' : `${row.volRatio.toFixed(2)}×`),
      );
    });
    const table = h('div', { class: 'scr-table-wrap' },
      h('table', { class: 'scr-table' }, h('thead', {}, head), h('tbody', {}, ...rows)),
    );
    const notes: HTMLElement[] = [];
    if (result.rows.length === 0) notes.push(h('p', { class: 'scr-empty muted' }, 'No matches. Loosen the filters and Scan again.'));
    if (result.watchlistFallback) {
      notes.push(h('p', { class: 'scr-note muted' },
        `No ${kind === 'stock' ? 'stock' : 'crypto'} symbols in your Kandle watchlist — showing All symbols. Add symbols to the watchlist to scan only those.`));
    }
    if (kind === 'stock') {
      notes.push(h('p', { class: 'scr-note muted' }, 'Stock universe: Kandle popular list + your watchlist rows. Yahoo Bursa data is delayed.'));
    }
    if (result.errors.length > 0) {
      notes.push(h('details', { class: 'scr-errors' },
        h('summary', {}, `${result.errors.length} symbol${result.errors.length === 1 ? '' : 's'} could not be scanned`),
        ...result.errors.map((e) => h('div', { class: 'scr-error muted' }, `${e.label}: ${e.message}`)),
      ));
    }
    body.replaceChildren(table, ...notes);
  }

  function renderAll(): void {
    renderHead();
    renderPresets();
    renderChips();
    renderBody();
  }

  // ------------------------------------------------------------------ scanning

  async function scan(): Promise<void> {
    if (scanning) return;
    scanning = true;
    const seq = ++scanSeq;
    const scanKind = kind;
    progress.hidden = false;
    (progress.firstElementChild as HTMLElement).style.width = '0%';
    renderHead();
    if (!state().result) renderBody();
    try {
      const result = await runScan({
        kind: scanKind,
        filters: { ...state().filters, exchanges: [...state().filters.exchanges], marketTypes: [...state().filters.marketTypes] },
        sort: { ...state().sort },
        timeframe: opts.timeframe(),
        storage: opts.storage,
        activeSourceId: opts.activeSource(),
        onProgress: (done, total) => {
          if (seq === scanSeq) (progress.firstElementChild as HTMLElement).style.width = `${total ? (done / total) * 100 : 100}%`;
        },
        alive: () => seq === scanSeq && !root.hidden,
      });
      if (seq !== scanSeq) return;
      states[scanKind].result = result;
      if (result.watchlistFallback) states[scanKind].filters.watchlistOnly = false;
      states[scanKind].stale = false;
      states[scanKind].scannedOnce = true;
    } catch (error) {
      if (seq === scanSeq) opts.toast(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      if (seq === scanSeq) {
        scanning = false;
        progress.hidden = true;
        renderAll();
      }
    }
  }

  scanBtn.addEventListener('click', () => void scan());
  watchSelect.addEventListener('change', () => {
    state().filters.watchlistOnly = watchSelect.value === 'watchlist';
    state().stale = state().result !== null;
    renderAll();
  });
  closeBtn.addEventListener('click', () => panel.close());

  // ------------------------------------------------------------------ filter editor

  let filterMenu: HTMLElement | null = null;
  function closeFilterMenu(): void {
    filterMenu?.remove();
    filterMenu = null;
    document.removeEventListener('pointerdown', onFilterDown, true);
  }
  function onFilterDown(e: PointerEvent): void {
    if (filterMenu && !filterMenu.contains(e.target as Node) && !addFilterBtn.contains(e.target as Node)) closeFilterMenu();
  }

  function openFilterMenu(): void {
    if (filterMenu) {
      closeFilterMenu();
      return;
    }
    const f = state().filters;
    const sources = screenerSources(kind, opts.activeSource());
    const draft: ScreenerFilters = { ...f, exchanges: [...f.exchanges], marketTypes: [...f.marketTypes] };

    const checkbox = (label: string, checked: boolean, onchange: (on: boolean) => void) => {
      const input = h('input', { type: 'checkbox', checked }) as HTMLInputElement;
      input.addEventListener('change', () => onchange(input.checked));
      return h('label', { class: 'scr-check' }, input, label);
    };
    const text = (label: string, value: string, placeholder: string, onchange: (v: string) => void) => {
      const input = h('input', { class: 'scr-input', type: 'text', value, placeholder }) as HTMLInputElement;
      input.addEventListener('input', () => onchange(input.value));
      return h('label', { class: 'scr-field' }, h('span', {}, label), input);
    };
    const number = (label: string, value: number | null, onchange: (v: number | null) => void) => {
      const input = h('input', { class: 'scr-input', type: 'number', step: 'any', value: value === null ? '' : String(value), placeholder: 'Any' }) as HTMLInputElement;
      input.addEventListener('input', () => onchange(input.value.trim() === '' ? null : Number(input.value)));
      return h('label', { class: 'scr-field' }, h('span', {}, label), input);
    };

    const menu = h('div', { class: 'scr-filter-menu', role: 'dialog', 'aria-label': 'Add filter' },
      h('div', { class: 'scr-filter-title' }, 'Security info'),
      checkbox('Watchlist only (Kandle watchlist)', draft.watchlistOnly, (on) => { draft.watchlistOnly = on; }),
      h('div', { class: 'scr-filter-subtitle muted' }, 'Exchange'),
      ...sources.map((s) => checkbox(s.name, draft.exchanges.includes(s.id), (on) => {
        draft.exchanges = on ? [...draft.exchanges, s.id] : draft.exchanges.filter((x) => x !== s.id);
      })),
      h('div', { class: 'scr-filter-subtitle muted' }, 'Market type'),
      ...SCREENER_MARKETS[kind].map((m) => checkbox(MARKET_LABELS[m], draft.marketTypes.includes(m), (on) => {
        draft.marketTypes = on ? [...draft.marketTypes, m] : draft.marketTypes.filter((x) => x !== m);
      })),
      text('Quote currency', draft.quote, 'Any, e.g. USDT', (v) => { draft.quote = v; }),
      text('Base / symbol search', draft.base, 'Any, e.g. BTC', (v) => { draft.base = v; }),
      h('div', { class: 'scr-filter-title' }, 'Market data'),
      number('Price ≥', draft.priceMin, (v) => { draft.priceMin = v; }),
      number('Price ≤', draft.priceMax, (v) => { draft.priceMax = v; }),
      number('Chg % ≥', draft.changeMin, (v) => { draft.changeMin = v; }),
      number('Chg % ≤', draft.changeMax, (v) => { draft.changeMax = v; }),
      number('Volume ≥', draft.volumeMin, (v) => { draft.volumeMin = v; }),
      number('Vol × avg ≥', draft.volRatioMin, (v) => { draft.volRatioMin = v; }),
      h('div', { class: 'scr-filter-actions' },
        h('button', {
          class: 'btn', type: 'button',
          onclick: () => {
            state().filters = { ...defaultFilters(), watchlistOnly: draft.watchlistOnly };
            state().presetId = 'all';
            state().stale = state().result !== null;
            closeFilterMenu();
            renderAll();
          },
        }, 'Clear all'),
        h('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: () => {
            state().filters = draft;
            state().presetId = 'custom';
            state().stale = state().result !== null;
            closeFilterMenu();
            renderAll();
          },
        }, 'Apply filters'),
      ),
    );
    filterMenu = menu;
    document.body.append(menu);
    const r = addFilterBtn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.bottom = `${window.innerHeight - r.top + 6}px`;
    menu.style.maxHeight = `${Math.max(200, r.top - 16)}px`;
    document.addEventListener('pointerdown', onFilterDown, true);
  }
  addFilterBtn.addEventListener('click', openFilterMenu);

  // ------------------------------------------------------------------ resize

  resize.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = root.getBoundingClientRect().height;
    const move = (ev: PointerEvent) => {
      const max = Math.max(180, window.innerHeight - 180);
      root.style.height = `${Math.min(max, Math.max(140, startH + (startY - ev.clientY)))}px`;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  const panel: ScreenerPanel = {
    root,
    open(next: ScreenerKind) {
      if (scanning && next !== kind) {
        // Quick switch mid-scan: abandon the old scan, the new kind scans below.
        scanSeq += 1;
        scanning = false;
        progress.hidden = true;
      }
      closeFilterMenu();
      kind = next;
      root.hidden = false;
      renderAll();
      opts.onVisibilityChange?.(true);
      // First click direct scan: a screener that has not scanned yet scans
      // once. Reopening or switching back keeps results; re-scan is manual.
      if (!state().scannedOnce && !scanning) void scan();
    },
    close() {
      scanSeq += 1;
      scanning = false;
      progress.hidden = true;
      closeFilterMenu();
      root.hidden = true;
      opts.onVisibilityChange?.(false);
    },
    isOpen: () => !root.hidden,
    markStale() {
      for (const s of Object.values(states)) if (s.result) s.stale = true;
      if (!root.hidden) {
        renderHead();
        renderBody();
      }
    },
  };
  return panel;
}
