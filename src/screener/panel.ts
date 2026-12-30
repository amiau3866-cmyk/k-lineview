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
  SCAN_LIMIT,
  SCREENER_MARKETS,
  SCREENER_TITLES,
  defaultFilters,
  loadSavedScreens,
  loadSavedStrategies,
  presetsFor,
  runScan,
  saveSavedScreens,
  screenerSources,
  sortRows,
  type SavedScreen,
  type SavedStrategy,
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
  onCloseRequest?: () => void;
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
  /** TradingView-style screen title; a preset label or a saved screen name. */
  screenName: string;
  /** Setup changed since the named preset/saved screen was applied. */
  dirty: boolean;
  result: ScanResult | null;
  stale: boolean;
  scannedOnce: boolean;
  /** Pine only: selected saved strategy record id. */
  strategyId: string;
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
  const blank = (): KindState => ({ filters: defaultFilters(), sort: { key: 'symbol', dir: 1 }, presetId: 'all', screenName: 'All', dirty: false, result: null, stale: false, scannedOnce: false, strategyId: '' });
  const states: Record<ScreenerKind, KindState> = {
    stock: blank(),
    crypto: blank(),
    pine: {
      ...blank(),
      filters: { ...defaultFilters(), signal: 'all' },
      sort: { key: 'signalTime', dir: -1 },
      presetId: 'signal-all',
      screenName: 'Signal All',
    },
  };
  let strategies: SavedStrategy[] = loadSavedStrategies(opts.storage);
  let kind: ScreenerKind = 'crypto';
  let saved = loadSavedScreens(opts.storage);
  let scanSeq = 0;
  let scanning = false;

  const title = h('span', { class: 'scr-title' });
  const switchBtns: Record<ScreenerKind, HTMLButtonElement> = {
    stock: h('button', { class: 'scr-switch-btn', type: 'button', onclick: () => panel.open('stock') }, 'Stock') as HTMLButtonElement,
    crypto: h('button', { class: 'scr-switch-btn', type: 'button', onclick: () => panel.open('crypto') }, 'Crypto') as HTMLButtonElement,
    pine: h('button', { class: 'scr-switch-btn', type: 'button', onclick: () => panel.open('pine') }, 'Pine') as HTMLButtonElement,
  };
  const switcher = h('div', { class: 'scr-switch', role: 'group', 'aria-label': 'Screener type' },
    switchBtns.stock,
    switchBtns.crypto,
    switchBtns.pine,
  );
  const strategySelect = h('select', { class: 'scr-select scr-strategy-select', 'aria-label': 'Saved strategy', title: 'Saved strategy (this browser only)' }) as HTMLSelectElement;
  const tfLabel = h('span', { class: 'scr-tf muted' });
  const status = h('span', { class: 'scr-status muted', 'aria-live': 'polite' });
  const scanBtn = h('button', { class: 'btn btn-primary scr-scan', type: 'button' }, 'Scan') as HTMLButtonElement;
  const closeBtn = h('button', { class: 'icon-btn scr-close', title: 'Close screener', 'aria-label': 'Close screener', html: ICONS.close });
  const presetPills = h('div', { class: 'scr-preset-pills' });
  const moreBtn = h('button', {
    class: 'scr-preset-pill scr-more-btn', type: 'button', hidden: true,
    'aria-haspopup': 'menu', 'aria-expanded': 'false', title: 'More screens',
  }, 'More ⌄') as HTMLButtonElement;
  const presetRow = h('div', { class: 'scr-presets', role: 'group', 'aria-label': 'Preset screens' });
  const screenNameBtn = h('button', {
    class: 'scr-screen-name', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    title: 'Saved screens',
  }) as HTMLButtonElement;
  const saveBtn = h('button', { class: 'scr-save-btn', type: 'button' }, 'Save') as HTMLButtonElement;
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
    h('div', { class: 'scr-name-row' }, screenNameBtn),
    presetRow,
    h('div', { class: 'scr-tools' }, strategySelect, watchSelect, filterChips, addFilterBtn),
    progress,
    body,
  );
  root.style.height = `${Math.min(340, Math.max(200, Math.floor(window.innerHeight * 0.45)))}px`;

  const state = () => states[kind];
  /** Changing setup mid-scan abandons that scan so Scan can run the new setup. */
  function abandonScan(): void {
    if (!scanning) return;
    scanSeq += 1;
    scanning = false;
    progress.hidden = true;
  }

  // ------------------------------------------------------------------ rendering

  function renderHead(): void {
    title.textContent = SCREENER_TITLES[kind];
    for (const k of ['stock', 'crypto', 'pine'] as const) {
      switchBtns[k].classList.toggle('active', k === kind);
      switchBtns[k].setAttribute('aria-pressed', String(k === kind));
    }
    tfLabel.textContent = state().filters.dailyLive ? 'Timeframe: 1D (daily)' : `Timeframe: ${getTimeframe(opts.timeframe())?.label ?? opts.timeframe()} (chart)`;
    watchSelect.value = state().filters.watchlistOnly ? 'watchlist' : 'all';
    strategySelect.hidden = kind !== 'pine';
    if (kind === 'pine') {
      if (!strategies.some((x) => x.record.id === state().strategyId)) state().strategyId = strategies[0]?.record.id ?? '';
      strategySelect.replaceChildren(
        ...(strategies.length
          ? strategies.map((x) => h('option', { value: x.record.id, selected: x.record.id === state().strategyId }, x.title))
          : [h('option', { value: '' }, 'No saved strategy')]),
      );
      strategySelect.value = state().strategyId;
      strategySelect.disabled = strategies.length === 0 || scanning;
    }
    scanBtn.disabled = scanning || (kind === 'pine' && strategies.length === 0);
    scanBtn.textContent = scanning ? 'Scanning…' : 'Scan';
    screenNameBtn.replaceChildren(
      h('span', { class: 'scr-screen-name-text' }, state().screenName),
      state().dirty ? h('span', { class: 'scr-unsaved-dot', title: 'Unsaved changes', 'aria-label': 'Unsaved changes' }) : h('span', { hidden: true }),
      h('span', { class: 'scr-screen-chevron', 'aria-hidden': 'true' }, '⌄'),
    );
    screenNameBtn.title = state().dirty ? `${state().screenName} — unsaved changes` : 'Saved screens';
    // Save is always the last, always-visible item on the preset row (see
    // renderPresets); it enables once the setup is custom/unsaved. Its label
    // says which flow runs: update the named saved screen, or name a new one.
    saveBtn.disabled = !state().dirty;
    const namedSaved = saved.some((x) => x.kind === kind && x.name === state().screenName);
    saveBtn.textContent = namedSaved ? 'Save' : 'Save as…';
    saveBtn.title = !state().dirty
      ? 'No unsaved changes'
      : namedSaved
        ? `Save changes to "${state().screenName}"`
        : 'Save this custom screen under a name';
  }

  function applyPreset(preset: ReturnType<typeof presetsFor>[number]): void {
    abandonScan();
    const s = state();
    s.filters = { ...defaultFilters(), ...preset.apply };
    s.sort = { ...preset.sort };
    s.presetId = preset.id;
    s.screenName = preset.label;
    s.dirty = false;
    s.stale = s.result !== null;
    renderAll();
    // Preset/saved pill click applies and scans immediately.
    void scan();
  }

  function applySavedScreen(screen: SavedScreen): void {
    abandonScan();
    const s = state();
    s.filters = { ...screen.filters, exchanges: [...screen.filters.exchanges], marketTypes: [...screen.filters.marketTypes] };
    s.sort = { ...screen.sort };
    if (screen.strategyId) s.strategyId = screen.strategyId;
    s.presetId = `saved:${screen.name}`;
    s.screenName = screen.name;
    s.dirty = false;
    s.stale = s.result !== null;
    renderAll();
    // Preset/saved pill click applies and scans immediately.
    void scan();
  }

  interface PillItem { id: string; label: string; savedScreen?: SavedScreen; preset?: ReturnType<typeof presetsFor>[number] }
  let pillItems: PillItem[] = [];
  let hiddenPills: PillItem[] = [];

  function renderPresets(): void {
    pillItems = [
      ...presetsFor(kind).map((preset) => ({ id: preset.id, label: preset.label, preset })),
      // Saved screens get their own pill, after the presets, before Save.
      ...saved.filter((x) => x.kind === kind).map((screen) => ({ id: `saved:${screen.name}`, label: screen.name, savedScreen: screen })),
    ];
    presetPills.replaceChildren(...pillItems.map((item) =>
      h('button', {
        class: `scr-preset-pill${item.savedScreen ? ' scr-saved-pill' : ''}${state().presetId === item.id ? ' active' : ''}`,
        type: 'button',
        'aria-pressed': String(state().presetId === item.id),
        title: item.savedScreen ? `Saved screen "${item.label}"` : item.label,
        dataset: { pillId: item.id },
        onclick: () => (item.savedScreen ? applySavedScreen(item.savedScreen) : applyPreset(item.preset!)),
      }, item.label),
    ));
    // Row order is always: pills (overflow into More) · More · Save last.
    presetRow.replaceChildren(presetPills, moreBtn, saveBtn);
    requestAnimationFrame(layoutPresetRow);
  }

  /** Overflow pills into the More dropdown; Save stays visible last and the
   * active pill is never overflowed. Narrow (mobile) rows scroll instead. */
  function layoutPresetRow(): void {
    if (root.hidden || !presetRow.isConnected) return;
    const pills = [...presetPills.children] as HTMLElement[];
    for (const pill of pills) pill.hidden = false;
    hiddenPills = [];
    if (window.innerWidth <= 640) {
      moreBtn.hidden = true;
      presetPills.querySelector('.scr-preset-pill.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return;
    }
    const gap = 6;
    const widths = pills.map((pill) => pill.offsetWidth);
    const total = widths.reduce((a, w) => a + w, 0) + gap * Math.max(0, pills.length - 1);
    const available = presetPills.clientWidth;
    if (total <= available) { moreBtn.hidden = true; return; }
    // Reserve room for the More button itself.
    const budget = available - (moreBtn.offsetWidth || 72) - gap;
    let used = 0;
    const visible = new Set<number>();
    for (let i = 0; i < pills.length; i++) {
      const next = used + (visible.size ? gap : 0) + widths[i];
      if (next > budget) break;
      used = next;
      visible.add(i);
    }
    // The active pill must stay visible: swap it in for the last visible pill.
    const activeIndex = pills.findIndex((pill) => pill.classList.contains('active'));
    if (activeIndex >= 0 && !visible.has(activeIndex)) {
      const lastVisible = [...visible].pop();
      if (lastVisible !== undefined) visible.delete(lastVisible);
      visible.add(activeIndex);
    }
    pills.forEach((pill, i) => { pill.hidden = !visible.has(i); });
    hiddenPills = pillItems.filter((_, i) => !visible.has(i));
    moreBtn.hidden = hiddenPills.length === 0;
  }
  new ResizeObserver(() => layoutPresetRow()).observe(presetRow);

  // More dropdown: the overflowed preset/saved pills.
  let moreMenu: HTMLElement | null = null;
  function closeMoreMenu(): void {
    moreMenu?.remove();
    moreMenu = null;
    moreBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onMoreDown, true);
    document.removeEventListener('keydown', onMoreKey, true);
  }
  function onMoreDown(e: PointerEvent): void {
    if (moreMenu && !moreMenu.contains(e.target as Node) && !moreBtn.contains(e.target as Node)) closeMoreMenu();
  }
  function onMoreKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') closeMoreMenu();
  }
  moreBtn.addEventListener('click', () => {
    if (moreMenu) { closeMoreMenu(); return; }
    const menu = h('div', { class: 'scr-screen-menu scr-more-menu', role: 'menu', 'aria-label': 'More screens' },
      ...hiddenPills.map((item) =>
        h('button', {
          class: `scr-screen-menu-item${state().presetId === item.id ? ' active' : ''}`,
          type: 'button', role: 'menuitem',
          onclick: () => { closeMoreMenu(); if (item.savedScreen) applySavedScreen(item.savedScreen); else applyPreset(item.preset!); },
        }, item.label),
      ),
    );
    moreMenu = menu;
    document.body.append(menu);
    const r = moreBtn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
    moreBtn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onMoreDown, true);
    document.addEventListener('keydown', onMoreKey, true);
  });

  function persistScreen(name: string): void {
    const s = state();
    const screen: SavedScreen = {
      name: name.slice(0, 40),
      kind,
      filters: { ...s.filters, exchanges: [...s.filters.exchanges], marketTypes: [...s.filters.marketTypes] },
      sort: { ...s.sort },
      ...(kind === 'pine' && s.strategyId ? { strategyId: s.strategyId } : {}),
    };
    saved = [...saved.filter((x) => !(x.kind === kind && x.name === screen.name)), screen];
    saveSavedScreens(opts.storage, saved);
    s.presetId = `saved:${screen.name}`;
    s.screenName = screen.name;
    s.dirty = false;
    renderAll();
    opts.toast(`Saved screen "${screen.name}"`);
  }

  function saveCurrent(): void {
    const s = state();
    // Save updates the named saved screen in place; a preset/custom setup
    // needs a name first (Save as).
    if (saved.some((x) => x.kind === kind && x.name === s.screenName)) {
      persistScreen(s.screenName);
      return;
    }
    saveAs();
  }

  function saveAs(): void {
    const name = window.prompt('Save screen as', state().dirty ? '' : state().screenName)?.trim();
    if (name) persistScreen(name);
  }
  saveBtn.addEventListener('click', saveCurrent);

  // Screen-name menu: Save / Save as / My screens / Default screens,
  // TradingView title-dropdown style.
  let screenMenu: HTMLElement | null = null;
  function closeScreenMenu(): void {
    screenMenu?.remove();
    screenMenu = null;
    screenNameBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onScreenMenuDown, true);
    document.removeEventListener('keydown', onScreenMenuKey, true);
  }
  function onScreenMenuDown(e: PointerEvent): void {
    if (screenMenu && !screenMenu.contains(e.target as Node) && !screenNameBtn.contains(e.target as Node)) closeScreenMenu();
  }
  function onScreenMenuKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') closeScreenMenu();
  }
  function openScreenMenu(): void {
    if (screenMenu) { closeScreenMenu(); return; }
    closeFilterMenu();
    const item = (label: string, onclick: () => void, extra = '') =>
      h('button', { class: `scr-screen-menu-item ${extra}`, type: 'button', role: 'menuitem', onclick: () => { closeScreenMenu(); onclick(); } }, label);
    const mine = saved.filter((x) => x.kind === kind);
    const menu = h('div', { class: 'scr-screen-menu', role: 'menu', 'aria-label': 'Saved screens' },
      item('Save screen', saveCurrent),
      item('Save screen as…', saveAs),
      h('div', { class: 'scr-screen-menu-head' }, 'My screens'),
      ...(mine.length
        ? mine.map((screen) => h('div', { class: 'scr-screen-menu-row' },
            h('button', {
              class: `scr-screen-menu-item${state().presetId === `saved:${screen.name}` ? ' active' : ''}`,
              type: 'button', role: 'menuitem', onclick: () => { closeScreenMenu(); applySavedScreen(screen); },
            }, screen.name),
            h('button', {
              class: 'scr-chip-x', type: 'button', 'aria-label': `Delete saved screen ${screen.name}`, title: 'Delete saved screen',
              onclick: () => {
                saved = saved.filter((x) => !(x.kind === kind && x.name === screen.name));
                saveSavedScreens(opts.storage, saved);
                if (state().presetId === `saved:${screen.name}`) state().dirty = true;
                closeScreenMenu();
                renderAll();
              },
            }, '×'),
          ))
        : [h('p', { class: 'scr-screen-menu-empty muted' }, 'No saved screens yet.')]),
      h('div', { class: 'scr-screen-menu-head' }, 'Default screens'),
      ...presetsFor(kind).map((preset) => item(preset.label, () => applyPreset(preset), state().presetId === preset.id ? 'active' : '')),
    );
    screenMenu = menu;
    document.body.append(menu);
    const r = screenNameBtn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
    screenNameBtn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onScreenMenuDown, true);
    document.addEventListener('keydown', onScreenMenuKey, true);
  }
  screenNameBtn.addEventListener('click', openScreenMenu);

  type FilterField = 'watchlist' | 'exchange' | 'marketType' | 'quote' | 'base' | 'price' | 'change' | 'volume' | 'volRatio' | 'avgVolume30' | 'rsi' | 'ema' | 'signal' | 'position';
  interface Chip { label: string; field: FilterField; clear: () => void }
  function activeChips(): Chip[] {
    const f = state().filters;
    const chips: Chip[] = [];
    const sources = screenerSources(kind, opts.activeSource());
    for (const id of f.exchanges) {
      chips.push({ label: sources.find((s) => s.id === id)?.name ?? id, field: 'exchange', clear: () => { f.exchanges = f.exchanges.filter((x) => x !== id); } });
    }
    for (const m of f.marketTypes) {
      chips.push({ label: MARKET_LABELS[m], field: 'marketType', clear: () => { f.marketTypes = f.marketTypes.filter((x) => x !== m); } });
    }
    if (f.quote) chips.push({ label: `Quote ${f.quote.toUpperCase()}`, field: 'quote', clear: () => { f.quote = ''; } });
    if (f.base) chips.push({ label: `Base ${f.base}`, field: 'base', clear: () => { f.base = ''; } });
    if (f.signal) chips.push({ label: f.signal === 'all' ? 'Signal All' : `Signal ${f.signal === 'long' ? 'Long' : 'Short'}`, field: 'signal', clear: () => { f.signal = ''; } });
    if (f.position) chips.push({ label: f.position === 'any' ? 'Position' : `Position ${f.position[0].toUpperCase()}${f.position.slice(1)}`, field: 'position', clear: () => { f.position = ''; } });
    const gt = f.strictMins ? '>' : '≥';
    if (f.priceMin !== null) chips.push({ label: `Price ≥ ${f.priceMin}${kind === 'stock' ? ' MYR' : ''}`, field: 'price', clear: () => { f.priceMin = null; } });
    if (f.priceMax !== null) chips.push({ label: `Price ≤ ${f.priceMax}`, field: 'price', clear: () => { f.priceMax = null; } });
    if (f.changeMin !== null) chips.push({ label: `Chg ${gt} ${f.changeMin}%`, field: 'change', clear: () => { f.changeMin = null; } });
    if (f.changeMax !== null) chips.push({ label: `Chg ≤ ${f.changeMax}%`, field: 'change', clear: () => { f.changeMax = null; } });
    if (f.volumeMin !== null) chips.push({ label: `Vol ${gt} ${compactVolume(f.volumeMin)}`, field: 'volume', clear: () => { f.volumeMin = null; } });
    if (f.volRatioMin !== null) chips.push({ label: `Vol × avg ≥ ${f.volRatioMin}`, field: 'volRatio', clear: () => { f.volRatioMin = null; } });
    if (f.avgVolume30Min !== null) chips.push({ label: `Avg vol, 30D ${gt} ${compactVolume(f.avgVolume30Min)}`, field: 'avgVolume30', clear: () => { f.avgVolume30Min = null; } });
    if (f.rsiMin !== null || f.rsiMax !== null) chips.push({
      label: `RSI, 14 ${f.rsiMin ?? '−∞'} to ${f.rsiMax ?? '∞'}`, field: 'rsi',
      clear: () => { f.rsiMin = null; f.rsiMax = null; },
    });
    if (f.ema20BelowEma8) chips.push({ label: 'EMA, 20 < EMA, 8', field: 'ema', clear: () => { f.ema20BelowEma8 = false; } });
    return chips;
  }

  function renderChips(): void {
    filterChips.replaceChildren(
      ...activeChips().map((chip) =>
        h('span', { class: 'scr-chip active scr-filter-chip' },
          h('button', {
            class: 'scr-chip-label', type: 'button', title: `Edit filter ${chip.label}`,
            onclick: () => openFilterMenu(chip.field),
          }, chip.label),
          h('button', {
            class: 'scr-chip-x', type: 'button', 'aria-label': `Remove filter ${chip.label}`,
            onclick: () => {
              chip.clear();
              state().presetId = 'custom';
    state().dirty = true;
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
      const empty = kind === 'pine' && strategies.length === 0
        ? 'No saved strategy in this browser. Add a strategy to the chart in the Editor first, then reopen Pine Screener. Your code stays on this device.'
        : scanning ? 'Scanning…' : 'Press Scan to run the screener.';
      body.replaceChildren(h('p', { class: 'scr-empty muted' }, empty));
      status.textContent = '';
      return;
    }
    const tf = getTimeframe(result.timeframe)?.label ?? result.timeframe;
    const capped = result.candidates > result.scanned ? ` of ${result.candidates.toLocaleString('en-US')} candidates (top ${SCAN_LIMIT})` : '';
    status.textContent =
      `${result.rows.length} matched · scanned ${result.scanned}${capped} · ${tf} · ` +
      new Date(result.scannedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) +
      (s.stale ? ' · settings changed — Scan again' : '');

    const columns: Array<{ key: SortKey; label: string; numeric?: boolean }> = kind === 'pine'
      ? [
          { key: 'symbol', label: `Symbol ${result.rows.length}` },
          { key: 'exchange', label: 'Exchange' },
          { key: 'signal', label: 'Signal' },
          { key: 'position', label: 'Position' },
          { key: 'price', label: 'Price', numeric: true },
          { key: 'change', label: `Chg % ${tf}`, numeric: true },
          { key: 'volume', label: 'Volume', numeric: true },
          { key: 'volRatio', label: 'Vol × avg', numeric: true },
          { key: 'signalTime', label: 'Signal time' },
        ]
      : [
          { key: 'symbol', label: `Symbol ${result.rows.length}` },
          { key: 'exchange', label: 'Exchange' },
          { key: 'price', label: 'Price', numeric: true },
          { key: 'change', label: `Chg % ${tf}`, numeric: true },
          { key: 'volume', label: 'Vol', numeric: true },
          { key: 'volRatio', label: 'Vol × avg', numeric: true },
          ...(kind === 'stock' ? [
            { key: 'avgVolume30' as const, label: 'Avg vol, 30D', numeric: true },
            { key: 'rsi' as const, label: 'RSI, 14', numeric: true },
            { key: 'ema8' as const, label: 'EMA, 8', numeric: true },
            { key: 'ema20' as const, label: 'EMA, 20', numeric: true },
          ] : []),
        ];
    const head = h('tr', {}, ...columns.map((col) => {
      const active = s.sort.key === col.key;
      return h('th', { class: col.numeric ? 'num' : '' },
        h('button', {
          class: `scr-th${active ? ' active' : ''}`, type: 'button',
          title: `Sort by ${col.label}`,
          onclick: () => {
            s.sort = active ? { key: col.key, dir: s.sort.dir === 1 ? -1 : 1 } : { key: col.key, dir: col.numeric ? -1 : 1 };
            s.dirty = true;
            if (s.result) s.result = { ...s.result, rows: sortRows(s.result.rows, s.sort) };
            renderHead();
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
        ...(kind === 'pine' ? [
          h('td', {}, row.signal ? h('span', { class: `scr-badge ${row.signal}` }, row.signal === 'long' ? 'Long' : 'Short') : h('span', { class: 'muted' }, '—')),
          h('td', {}, row.position && row.position !== 'flat'
            ? h('span', { class: `scr-badge ${row.position}` }, row.position === 'long' ? 'Long' : 'Short')
            : h('span', { class: 'muted' }, 'Flat')),
        ] : []),
        h('td', { class: 'num' }, row.price.toFixed(row.meta.pricePrecision)),
        h('td', { class: `num ${row.change >= 0 ? 'up' : 'down'}` }, `${row.change >= 0 ? '+' : ''}${row.change.toFixed(2)}%`),
        h('td', { class: 'num' }, compactVolume(row.volume)),
        h('td', { class: 'num' }, row.volRatio === null ? '—' : `${row.volRatio.toFixed(2)}×`),
        ...(kind === 'stock' ? [
          h('td', { class: 'num' }, row.avgVolume30 == null ? '—' : compactVolume(row.avgVolume30)),
          h('td', { class: 'num' }, row.rsi14 == null ? '—' : row.rsi14.toFixed(1)),
          h('td', { class: 'num' }, row.ema8 == null ? '—' : row.ema8.toFixed(3)),
          h('td', { class: 'num' }, row.ema20 == null ? '—' : row.ema20.toFixed(3)),
        ] : []),
        ...(kind === 'pine' ? [h('td', { class: 'scr-signal-time' }, row.signalTime
          ? new Date(row.signalTime).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
          : '—')] : []),
      );
    });
    const table = h('div', { class: 'scr-table-wrap' },
      h('table', { class: 'scr-table' }, h('thead', {}, head), h('tbody', {}, ...rows)),
    );
    const notes: HTMLElement[] = [];
    if (result.rows.length === 0) notes.push(h('p', { class: 'scr-empty muted' }, 'No matches. Loosen the filters and Scan again.'));
    if (result.watchlistFallback) {
      notes.push(h('p', { class: 'scr-note muted' },
        `No ${kind === 'pine' ? '' : `${kind} `}symbols in your Kandle watchlist — showing All symbols. Add symbols to the watchlist to scan only those.`));
    }
    if (result.universeNote) notes.push(h('p', { class: 'scr-note muted' }, result.universeNote));
    if (kind === 'stock') {
      notes.push(h('p', { class: 'scr-note muted' },
        state().filters.dailyLive
          ? 'Daily (1D) semantics: today\'s delayed Yahoo daily bar vs previous close; Avg vol 30D includes today; RSI(14) Wilder; EMA seeded SMA. Yahoo Bursa delayed, not live.'
          : 'Stock universe: Bursa roster when All symbols, else your watchlist. Yahoo Bursa data is delayed.'));
    }
    if (kind === 'pine') {
      const title = strategies.find((x) => x.record.id === state().strategyId)?.title ?? 'Strategy';
      notes.push(h('p', { class: 'scr-note muted' }, `${title} · Signal = fresh entry on the last closed bar · Position after that bar · up to 1,000 closed bars per symbol. Code stays in this browser.`));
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
    if (kind === 'pine' && !strategies.some((x) => x.record.id === state().strategyId)) {
      renderAll();
      return;
    }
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
        strategy: scanKind === 'pine' ? strategies.find((x) => x.record.id === states[scanKind].strategyId)?.record ?? null : null,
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
    state().dirty = true;
    state().stale = state().result !== null;
    renderAll();
  });
  strategySelect.addEventListener('change', () => {
    state().strategyId = strategySelect.value;
    state().dirty = true;
    state().stale = state().result !== null;
    renderAll();
  });
  closeBtn.addEventListener('click', () => (opts.onCloseRequest ? opts.onCloseRequest() : panel.close()));

  // ------------------------------------------------------------------ filter editor
  // TradingView style, 2 levels: Filters -> category -> field editor,
  // all in one popover with search pinned at the top.

  const FILTER_ICONS = {
    security: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r="0.6" fill="currentColor"/></svg>',
    strategy: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19 9 12l4 3 7-9"/><path d="M15 6h5v5"/></svg>',
    market: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M7 4v3M7 15v5M5 7h4v8H5zM17 3v4M17 16v5M15 7h4v9h-4z"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>',
    back: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>',
    search: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>',
  };

  type FilterCategory = 'security' | 'market' | 'technicals' | 'strategy';
  interface FilterFieldDef { id: FilterField; label: string; category: FilterCategory }
  const FILTER_FIELDS: readonly FilterFieldDef[] = [
    { id: 'watchlist', label: 'Watchlist', category: 'security' },
    { id: 'exchange', label: 'Exchange', category: 'security' },
    { id: 'marketType', label: 'Market type', category: 'security' },
    { id: 'quote', label: 'Quote currency', category: 'security' },
    { id: 'base', label: 'Base currency', category: 'security' },
    { id: 'price', label: 'Price', category: 'market' },
    { id: 'change', label: 'Change %', category: 'market' },
    { id: 'volume', label: 'Volume', category: 'market' },
    { id: 'volRatio', label: 'Volume vs average', category: 'market' },
    { id: 'avgVolume30', label: 'Average volume, 30D', category: 'technicals' },
    { id: 'rsi', label: 'RSI, 14', category: 'technicals' },
    { id: 'ema', label: 'EMA, 20 < EMA, 8', category: 'technicals' },
    { id: 'signal', label: 'Signal', category: 'strategy' },
    { id: 'position', label: 'Position', category: 'strategy' },
  ];
  const visibleFields = (): readonly FilterFieldDef[] =>
    FILTER_FIELDS.filter((x) => (kind === 'pine' || x.category !== 'strategy') && (kind === 'stock' || x.category !== 'technicals'));
  const FILTER_CATEGORIES = [
    { id: 'security' as const, label: 'Security info', icon: FILTER_ICONS.security },
    { id: 'market' as const, label: 'Market data', icon: FILTER_ICONS.market },
    { id: 'technicals' as const, label: 'Technicals', icon: FILTER_ICONS.strategy },
    { id: 'strategy' as const, label: 'Strategy', icon: FILTER_ICONS.strategy },
  ];
  const visibleCategories = () => FILTER_CATEGORIES.filter((c) => (kind === 'pine' || c.id !== 'strategy') && (kind === 'stock' || c.id !== 'technicals'));

  let filterMenu: HTMLElement | null = null;
  let filterNav: { category: FilterCategory | null; field: FilterField | null; query: string } = { category: null, field: null, query: '' };
  let renderFilterMenu: (() => void) | null = null;

  function closeFilterMenu(): void {
    filterMenu?.remove();
    filterMenu = null;
    renderFilterMenu = null;
    addFilterBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onFilterDown, true);
    document.removeEventListener('keydown', onFilterKey, true);
  }
  function onFilterDown(e: PointerEvent): void {
    if (filterMenu && !filterMenu.contains(e.target as Node) && !addFilterBtn.contains(e.target as Node) && !filterChips.contains(e.target as Node)) closeFilterMenu();
  }
  function onFilterKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') closeFilterMenu();
  }

  function fieldActive(id: FilterField): boolean {
    const f = state().filters;
    switch (id) {
      case 'watchlist': return f.watchlistOnly;
      case 'exchange': return f.exchanges.length > 0;
      case 'marketType': return f.marketTypes.length > 0;
      case 'quote': return f.quote.trim() !== '';
      case 'base': return f.base.trim() !== '';
      case 'price': return f.priceMin !== null || f.priceMax !== null;
      case 'change': return f.changeMin !== null || f.changeMax !== null;
      case 'volume': return f.volumeMin !== null;
      case 'volRatio': return f.volRatioMin !== null;
      case 'avgVolume30': return f.avgVolume30Min !== null;
      case 'rsi': return f.rsiMin !== null || f.rsiMax !== null;
      case 'ema': return f.ema20BelowEma8;
      case 'signal': return f.signal !== '';
      case 'position': return f.position !== '';
    }
  }

  function clearField(id: FilterField): void {
    const f = state().filters;
    if (id === 'watchlist') f.watchlistOnly = false;
    if (id === 'exchange') f.exchanges = [];
    if (id === 'marketType') f.marketTypes = [];
    if (id === 'quote') f.quote = '';
    if (id === 'base') f.base = '';
    if (id === 'price') { f.priceMin = null; f.priceMax = null; }
    if (id === 'change') { f.changeMin = null; f.changeMax = null; }
    if (id === 'volume') f.volumeMin = null;
    if (id === 'volRatio') f.volRatioMin = null;
    if (id === 'avgVolume30') f.avgVolume30Min = null;
    if (id === 'rsi') { f.rsiMin = null; f.rsiMax = null; }
    if (id === 'ema') f.ema20BelowEma8 = false;
    if (id === 'signal') f.signal = '';
    if (id === 'position') f.position = '';
  }

  /** Live-apply a filter edit: chips/head update, results go stale, popover stays. */
  function applyFilterEdit(): void {
    abandonScan();
    state().presetId = 'custom';
    state().dirty = true;
    state().stale = state().result !== null;
    renderHead();
    renderPresets();
    renderChips();
    renderBody();
  }

  function openFilterMenu(field?: FilterField): void {
    if (filterMenu) {
      if (field) {
        filterNav = { category: FILTER_FIELDS.find((x) => x.id === field)?.category ?? null, field, query: '' };
        renderFilterMenu?.();
      } else {
        closeFilterMenu();
      }
      return;
    }
    filterNav = field
      ? { category: FILTER_FIELDS.find((x) => x.id === field)?.category ?? null, field, query: '' }
      : { category: null, field: null, query: '' };

    const head = h('div', { class: 'scr-filter-head' });
    const searchInput = h('input', { class: 'scr-filter-search-input', type: 'search', placeholder: 'Search', 'aria-label': 'Search filters' }) as HTMLInputElement;
    const searchWrap = h('div', { class: 'scr-filter-search' }, h('span', { class: 'scr-filter-search-icon', html: FILTER_ICONS.search }), searchInput);
    const menuBody = h('div', { class: 'scr-filter-body' });
    const footer = h('div', { class: 'scr-filter-footer' });
    const menu = h('div', { class: 'scr-filter-menu', role: 'dialog', 'aria-label': 'Filters' }, head, searchWrap, menuBody, footer);
    filterMenu = menu;
    document.body.append(menu);
    addFilterBtn.setAttribute('aria-expanded', 'true');

    const position = () => {
      const r = addFilterBtn.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
      menu.style.maxHeight = `${Math.max(240, Math.min(560, r.top - 16))}px`;
    };

    const checkboxRow = (label: string, checked: boolean, onchange: (on: boolean) => void) => {
      const input = h('input', { type: 'checkbox', checked }) as HTMLInputElement;
      input.addEventListener('change', () => { onchange(input.checked); applyFilterEdit(); });
      return h('label', { class: 'scr-check' }, input, h('span', {}, label));
    };

    const fieldRow = (def: FilterFieldDef, showCategory = false) =>
      h('button', {
        class: 'scr-filter-row', type: 'button',
        onclick: () => { filterNav = { ...filterNav, category: def.category, field: def.id }; render(); },
      },
        h('span', { class: 'scr-filter-row-label' }, def.label,
          showCategory ? h('span', { class: 'scr-filter-row-sub muted' }, FILTER_CATEGORIES.find((c) => c.id === def.category)?.label ?? '') : null),
        fieldActive(def.id) ? h('span', { class: 'scr-filter-active-dot', title: 'Filter active' }) : null,
        h('span', { class: 'scr-filter-chevron', html: FILTER_ICONS.chevron }),
      );

    const editorBody = (id: FilterField): HTMLElement[] => {
      const f = state().filters;
      const sources = screenerSources(kind, opts.activeSource());
      if (id === 'watchlist') {
        return [
          checkboxRow('Kandle watchlist only', f.watchlistOnly, (on) => { f.watchlistOnly = on; }),
          h('p', { class: 'scr-filter-note muted' }, 'Off scans All symbols from the selected exchanges.'),
        ];
      }
      if (id === 'exchange') {
        return [
          ...sources.map((s) => checkboxRow(s.name, f.exchanges.includes(s.id), (on) => {
            f.exchanges = on ? [...f.exchanges, s.id] : f.exchanges.filter((x) => x !== s.id);
          })),
          h('div', { class: 'scr-filter-editor-actions' },
            h('button', { class: 'scr-link-btn', type: 'button', onclick: () => { f.exchanges = sources.map((s) => s.id); applyFilterEdit(); render(); } }, 'Select all'),
            h('button', { class: 'scr-link-btn', type: 'button', onclick: () => { f.exchanges = []; applyFilterEdit(); render(); } }, 'Clear'),
          ),
        ];
      }
      if (id === 'marketType') {
        return SCREENER_MARKETS[kind].map((m) => checkboxRow(MARKET_LABELS[m], f.marketTypes.includes(m), (on) => {
          f.marketTypes = on ? [...f.marketTypes, m] : f.marketTypes.filter((x) => x !== m);
        }));
      }
      if (id === 'quote' || id === 'base') {
        const input = h('input', {
          class: 'scr-input scr-input-wide', type: 'text',
          value: id === 'quote' ? f.quote : f.base,
          placeholder: id === 'quote' ? 'Any, e.g. USDT' : 'Any, e.g. BTC',
          'aria-label': id === 'quote' ? 'Quote currency' : 'Base currency',
        }) as HTMLInputElement;
        input.addEventListener('input', () => {
          if (id === 'quote') f.quote = input.value; else f.base = input.value;
          applyFilterEdit();
        });
        return [h('label', { class: 'scr-field scr-field-stack' }, h('span', {}, id === 'quote' ? 'Quote currency contains' : 'Base / symbol contains'), input)];
      }
      const radioRow = (label: string, checked: boolean, pick: () => void) => {
        const input = h('input', { type: 'radio', name: `scr-${id}`, checked }) as HTMLInputElement;
        input.addEventListener('change', () => { if (input.checked) { pick(); applyFilterEdit(); } });
        return h('label', { class: 'scr-check' }, input, h('span', {}, label));
      };
      if (id === 'signal') {
        return [
          radioRow('Any', f.signal === '', () => { f.signal = ''; }),
          radioRow('Signal All (Long or Short)', f.signal === 'all', () => { f.signal = 'all'; }),
          radioRow('Signal Long', f.signal === 'long', () => { f.signal = 'long'; }),
          radioRow('Signal Short', f.signal === 'short', () => { f.signal = 'short'; }),
          h('p', { class: 'scr-filter-note muted' }, 'Fresh entry order placed on the last closed bar.'),
        ];
      }
      if (id === 'position') {
        return [
          radioRow('Any', f.position === '', () => { f.position = ''; }),
          radioRow('Position (Long or Short)', f.position === 'any', () => { f.position = 'any'; }),
          radioRow('Position Long', f.position === 'long', () => { f.position = 'long'; }),
          radioRow('Position Short', f.position === 'short', () => { f.position = 'short'; }),
          radioRow('Position Flat', f.position === 'flat', () => { f.position = 'flat'; }),
        ];
      }
      const numeric = (label: string, key: 'priceMin' | 'priceMax' | 'changeMin' | 'changeMax' | 'volumeMin' | 'volRatioMin' | 'avgVolume30Min' | 'rsiMin' | 'rsiMax') => {
        const input = h('input', {
          class: 'scr-input scr-input-wide', type: 'number', step: 'any',
          value: f[key] === null ? '' : String(f[key]), placeholder: 'Any', 'aria-label': label,
        }) as HTMLInputElement;
        input.addEventListener('input', () => {
          f[key] = input.value.trim() === '' || Number.isNaN(Number(input.value)) ? null : Number(input.value);
          applyFilterEdit();
        });
        return h('label', { class: 'scr-field scr-field-stack' }, h('span', {}, label), input);
      };
      if (id === 'price') return [numeric('Above or equal', 'priceMin'), numeric('Below or equal', 'priceMax')];
      if (id === 'change') return [numeric('Above or equal (%)', 'changeMin'), numeric('Below or equal (%)', 'changeMax')];
      if (id === 'volume') return [numeric('Above or equal', 'volumeMin')];
      if (id === 'avgVolume30') return [numeric('Above (30-session average, daily)', 'avgVolume30Min')];
      if (id === 'rsi') return [numeric('From', 'rsiMin'), numeric('To', 'rsiMax')];
      if (id === 'ema') return [
        checkboxRow('EMA, 20 below EMA, 8 (daily)', f.ema20BelowEma8, (on) => { f.ema20BelowEma8 = on; f.dailyLive = on || f.dailyLive; }),
        h('p', { class: 'scr-filter-note muted' }, 'Daily closes, EMA seeded with SMA like TradingView.'),
      ];
      return [numeric('Above or equal (× 20-bar average)', 'volRatioMin')];
    };

    const render = () => {
      const { category, field, query } = filterNav;
      const q = query.trim().toLowerCase();
      searchWrap.hidden = field !== null;
      if (searchInput.value !== query) searchInput.value = query;

      if (field) {
        const def = FILTER_FIELDS.find((x) => x.id === field)!;
        head.replaceChildren(
          h('button', { class: 'scr-filter-back', type: 'button', 'aria-label': 'Back to filters', html: FILTER_ICONS.back,
            onclick: () => { filterNav = { category: def.category, field: null, query: '' }; render(); } }),
          h('span', { class: 'scr-filter-heading' }, def.label),
        );
        menuBody.replaceChildren(...editorBody(field));
        footer.replaceChildren(
          h('button', { class: 'scr-link-btn', type: 'button', onclick: () => { clearField(field); applyFilterEdit(); render(); } }, 'Reset'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn btn-primary scr-filter-done', type: 'button', onclick: closeFilterMenu }, 'Done'),
        );
      } else if (category && !q) {
        const cat = FILTER_CATEGORIES.find((c) => c.id === category)!;
        head.replaceChildren(
          h('button', { class: 'scr-filter-back', type: 'button', 'aria-label': 'Back to filter categories', html: FILTER_ICONS.back,
            onclick: () => { filterNav = { category: null, field: null, query: '' }; render(); } }),
          h('span', { class: 'scr-filter-heading' }, cat.label),
        );
        menuBody.replaceChildren(...visibleFields().filter((x) => x.category === category).map((def) => fieldRow(def)));
        footer.replaceChildren();
      } else {
        head.replaceChildren(h('span', { class: 'scr-filter-heading' }, 'Filters'));
        if (q) {
          const matches = visibleFields().filter((x) => x.label.toLowerCase().includes(q));
          menuBody.replaceChildren(...(matches.length ? matches.map((def) => fieldRow(def, true)) : [h('p', { class: 'scr-filter-note muted' }, 'No filters match.')]));
        } else {
          menuBody.replaceChildren(...visibleCategories().map((cat) => {
            const fields = visibleFields().filter((x) => x.category === cat.id);
            const active = fields.filter((x) => fieldActive(x.id)).length;
            return h('button', {
              class: 'scr-filter-row scr-filter-category', type: 'button',
              onclick: () => { filterNav = { category: cat.id, field: null, query: '' }; render(); },
            },
              h('span', { class: 'scr-filter-cat-icon', html: cat.icon }),
              h('span', { class: 'scr-filter-row-label' }, cat.label),
              active ? h('span', { class: 'scr-filter-active-count', title: `${active} active` }, String(active)) : null,
              h('span', { class: 'scr-filter-count muted' }, String(fields.length)),
              h('span', { class: 'scr-filter-chevron', html: FILTER_ICONS.chevron }),
            );
          }));
        }
        footer.replaceChildren(
          h('button', { class: 'scr-link-btn', type: 'button', onclick: () => {
            const keepWatchlist = state().filters.watchlistOnly;
            state().filters = { ...defaultFilters(), watchlistOnly: keepWatchlist };
            state().presetId = 'custom';
    state().dirty = true;
            state().stale = state().result !== null;
            renderAll();
            render();
          } }, 'Clear all filters'),
        );
      }
      position();
    };
    renderFilterMenu = render;
    searchInput.addEventListener('input', () => {
      filterNav = { ...filterNav, query: searchInput.value, field: null };
      render();
      searchInput.focus();
    });
    render();
    position();
    document.addEventListener('pointerdown', onFilterDown, true);
    document.addEventListener('keydown', onFilterKey, true);
    if (!filterNav.field) searchInput.focus();
  }
  addFilterBtn.setAttribute('aria-haspopup', 'dialog');
  addFilterBtn.setAttribute('aria-expanded', 'false');
  addFilterBtn.addEventListener('click', () => openFilterMenu());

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
      closeScreenMenu();
      closeMoreMenu();
      kind = next;
      if (kind === 'pine') strategies = loadSavedStrategies(opts.storage);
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
      closeScreenMenu();
      closeMoreMenu();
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
