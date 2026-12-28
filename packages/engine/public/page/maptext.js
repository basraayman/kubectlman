/*
  A drawing as text, for a README: a flowchart in Mermaid, which GitHub and GitLab draw themselves, or a
  table. It says what the drawing says, without the pods: those are other ones by tomorrow.
*/

import { howOf } from './mapabout.js';
import { gridOf, leadOf, portsOf } from './mapaccess.js';
import { factsOf, homesIn } from './mapdraw.js';
import { names, sayPorts } from './mapindex.js';
import { partsOf } from './mapparts.js';
import { whyOf } from './mapplacement.js';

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
const ARROWS = { way: ['--', '-->'], uses: ['--', '-->'], runs: ['--', '-->'], call: ['-.', '.->'], blocked: ['-.', '.-x'], nobody: ['-.', '.-x'] };
const WHY = { blocked: 'a rule blocks it', nobody: 'nobody answers' };
const MEANS = {
  way: 'Solid lines are the way in.', uses: "Solid lines go to what something uses, or to what it's for.", runs: 'Solid lines go to what runs there.', call: 'Dotted lines go to what is named in its settings.',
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
  const things = seen.filter((n) => n.dataset.id).map((n) => index.thing(n.dataset.id));
  // A list of addresses is only there to say something, so that goes with the words below it.
  const isTold = (t) => !middle && t.list !== undefined, all = things.filter((t) => !isTold(t));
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
  // A Service that's only for this one is drawn on top of it, so it has no box of its own.
  const onTop = (t) => [...homes.keys()].map((id) => index.thing(id)).filter((s) => s && s !== t && s.kind === 'Service' && homeOf(s.id) === t)
    .map((s) => 'Service' + (s.name === t.name ? '' : ' ' + s.name) + ', ' + sayPorts(s));
  const box = (t) => (t.kind === 'Outside' ? `((${quoted(...wordsFor(t))}))` : `[${quoted(...wordsFor(t), ...onTop(t))}]`);
  const arrow = ({ look, words }) => { const [start, end] = ARROWS[look]; return words ? `${start} ${quoted(words)} ${end}` : end.replace(/^\./, '-.'); };
  return {
    text: ['```mermaid', 'flowchart LR', ...[...keys].map(([t, key]) => `  ${key}${box(t)}`), ...lines.map((l) => `  ${keys.get(l.from)} ${arrow(l)} ${keys.get(l.to)}`), '```'].join('\n'),
    means: [...new Set(Object.keys(MEANS).filter((look) => lines.some((l) => l.look === look)).map((look) => MEANS[look])), ...things.filter(isTold).map((t) => plain(t.list))].join(' '),
  };
}

/** What would mean something in Markdown means nothing in a name. An underscore only does at the end of a word, and two dollars are a formula on GitHub, also with something in front of them. */
export const plain = (words) => words.replace(/\s+/g, ' ').replace(/[\\|*`<>[\]~&]|(?<!\w)_|_(?!\w)/g, '\\$&').replace(/\$/g, '&#36;');

const row = (cells) => '| ' + cells.join(' | ') + ' |';

/** Who may talk to whom, and under it what has a card. What isn't drawn bright is left out, but a box says what is so. */
export function gridText({ svg, map: { index, order } }, faded) {
  const out = new Set((faded || []).map((n) => factsOf(n).id)), { rows, columns } = gridOf(index, order), marks = new Set();
  const says = { needed: (port) => port, open: (port) => `(${port})`, blocked: (port) => `✕ ${port}`, shut: () => '' };
  const there = columns.map((end) => !out.has('to ' + end.id)), some = (list) => list.filter((_, i) => there[i]);
  const table = rows.filter(({ end }) => !out.has(end.id)).map(({ end, cells }) => row([`**${plain(end.name)}**` + (end.more ? '<br>' + plain(end.more) : ''),
    ...some(cells).map((cell) => { if (cell) marks.add(cell.is); return cell ? says[cell.is](portsOf(cell)) : '–'; })]));
  const cards = [...svg.querySelectorAll('.card')].filter((n) => !(faded || []).includes(n)).map((n) => factsOf(n).card).map(({ title, says: why, fixes }) => {
    const lead = leadOf(fixes).slice(0, -1), many = fixes.length > 1;
    const lines = fixes.map(({ name, where, yaml }) => `${many ? '' : lead + ', '}${name ? (many ? 'As ' : 'as ') + plain(where) : (many ? 'In ' : 'in ') + plain(where)}:\n\n  \`\`\`yaml\n${yaml.replace(/^/gm, '  ')}\n  \`\`\``);
    return [`- **${plain(title)}.** ${plain(why)}${many ? ` ${lead}.` : ''}${lines.length > 0 ? ' ' + lines.join('\n\n  ') : ''}`];
  });
  const means = { needed: 'A port is allowed and needed.', open: 'One in brackets is allowed, but nothing seems to need it.', blocked: 'A cross means that a rule blocks it.', shut: "Where there is nothing, it's closed." };
  return {
    text: [[row(['from ↓ to →', ...some(columns).map((end) => plain(end.name))]), row(Array(some(columns).length + 1).fill('---')), ...table].join('\n'), ...(cards.length > 0 ? [cards.join('\n')] : [])].join('\n\n'),
    means: Object.entries(means).filter(([is]) => marks.has(is)).map(([, words]) => words).join(' '),
  };
}

/** Where everything runs: a row for each node, the rules for where, and why something waits. What faded isn't in it. */
export function placeText({ svg, map: { index } }, faded) {
  const out = new Set(faded), bright = (/** @type {ParentNode} */ from, selector) => [...from.querySelectorAll(selector)].filter((n) => !out.has(n)), nodes = new Map(index.placement.nodes.map((n) => [n.id, n]));
  const drawn = bright(svg, '[data-id^="Node/"]').map((n) => ({ node: nodes.get(n.dataset.id), on: bright(n, '[data-id]').map((one) => one.dataset.id) }));
  const known = [{ head: 'Zone', of: ({ zone }) => plain(zone ?? '') }, { head: 'CPU', of: ({ cpu }) => percent(cpu) }, { head: 'Memory', of: ({ memory }) => percent(memory) }].filter(({ of }) => drawn.some(({ node }) => of(node) !== ''));
  const table = (heads, rows) => [row(heads), row(Array(heads.length).fill('---')), ...rows.map(row)].join('\n');
  const runsOn = ({ node, on }) => on.map((id) => { const { pods } = node.on.find((one) => one.id === id); return plain(index.thing(id).name) + (pods.length > 1 ? ` (${pods.length})` : ''); }).join(', ');
  const rules = bright(svg, '[data-id]').map((n) => factsOf(n).rule).filter(Boolean), waits = bright(svg, '[data-id]').map((n) => factsOf(n).waits).filter(Boolean);
  const more = [...svg.children].filter((n) => n.tagName === 'text' && n.textContent.startsWith('And ')).map((n) => plain(n.textContent));
  return {
    text: [
      ...(drawn.length > 0 ? [table(['Node', ...known.map(({ head }) => head), 'What runs on it'], drawn.map((d) => [`**${plain(d.node.name)}**` + [d.node.off, d.node.only].filter(Boolean).map((words) => '<br>' + plain(words)).join(''), ...known.map(({ of }) => of(d.node)), runsOn(d)]))] : []), ...more,
      ...(waits.length > 0 ? [waits.map((wait) => `- **${wait.pods.length === 1 ? 'A pod' : wait.pods.length + ' pods'} of ${plain(index.thing(wait.id).name)} ${wait.pods.length === 1 ? 'waits' : 'wait'} for a node.** ${plain(whyOf(wait))}`).join('\n')] : []),
      ...(rules.length > 0 ? [table(['What runs', 'Rule for where'], rules.map(({ name, words }) => [`**${plain(name)}**`, plain(words)]))] : []),
    ].join('\n\n'),
    means: '',
  };
}
const percent = (part) => (part === undefined ? '' : Math.round(part * 100) + '%');

/** The parts: a row for each one that runs, and under it what belongs to none of them. */
export function tableOf({ map: { index, order } }, faded) {
  const out = new Set((faded || []).map((n) => n.dataset.id)), isIn = (id) => !out.has(id);
  const { bands, boxes, rest } = partsOf(index, order), cell = (all) => all.map(plain).join('<br>');
  const chips = (all) => all.filter((c) => isIn(c.id)).map((c) => c.said);
  const text = [
    row(['What runs', 'Way in', 'Settings and storage of its own', 'Rules for it', 'Used by several']), row(Array(5).fill('---')),
    ...bands.filter(({ r }) => isIn(r.id)).map(({ r, groups }) => row([`**${plain(r.name)}**<br>${plain(r.kind)}`, ...groups.map((all) => cell(chips(all))),
      cell(boxes.filter((b) => isIn(b.t.id)).flatMap((b) => b.users.filter((u) => u.r === r).map((u) => `${b.t.kind} ${b.t.name}` + (u.how ? ` (${u.how})` : ''))))])),
    ...rest.map(([words, all]) => [words, chips(all)]).filter(([, all]) => all.length > 0).map(([words, all]) => `\n**${words}:** ${all.map(plain).join(', ')}`),
  ].join('\n');
  return { text, means: '' };
}
