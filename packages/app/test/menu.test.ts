import { describe, expect, it } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import { menuTemplate, type Chord } from '../src/menu.js';

type Item = MenuItemConstructorOptions;
const flat = (items: Item[]): Item[] => items.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])]);

describe.each(['darwin', 'win32', 'linux'] as const)('the menu on %s', (platform) => {
  const pressed: Chord[] = [];
  const items = flat(menuTemplate(platform, 'kubectlman', (c) => pressed.push(c)));
  const labelled = (label: string): Item => items.find((i) => i.label === label)!;

  /** The page's own keys. The menu shows them, and choosing one presses it in the page. */
  it.each<[string, string, Chord]>([
    ['New Tab', 'CmdOrCtrl+T', { key: 'T' }],
    ['Close Tab', 'CmdOrCtrl+W', { key: 'W' }],
    ['Save', 'CmdOrCtrl+S', { key: 'S' }],
    ['Save As…', 'CmdOrCtrl+Shift+S', { key: 'S', shift: true }],
    ['Preferences…', 'CmdOrCtrl+,', { key: ',' }],
    ['Search', 'CmdOrCtrl+K', { key: 'K' }],
    ['Problems and Log', 'CmdOrCtrl+J', { key: 'J' }],
  ])('%s presses its key in the page', (label, accelerator, chord) => {
    pressed.length = 0;
    expect(labelled(label).accelerator).toBe(accelerator);
    (labelled(label).click as () => void)();
    expect(pressed).toEqual([chord]);
  });

  it('gives no key to two things, and none of the page’s to a window that would close', () => {
    // These three bring a Close item on Ctrl+W or ⌘W along with them.
    expect(items.filter((i) => i.role === 'fileMenu' || (platform !== 'darwin' && i.role === 'windowMenu'))).toEqual([]);
    const close = items.filter((i) => i.role === 'close');
    expect(close.map((i) => i.accelerator)).toEqual(['CmdOrCtrl+Shift+W']);
    const keys = items.flatMap((i) => i.accelerator ?? []);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('can still make everything bigger, which the stock View menu did', () => {
    expect(items.flatMap((i) => i.role ?? [])).toEqual(expect.arrayContaining(['zoomIn', 'zoomOut', 'resetZoom', 'togglefullscreen', 'reload', 'toggleDevTools']));
  });

  it('has a way to quit', () => {
    expect(items.some((i) => i.role === 'quit')).toBe(true);
  });
});
