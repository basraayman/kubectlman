/**
 * The menu, as data. Not Electron's stock File menu, whose ⌘W closes the window: here it closes a tab.
 *
 * Tabs, saving, the panel and Preferences belong to the page, and the page has no bridge to this process on
 * purpose. So an item for one of them presses its key in the page, which handles it as it would the
 * keyboard's. Whether the menu or the page gets a keystroke first then makes no difference.
 */

import type { MenuItemConstructorOptions } from 'electron';

/** A letter with ⌘, or with Ctrl anywhere but on a Mac. */
export interface Chord { key: string; shift?: true }

type Item = MenuItemConstructorOptions;
const line: Item = { type: 'separator' };

export function menuTemplate(platform: NodeJS.Platform, name: string, press: (chord: Chord) => void): Item[] {
  const mac = platform === 'darwin';
  const inPage = (label: string, chord: Chord): Item => ({
    label,
    accelerator: `CmdOrCtrl+${chord.shift ? 'Shift+' : ''}${chord.key}`,
    click: () => press(chord),
  });
  const preferences = inPage('Preferences…', { key: ',' });
  return [
    ...(mac ? [{
      label: name,
      submenu: [{ role: 'about' }, line, preferences, line, { role: 'services' }, line,
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, line, { role: 'quit' }],
    } satisfies Item] : []),
    {
      label: 'File',
      submenu: [
        inPage('New Tab', { key: 'T' }), line,
        inPage('Save', { key: 'S' }), inPage('Save As…', { key: 'S', shift: true }), line,
        inPage('Close Tab', { key: 'W' }), { role: 'close', accelerator: 'CmdOrCtrl+Shift+W' },
        ...(mac ? [] : [line, preferences, line, { role: 'quit' } satisfies Item]),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        inPage('Search', { key: 'K' }), inPage('Problems and Log', { key: 'J' }), line,
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, line,
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, line, { role: 'togglefullscreen' },
      ],
    },
    // The stock one has a Close on Ctrl+W everywhere but on a Mac.
    mac ? { role: 'windowMenu' } : { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
  ];
}
