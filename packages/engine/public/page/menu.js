/*
  One menu, for every row that has more than one thing you can do to it.

  It is appended to the BODY and positioned from the anchor's own rectangle, not nested in the
  row: the rail is a scrolling box with `overflow: auto`, and a menu inside one is clipped at its
  edge -- which at a 180px rail is most of the menu. Positioned, it can also be wider than the
  rail it came from, which is the point of having it at a narrow width at all.
*/

import { el } from './dom.js';

let openMenuNode = null;

function closeMenu() {
  if (!openMenuNode) return;
  const { node, anchor } = openMenuNode;
  openMenuNode = null;
  node.remove();
  if (anchor && anchor.isConnected) anchor.setAttribute('aria-expanded', 'false');
}

/**
 * Open this menu under this button, or close it when it is the one already open. Without a button it opens at
 * this point. An item that is null is a line between two groups.
 */
export function openMenu(button, items, at) {
  const mine = button && openMenuNode && openMenuNode.anchor === button;
  closeMenu();
  if (mine) return;
  const menu = el('div', 'menu');
  menu.setAttribute('role', 'menu');
  const goBack = () => { closeMenu(); if (button) button.focus(); };
  const buttons = [];
  for (const item of items) {
    if (!item) { if (menu.lastChild && menu.lastChild.nodeName !== 'HR') menu.append(el('hr')); continue; }
    const [text, run, cls] = item;
    const b = el('button', cls || null, text);
    b.setAttribute('role', 'menuitem');
    // It can open a menu of its own, and the same click on its way up would close that.
    b.addEventListener('click', (e) => { e.stopPropagation(); goBack(); run(); });
    menu.append(b);
    buttons.push(b);
  }
  menu.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); goBack(); return; }
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    const at = buttons.indexOf(document.activeElement);
    const next = ev.key === 'ArrowDown' ? at + 1 : at - 1;
    buttons[(next + buttons.length) % buttons.length].focus();
  });
  /*
    Measured, then placed. The menu's width is its content's, so computing a position from a
    guess at it put the last 20px off the right edge; and a row near the bottom of a long
    tree -- which is every row once the rail is scrolled -- opened a menu below the window.
    So: append it, read what the browser made of it, and clamp both axes to the viewport.
  */
  menu.style.visibility = 'hidden';
  document.body.append(menu);
  const box = button ? button.getBoundingClientRect() : { top: at.y, bottom: at.y, left: at.x, right: at.x };
  const size = menu.getBoundingClientRect();
  const below = box.bottom + 2;
  menu.style.top = Math.round(below + size.height <= window.innerHeight - 4
    ? below
    : Math.max(4, box.top - size.height - 2)) + 'px';
  menu.style.left = Math.round(
    Math.min(Math.max(4, button && button.classList.contains('more') ? box.right - size.width : box.left), window.innerWidth - size.width - 4),
  ) + 'px';
  menu.style.visibility = '';
  if (button) button.setAttribute('aria-expanded', 'true');
  openMenuNode = { node: menu, anchor: button };
  buttons[0].focus();
}

/**
 * A `⋯` button that opens a menu of actions.
 *
 * `items` is `[label, run, cls?]`. Every entry is a real button in a `role="menu"`, so the
 * keyboard reaches all of them: arrows move, Enter runs, Escape closes and puts focus back on
 * the control that opened it. A menu of divs would look the same and be unreachable.
 */
export function overflow(label, items) {
  const button = el('button', 'icon more', '⋯');
  button.title = 'More';
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  button.addEventListener('click', (e) => { e.stopPropagation(); openMenu(button, items); });
  return button;
}

// Anywhere else, and any scroll or resize, closes it: a menu positioned from a rectangle is in
// the wrong place the moment that rectangle moves.
document.addEventListener('click', (e) => {
  if (openMenuNode && !openMenuNode.node.contains(e.target)) closeMenu();
});
document.addEventListener('focusin', (e) => {
  if (openMenuNode && !openMenuNode.node.contains(e.target) && e.target !== openMenuNode.anchor) closeMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('resize', closeMenu);
// But not its own, when it's longer than the window.
window.addEventListener('scroll', (e) => { if (openMenuNode && !openMenuNode.node.contains(e.target)) closeMenu(); }, true);
