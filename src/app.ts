import { normaliseChartTabOrder } from './chart/tabOrder';
import { init, type Chart, type DeepPartial, type Overlay, type OverlayEvent, type Styles } from 'klinecharts';
import { APP } from './config';
import { createDataLoader } from './chart/loader';
import { barsForHistoryRange, DEFAULT_HISTORY_RANGE, type HistoryRangeId } from './chart/historyRange';
import type { ScreenerPanel } from './screener/panel';
import { createBottomDock, type BottomDock } from './ui/bottomWindow';
import type { ScreenerKind } from './screener/logic';
import { getIndicatorDef, registerCustomIndicators } from './chart/indicators';
import { DRAWING_TOOLS, registerCustomOverlays, type TrendLineData } from './chart/overlays';
import { CHART_TYPE_LABELS, nextChartType, parseChartStyleChange, type ChartStyle } from './chart/chartStyle';
import { applyChartType, applyPriceScale, registerChartTypes } from './chart/chartStyleRender';
import { compactLegend, NARROW_CHART } from './chart/compactLegend';
import { enableVerticalPan, type VerticalPan } from './chart/verticalPan';
import { cachedSymbols, findSource, getSource, loadSymbols } from './data/sources';
import { SeriesFeeds } from './data/feeds';
import { CSV_SOURCE_ID, csvStore } from './data/csv';
import { bindCsvDrop, setCsvImportHandler } from './ui/csvImport';
import { setTradesImportHandlers } from './ui/tradesImport';
import { registerTradeMarkers, tradeMarkersIndicator } from './chart/tradeMarkers';
import { tradesStore, type Trade } from './data/trades';
import { TIMEFRAMES, getTimeframe, type TimeframeId } from './data/timeframes';
import type { Candle, StreamStatus, SymbolMeta } from './data/types';
import { DEFAULT_LAYOUT, LayoutStore, type DrawingRecord, type KeyValueStorage, type Layout, type Theme } from './store/layout';
import { h, ICONS, isTypingTarget } from './ui/dom';
import { createModal, promptText, topModal } from './ui/modal';
import { createSymbolSearch } from './ui/symbolSearch';
import { createIndicatorPanel, type ActiveIndicator } from './ui/indicatorPanel';
import { createChartStyleControl } from './ui/chartStyleMenu';
import { createTopbarFit, type TopbarFit } from './ui/topbarFit';
import { createFeatures, type Features } from './features';
import { displayName, fullName } from './data/search';
import { keyStore } from './data/keys';
import { createDataSourcesButton } from './ui/dataSources';
import { candlesToCsv, csvFileName, downloadCsv } from './data/csvExport';
import { ScriptManager, scriptApi } from './script/manager';
import { symbolContext } from './script/render';
import { scriptRows } from './ui/scriptInputs';
import type { ScriptPanel } from './ui/scriptPanel';
import type { SharedView } from './share/view';
import { createKeyCover, keyGate } from './share/keyGate';
import { createUpdateBanner } from './update';
import { bindInstallButton, type Installer } from './install';
import { CompareController, type CompareReport } from './compare/controller';
import { createComparePanel, type ComparePanel } from './compare/panel';
import { MAX_COMPARE, type CompareSymbol } from './compare/series';

const DRAWINGS_GROUP = 'drawings';
const CANDLE_PANE = 'candle_pane';

const UP = '#22ab94';
const DOWN = '#f23645';

/** Grid, candle and axis colors for a theme. Embed mode uses them too. */
export function chartStyles(theme: Theme): DeepPartial<Styles> {
  const narrow = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(NARROW_CHART).matches;
  const dark = theme === 'dark';
  const grid = dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.06)';
  const text = dark ? '#8a929e' : '#5f6873';
  const axisLine = dark ? '#262b33' : '#e3e6eb';
  return {
    grid: { horizontal: { color: grid }, vertical: { color: grid } },
    candle: {
      bar: {
        upColor: UP,
        downColor: DOWN,
        noChangeColor: text,
        upBorderColor: UP,
        downBorderColor: DOWN,
        noChangeBorderColor: text,
        upWickColor: UP,
        downWickColor: DOWN,
        noChangeWickColor: text,
      },
      priceMark: { last: { upColor: UP, downColor: DOWN } },
    },
    xAxis: { axisLine: { color: axisLine }, tickText: { color: text }, tickLine: { color: axisLine } },
    yAxis: { axisLine: { color: axisLine }, tickText: { color: text }, tickLine: { color: axisLine } },
    separator: { color: axisLine },
    ...compactLegend(narrow),
  };
}

function shortcutLabel(code: string): string {
  return `Alt+${code.replace(/^Key|^Digit/, '')}`;
}

export class App {
  private readonly store: LayoutStore;
  private layout: Layout;
  private chart!: Chart;
  private vpan: VerticalPan | null = null;
  private meta: SymbolMeta | null = null;
  private indicators: ActiveIndicator[] = [];
  private selectedDrawing: string | null = null;
  /** Cmd (Mac) / Ctrl (Windows) held: dragging a drawing clones it, TradingView style. */
  private cloneModifier = false;
  /** Snapshot taken when a clone-drag starts; the copy is left at the original place on first move. */
  private pendingClone: { id: string; name: string; points: Array<{ timestamp?: number; value?: number; dataIndex?: number }>; extendData: unknown; styles: unknown } | null = null;
  /** A drag just ended, so the click that follows must not toggle the midpoint. */
  private suppressMidClickUntil = 0;
  private pendingDrawing: string | null = null;
  private activeTool: string | null = null;
  private magnet = false;
  private restoringDrawings = false;
  private lastPrice: number | null = null;
  /** Agent bridge, alerts, bar replay and multi-chart layouts (src/features). */
  private features!: Features;
  /** Other symbols and timeframes, for request.security and compared symbols. */
  private readonly feeds = new SeriesFeeds({ source: (id) => findSource(id) });
  private compare: CompareController | null = null;

  private readonly el = {
    symbolBtn: h('button', { class: 'symbol-btn', title: 'Search symbol (start typing anywhere)' }),
    timeframes: h('div', { class: 'seg timeframes', role: 'group', 'aria-label': 'Timeframe' }),
    // Replaces the row of timeframe buttons when the top bar is short of room.
    timeframeSelect: h('select', { class: 'tf-select', title: 'Timeframe (Alt+1 to Alt+8)', 'aria-label': 'Timeframe' }),
    loadedInfo: h('span', { class: 'loaded-info muted', title: 'Bars loaded on the chart' }),
    price: h('span', { class: 'price' }),
    status: h('span', { class: 'status', title: 'Live data connection' }),
    themeBtn: h('button', { class: 'icon-btn', title: 'Toggle theme (Alt+L)', 'aria-label': 'Toggle theme' }),
    drawbar: h('nav', { class: 'drawbar', 'aria-label': 'Drawing tools' }),
    chart: h('div', { class: 'chart', id: 'chart' }),
    loading: h('div', { class: 'loading', hidden: true }, h('span', { class: 'spinner' })),
    toasts: h('div', { class: 'toasts', 'aria-live': 'polite' }),
  };

  /** Covers the chart while a shared view waits to use the viewer's API key. */
  private readonly keyCover = createKeyCover();
  private readonly symbolSearch;
  private readonly indicatorPanel;
  private readonly helpModal;
  private readonly styleControl;
  private readonly compareSearch;
  private readonly comparePanel: ComparePanel;
  private topbar!: TopbarFit;
  private screener: ScreenerPanel | null = null;
  private screenerLoading: Promise<ScreenerPanel> | null = null;
  private screenerKind: ScreenerKind = 'crypto';
  private bottom: BottomDock | null = null;
  private screenerBtn: HTMLButtonElement | null = null;
  private bottomSeq = 0;
  private loadedInfoText = '';

  constructor(
    private readonly root: HTMLElement,
    private readonly storage: KeyValueStorage,
    /** A chart opened from a share link; `storage` is then its temporary storage. */
    private readonly shared: SharedView | null = null,
    private readonly installer: Installer | null = null,
  ) {
    this.store = new LayoutStore(storage);
    this.layout = this.store.loadLayout();
    const lastKind = storage.getItem(`${APP.id}:screener-kind`);
    if (lastKind === 'stock' || lastKind === 'crypto' || lastKind === 'pine') this.screenerKind = lastKind;
    this.symbolSearch = createSymbolSearch({
      storage,
      currentSource: () => this.layout.source,
      onPick: (sourceId, meta) => this.setSymbol(sourceId, meta),
    });
    this.indicatorPanel = createIndicatorPanel({
      list: () => this.indicators,
      add: (name) => this.addIndicator(name),
      remove: (id) => this.removeIndicator(id),
      update: (id, params) => this.updateIndicator(id, params),
      extraActive: (rerender) =>
        this.scripts
          ? scriptRows(this.scripts, {
              rerender,
              onEdit: (id) => (this.indicatorPanel.close(), void this.openScriptEditor(id)),
              symbols: () => loadSymbols(getSource(this.layout.source), this.storage).then((list) => list.map((s) => s.symbol)),
            })
          : [],
    });
    this.helpModal = this.buildHelp();
    this.compareSearch = createSymbolSearch({
      storage,
      title: 'Compare with',
      currentSource: () => this.layout.compare?.[this.layout.compare.length - 1]?.source ?? this.layout.source,
      onPick: (sourceId, meta) => {
        this.comparePanel.close();
        this.addCompare({ source: sourceId, symbol: meta.symbol }).then(
          ({ report, scaled }) => this.toast(`Comparing ${report.symbol}${scaled ? '. The price scale is now percent' : ''}`),
          (error: unknown) => this.toast(error instanceof Error ? error.message : String(error), 'error'),
        );
      },
    });
    this.comparePanel = createComparePanel({
      report: () => this.compareReport(),
      remove: (item) => void this.removeCompare(item),
      search: () => this.compareSearch.open(),
    });
    this.styleControl = createChartStyleControl({
      get: () => this.chartStyle(),
      set: (change) => this.setChartStyle(change),
      hint: 'Alt+C for the next type',
    });
  }

  async start(): Promise<void> {
    registerCustomIndicators();
    registerCustomOverlays();
    registerChartTypes();
    this.render();
    this.applyTheme(this.layout.theme, false);

    const chart = init(this.el.chart, { locale: 'en-US', styles: this.layout.theme });
    normaliseChartTabOrder(this.el.chart);
    if (!chart) throw new Error('Chart failed to initialise');
    this.chart = chart;
    this.chart.setStyles(chartStyles(this.layout.theme));
    this.chart.setOffsetRightDistance(60);
    applyChartType(this.chart, this.chartStyle().type);
    applyPriceScale(this.chart, this.chartStyle().scale);
    this.vpan = enableVerticalPan(this.chart, this.el.chart);

    this.meta = await this.lookupMeta(this.layout.source, this.layout.symbol);
    this.chart.setSymbol(this.symbolInfo());
    this.chart.setPeriod(getTimeframe(this.layout.timeframe)!.period);
    this.features = createFeatures({ app: this, chart: this.chart, storage: this.storage, root: this.root, styles: chartStyles, topbar: this.topbar, shared: this.shared, feeds: this.feeds });
    this.chart.setDataLoader(
      this.features.wrapLoader(createDataLoader({
        resolve: () => ({ source: getSource(this.layout.source), symbol: this.layout.symbol, timeframe: this.layout.timeframe }),
        targetBars: () => barsForHistoryRange(this.layout.historyRange ?? DEFAULT_HISTORY_RANGE, this.layout.timeframe),
        onLoaded: ({ bars, from, to }) => {
          const fmt = (t: number) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' });
          this.loadedInfoText = bars > 0 && from !== null && to !== null ? `${bars.toLocaleString('en-US')} bars · ${fmt(from)}–${fmt(to)}` : '';
          this.el.loadedInfo.textContent = this.loadedInfoText;
          this.scriptPanel?.refreshHistoryInfo();
        },
        onError: (message) => this.toast(message, 'error'),
        onLoading: (loading) => {
          this.el.loading.hidden = !loading;
          if (!loading) this.refreshPriceFromChart();
        },
        onLiveCandle: (candle) => {
          this.updatePrice(candle);
          this.features.onLiveCandle(candle);
        },
        onStreamStatus: (status) => this.setStreamStatus(status),
        held: (source) => keyGate().holds(source.id),
        onHeld: (source) => this.keyCover.show(source),
      })),
    );
    keyGate().onRelease((id) => {
      if (id === this.layout.source) void this.reloadReleased();
    });

    for (const ind of this.layout.indicators) this.addIndicator(ind.name, ind.params, false);
    this.initCompare();
    this.restoreDrawings();
    this.updateHeader();
    this.bindKeys();
    this.bindCloneModifier();
    this.exposeForAutomation();
    this.initScripts();
    this.features.start();
    this.initDataSources();
    this.initCsvImport();
    this.initTradeMarkers();
    // Warm the symbol list so search opens instantly.
    loadSymbols(getSource(this.layout.source), this.storage).catch(() => undefined);
  }

  // ---------------------------------------------------------------- layout

  private render(): void {
    const tfButtons = TIMEFRAMES.map((tf, i) =>
      h(
        'button',
        {
          class: 'seg-btn',
          dataset: { tf: tf.id },
          title: `${tf.label} (Alt+${i + 1})`,
          onclick: () => this.setTimeframe(tf.id),
        },
        tf.label,
      ),
    );
    this.el.timeframes.append(...tfButtons);
    const select = this.el.timeframeSelect;
    select.append(...TIMEFRAMES.map((tf) => h('option', { value: tf.id }, tf.label)));
    select.addEventListener('change', () => {
      this.setTimeframe(select.value as TimeframeId);
      // Back to the current one if the symbol does not have it.
      select.value = this.layout.timeframe;
    });
    this.el.symbolBtn.addEventListener('click', () => this.symbolSearch.open());
    this.el.themeBtn.addEventListener('click', () => this.toggleTheme());

    // Like the Scripts button: no dropdown, click opens the window on the
    // last-used screener; Stock/Crypto/Pine selection lives inside it.
    const screenerBtn = h(
      'button',
      { class: 'tb-btn', dataset: { action: 'screener' }, title: 'Screener', 'aria-pressed': 'false', onclick: () => this.toggleScreener() },
      h('span', { class: 'tb-icon', html: ICONS.radar }),
      h('span', { class: 'tb-label' }, 'Screener'),
    );
    this.screenerBtn = screenerBtn;
    const indicatorsBtn = h(
      'button',
      { class: 'tb-btn', dataset: { action: 'indicators' }, title: 'Indicators (/)', onclick: () => this.indicatorPanel.open() },
      h('span', { html: ICONS.indicators }),
      h('span', { class: 'tb-label' }, 'Indicators'),
    );
    const imageBtn = h('button', { class: 'icon-btn', dataset: { action: 'image' }, title: 'Save chart image', 'aria-label': 'Save chart image', html: ICONS.camera, onclick: () => this.saveImage() });
    const csvBtn = h('button', { class: 'icon-btn', dataset: { action: 'candles-csv' }, title: 'Download chart candles as CSV (loaded period, current timeframe)', 'aria-label': 'Download chart candles as CSV', html: ICONS.install, onclick: () => this.saveCandlesCsv() });
    const helpBtn = h('button', { class: 'icon-btn', title: 'Keyboard shortcuts (?)', 'aria-label': 'Keyboard shortcuts', html: ICONS.keyboard, onclick: () => this.helpModal.open() });
    const installBtn = h(
      'button',
      { class: 'tb-btn', dataset: { action: 'install' }, title: `Install ${APP.name} as an app`, hidden: true },
      h('span', { html: ICONS.install }),
      h('span', { class: 'tb-label' }, 'Install app'),
    );
    const topbar = h(
      'header',
      { class: 'topbar' },
      h('h1', { class: 'brand', title: APP.tagline }, h('span', { html: ICONS.logo }), h('span', { class: 'brand-name' }, APP.name)),
      this.el.symbolBtn,
      this.el.timeframes,
      this.el.timeframeSelect,
      this.styleControl.el,
      screenerBtn,
      indicatorsBtn,
      this.comparePanel.button,
      h('div', { class: 'spacer' }),
      this.el.loadedInfo,
      this.el.price,
      this.el.status,
      imageBtn,
      csvBtn,
      installBtn,
      helpBtn,
      this.el.themeBtn,
    );
    this.topbar = createTopbarFit({ bar: topbar, timeframes: this.el.timeframes, timeframeSelect: select, watch: [this.el.price, this.el.loadedInfo] });
    topbar.append(this.topbar.more);
    this.topbar.add(
      { id: 'chartType', el: this.styleControl.button, run: (anchor) => this.styleControl.open(anchor) },
      { id: 'screener', el: screenerBtn },
      { id: 'indicators', el: indicatorsBtn },
      { id: 'compare', el: this.comparePanel.button },
      { id: 'image', el: imageBtn },
      { id: 'candlesCsv', el: csvBtn },
      { id: 'shortcuts', el: helpBtn },
      { id: 'theme', el: this.el.themeBtn },
      { id: 'install', el: installBtn },
    );
    if (this.installer) bindInstallButton(installBtn, this.installer, () => this.topbar.schedule());

    this.renderDrawbar();
    const workspace = h('main', { class: 'workspace' }, this.el.drawbar, h('div', { class: 'chart-wrap' }, this.el.chart, this.el.loading, this.keyCover.el));
    this.root.replaceChildren(topbar, workspace, this.el.toasts);
  }

  private renderDrawbar(): void {
    const tools = DRAWING_TOOLS.map((tool) =>
      h('button', {
        class: 'tool-btn',
        dataset: { tool: tool.overlay },
        title: tool.shortcut ? `${tool.label} (${shortcutLabel(tool.shortcut)})` : tool.label,
        'aria-label': tool.label,
        html: tool.icon,
        onclick: () => this.startTool(tool.overlay),
      }),
    );
    const magnet = h('button', {
      class: 'tool-btn',
      dataset: { action: 'magnet' },
      title: 'Magnet: snap to candle prices (Alt+M)',
      'aria-label': 'Magnet',
      html: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M6 4v8a6 6 0 0 0 12 0V4"/><path d="M6 8h4M14 8h4"/></svg>',
      onclick: () => this.toggleMagnet(),
    });
    this.el.drawbar.replaceChildren(
      h('button', { class: 'tool-btn', dataset: { action: 'cursor' }, title: 'Cursor (Esc)', 'aria-label': 'Cursor', html: ICONS.cursor, onclick: () => this.cancelTool() }),
      ...tools,
      h('div', { class: 'tool-sep' }),
      magnet,
      h('button', { class: 'tool-btn', dataset: { action: 'delete' }, title: 'Delete selected drawing (Delete)', 'aria-label': 'Delete selected drawing', html: ICONS.trash, onclick: () => this.deleteSelected() }),
      h('button', { class: 'tool-btn', dataset: { action: 'clear' }, title: 'Remove all drawings on this symbol', 'aria-label': 'Remove all drawings', html: ICONS.clear, onclick: () => this.clearDrawings() }),
    );
    this.updateDrawbar();
  }

  private updateDrawbar(): void {
    this.el.drawbar.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === this.activeTool));
    this.el.drawbar.querySelector('[data-action="cursor"]')?.classList.toggle('active', this.activeTool === null);
    this.el.drawbar.querySelector('[data-action="magnet"]')?.classList.toggle('active', this.magnet);
    const del = this.el.drawbar.querySelector<HTMLButtonElement>('[data-action="delete"]');
    if (del) del.disabled = this.selectedDrawing === null;
  }

  private updateHeader(): void {
    const source = getSource(this.layout.source);
    this.el.symbolBtn.replaceChildren(
      h('span', { html: ICONS.search, class: 'symbol-icon' }),
      h('span', { class: 'symbol-name' }, this.meta ? fullName(this.meta) : this.layout.symbol),
      h('span', { class: 'symbol-source muted' }, source.name),
    );
    const allowed = this.allowedTimeframes();
    this.el.timeframes.querySelectorAll<HTMLButtonElement>('[data-tf]').forEach((b) => {
      const on = b.dataset.tf === this.layout.timeframe;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
      b.disabled = !allowed.includes(b.dataset.tf as TimeframeId);
    });
    for (const option of this.el.timeframeSelect.options) option.disabled = !allowed.includes(option.value as TimeframeId);
    this.el.timeframeSelect.value = this.layout.timeframe;
    // The symbol button may be squeezed, so a longer name does not always resize it.
    this.topbar.schedule();
    document.title = `${this.layout.symbol} ${getTimeframe(this.layout.timeframe)?.label ?? ''} chart - ${APP.name}, free TradingView alternative`;
  }

  // ---------------------------------------------------------------- symbol + timeframe

  /** Uses the cached symbol list when present, otherwise asks the exchange about one symbol. */
  private async lookupMeta(sourceId: string, symbol: string): Promise<SymbolMeta | null> {
    const source = getSource(sourceId);
    const cached = cachedSymbols(source, this.storage)?.find((s) => s.symbol === symbol);
    if (cached) return cached;
    // Some keyed sources look a symbol up with the key.
    if (keyGate().holds(sourceId)) return null;
    try {
      return await Promise.race([
        source.getSymbol(symbol),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
    } catch {
      return null;
    }
  }

  /** Loads the main chart after the user let its keyed source load. */
  private async reloadReleased(): Promise<void> {
    const { source, symbol } = this.layout;
    const meta = await this.lookupMeta(source, symbol);
    // A symbol picked meanwhile has loaded already.
    if (this.layout.source !== source || this.layout.symbol !== symbol) return;
    if (meta) this.meta = meta;
    this.chart.setSymbol(this.symbolInfo());
    this.updateHeader();
  }

  private symbolInfo() {
    return {
      ticker: this.layout.symbol,
      pricePrecision: this.meta?.pricePrecision ?? 2,
      volumePrecision: this.meta?.volumePrecision ?? 4,
    };
  }

  /** Timeframes the current symbol can be shown in. Imported data only goes up from its own. */
  private allowedTimeframes(sourceId = this.layout.source, symbol = this.layout.symbol): readonly TimeframeId[] {
    return getSource(sourceId).timeframesFor?.(symbol) ?? TIMEFRAMES.map((tf) => tf.id);
  }

  setSymbol(sourceId: string, meta: SymbolMeta): void {
    if (sourceId === this.layout.source && meta.symbol === this.layout.symbol) return;
    this.cancelTool();
    this.removeAllDrawingsFromChart();
    // Imported data only goes up from its own timeframe; switch to one it has.
    const allowed = this.allowedTimeframes(sourceId, meta.symbol);
    const timeframe = allowed.includes(this.layout.timeframe) || allowed.length === 0 ? this.layout.timeframe : allowed[0];
    const periodChanged = timeframe !== this.layout.timeframe;
    this.layout = { ...this.layout, source: sourceId, symbol: meta.symbol, timeframe };
    if (periodChanged) this.chart.setPeriod(getTimeframe(timeframe)!.period);
    this.meta = meta;
    this.lastPrice = null;
    this.el.price.textContent = '';
    this.persistLayout();
    this.vpan?.reset();
    this.chart.setSymbol(this.symbolInfo());
    this.restoreDrawings();
    this.refreshTrades();
    this.updateHeader();
  }

  // ---------------------------------------------------------------- bottom windows

  /** Bottom dock for the separate Editor/Strategy and Screener windows. */
  private ensureBottom(): BottomDock {
    if (!this.bottom) {
      this.bottom = createBottomDock({
        onClose: () => this.closeBottom(),
        storage: this.storage,
      });
      this.root.querySelector('.workspace')?.after(this.bottom.root);
    }
    return this.bottom;
  }

  private updateBottomButtons(): void {
    const open = this.bottom?.isOpen() ?? false;
    const kind = this.bottom?.activeKind();
    this.scriptsBtn.classList.toggle('active', open && kind === 'scripts');
    this.scriptsBtn.setAttribute('aria-pressed', String(open && kind === 'scripts'));
    this.screenerBtn?.classList.toggle('active', open && kind === 'screener');
    this.screenerBtn?.setAttribute('aria-pressed', String(open && kind === 'screener'));
  }

  private closeBottom(): void {
    this.bottomSeq += 1;
    this.screener?.close();
    this.scriptPanel?.close();
    this.bottom?.hide();
    this.updateBottomButtons();
  }

  /**
   * Brings one bottom window to the front: Editor/Strategy or Screener,
   * never both. Modules lazy-load on first use.
   */
  private async activateBottom(tab: 'editor' | 'strategy' | 'screener', opts: { scriptId?: string; kind?: ScreenerKind } = {}): Promise<void> {
    const bottom = this.ensureBottom();
    const seq = ++this.bottomSeq;
    bottom.show(tab === 'screener' ? 'screener' : 'scripts', tab === 'screener' ? 'Screener' : tab === 'strategy' ? 'Strategy' : 'Editor');
    this.updateBottomButtons();
    if (tab === 'screener') {
      if (opts.kind) this.rememberScreenerKind(opts.kind);
      this.scriptPanel?.close();
      const panel = await this.loadScreenerPanel();
      if (seq !== this.bottomSeq) return;
      panel.open(this.screenerKind);
    } else {
      this.screener?.close();
      const panel = await this.loadScriptPanel();
      if (seq !== this.bottomSeq) return;
      if (tab === 'strategy') {
        panel.showStrategy(opts.scriptId);
      } else {
        // Explicit Editor tab: panel.open() restores the draft's last tab,
        // which may be Strategy and would bounce the shell tab away.
        panel.openTab('editor', opts.scriptId);
      }
    }
    this.updateBottomButtons();
  }

  private loadScreenerPanel(): Promise<ScreenerPanel> {
    if (this.screener) return Promise.resolve(this.screener);
    this.screenerLoading ??= import('./screener/panel').then(({ createScreenerPanel }) => {
      const panel = createScreenerPanel({
        storage: this.storage,
        timeframe: () => this.layout.timeframe,
        activeSource: () => this.layout.source,
        onPick: (sourceId, meta) => this.setSymbol(sourceId, meta),
        toast: (m, k) => this.toast(m, k),
        onVisibilityChange: () => this.updateBottomButtons(),
        onKindChange: (kind) => this.rememberScreenerKind(kind),
        onCloseRequest: () => this.closeBottom(),
      });
      this.ensureBottom().body.append(panel.root);
      this.screener = panel;
      return panel;
    });
    return this.screenerLoading;
  }

  private rememberScreenerKind(kind: ScreenerKind): void {
    this.screenerKind = kind;
    try {
      this.storage.setItem(`${APP.id}:screener-kind`, kind);
    } catch {
      // storage full or blocked; last selection is a convenience only
    }
  }

  /** Opens the Screener window on the given or last-used kind; first open of each scans once. */
  openScreener(kind: ScreenerKind = this.screenerKind): void {
    void this.activateBottom('screener', { kind });
  }

  /** Screener button toggles its window when front, like Scripts; otherwise opens last-used kind. */
  toggleScreener(): void {
    if (this.bottom?.isOpen() && this.bottom.activeKind() === 'screener') {
      this.closeBottom();
      return;
    }
    this.openScreener();
  }

  setTimeframe(id: TimeframeId): void {
    if (id === this.layout.timeframe) return;
    const tf = getTimeframe(id);
    if (!tf) return;
    if (!this.allowedTimeframes().includes(id)) {
      this.toast(`${this.meta ? displayName(this.meta) : this.layout.symbol} can be shown in ${this.allowedTimeframes().map((t) => getTimeframe(t)!.label).join(', ')}`, 'error');
      return;
    }
    this.cancelTool();
    this.layout = { ...this.layout, timeframe: id };
    this.persistLayout();
    this.screener?.markStale();
    this.vpan?.reset();
    this.chart.setPeriod(tf.period);
    this.updateHeader();
  }

  setHistoryRange(id: HistoryRangeId): void {
    if (id === (this.layout.historyRange ?? DEFAULT_HISTORY_RANGE)) return;
    this.layout = { ...this.layout, historyRange: id };
    this.persistLayout();
    // Reload the same symbol so the loader pages back to the new range.
    this.chart.setSymbol(this.symbolInfo());
  }

  // ---------------------------------------------------------------- indicators

  addIndicator(name: string, params?: number[], persist = true): string | null {
    const def = getIndicatorDef(name);
    const pane = def?.pane ?? 'sub';
    const calcParams = params ?? def?.defaults ?? [];
    const id =
      pane === 'main'
        ? this.chart.createIndicator({ name, calcParams, paneId: CANDLE_PANE }, true)
        : this.chart.createIndicator({ name, calcParams }, false);
    if (!id) {
      this.toast(`Indicator ${name} is not available`, 'error');
      return null;
    }
    const created = this.chart.getIndicators({ id })[0];
    if (pane === 'sub' && created) this.chart.setPaneOptions({ id: created.paneId, height: 90 });
    this.indicators.push({ id, name, pane, params: [...((created?.calcParams as number[] | undefined) ?? calcParams)] });
    if (persist) this.persistIndicators();
    this.indicatorPanel.refresh();
    return id;
  }

  removeIndicator(id: string): void {
    this.chart.removeIndicator({ id });
    this.indicators = this.indicators.filter((i) => i.id !== id);
    this.persistIndicators();
  }

  updateIndicator(id: string, params: number[]): void {
    const ind = this.indicators.find((i) => i.id === id);
    if (!ind) return;
    ind.params = [...params];
    this.chart.overrideIndicator({ name: ind.name, id, calcParams: ind.params });
    this.persistIndicators();
  }

  private persistIndicators(): void {
    this.layout = { ...this.layout, indicators: this.indicators.map((i) => ({ name: i.name, params: i.params, pane: i.pane })) };
    this.persistLayout();
  }

  // ---------------------------------------------------------------- drawings

  /** Tracks Cmd/Ctrl for clone-drag; overlay events carry no modifier state. */
  private bindCloneModifier(): void {
    window.addEventListener('pointerdown', (e) => {
      this.cloneModifier = e.metaKey || e.ctrlKey;
    }, true);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Meta' || e.key === 'Control') this.cloneModifier = true;
    });
    window.addEventListener('keyup', (e) => {
      if (e.key === 'Meta' || e.key === 'Control') this.cloneModifier = false;
    });
    window.addEventListener('blur', () => {
      this.cloneModifier = false;
    });
  }

  private overlayHandlers() {
    return {
      onDrawEnd: (e: OverlayEvent<unknown>) => {
        void this.finishDrawing(e.overlay);
      },
      onPressedMoveStart: (e: OverlayEvent<unknown>) => {
        this.vpan?.setOverlayBusy(true);
        // Clone-drag: snapshot now, leave a copy at the original place on first
        // move, and let the pressed drawing be the clone that drags (selected).
        if (this.cloneModifier && e.overlay.groupId === DRAWINGS_GROUP && e.overlay.currentStep === -1) {
          this.pendingClone = {
            id: e.overlay.id,
            name: e.overlay.name,
            points: e.overlay.points.map((pt) => ({ ...pt })),
            extendData: e.overlay.extendData ? { ...(e.overlay.extendData as Record<string, unknown>) } : undefined,
            styles: e.overlay.styles ?? undefined,
          };
        }
      },
      onPressedMoving: (e: OverlayEvent<unknown>) => {
        this.suppressMidClickUntil = Date.now() + 350;
        const pending = this.pendingClone;
        if (!pending || pending.id !== e.overlay.id) return;
        this.pendingClone = null;
        this.chart.createOverlay({
          name: pending.name,
          groupId: DRAWINGS_GROUP,
          points: pending.points,
          extendData: pending.extendData,
          styles: pending.styles as never,
          mode: this.magnet ? 'weak_magnet' : 'normal',
          ...this.overlayHandlers(),
        });
        this.selectedDrawing = e.overlay.id;
        this.updateDrawbar();
      },
      onPressedMoveEnd: () => {
        this.vpan?.setOverlayBusy(false);
        this.pendingClone = null;
        this.saveDrawings();
      },
      onMouseEnter: (e: OverlayEvent<unknown>) => {
        if (e.overlay.name !== 'segment') return;
        const data = (e.overlay.extendData ?? {}) as TrendLineData;
        if (!data._midHover) this.chart.overrideOverlay({ id: e.overlay.id, extendData: { ...data, _midHover: true } });
      },
      onMouseLeave: (e: OverlayEvent<unknown>) => {
        if (e.overlay.name !== 'segment') return;
        const data = (e.overlay.extendData ?? {}) as TrendLineData;
        if (data._midHover) this.chart.overrideOverlay({ id: e.overlay.id, extendData: { ...data, _midHover: false } });
      },
      onClick: (e: OverlayEvent<unknown>) => {
        // Clicking the midpoint marker pins it always shown / back to hover-only.
        if (e.overlay.name !== 'segment' || e.figure?.key !== 'midpoint') return;
        if (Date.now() < this.suppressMidClickUntil) return;
        const data = (e.overlay.extendData ?? {}) as TrendLineData;
        const next = !data.midpointAlways;
        this.chart.overrideOverlay({ id: e.overlay.id, extendData: { ...data, midpointAlways: next } });
        this.saveDrawings();
        this.toast(next ? 'Trend line midpoint always shown' : 'Trend line midpoint on hover only');
      },
      onRemoved: (e: OverlayEvent<unknown>) => {
        if (this.selectedDrawing === e.overlay.id) this.selectedDrawing = null;
        if (this.pendingDrawing === e.overlay.id) {
          this.pendingDrawing = null;
          this.activeTool = null;
        }
        this.updateDrawbar();
        // The engine fires this before it drops the overlay from its list.
        setTimeout(() => this.saveDrawings(), 0);
      },
      onSelected: (e: OverlayEvent<unknown>) => {
        this.selectedDrawing = e.overlay.id;
        this.updateDrawbar();
      },
      onDeselected: (e: OverlayEvent<unknown>) => {
        if (this.selectedDrawing === e.overlay.id) this.selectedDrawing = null;
        this.updateDrawbar();
      },
      onDoubleClick: (e: OverlayEvent<unknown>) => {
        if (e.overlay.name === 'textNote') void this.editText(e.overlay as Overlay<{ text?: string }>);
      },
    };
  }

  startTool(overlayName: string): void {
    this.cancelTool();
    const id = this.chart.createOverlay({
      name: overlayName,
      groupId: DRAWINGS_GROUP,
      mode: this.magnet ? 'weak_magnet' : 'normal',
      ...this.overlayHandlers(),
    });
    if (typeof id !== 'string') {
      this.toast(`Drawing tool ${overlayName} is not available`, 'error');
      return;
    }
    this.pendingDrawing = id;
    this.activeTool = overlayName;
    this.updateDrawbar();
  }

  cancelTool(): void {
    const pending = this.pendingDrawing;
    this.pendingDrawing = null;
    this.activeTool = null;
    if (pending) {
      const overlay = this.chart?.getOverlays({ id: pending })[0];
      if (overlay && overlay.currentStep !== -1) this.chart.removeOverlay({ id: pending });
    }
    this.updateDrawbar();
  }

  private async finishDrawing(overlay: Overlay): Promise<void> {
    if (this.pendingDrawing === overlay.id) {
      this.pendingDrawing = null;
      this.activeTool = null;
      this.updateDrawbar();
    }
    if (overlay.name === 'textNote' && !(overlay.extendData as { text?: string } | undefined)?.text) {
      const text = await promptText('Text note');
      if (!text) {
        this.chart.removeOverlay({ id: overlay.id });
        return;
      }
      this.chart.overrideOverlay({ id: overlay.id, extendData: { text } });
    }
    this.saveDrawings();
  }

  private async editText(overlay: Overlay<{ text?: string }>): Promise<void> {
    const text = await promptText('Edit note', overlay.extendData?.text ?? '');
    if (text === null) return;
    if (text === '') this.chart.removeOverlay({ id: overlay.id });
    else {
      this.chart.overrideOverlay({ id: overlay.id, extendData: { text } });
      this.saveDrawings();
    }
  }

  deleteSelected(): void {
    if (this.selectedDrawing) this.chart.removeOverlay({ id: this.selectedDrawing });
  }

  clearDrawings(): void {
    const count = this.chart.getOverlays({ groupId: DRAWINGS_GROUP }).length;
    if (count === 0) return;
    if (!window.confirm(`Remove all ${count} drawings on ${this.layout.symbol}?`)) return;
    this.chart.removeOverlay({ groupId: DRAWINGS_GROUP });
  }

  toggleMagnet(): void {
    this.magnet = !this.magnet;
    for (const o of this.chart.getOverlays({ groupId: DRAWINGS_GROUP })) {
      this.chart.overrideOverlay({ id: o.id, mode: this.magnet ? 'weak_magnet' : 'normal' });
    }
    this.updateDrawbar();
  }

  private serializeDrawings(): DrawingRecord[] {
    return this.chart
      .getOverlays({ groupId: DRAWINGS_GROUP })
      .filter((o) => o.currentStep === -1)
      .map((o) => {
        const record: DrawingRecord = {
          name: o.name,
          points: o.points
            .filter((p) => typeof p.timestamp === 'number' && typeof p.value === 'number')
            .map((p) => ({ timestamp: p.timestamp as number, value: p.value as number })),
        };
        const text = (o.extendData as { text?: string } | undefined)?.text;
        if (text) record.text = text;
        if ((o.extendData as TrendLineData | undefined)?.midpointAlways) record.midpoint = true;
        return record;
      });
  }

  private saveDrawings(): void {
    if (this.restoringDrawings || !this.chart) return;
    this.store.saveDrawings(this.layout.source, this.layout.symbol, this.serializeDrawings());
  }

  private removeAllDrawingsFromChart(): void {
    this.restoringDrawings = true;
    this.chart.removeOverlay({ groupId: DRAWINGS_GROUP });
    this.selectedDrawing = null;
    // onRemoved schedules saves; keep them suppressed until they have run.
    setTimeout(() => {
      this.restoringDrawings = false;
    }, 0);
  }

  private restoreDrawings(): void {
    const records = this.store.loadDrawings(this.layout.source, this.layout.symbol);
    if (records.length === 0) return;
    const handlers = this.overlayHandlers();
    this.chart.createOverlay(
      records.map((r) => ({
        name: r.name,
        groupId: DRAWINGS_GROUP,
        points: r.points,
        extendData: r.text || r.midpoint ? { ...(r.text ? { text: r.text } : {}), ...(r.midpoint ? { midpointAlways: true } : {}) } : undefined,
        mode: this.magnet ? ('weak_magnet' as const) : ('normal' as const),
        ...handlers,
      })),
    );
  }

  // ---------------------------------------------------------------- theme, price, status

  toggleTheme(): void {
    this.applyTheme(this.layout.theme === 'dark' ? 'light' : 'dark', true);
  }

  private applyTheme(theme: Theme, persist: boolean): void {
    document.documentElement.dataset.theme = theme;
    this.el.themeBtn.innerHTML = theme === 'dark' ? ICONS.sun : ICONS.moon;
    if (this.chart) {
      this.chart.setStyles(theme);
      this.chart.setStyles(chartStyles(theme));
      applyChartType(this.chart, this.chartStyle().type);
    }
    if (persist) {
      this.layout = { ...this.layout, theme };
      this.persistLayout();
    }
  }

  // ---------------------------------------------------------------- chart type and scale

  chartStyle(): ChartStyle {
    return { type: this.layout.chartType ?? 'candles', scale: this.layout.scale ?? 'normal' };
  }

  /** Changes how bars are drawn and the price scale. Indicators, scripts and alerts keep reading the real bars. */
  setChartStyle(change: Partial<ChartStyle>): ChartStyle {
    const current = this.chartStyle();
    const next = { ...current, ...change };
    if (next.type !== current.type) applyChartType(this.chart, next.type);
    if (next.scale !== current.scale) applyPriceScale(this.chart, next.scale);
    this.layout = { ...this.layout, chartType: next.type, scale: next.scale };
    // A scale the user or an agent picks stays, even when the last compared symbol goes.
    if (change.scale !== undefined) delete this.layout.compareScale;
    this.persistLayout();
    this.styleControl.refresh();
    return next;
  }

  private refreshPriceFromChart(): void {
    const list = this.chart.getDataList();
    const last = list[list.length - 1];
    if (last) this.updatePrice({ time: last.timestamp, open: last.open, high: last.high, low: last.low, close: last.close, volume: last.volume ?? 0 });
  }

  private updatePrice(candle: Candle): void {
    const precision = this.meta?.pricePrecision ?? 2;
    const prev = this.lastPrice;
    this.lastPrice = candle.close;
    const change = candle.open ? ((candle.close - candle.open) / candle.open) * 100 : 0;
    this.el.price.replaceChildren(
      h('span', { class: `price-last ${prev === null ? '' : candle.close >= prev ? 'tick-up' : 'tick-down'}` }, candle.close.toFixed(precision)),
      h('span', { class: `price-change ${change >= 0 ? 'up' : 'down'}`, title: 'Change since the current bar opened' }, `${change >= 0 ? '+' : ''}${change.toFixed(2)}%`),
    );
  }

  private setStreamStatus(status: StreamStatus): void {
    const labels: Record<StreamStatus, string> = { connecting: 'Connecting', live: 'Live', reconnecting: 'Reconnecting', closed: 'Offline', polling: 'Polling', delayed: 'Delayed', static: 'Static' };
    this.el.status.className = `status status-${status}`;
    this.el.status.replaceChildren(h('span', { class: 'dot' }), h('span', { class: 'status-label' }, labels[status]));
  }

  /** Downloads the candles currently loaded on the chart as CSV. */
  private saveCandlesCsv(): void {
    const candles = this.chart.getDataList().map((d) => ({
      time: d.timestamp,
      open: d.open,
      high: d.high,
      low: d.low,
      close: d.close,
      volume: d.volume ?? 0,
    }));
    if (candles.length === 0) {
      this.toast('No candles loaded yet', 'error');
      return;
    }
    downloadCsv(csvFileName(this.layout.symbol, this.layout.timeframe), candlesToCsv(candles));
    this.toast(`Saved ${candles.length.toLocaleString('en-US')} candles as CSV`);
  }

  private saveImage(): void {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#0f1115';
    const url = this.chart.getConvertPictureUrl(true, 'png', bg);
    const a = h('a', { href: url, download: `${APP.id}-${this.layout.symbol}-${this.layout.timeframe}.png` });
    document.body.append(a);
    a.click();
    a.remove();
  }

  toast(message: string, kind: 'info' | 'error' = 'info'): void {
    const t = h('div', { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status' }, message);
    this.el.toasts.append(t);
    setTimeout(() => t.remove(), kind === 'error' ? 6000 : 3000);
  }

  /** Shows the banner for a newer build (src/update.ts) above the toasts. */
  offerUpdate(): void {
    if (this.el.toasts.querySelector('.update-banner')) return;
    this.el.toasts.prepend(createUpdateBanner({ beforeReload: () => this.prepareReload() }));
  }

  /**
   * Before a reload into a new build: saves the drawings and the script draft now (they are
   * otherwise saved a moment after each change) and returns what a reload would still lose.
   * Layouts, indicators, scripts on the chart, the watchlist and alerts are saved as they change.
   */
  prepareReload(): string[] {
    this.saveDrawings();
    this.scriptPanel?.saveDraft();
    const lost: string[] = [];
    if (this.shared?.storage.temporary) lost.push('This shared chart opens again as the link has it, without your changes. Use Keep it to save it as your chart first.');
    if (this.features.replayActive()) lost.push('Bar replay ends.');
    return lost;
  }

  private persistLayout(): void {
    if (!this.store.saveLayout(this.layout)) this.toast('Could not save layout to browser storage', 'error');
  }

  // ---------------------------------------------------------------- keyboard

  private bindKeys(): void {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const modal = topModal();
        if (modal) {
          e.preventDefault();
          modal.close();
          return;
        }
        if (this.pendingDrawing) {
          this.cancelTool();
          return;
        }
      }
      if (isTypingTarget(e.target) || topModal()) return;

      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        // Alt changes e.key on macOS (Alt+H gives "˙"), so match on the physical key code.
        const code = e.code || (/^[a-z]$/i.test(e.key) ? `Key${e.key.toUpperCase()}` : /^[0-9]$/.test(e.key) ? `Digit${e.key}` : '');
        const tool = DRAWING_TOOLS.find((t) => t.shortcut === code);
        if (tool) {
          e.preventDefault();
          this.startTool(tool.overlay);
          return;
        }
        const digit = /^Digit([1-9])$/.exec(code);
        if (digit) {
          const tf = TIMEFRAMES[Number(digit[1]) - 1];
          if (tf) {
            e.preventDefault();
            this.setTimeframe(tf.id);
          }
          return;
        }
        if (code === 'KeyL') {
          e.preventDefault();
          this.toggleTheme();
          return;
        }
        if (code === 'KeyM') {
          e.preventDefault();
          this.toggleMagnet();
          return;
        }
        if (code === 'KeyI') {
          e.preventDefault();
          this.indicatorPanel.open();
          return;
        }
        if (code === 'KeyC') {
          e.preventDefault();
          const { type } = this.setChartStyle({ type: nextChartType(this.chartStyle().type) });
          this.toast(CHART_TYPE_LABELS[type]);
          return;
        }
        return;
      }
      if (e.ctrlKey || e.metaKey) return;

      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedDrawing) {
        e.preventDefault();
        this.deleteSelected();
        return;
      }
      if (e.key === '/') {
        e.preventDefault();
        this.indicatorPanel.open();
        return;
      }
      if (e.key === '?') {
        e.preventDefault();
        this.helpModal.open();
        return;
      }
      if (/^[a-zA-Z0-9]$/.test(e.key)) {
        e.preventDefault();
        this.symbolSearch.open(e.key.toUpperCase());
      }
    });
  }

  private buildHelp() {
    const modal = createModal('Keyboard shortcuts', { className: 'modal-small' });
    const rows: Array<[string, string]> = [
      ['Any letter or digit', 'Search symbols'],
      ['/ or Alt+I', 'Indicators'],
      ['Alt+1 ... Alt+8', 'Timeframes 1m to 1W'],
      ...DRAWING_TOOLS.filter((t) => t.shortcut).map((t): [string, string] => [shortcutLabel(t.shortcut!), t.label]),
      ['Alt+M', 'Magnet on or off'],
      ['Cmd/Ctrl + drag drawing', 'Clone the drawing'],
      ['Click trend line midpoint', 'Pin midpoint always shown / hover only'],
      ['Alt+C', 'Next chart type'],
      ['Delete / Backspace', 'Delete selected drawing'],
      ['Double click a note', 'Edit note text'],
      ['Esc', 'Cancel drawing or close dialog'],
      ['Alt+L', 'Light or dark theme'],
      ['Alt+W', 'Show or hide the watchlist'],
      ['Alt+K', 'Share a link to this chart'],
      ['?', 'This list'],
    ];
    modal.body.append(
      h(
        'p',
        { class: 'muted small about-line' },
        `${APP.name} ${APP.version} · `,
        h('a', { class: 'about-star', href: APP.repoUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Star on GitHub'),
      ),
      h('table', { class: 'shortcuts' }, h('tbody', {}, ...rows.map(([k, v]) => h('tr', {}, h('td', {}, h('kbd', {}, k)), h('td', {}, v))))),
    );
    return modal;
  }

  /**
   * A small, stable handle for scripts and future agent tooling. Week 3 wires this to the
   * MCP bridge; for now it is handy for debugging from the console.
   */
  private exposeForAutomation(): void {
    (window as unknown as Record<string, unknown>)[APP.id] = {
      getState: () => ({
        ...this.layout,
        chartType: this.chartStyle().type,
        scale: this.chartStyle().scale,
        drawings: this.serializeDrawings(),
        bars: this.chart.getDataList().length,
        lastPrice: this.lastPrice,
      }),
      setSymbol: async (symbol: string, sourceId = this.layout.source) => {
        const list = await loadSymbols(getSource(sourceId), this.storage);
        const meta = list.find((s) => s.symbol === symbol);
        if (!meta) throw new Error(`Unknown symbol ${symbol}`);
        this.setSymbol(sourceId, meta);
      },
      setTimeframe: (tf: TimeframeId) => {
        if (!getTimeframe(tf)) throw new Error(`Unknown timeframe ${tf}. Use one of ${TIMEFRAMES.map((t) => t.id).join(', ')}`);
        this.setTimeframe(tf);
      },
      /** { type, scale }: type is candles, hollow_candles, bars, line, area or heikin_ashi; scale is normal, log or percent. */
      setChartStyle: (style: { type?: unknown; scale?: unknown }) => this.setChartStyle(parseChartStyleChange(style ?? {})),
      addIndicator: (name: string, params?: number[]) => this.addIndicator(name, params),
      removeIndicator: (id: string) => this.removeIndicator(id),
      listIndicators: () => this.indicators.map((i) => ({ ...i })),
      draw: (name: string, points: Array<{ timestamp: number; value: number }>, text?: string) => {
        const id = this.chart.createOverlay({
          name,
          groupId: DRAWINGS_GROUP,
          points,
          extendData: text ? { text } : undefined,
          ...this.overlayHandlers(),
        });
        this.saveDrawings();
        return id;
      },
      compare: {
        /** Compared symbols with their color, last close and change since the first bar on screen. */
        list: () => this.compareReport(),
        add: (symbol: string, source = this.layout.source) => this.addCompare({ source, symbol }),
        remove: (symbol: string, source?: string) =>
          (this.layout.compare ?? []).filter((c) => c.symbol === symbol && (source === undefined || c.source === source)).filter((c) => this.removeCompare(c)).length,
        clear: () => this.clearCompare(),
      },
      chart: () => this.chart,
    };
  }

  // ---------------------------------------------------------------- compare

  /** Restores the compared symbols of the saved layout. */
  private initCompare(): void {
    this.compare = new CompareController({
      chart: () => this.chart,
      paneId: CANDLE_PANE,
      feeds: this.feeds,
      timeframe: () => this.layout.timeframe,
      onChange: (list) => {
        this.layout = { ...this.layout, compare: list };
        this.persistLayout();
        this.comparePanel.refresh();
      },
    });
    this.compare.restore((this.layout.compare ?? []).filter((c) => findSource(c.source)));
    this.feeds.onChange(() => this.comparePanel.refresh());
    this.comparePanel.refresh();
  }

  compareReport(): CompareReport[] {
    return this.compare?.report() ?? [];
  }

  /**
   * Draws another symbol over the main chart. The first one switches a normal price scale to
   * percent, so the lines and the chart are read as change from the left edge.
   */
  async addCompare(item: CompareSymbol): Promise<{ report: CompareReport; scaled: boolean }> {
    const compare = this.compare;
    if (!compare) throw new Error('The chart is not ready');
    if (!findSource(item.source)) throw new Error(`Unknown data source ${item.source}`);
    if (compare.has(item)) throw new Error(`${item.symbol} on ${getSource(item.source).name} is already compared`);
    if (compare.size >= MAX_COMPARE) throw new Error(`At most ${MAX_COMPARE} symbols can be compared. Remove one first.`);
    const scaled = compare.size === 0 && this.chartStyle().scale === 'normal';
    const added = compare.add(item);
    if (scaled) {
      this.setChartStyle({ scale: 'percent' });
      this.layout = { ...this.layout, compareScale: true };
      this.persistLayout();
    }
    return { report: await added, scaled };
  }

  /** Removes a compared symbol; the last one takes the scale back to normal if adding it changed it. */
  removeCompare(item: CompareSymbol): boolean {
    const removed = this.compare?.remove(item) ?? false;
    if (removed) this.afterCompareRemoved();
    return removed;
  }

  clearCompare(): number {
    const count = this.compare?.clear() ?? 0;
    if (count) this.afterCompareRemoved();
    return count;
  }

  private afterCompareRemoved(): void {
    if (this.compare?.size === 0 && this.layout.compareScale && this.chartStyle().scale === 'percent') this.setChartStyle({ scale: 'normal' });
  }

  // ---------------------------------------------------------------- scripts

  private scripts: ScriptManager | null = null;
  private scriptPanel: ScriptPanel | null = null;
  private scriptPanelLoading: Promise<ScriptPanel> | null = null;
  private readonly scriptsBtn = h('button', { class: 'tb-btn', title: 'Script editor (Alt+S)' }, h('span', { class: 'tb-icon', html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/></svg>' }), h('span', { class: 'tb-label' }, 'Scripts'));

  /** Sets up user scripts: restores saved ones, adds the toolbar button and the automation API. */
  private initScripts(): void {
    const manager = new ScriptManager({
      chart: () => this.chart,
      candlePaneId: CANDLE_PANE,
      symbol: () => symbolContext(this.layout.symbol, getTimeframe(this.layout.timeframe)?.ms ?? 3_600_000, this.meta?.pricePrecision ?? 2, this.layout.source),
      feeds: this.feeds,
      persist: (records) => {
        this.layout = { ...this.layout, scripts: records };
        this.persistLayout();
      },
      toast: (message, kind) => this.toast(message, kind),
    });
    this.scripts = manager;
    manager.restore(this.layout.scripts ?? []);
    manager.onChange(() => this.indicatorPanel.refresh());

    this.scriptsBtn.addEventListener('click', () => void this.toggleScriptEditor());
    const indicatorsBtn = this.root.querySelector('.topbar [data-action="indicators"]');
    if (indicatorsBtn) indicatorsBtn.before(this.scriptsBtn);
    this.topbar.add({ id: 'scripts', el: this.scriptsBtn });
    document.addEventListener('keydown', (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyS' && !topModal()) {
        e.preventDefault();
        void this.toggleScriptEditor();
      }
    });

    const api = scriptApi(manager);
    const runScript = api.runScript;
    // A strategy run from automation opens its results, so the user sees what the agent did.
    api.runScript = async (source, options) => {
      const res = await runScript(source, options);
      if (res.ok && res.id && 'backtest' in res) void this.showStrategyResults(res.id);
      return res;
    };
    const handle = (window as unknown as Record<string, unknown>)[APP.id];
    if (handle && typeof handle === 'object') Object.assign(handle, api);
  }

  /** The scripts on the main chart. */
  scriptManager(): ScriptManager | null {
    return this.scripts;
  }

  async showStrategyResults(scriptId?: string): Promise<void> {
    // The ids this takes come from the main chart's scripts.
    if (scriptId) this.features.focusPane(1);
    await this.activateBottom('strategy', { scriptId });
  }

  private loadScriptPanel(): Promise<ScriptPanel> {
    if (this.scriptPanel) return Promise.resolve(this.scriptPanel);
    this.scriptPanelLoading ??= import('./ui/scriptPanel').then(({ createScriptPanel }) => {
      // The editor works on the chart the user last clicked: chart 2 in a dual layout, for example.
      const focusedChart = () => this.features.focusedPane();
      const panel = createScriptPanel({
        target: {
          manager: () => focusedChart()?.scripts() ?? this.scripts!,
          chartNumber: () => (this.features.chartCount() > 1 ? (focusedChart()?.index ?? 1) : null),
          onChange: (fn) => this.features.onLayoutChange(fn),
        },
        storage: this.storage,
        toast: (m, k) => this.toast(m, k),
        onVisibilityChange: () => this.updateBottomButtons(),
        onTabChange: (tab) => {
          if (this.bottom?.isOpen() && this.bottom.activeKind() === 'scripts') this.bottom.show('scripts', tab === 'strategy' ? 'Strategy' : 'Editor');
          this.updateBottomButtons();
        },
        onCloseRequest: () => this.closeBottom(),
        onShowTime: (time) => (focusedChart()?.chart() ?? this.chart).scrollToTimestamp(time, 200),
        history: {
          get: () => this.layout.historyRange ?? DEFAULT_HISTORY_RANGE,
          set: (id) => this.setHistoryRange(id),
          loadedInfo: () => this.loadedInfoText,
        },
      });
      this.ensureBottom().body.append(panel.root);
      this.scriptPanel = panel;
      return panel;
    });
    return this.scriptPanelLoading;
  }

  async openScriptEditor(scriptId?: string): Promise<void> {
    if (scriptId) this.features.focusPane(1);
    await this.activateBottom('editor', { scriptId });
  }

  async toggleScriptEditor(): Promise<void> {
    // Scripts button toggles its window when front; from the Screener
    // window it switches Editor to the front instead.
    if (this.bottom?.isOpen() && this.bottom.activeKind() === 'scripts') {
      this.closeBottom();
      return;
    }
    await this.activateBottom('editor');
  }

  // ---------------------------------------------------------------- CSV import

  /** Imported files open on the main chart; deleting the one on the chart switches back to the default market. */
  private initCsvImport(): void {
    setCsvImportHandler((sourceId, meta) => {
      const d = csvStore().get(meta.symbol);
      this.setSymbol(sourceId, meta);
      if (d) this.toast(`${d.name}: ${d.bars.toLocaleString('en-US')} bars of ${getTimeframe(d.timeframe)!.label}`);
    });
    const wrap = this.root.querySelector<HTMLElement>('.chart-wrap');
    if (wrap) bindCsvDrop(wrap);
    csvStore().onChange(() => {
      if (this.layout.source !== CSV_SOURCE_ID || csvStore().get(this.layout.symbol)) return;
      void this.lookupMeta(DEFAULT_LAYOUT.source, DEFAULT_LAYOUT.symbol).then((meta) =>
        this.setSymbol(DEFAULT_LAYOUT.source, meta ?? { symbol: DEFAULT_LAYOUT.symbol, base: 'BTC', quote: 'USDT', pricePrecision: 2, volumePrecision: 5 }),
      );
    });
  }

  // ---------------------------------------------------------------- imported trades

  private trades: readonly Trade[] = [];
  private tradesVersion = 0;

  /** Shows the imported trades of the symbol on the chart as arrows, and keeps them in step with the symbol. */
  private initTradeMarkers(): void {
    registerTradeMarkers();
    const id = 'kandle_trade_markers';
    this.chart.createIndicator(
      {
        ...tradeMarkersIndicator(id, { trades: () => this.trades, periodMs: () => getTimeframe(this.layout.timeframe)!.ms }),
        paneId: CANDLE_PANE,
      },
      true,
    );
    this.refreshTrades = () => {
      this.trades = tradesStore().get(this.layout.source, this.layout.symbol);
      this.chart.overrideIndicator({ name: 'KANDLE_TRADES', id, calcParams: [++this.tradesVersion] });
    };
    this.refreshTrades();
    tradesStore().onChange(() => this.refreshTrades());
    setTradesImportHandlers(
      () => ({ source: this.layout.source, symbol: this.layout.symbol, name: this.meta ? displayName(this.meta) : this.layout.symbol }),
      (count, name) => this.toast(`${count.toLocaleString('en-US')} trade${count === 1 ? '' : 's'} shown on ${name}. Remove them from Data sources, Import trades.`),
    );
  }

  private refreshTrades: () => void = () => {};

  // ---------------------------------------------------------------- data sources

  /** Adds the Data sources button and reloads the main chart when its source's key changes. */
  private initDataSources(): void {
    const status = this.root.querySelector('.topbar .status');
    const button = createDataSourcesButton();
    status?.before(button);
    this.topbar.add({ id: 'data', el: button });
    keyStore().onChange((sourceId) => {
      if (sourceId === this.layout.source) this.chart.resetData();
    });
  }
}
