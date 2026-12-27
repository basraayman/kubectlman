/*
  Where everything goes in a drawing you read from left to right. Only arithmetic: boxes with a
  height and the lines between them go in, a column and a top for every box come out.

  The steps are the usual ones for such a drawing. A box goes to the right of whoever calls it. A
  line that passes a column gets a lane in it, and a lane takes up room like a box does, so nothing
  ends up on top of a line. Every column is put in the order in which the fewest lines cross. Then
  everything moves as close to what it is connected to as it can without changing that order.
*/

/** How high a lane is, and the room between it and a box. */
const LANE = 16, ROOM = 10;
/** How far apart lines start on the side of a box, where their labels are, and how far apart they end. */
const STARTS = 18, ENDS = 9;

/** The same things, by what `key` says of them. */
export function groupBy(list, key) {
  const groups = new Map();
  for (const one of list) {
    const k = key(one);
    if (groups.has(k)) groups.get(k).push(one); else groups.set(k, [one]);
  }
  return groups;
}

/** What is connected, together: the part with the outside first, then the biggest. */
function partsOf(boxes, lines) {
  const byId = new Map(boxes.map((box) => [box.id, box])), near = new Map(boxes.map((box) => [box.id, []]));
  for (const { from, to } of lines) if (near.has(from) && near.has(to)) { near.get(from).push(to); near.get(to).push(from); }
  const parts = [], seen = new Set();
  for (const { id } of boxes) {
    if (seen.has(id)) continue;
    // It goes on with what is added on the way, so neighbours end up near each other.
    const part = new Set([id]);
    for (const one of part) for (const next of near.get(one)) part.add(next);
    for (const one of part) seen.add(one);
    parts.push([...part].map((one) => byId.get(one)));
  }
  const outside = (part) => Number(part.some((box) => box.column !== undefined));
  return parts.sort((a, b) => outside(b) - outside(a) || b.length - a.length);
}

/** Everybody, with callers before what they call. When they call each other in a circle, somebody is first. */
function inOrder(starts, calls) {
  const order = [], seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    calls.get(id).forEach(visit);
    order.unshift(id);
  };
  starts.forEach(visit);
  return order;
}

/**
 * The calls without the ones that have to go back, because they'd close a circle. First come the ones
 * from who calls a lot to what is called a lot. So what everybody calls ends up behind them, also when
 * it calls one of them itself.
 */
function withoutCircles(order, calls, calledBy) {
  const circles = new Set(order), within = (list) => list.filter((id) => circles.has(id));
  // Whoever nobody calls isn't in one, and what calls nobody isn't either.
  for (let before = -1; before !== circles.size;) {
    before = circles.size;
    for (const id of circles) if (within(calls.get(id)).length === 0 || within(calledBy.get(id)).length === 0) circles.delete(id);
  }
  if (circles.size === 0) return calls;
  const kept = new Map(order.map((id) => [id, circles.has(id) ? calls.get(id).filter((to) => !circles.has(to)) : calls.get(id)]));
  const leadsTo = (from, to) => {
    const seen = new Set([from]);
    // It goes on with what is added on the way.
    for (const id of seen) { if (id === to) return true; for (const next of within(kept.get(id))) seen.add(next); }
    return false;
  };
  const weight = new Map([...circles].map((id) => [id, within(calls.get(id)).length - within(calledBy.get(id)).length]));
  const all = [...circles].flatMap((from) => within(calls.get(from)).map((to) => ({ from, to, weight: weight.get(from) - weight.get(to) })));
  for (const { from, to } of all.sort((a, b) => b.weight - a.weight)) if (!leadsTo(to, from)) kept.get(from).push(to);
  return kept;
}

/** The columns of one part. */
function columnsIn(part, lines, first) {
  const at = new Map(part.filter((box) => box.column !== undefined).map((box) => [box.id, box.column]));
  const ids = part.map((box) => box.id), nobody = () => new Map(ids.map((id) => [id, []]));
  const [all, callers, calledBy] = [nobody(), nobody(), nobody()];
  for (const { from, to } of lines) if (all.has(from) && all.has(to) && from !== to && !at.has(to)) { all.get(from).push(to); callers.get(to).push(from); }
  const starts = [...at.keys(), ...ids.filter((id) => callers.get(id).length === 0), ...ids];
  // A line that goes back says nothing about where something has to be.
  const calls = withoutCircles(inOrder(starts, all), all, callers), order = inOrder(starts, calls);
  for (const [from, list] of calls) for (const to of list) calledBy.get(to).push(from);

  const least = at.size > 0 ? Math.min(...at.values()) + 1 : first;
  const free = ids.filter((id) => !at.has(id));
  const placed = (ids) => ids.filter((id) => at.has(id)).map((id) => at.get(id));
  /** From what has a place to all it leads to, then to all that leads there, until that finds nothing more. */
  const spread = () => {
    for (let before = -1; before !== at.size;) {
      before = at.size;
      for (const id of order) {
        const before = placed(calledBy.get(id));
        if (!at.has(id) && before.length > 0) at.set(id, Math.max(first, ...before.map((column) => column + 1)));
      }
      for (const id of [...order].reverse()) {
        const next = placed(calls.get(id));
        if (!at.has(id) && next.length > 0) at.set(id, Math.min(...next) - 1);
      }
    }
  };
  spread();
  for (const id of free) if (!at.has(id)) { at.set(id, first); spread(); }
  // Nothing goes in the column of the outside, or before the first one.
  const short = least - Math.min(...free.map((id) => at.get(id)));
  if (short > 0) for (const id of free) at.set(id, at.get(id) + short);
  return at;
}

/**
 * The column of every box. Those that name one stay there, what they lead to starts at `first`, and
 * everything is right of whoever calls it. What nothing leads to from there, such as a CronJob, goes
 * just before what it calls. Then it doesn't push anything away.
 */
export const columnsOf = (boxes, lines, first = 0) => new Map(partsOf(boxes, lines).flatMap((part) => [...columnsIn(part, lines, first)]));

/**
 * Tops for boxes in a column that each want to be somewhere, in the order they are in and with none
 * on top of another. The ones that are in each other's way move as one, to the middle of what they want.
 */
export function stack(items) {
  const blocks = [];
  for (const { want, height, weight } of items) {
    let block = { sum: want * weight, weight, height, count: 1 };
    for (let last = blocks.at(-1); last && last.sum / last.weight + last.height > block.sum / block.weight; last = blocks.at(-1)) {
      blocks.pop();
      block = { sum: last.sum + block.sum - block.weight * last.height, weight: last.weight + block.weight,
        height: last.height + block.height, count: last.count + block.count };
    }
    blocks.push(block);
  }
  const tops = [];
  for (const { sum, weight, count } of blocks) {
    let top = sum / weight;
    for (let i = 0; i < count; i++) { tops.push(top); top += items[tops.length - 1].height; }
  }
  return tops;
}

/**
 * In how many columns `n` of them show best in a window, which is about 1000 by 480. `size` says how wide and how
 * high the drawing gets with that many. It isn't blown up to fill a window, so a few go next to each other. A long
 * list gets no wider than you can read all of it, so that you only have to go down. And where it makes no
 * difference the rows are equally long, as far as that goes.
 */
export function bestColumns(n, size) {
  let [best, biggest] = [n, 0];
  for (let columns = n; columns > 0; columns--) {
    const [wide, high] = size(columns), shown = wide > 2000 ? 1 / wide : Math.min(1.15, 1000 / wide, 480 / high), isSame = Math.ceil(n / columns) === Math.ceil(n / best);
    if (shown > biggest || (shown === biggest && isSame)) [best, biggest] = [columns, shown];
  }
  return best;
}

/** The two sides of a box: which pieces of lines are there, which end of them is its own, and which is the other. */
const SIDES = [['before', 'right', 'left'], ['after', 'left', 'right']];
/** Where the end of a piece is in its column, for the order: at which box, and how far down that one. */
const placeOf = (end) => end.node.place + end.base / (end.node.height + 1);

/** How many of the pieces between two columns cross. */
function crossingsOf(pieces) {
  const ends = pieces.map((piece) => [placeOf(piece.left), placeOf(piece.right)]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const seen = [];
  let count = 0;
  for (const [, right] of ends) {
    let low = 0, high = seen.length;
    while (low < high) { const middle = (low + high) >> 1; if (seen[middle] > right) high = middle; else low = middle + 1; }
    count += seen.length - low;
    seen.splice(low, 0, right);
  }
  return count;
}

/** Put every column in the order that has the fewest crossings. */
function sortColumns(columns) {
  const number = (column) => column.forEach((node, i) => { node.place = i; });
  const total = () => columns.reduce((sum, column) => sum + crossingsOf(column.flatMap((node) => node.after)), 0);
  columns.forEach(number);
  let best = { count: total(), columns: columns.map((column) => [...column]) };
  for (let round = 0; round < 16 && best.count > 0; round++) {
    // To the right by what is left of it, and back by what is right of it.
    const [side, , other] = SIDES[round % 2];
    for (const column of side === 'before' ? columns : [...columns].reverse()) {
      const middle = new Map();
      for (const node of column) {
        const others = node[side].map((piece) => placeOf(piece[other]));
        if (others.length > 0) middle.set(node, others.reduce((a, b) => a + b) / others.length);
      }
      const sorted = [...middle.keys()].sort((a, b) => middle.get(a) - middle.get(b));
      let next = 0;
      column.forEach((node, i) => { if (middle.has(node)) column[i] = sorted[next++]; });
      number(column);
    }
    const count = total();
    if (count < best.count) best = { count, columns: columns.map((column) => [...column]) };
  }
  best.columns.forEach((column, i) => { columns[i] = column; number(column); });
}

/** Lines that share a place on a side of a box, next to each other in the order of where they go. */
function spreadEnds(nodes) {
  for (const node of nodes) {
    for (const [side, own, other] of SIDES) {
      for (const pieces of groupBy(node[side], (piece) => piece[own].role + piece[own].base).values()) {
        pieces.sort((a, b) => placeOf(a[other]) - placeOf(b[other]));
        const { base, step, room } = pieces[0][own];
        const apart = Math.min(step, room / Math.max(1, pieces.length - 1));
        pieces.forEach((piece, i) => { piece[own].y = base + (i - (pieces.length - 1) / 2) * apart; });
      }
    }
  }
}

/** Give everything a top, as close to what it is connected to as the order allows. */
function setHeights(columns, gap) {
  const space = (node, next) => (node.lane && next.lane ? 0 : node.lane || next.lane ? ROOM : gap);
  const heights = columns.map((column) => column.map((node, i) => node.height + (i + 1 < column.length ? space(node, column[i + 1]) : 0)));
  const settle = (column, nr) => {
    const wants = column.map((node, i) => {
      let sum = 0, weight = 0;
      for (const [side, own, other] of SIDES) {
        for (const piece of node[side]) {
          sum += piece.weight * (piece[other].node.top + piece[other].y - piece[own].y);
          weight += piece.weight;
        }
      }
      return { want: weight > 0 ? sum / weight : node.top, weight: weight || 1, height: heights[nr][i] };
    });
    stack(wants).forEach((top, i) => { column[i].top = top; });
  };
  columns.forEach((column, nr) => { let top = 0; column.forEach((node, i) => { node.top = top; top += heights[nr][i]; }); });
  // One column after the other, there and back, until nothing moves much any more.
  for (let i = 0; i < 12; i++) {
    columns.forEach(settle);
    for (let nr = columns.length - 1; nr >= 0; nr--) settle(columns[nr], nr);
  }
  // On whole pixels, and still not on top of each other.
  columns.forEach((column, nr) => {
    let free = -Infinity;
    column.forEach((node, i) => { node.top = Math.max(Math.round(node.top), free); free = node.top + heights[nr][i]; });
  });
}

/**
 * The whole drawing.
 *
 * A box with a `column` stays in that one, and `out` is the part of its side where lines may start.
 * A line says where it `leaves` the one and `lands` on the other if that is a fixed place.
 *
 * Out come the column and top of every box, and for every line where it leaves and lands, seen from
 * the top of its box, and the lanes it goes through. A line `back` runs from right to left.
 *
 * @param {{ id: string, height: number, column?: number, out?: number[] }[]} boxes
 * @param {{ from: string, to: string, leaves?: number, lands?: number }[]} lines
 * @returns {{ columns: Map<string, number>, tops: Map<string, number>, height: number,
 *   ways: Map<any, { leaves: number, lands: number, back: boolean, lanes: { column: number, y: number }[] }> }}
 */
export function arrange(boxes, lines, { first = 0, gap = 26 } = {}) {
  const columns = new Map(), tops = new Map(), ways = new Map(), free = [];
  for (const part of partsOf(boxes, lines)) {
    for (const [id, column] of columnsIn(part, lines, first)) columns.set(id, column);
    const boxOf = new Map(part.map(({ id, height, out = [0, height] }) => [id, nodeIn(columns.get(id), height, out)]));
    const nodes = [...boxOf.values()], mine = new Map();
    for (const line of lines) {
      const from = boxOf.get(line.from), to = boxOf.get(line.to);
      if (from && to && from !== to) mine.set(line, lay(line, from, to, nodes));
    }

    const own = [...groupBy(nodes, (node) => node.column)].sort(([a], [b]) => a - b).map(([, column]) => column);
    sortColumns(own);
    spreadEnds(nodes);
    setHeights(own, gap);
    // As far up as it fits under what is there.
    const by = nodes.reduce((most, node) => Math.max(most, (free[node.column] ?? 0) - node.top), -Infinity);
    for (const node of nodes) node.top += by;
    for (const node of nodes) free[node.column] = Math.max(free[node.column] ?? 0, node.top + node.height + gap);

    for (const [id, node] of boxOf) tops.set(id, node.top);
    for (const [line, { leaves, lands, lanes, back }] of mine) {
      ways.set(line, { leaves: leaves.y, lands: lands.y, back, lanes: lanes.map((lane) => ({ column: lane.column, y: lane.top + LANE / 2 })) });
    }
  }
  return { columns, tops, ways, height: Math.max(0, ...free.filter((y) => y !== undefined).map((y) => y - gap)) };
}

const nodeIn = (column, height, out, lane = false) => ({ column, height, out, lane, top: 0, place: 0, before: [], after: [] });

/** Cut a line in pieces that go from one column to the next, with a lane in the ones it passes. */
function lay(line, from, to, nodes) {
  const room = from.out[1] - from.out[0];
  const leaves = { node: from, role: 'leaves', base: line.leaves ?? from.out[0] + room / 2, step: STARTS, room, y: 0 };
  const lands = { node: to, role: 'lands', base: line.lands ?? to.height / 2, step: ENDS, room: to.height / 2, y: 0 };
  leaves.y = leaves.base;
  lands.y = lands.base;
  const back = to.column < from.column, lanes = [];
  const [start, end] = back ? [lands, leaves] : [leaves, lands];
  let left = start;
  for (let column = start.node.column + 1; column <= end.node.column; column++) {
    let right = end;
    if (column < end.node.column) {
      const lane = nodeIn(column, LANE, [0, LANE], true);
      lanes.push(lane);
      nodes.push(lane);
      right = { node: lane, role: 'lane', base: LANE / 2, step: 0, room: 0, y: LANE / 2 };
    }
    // A long line stays straight before a short one does.
    const piece = { left, right, weight: left.node.lane && right.node.lane ? 8 : left.node.lane || right.node.lane ? 2 : 1 };
    left.node.after.push(piece);
    right.node.before.push(piece);
    left = right;
  }
  return { leaves, lands, back, lanes: back ? lanes.reverse() : lanes };
}
