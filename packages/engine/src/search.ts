/**
 * Finding something by the words somebody types, in the collections and in the history.
 *
 * Every word has to be there, in any order and any case. Each search reads the files as they are at
 * that moment. That takes 10 ms for a megabyte of them, so there is no index that could be behind.
 */

import { everyCollection, type Item } from './workspace.js';

/** The words in what a query string has for it, which is nothing or a list when it was not given once. */
export const wordsIn = (q: unknown): string[] => [q].flat().join(' ').toLowerCase().split(/\s+/).filter((w) => w !== '');

/** Which of these words are not in a text. */
export const missingIn = (text: string, words: readonly string[]): string[] => {
  const all = text.toLowerCase();
  return words.filter((w) => !all.includes(w));
};

/** How many items one search shows. It counts them all. */
export const MAX_HITS = 100;

export type Hit = Pick<Item, 'id' | 'type' | 'name' | 'folder'> & {
  /** Of a manifest. */
  kind?: string;
  namespace?: string;
  /** The command. Of a manifest the line it is in, when that is not in what it is called. */
  line?: string;
  /** Which line of the manifest that is. */
  at?: number;
};

export type Found = {
  /** What was looked for, to mark it with. */
  words: string[];
  /** How many items there are, shown or not. */
  total: number;
  /** `named` is for a collection that is called this itself. It is here also when nothing in it is. */
  collections: { id: string; name: string; named: boolean; items: Hit[] }[];
};

/** The first line with this word, from a little before it: a sidebar shows some forty characters. */
function lineWith(text: string, word: string): { line: string; at: number } {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.toLowerCase().includes(word));
  const line = lines[at]!.trim();
  const found = line.toLowerCase().indexOf(word);
  const from = found > 20 ? found - 20 : 0;
  const to = found + word.length + 120;
  return { line: (from > 0 ? '…' : '') + line.slice(from, to) + (to < line.length ? '…' : ''), at: at + 1 };
}

/** What to show of an item that has all of these words, and nothing of one that does not. */
function hitIn(item: Item, words: readonly string[]): Hit | undefined {
  const { id, type, name, folder } = item;
  const hit: Hit = { id, type, name, folder, ...(item.type === 'manifest' && { kind: item.kind, namespace: item.namespace }) };
  const left = missingIn([name, folder, hit.kind, hit.namespace].join(' '), words);
  if (missingIn(item.text, left).length > 0) return undefined;
  if (item.type === 'request') return { ...hit, line: lineWith(item.text, left[0] ?? '').line };
  return left.length === 0 ? hit : { ...hit, ...lineWith(item.text, left[0]!) };
}

export async function searchCollections(dir: string, q: unknown): Promise<Found> {
  const words = wordsIn(q);
  if (words.length === 0) return { words, total: 0, collections: [] };
  const all: { id: string; name: string; named: boolean; hits: Hit[] }[] = [];
  for await (const { id, collection: { name, items } } of everyCollection(dir)) {
    const left = missingIn(name, words);
    const named = left.length === 0;
    // Its name counts for what is in it, so `stage web` finds the web of that one. A name that has all
    // of the words says nothing about any item, or this would show everything in there.
    const hits = items.flatMap((item) => hitIn(item, named ? words : left) ?? []);
    if (named || hits.length > 0) all.push({ id, name, named, hits });
  }
  // What is called this goes before what mentions it, over all the collections: there is not room for everything.
  const shown = new Set([
    ...all.flatMap((c) => c.hits.filter((h) => h.at === undefined)), ...all.flatMap((c) => c.hits.filter((h) => h.at !== undefined)),
  ].slice(0, MAX_HITS));
  return {
    words,
    total: all.reduce((n, c) => n + c.hits.length, 0),
    collections: all.map(({ hits, ...c }) => ({
      ...c, items: hits.filter((h) => shown.has(h)).sort((a, b) => Number(a.at !== undefined) - Number(b.at !== undefined)),
    })).filter((c) => c.named || c.items.length > 0),
  };
}
