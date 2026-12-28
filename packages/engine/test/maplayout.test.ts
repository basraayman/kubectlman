import { describe, expect, it } from 'vitest';
import { arrange, bestColumns, columnsOf, stack } from '../public/page/maplayout.js';
import { work } from './work.js';

type Line = { from: string; to: string; leaves?: number; lands?: number };
/** `a>b` is a line from one to the other. */
const lines = (...pairs: string[]): Line[] => pairs.map((p) => { const [from, to] = p.split('>'); return { from: from!, to: to! }; });
const boxes = (ids: string, height = 100) => ids.split(' ').map((id) => { const [name, column] = id.split('@'); return { id: name!, height, ...(column !== undefined && { column: Number(column) }) }; });
const columns = (ids: string, all: Line[], first?: number) => Object.fromEntries(columnsOf(boxes(ids), all, first));

describe('in which column something goes', () => {
  it('is right of everybody who calls it', () => {
    expect(columns('web cart redis', lines('web>cart', 'cart>redis', 'web>redis'))).toEqual({ web: 0, cart: 1, redis: 2 });
  });

  it('starts after what comes in from outside', () => {
    expect(columns('outside@0 shop@1 web cart', lines('outside>shop', 'shop>web', 'web>cart'), 2)).toEqual({ outside: 0, shop: 1, web: 2, cart: 3 });
    // The way in goes to both, and one of them calls the other.
    expect(columns('outside@0 shop@1 web api', lines('outside>shop', 'shop>api', 'shop>web', 'web>api'), 2)).toEqual({ outside: 0, shop: 1, web: 2, api: 3 });
  });

  it('is just before what it calls when nothing from outside gets to it, so that it pushes nothing away', () => {
    const all = lines('outside>web', 'web>cart', 'cart>db', 'report>db', 'nightly>report', 'warm-up>web');
    expect(columns('outside@0 web cart db report nightly warm-up', all, 2)).toEqual({ outside: 0, web: 2, cart: 3, db: 4, report: 3, nightly: 2, 'warm-up': 1 });
    // What only that one calls comes after it.
    expect(columns('outside@0 web db worker queue', lines('outside>web', 'web>db', 'worker>db', 'worker>queue'), 2)).toEqual({ outside: 0, web: 2, db: 3, worker: 2, queue: 3 });
  });

  it('is never the column of the outside', () => {
    expect(columns('outside@0 web warm-up nightly', lines('outside>web', 'warm-up>web', 'nightly>warm-up'), 2)).toEqual({ outside: 0, nightly: 1, 'warm-up': 2, web: 3 });
  });

  it('starts at the first when it has nothing to do with the outside', () => {
    expect(columns('outside@0 web job db', lines('outside>web', 'job>db'), 2)).toEqual({ outside: 0, web: 2, job: 2, db: 3 });
    // The longest way there is comes first, and who else calls something on it goes just before that.
    expect(columns('job web cart db', lines('job>db', 'web>cart', 'cart>db'))).toEqual({ web: 0, cart: 1, db: 2, job: 1 });
  });

  it('is behind everybody for what everybody calls, also when that calls one of them', () => {
    // A collector gets something from all of them, and asks the first one how it is doing.
    const all = ['log>a', 'a>b', 'b>c', 'c>d', 'a>log', 'b>log', 'c>log', 'd>log'];
    // Whatever the order they come in, and wherever it starts.
    for (const ids of ['log a b c d', 'd c b a log', 'b log d a c', 'c a log b d']) expect([ids, columns(ids, lines(...all))]).toEqual([ids, { a: 0, b: 1, c: 2, d: 3, log: 4 }]);
    expect(columns('outside@0 log a b c d', lines('outside>a', ...all), 1)).toEqual({ outside: 0, a: 1, b: 2, c: 3, d: 4, log: 5 });
  });

  it('is found for those who call each other too', () => {
    expect(columns('a b', lines('a>b', 'b>a'))).toEqual({ a: 0, b: 1 });
    expect(columns('a b c d', lines('a>b', 'b>c', 'c>a', 'c>d'))).toEqual({ a: 0, b: 1, c: 2, d: 3 });
    expect(columns('outside@0 a b', lines('b>a', 'a>b', 'outside>a'), 1)).toEqual({ outside: 0, a: 1, b: 2 });
    expect(columns('job db a b c', lines('job>db', 'a>b', 'b>c', 'c>b', 'c>db'))).toEqual({ a: 0, b: 1, c: 2, db: 3, job: 2 });
  });
});

describe('how high they are', () => {
  it('is where they want to be, as far as they fit', () => {
    const at = (...wants: number[]): number[] => stack(wants.map((want) => ({ want, height: 10, weight: 1 })));
    expect(at(0, 50, 200)).toEqual([0, 50, 200]);
    expect(at(50, 50)).toEqual([45, 55]);
    expect(at(0, 100, 100, 100)).toEqual([0, 90, 100, 110]);
    expect(at(30, 0)).toEqual([10, 20]);
    expect(stack([{ want: 50, height: 10, weight: 3 }, { want: 50, height: 10, weight: 1 }])).toEqual([47.5, 57.5]);
    expect(stack([])).toEqual([]);
  });
});

describe('in how many columns they go', () => {
  /** Boxes of 160 by 120, under something that is `wide` by `high`. */
  const under = (n: number, wide = 0, high = 0): number => bestColumns(n, (columns: number) => [Math.max(wide, columns * 160), high + Math.ceil(n / columns) * 120]);

  it('is what shows them the biggest in a window', () => {
    expect([12, 24, 60].map((n) => under(n))).toEqual([4, 6, 10]);
    // Where there's little room left below something else, they go next to each other.
    expect(under(12, 400, 360)).toBe(6);
  });

  it('is one row for a few of them, which are never blown up to fill it', () => {
    expect([1, 2, 3, 5].map((n) => under(n))).toEqual([1, 2, 3, 5]);
  });

  it('is no wider than a window at the smallest size you can read, so that you only have to go down', () => {
    expect([200, 300, 2000].map((n) => under(n))).toEqual([12, 12, 12]);
    // What stands above them can be wider than that already.
    expect(under(300, 4000, 1000)).toBe(25);
  });

  it('has as many in every row, when that makes no difference for the rest', () => {
    // Two rows of five show as big as nine and one, and look better.
    expect(under(10, 900, 500)).toBe(5);
  });
});

/** Everything in a column as [top, bottom], and which of them are over each other. */
function clashes(ids: string, all: Line[], first?: number): string[] {
  const made = arrange(boxes(ids), all, { first });
  const taken = new Map<number, [string, number, number][]>();
  const take = (column: number, what: string, top: number, bottom: number): void => { taken.set(column, [...taken.get(column) ?? [], [what, top, bottom]]); };
  for (const { id, height } of boxes(ids)) take(made.columns.get(id)!, id, made.tops.get(id)!, made.tops.get(id)! + height);
  for (const [line, { lanes }] of made.ways) for (const { column, y } of lanes) take(column, `${line.from}>${line.to}`, y - 8, y + 8);
  return [...taken.values()].flatMap((list) => list.flatMap(([a, top, bottom], i) => list.slice(i + 1).filter(([, t, b]) => t < bottom && top < b).map(([b]) => `${a} and ${b}`)));
}

/** How many lines cross on their way from one column to the next. */
function crossings(ids: string, all: Line[]): number {
  const { columns: at, tops, ways } = arrange(boxes(ids), all);
  const pieces = [...ways].flatMap(([{ from, to }, { leaves, lands, lanes, back }]) => {
    const stops = [{ column: at.get(from)!, y: tops.get(from)! + leaves }, ...lanes, { column: at.get(to)!, y: tops.get(to)! + lands }];
    if (back) stops.reverse();
    return stops.slice(1).map((stop, i) => ({ column: stops[i]!.column, left: stops[i]!.y, right: stop.y }));
  });
  return pieces.flatMap((p, i) => pieces.slice(i + 1).filter((q) => p.column === q.column && (p.left - q.left) * (p.right - q.right) < 0)).length;
}

describe('a drawing', () => {
  const SHOP = lines('outside>door', 'door>shop', 'shop>web', 'shop>checkout', 'web>search', 'web>cart', 'checkout>egress', 'checkout>postgres', 'cart>redis', 'cart>postgres', 'report>postgres', 'egress>payments');
  const IN_IT = 'outside@0 door@1 shop@2 web checkout cart search redis postgres egress report payments';

  it('has nothing over anything else, and a lane for a line that passes a column', () => {
    expect(clashes(IN_IT, SHOP, 3)).toEqual([]);
    const { ways, columns: at } = arrange(boxes(IN_IT), SHOP, { first: 3 });
    const long = [...ways].find(([l]) => l.from === 'checkout' && l.to === 'postgres')!;
    expect([at.get('checkout'), at.get('postgres')]).toEqual([3, 5]);
    expect(long[1].lanes.map((l) => l.column)).toEqual([4]);
  });

  it('is a straight line when it can be', () => {
    const { tops, height } = arrange(boxes('a b c d'), lines('a>b', 'b>c', 'c>d'));
    expect([...tops.values()]).toEqual([0, 0, 0, 0]);
    expect(height).toBe(100);
  });

  it('puts what leads to several things in the middle of them, on whole pixels', () => {
    const { tops } = arrange([...boxes('r a b c'), ...boxes('low', 33)], lines('r>a', 'r>b', 'r>c', 'a>low'), { gap: 25 });
    expect([tops.get('a'), tops.get('b'), tops.get('c')]).toEqual([0, 125, 250]);
    expect(tops.get('r')).toBe(125);
    expect(tops.get('low')).toBe(34);
  });

  it('has no lines that cross when they need not', () => {
    expect(crossings('a b c d e', lines('a>b', 'a>c', 'c>d', 'c>e', 'a>d'))).toBe(0);
    expect(crossings('a b c d e', lines('a>b', 'a>c', 'a>d', 'c>e', 'b>d'))).toBe(0);
    // Here one has to.
    expect(crossings('a b x y', lines('a>x', 'a>y', 'b>x', 'b>y'))).toBe(1);
  });

  it('spreads the lines of one box, in the order of where they go', () => {
    const [web, door, ...rest] = boxes('web door a b c');
    // The door has a fixed place for each, so the order is the one the door has and not the one they are named in.
    const ways = lines('web>a', 'web>b', 'web>c');
    const made = arrange([{ ...web!, out: [20, 80] }, door!, ...rest], [...ways, { from: 'door', to: 'a', leaves: 50 }, { from: 'door', to: 'b', leaves: 90 }, { from: 'door', to: 'c', leaves: 10 }]);
    expect(['c', 'a', 'b'].map((id) => made.tops.get(id))).toEqual([0, 126, 252]);
    expect(ways.map((line) => made.ways.get(line)!.leaves)).toEqual([50, 68, 32]);
    expect([...made.ways].filter(([line]) => line.from === 'door').map(([, way]) => way.leaves)).toEqual([50, 90, 10]);
    // As far apart as fits when there are too many.
    const many = arrange([{ ...web!, out: [40, 60] }, ...rest], ways);
    expect(ways.map((line) => many.ways.get(line)!.leaves).sort()).toEqual([40, 50, 60]);
  });

  it('keeps lines apart that come in at the same place, in the order of where they come from', () => {
    const { ways, tops } = arrange(boxes('a b c db'), lines('c>db', 'a>db', 'b>db').map((l) => ({ ...l, lands: 14 })));
    const lands = [...ways].map(([{ from }, way]) => ({ lands: way.lands, top: tops.get(from)! })).sort((p, q) => p.top - q.top).map((l) => l.lands);
    expect(lands).toEqual([5, 14, 23]);
  });

  it('draws a line back to where somebody calls from, through its own lane', () => {
    const { ways, columns: at } = arrange(boxes('a b c'), lines('a>b', 'b>c', 'c>a'));
    expect([at.get('a'), at.get('c')]).toEqual([0, 2]);
    expect([...ways].map(([{ to }, { back, lanes }]) => [to, back, lanes.map((l) => l.column)])).toEqual([['b', false, []], ['c', false, []], ['a', true, [1]]]);
    // In the order the line goes.
    const long = arrange(boxes('a b c d'), lines('a>b', 'b>c', 'c>d', 'd>a')).ways;
    expect([...long.values()].at(-1)!.lanes.map((l) => l.column)).toEqual([2, 1]);
  });

  it('puts what has nothing to do with each other under each other: what comes in from outside first, then the biggest', () => {
    const all = lines('x>y', 'job>db', 'job>log', 'job>queue', 'outside>web');
    const { tops, columns: at } = arrange(boxes('x y job db log queue outside@0 web'), all, { first: 1 });
    expect(['outside', 'web', 'job', 'x'].map((id) => at.get(id))).toEqual([0, 1, 1, 1]);
    expect(tops.get('web')).toBe(0);
    expect(tops.get('job')).toBeGreaterThan(100);
    expect(tops.get('x')).toBeGreaterThan(tops.get('job')! + 100);
  });

  it('moves the next one up next to a high box, as far as it fits', () => {
    const { tops, columns: at } = arrange([...boxes('outside@0 web cart'), ...boxes('db', 500), ...boxes('job log')], lines('outside>web', 'web>cart', 'cart>db', 'job>log'), { first: 1 });
    expect([at.get('job'), at.get('log'), at.get('db')]).toEqual([1, 2, 3]);
    expect(tops.get('cart')).toBe(200);
    expect(tops.get('job')).toBe(326);
    expect(tops.get('log')).toBe(326);
  });

  it('is the same every time, and there in no time for hundreds', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `s${String(i)}`);
    const all = ids.flatMap((id, i) => [7, 31, 64].filter((k) => (i * k) % 5 < 2).map((k) => ({ from: id, to: `s${String((i * k + 11) % 300)}` }))).filter((l) => l.from !== l.to);
    let once: ReturnType<typeof arrange> | undefined;
    expect(work(() => { once = arrange(boxes(ids.join(' ')), all); })).toBeLessThan(2000);
    expect([...arrange(boxes(ids.join(' ')), all).tops]).toEqual([...once!.tops]);
    expect(clashes(ids.join(' '), all)).toEqual([]);
  });

  it('makes something of nothing, and of a line to itself', () => {
    expect(arrange([], [])).toMatchObject({ height: 0 });
    const odd = arrange(boxes('a b'), lines('a>a', 'a>nobody'));
    expect(odd.tops).toEqual(new Map([['a', 0], ['b', 126]]));
    expect(odd.ways.size).toBe(0);
  });
});
