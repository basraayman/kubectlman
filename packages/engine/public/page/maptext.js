/*
  A drawing as text, for a README: a flowchart in Mermaid, which GitHub and GitLab draw themselves, or a
  table. It says what the drawing says, without the pods: those are other ones by tomorrow.
*/

import { howOf } from './mapabout.js';
import { factsOf, homesIn } from './mapdraw.js';
import { names } from './mapindex.js';
import { partsOf } from './mapparts.js';

/** What a thing is called and what it is, the way the drawing says it. */
function wordsFor(t) {
  if (t.kind === 'Outside') return ['outside'];
  if (t.away === 'outside') return [t.more || t.name, 'outside the cluster'];
  if (t.kind === 'Door') return [t.name, t.more || 'front door'];
  return [t.name, t.gone ? "isn't there" : t.lost ? t.kind + ', finds no pods' : t.away ? t.more : t.kind];
}

/** Words in a flowchart. What isn't plain goes in as a number, because it can mean something there, and a path can have anything in it. */
const quoted = (...words) => '"' + words.map((w) => w.replace(/\s+/g, ' ').replace(/[^\p{L}\p{N} ./,()=+@_'-]/gu, (c) => `#${c.codePointAt(0)};`)).join('<br>') + '"';

/** For each kind of line how it starts, when there are words on it, and how it ends. */
const ARROWS = { way: ['--', '-->'], uses: ['--', '-->'], call: ['-.', '.->'], blocked: ['-.', '.-x'], nobody: ['-.', '.-x'] };
const WHY = { blocked: 'a rule blocks it', nobody: 'nobody answers' };
const MEANS = {
  way: 'Solid lines are the way in.', uses: "Solid lines go to what something uses, or to what it's for.", call: 'Dotted lines go to what is named in its settings.',
  blocked: 'A cross means that nothing gets through.', nobody: 'A cross means that nothing gets through.',
};

/** What stands on a line: the paths that go there, how it is used, the protocol and port, and why nothing gets through. */
function labelOf(of, look) {
  const hosts = new Set(of.map((l) => l.host)), paths = of.filter((l) => l.how === 'route').map((l) => (hosts.size > 1 && l.host ? l.host : '') + (l.as || '/'));
  const uses = of.filter((l) => l.how === 'uses').map((l) => howOf(l));
  return [names(paths, 2), names([...new Set(uses)], 2), ...new Set(of.map((l) => l.label)), WHY[look]].filter(Boolean).join(', ');
}

/** With one in the middle, not every line in the drawing is one in the map: who a rule for everything is for, who was meant, and what makes a pod. */
function besideMap(t, middle) {
  const isMeant = (s, who) => s.lost?.meant !== undefined && [who.id, who.of].includes(s.lost.meant);
  if (t.all) return { from: t, to: middle, look: 'uses', words: 'for everything here' };
  if (isMeant(t, middle)) return { from: t, to: middle, look: 'nobody', words: 'looks for ' + t.lost.asks };
  if (isMeant(middle, t)) return { from: middle, to: t, look: 'nobody', words: 'looks for ' + middle.lost.asks };
  return middle.of === t.id ? { from: t, to: middle, look: 'uses', words: 'makes it' } : null;
}

/** Everything that stands on its own, with the lines between them, and what those mean. What faded is not in it. */
export function flowOf({ svg, map: { index }, middle }, faded) {
  const out = new Set(faded), homes = homesIn(svg), homeOf = (id) => index.thing(homes.get(id)?.dataset.id), seen = [...svg.children].filter((n) => !out.has(n));
  const all = seen.filter((n) => n.dataset.id).map((n) => index.thing(n.dataset.id));
  const lines = [
    ...seen.filter((n) => n.dataset.from).map(factsOf).map(({ of, look }) => ({ from: homeOf(of[0].from), to: homeOf(of[0].to), look, words: labelOf(of, look) })).filter(({ from, to }) => from && to),
    ...(middle ? all.map((t) => besideMap(t, middle)).filter(Boolean) : []),
  ];
  const ends = new Set(lines.flatMap(({ from, to }) => [from, to])), keys = new Map(), taken = new Set();
  // With one in the middle, what has no line to it is one of its pods.
  for (const t of new Set([...all.filter((one) => !middle || one === middle || ends.has(one)), ...ends])) {
    // It starts with the kind, because a name alone can be a word of Mermaid's own, like `style`.
    const plainKey = t.id.replace(/\W+/g, '_');
    let key = plainKey;
    for (let nr = 2; taken.has(key); nr++) key = plainKey + '_' + nr;
    taken.add(key);
    keys.set(t, key);
  }
  const box = (t) => (t.kind === 'Outside' ? `((${quoted(...wordsFor(t))}))` : `[${quoted(...wordsFor(t))}]`);
  const arrow = ({ look, words }) => { const [start, end] = ARROWS[look]; return words ? `${start} ${quoted(words)} ${end}` : end.replace(/^\./, '-.'); };
  return {
    text: ['```mermaid', 'flowchart LR', ...[...keys].map(([t, key]) => `  ${key}${box(t)}`), ...lines.map((l) => `  ${keys.get(l.from)} ${arrow(l)} ${keys.get(l.to)}`), '```'].join('\n'),
    means: [...new Set(Object.keys(MEANS).filter((look) => lines.some((l) => l.look === look)).map((look) => MEANS[look]))].join(' '),
  };
}

/** What would mean something in Markdown means nothing in a name. An underscore only does at the end of a word, and two dollars are a formula on GitHub, also with something in front of them. */
export const plain = (words) => words.replace(/\s+/g, ' ').replace(/[\\|*`<>[\]~&]|(?<!\w)_|_(?!\w)/g, '\\$&').replace(/\$/g, '&#36;');

/** The parts: a row for each one that runs, and under it what belongs to none of them. */
export function tableOf({ map: { index, order } }, faded) {
  const out = new Set((faded || []).map((n) => n.dataset.id)), isIn = (id) => !out.has(id);
  const { bands, boxes, rest } = partsOf(index, order), cell = (all) => all.map(plain).join('<br>');
  const chips = (all) => all.filter((c) => isIn(c.id)).map((c) => c.said);
  const row = (cells) => '| ' + cells.join(' | ') + ' |';
  const text = [
    row(['What runs', 'Way in', 'Settings and storage of its own', 'Rules for it', 'Used by several']), row(Array(5).fill('---')),
    ...bands.filter(({ r }) => isIn(r.id)).map(({ r, groups }) => row([`**${plain(r.name)}**<br>${plain(r.kind)}`, ...groups.map((all) => cell(chips(all))),
      cell(boxes.filter((b) => isIn(b.t.id)).flatMap((b) => b.users.filter((u) => u.r === r).map((u) => `${b.t.kind} ${b.t.name}` + (u.how ? ` (${u.how})` : ''))))])),
    ...rest.map(([words, all]) => [words, chips(all)]).filter(([, all]) => all.length > 0).map(([words, all]) => `\n**${words}:** ${all.map(plain).join(', ')}`),
  ].join('\n');
  return { text, means: '' };
}
