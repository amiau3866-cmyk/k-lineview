/**
 * The one bottom window under the chart, TradingView style: Editor, Strategy
 * and Screener are tabs of the same window, never stacked panels. Each tab's
 * module is lazy-loaded by the app on first use, so opening the Screener does
 * not pull in the CodeMirror editor and vice versa.
 */
import { h, ICONS } from './dom';
import './bottomWindow.css';

export type BottomTab = 'editor' | 'strategy' | 'screener';

export const BOTTOM_TABS: readonly { id: BottomTab; label: string }[] = [
  { id: 'editor', label: 'Editor' },
  { id: 'strategy', label: 'Strategy' },
  { id: 'screener', label: 'Screener' },
];

export interface BottomWindow {
  root: HTMLElement;
  /** Tab modules mount their root here; only the active tab is visible. */
  body: HTMLElement;
  show(tab: BottomTab): void;
  hide(): void;
  isOpen(): boolean;
  activeTab(): BottomTab;
}

export function createBottomWindow(opts: {
  onSelect: (tab: BottomTab) => void;
  onClose: () => void;
}): BottomWindow {
  let tab: BottomTab = 'editor';
  const buttons = new Map<BottomTab, HTMLButtonElement>();
  const resize = h('div', { class: 'bw-resize', title: 'Drag to resize', role: 'separator', 'aria-orientation': 'horizontal' });
  const body = h('div', { class: 'bw-body' });
  const closeBtn = h('button', {
    class: 'icon-btn', title: 'Close bottom window', 'aria-label': 'Close bottom window', html: ICONS.close,
    onclick: () => opts.onClose(),
  });
  const tabs = h('div', { class: 'bw-tabs', role: 'tablist', 'aria-label': 'Bottom window' },
    ...BOTTOM_TABS.map(({ id, label }) => {
      const btn = h('button', {
        class: 'bw-tab', type: 'button', role: 'tab',
        onclick: () => opts.onSelect(id),
      }, label) as HTMLButtonElement;
      buttons.set(id, btn);
      return btn;
    }),
  );
  const root = h('section', { class: 'bottom-window', hidden: true, 'aria-label': 'Bottom window' },
    resize,
    h('header', { class: 'bw-head' }, tabs, h('span', { class: 'spacer' }), closeBtn),
    body,
  );
  root.style.height = `${Math.min(400, Math.max(240, Math.floor(window.innerHeight * 0.45)))}px`;

  const renderTabs = () => {
    for (const [id, btn] of buttons) {
      btn.classList.toggle('active', id === tab);
      btn.setAttribute('aria-selected', String(id === tab));
    }
  };
  renderTabs();

  resize.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = root.getBoundingClientRect().height;
    const move = (ev: PointerEvent) => {
      const max = Math.max(200, window.innerHeight - 160);
      root.style.height = `${Math.min(max, Math.max(160, startH + (startY - ev.clientY)))}px`;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  return {
    root,
    body,
    show(next: BottomTab) {
      tab = next;
      root.hidden = false;
      renderTabs();
    },
    hide() {
      root.hidden = true;
    },
    isOpen: () => !root.hidden,
    activeTab: () => tab,
  };
}
