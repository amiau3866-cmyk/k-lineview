/**
 * Bottom dock shared by two separate windows: Editor/Strategy and Screener.
 * They are not tabs of one window; exactly one is front at a time, switched
 * from the top bar. The dock owns the compact height so switching windows
 * never changes how much chart is visible: drag to resize (double-click
 * resets), collapse to a slim bar, or maximize. Height is remembered.
 * Each window module lazy-loads on first use.
 */
import { APP } from '../config';
import type { KeyValueStorage } from '../store/layout';
import { h, ICONS } from './dom';
import './bottomWindow.css';

export type BottomWindowKind = 'scripts' | 'screener';

export interface BottomDock {
  root: HTMLElement;
  /** Window modules mount their root here; only the front window is visible. */
  body: HTMLElement;
  show(kind: BottomWindowKind, label: string): void;
  hide(): void;
  isOpen(): boolean;
  activeKind(): BottomWindowKind | null;
}

const COLLAPSE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const EXPAND_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>';
const MAX_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>';
const RESTORE_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"/></svg>';

export function defaultBottomHeight(viewportHeight: number, viewportWidth: number): number {
  const ratio = viewportWidth <= 640 ? 0.38 : 0.32;
  return Math.round(Math.min(300, Math.max(200, viewportHeight * ratio)));
}

export function createBottomDock(opts: {
  onClose: () => void;
  storage?: KeyValueStorage;
}): BottomDock {
  let kind: BottomWindowKind | null = null;
  let label = '';
  const storeKey = `${APP.id}:bottom-window`;
  const maxHeight = () => Math.max(220, window.innerHeight - 120);
  const clamp = (px: number) => Math.round(Math.min(maxHeight(), Math.max(160, px)));

  let height = defaultBottomHeight(window.innerHeight, window.innerWidth);
  try {
    const saved = JSON.parse(opts.storage?.getItem(storeKey) ?? 'null') as { height?: unknown } | null;
    if (saved && typeof saved.height === 'number' && Number.isFinite(saved.height)) height = clamp(saved.height);
  } catch {
    // broken saved height; default stands
  }
  let collapsed = false;
  let maximized = false;
  let restoreHeight = height;

  const persist = () => {
    try {
      opts.storage?.setItem(storeKey, JSON.stringify({ height }));
    } catch {
      // storage full or blocked; height memory is a convenience only
    }
  };

  const resize = h('div', { class: 'bw-resize', title: 'Drag to resize, double-click to reset', role: 'separator', 'aria-orientation': 'horizontal' });
  const body = h('div', { class: 'bw-body' });
  const collapsedLabel = h('button', { class: 'bw-collapsed-label', type: 'button', title: 'Expand bottom window' });
  const collapseBtn = h('button', { class: 'icon-btn bw-icon-btn', type: 'button' }) as HTMLButtonElement;
  const maximizeBtn = h('button', { class: 'icon-btn bw-icon-btn', type: 'button' }) as HTMLButtonElement;
  const closeBtn = h('button', {
    class: 'icon-btn bw-icon-btn', title: 'Close bottom window', 'aria-label': 'Close bottom window', html: ICONS.close,
    onclick: () => opts.onClose(),
  });
  const controls = h('div', { class: 'bw-controls' }, collapseBtn, maximizeBtn, closeBtn);
  const root = h('section', { class: 'bottom-window', hidden: true, 'aria-label': 'Bottom window' },
    resize,
    h('header', { class: 'bw-collapsed-bar' }, collapsedLabel),
    body,
    controls,
  );

  const render = () => {
    root.classList.toggle('bw-collapsed', collapsed);
    root.style.height = collapsed ? '' : `${maximized ? maxHeight() : height}px`;
    collapsedLabel.textContent = label;
    collapseBtn.innerHTML = collapsed ? EXPAND_ICON : COLLAPSE_ICON;
    collapseBtn.title = collapsed ? 'Expand bottom window' : 'Collapse bottom window';
    collapseBtn.setAttribute('aria-label', collapseBtn.title);
    collapseBtn.setAttribute('aria-expanded', String(!collapsed));
    maximizeBtn.innerHTML = maximized ? RESTORE_ICON : MAX_ICON;
    maximizeBtn.title = maximized ? 'Restore bottom window size' : 'Maximize bottom window';
    maximizeBtn.setAttribute('aria-label', maximizeBtn.title);
    maximizeBtn.setAttribute('aria-pressed', String(maximized));
  };

  const toggleCollapse = () => {
    collapsed = !collapsed;
    if (collapsed) maximized = false;
    render();
  };
  collapseBtn.addEventListener('click', toggleCollapse);
  collapsedLabel.addEventListener('click', () => { collapsed = false; render(); });
  maximizeBtn.addEventListener('click', () => {
    if (!maximized) restoreHeight = height;
    maximized = !maximized;
    collapsed = false;
    if (!maximized) height = clamp(restoreHeight);
    render();
  });

  resize.addEventListener('pointerdown', (e) => {
    if (collapsed) return;
    e.preventDefault();
    maximized = false;
    const startY = e.clientY;
    const startH = root.getBoundingClientRect().height;
    const move = (ev: PointerEvent) => {
      height = clamp(startH + (startY - ev.clientY));
      root.style.height = `${height}px`;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      persist();
      render();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  resize.addEventListener('dblclick', () => {
    height = defaultBottomHeight(window.innerHeight, window.innerWidth);
    collapsed = false;
    maximized = false;
    persist();
    render();
  });
  window.addEventListener('resize', () => {
    if (!root.hidden && !collapsed) {
      height = clamp(height);
      render();
    }
  });

  render();

  return {
    root,
    body,
    show(next: BottomWindowKind, nextLabel: string) {
      kind = next;
      label = nextLabel;
      root.hidden = false;
      collapsed = false;
      render();
    },
    hide() {
      root.hidden = true;
      kind = null;
    },
    isOpen: () => !root.hidden,
    activeKind: () => kind,
  };
}
