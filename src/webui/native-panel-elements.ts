import { createElement, Check, CircleAlert, ListRestart, Maximize, Minus, Plus, RefreshCw, RotateCcw, Save, Search } from 'lucide';

export const icons = { Check, CircleAlert, ListRestart, Maximize, Minus, Plus, RefreshCw, RotateCcw, Save, Search };

export type Context = {
  pageId: string;
  root: HTMLElement;
  signal: AbortSignal;
  invoke: <T>(method: string, args?: unknown[]) => Promise<T>;
  setConfig: (groupId: string, values: Record<string, number | boolean>) => Promise<string>;
  guardLeave: (fn: () => string | null) => { dispose: () => void };
};

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K, className?: string, text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(label: string, icon?: keyof typeof icons, options: { compact?: boolean; primary?: boolean; type?: 'submit' } = {}) {
  const node = element('button', 'ft-button');
  node.type = options.type ?? 'button';
  if (options.primary) node.classList.add('ft-primary');
  if (options.compact) {
    node.classList.add('ft-icon-button');
    node.setAttribute('aria-label', label);
    node.title = label;
  }
  if (icon) node.append(createElement(icons[icon], { width: 16, height: 16, 'aria-hidden': 'true' }));
  if (!options.compact) node.append(element('span', undefined, label));
  return node;
}

export function banner(title: string, onRight?: Node) {
  const header = element('header', 'ft-native-header');
  header.append(element('h2', undefined, title));
  if (onRight) header.append(onRight);
  return header;
}
