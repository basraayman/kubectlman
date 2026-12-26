/** What kubectl writes in a cell, and what that is worth when you put a column in order. */

const SECONDS = { y: 365 * 86_400, d: 86_400, h: 3600, m: 60, s: 1 };

/** How long `5m12s` or `3d4h` is, in seconds. Null for what is no time. */
export function secondsIn(text) {
  if (!/^(\d+[ydhms])+$/.test(text)) return null;
  return [...text.matchAll(/(\d+)([ydhms])/g)].reduce((all, [, n, unit]) => all + Number(n) * SECONDS[unit], 0);
}

/** And the other way round, the way kubectl writes it: the longer ago, the less precise. */
export function asAge(seconds) {
  const [s, m, h, d] = [1, 60, 3600, 86_400].map((unit) => Math.floor(seconds / unit));
  const two = (n, unit, rest, small) => n + unit + (rest === 0 ? '' : rest + small);
  if (s < 120) return s + 's';
  if (m < 10) return two(m, 'm', s % 60, 's');
  if (h < 3) return m + 'm';
  if (h < 8) return two(h, 'h', m % 60, 'm');
  if (h < 48) return h + 'h';
  if (d < 8) return two(d, 'd', h % 24, 'h');
  if (d < 730) return d + 'd';
  return d < 2920 ? two(Math.floor(d / 365), 'y', d % 365, 'd') : Math.floor(d / 365) + 'y';
}

/** Of `1/3` how much of it is there. Of nothing at all, everything is. */
function shareIn(text) {
  const m = /^(\d+)\/(\d+)$/.exec(text);
  return m && (Number(m[2]) === 0 ? 1 : Number(m[1]) / Number(m[2]));
}

const TIMES = { m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50 };
/** `250m`, `1Gi`, `12%` and any other number. */
function amountIn(text) {
  const m = /^(\d+(?:\.\d+)?)(m|k|[MGTP]|[KMGTP]i)?%?$/.exec(text);
  return m && Number(m[1]) * (m[2] ? TIMES[m[2]] : 1);
}

const words = new Intl.Collator('en', { numeric: true });

/**
 * The rows, by what they have in this column. A column is read in one way: the first that fits everything
 * in it, or else as words. What is `<none>` or empty stands at the end, whichever way round it is.
 * @param {{ cells: string[] }[]} rows
 */
export function inOrder(rows, at, down) {
  // Of `10 (3m ago)` the number.
  const texts = rows.map((row) => row.cells[at].replace(/ \(.*\)$/, ''));
  const says = (text) => !/^(<.*>|-?)$/.test(text);
  const read = [secondsIn, shareIn, amountIn].find((way) => texts.filter(says).every((text) => way(text) !== null));
  const all = rows.map((row, i) => ({ row, says: says(texts[i]), worth: read ? read(texts[i]) : texts[i] }));
  const compare = read ? (a, b) => a.worth - b.worth : (a, b) => words.compare(a.worth, b.worth);
  return all.sort((a, b) => Number(b.says) - Number(a.says) || (a.says ? compare(a, b) * (down ? -1 : 1) : 0)).map((one) => one.row);
}
