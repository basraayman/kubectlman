/**
 * Which places the settings of a workload name: `DB_HOST=postgres`, `--cart=http://cart`, a line in a file.
 *
 * Kubernetes keeps no record of who talks to whom, and this is the next best thing. A setting can have a
 * password in it, so what leaves here is only ever a scheme, a host and a port, and nothing at all when it
 * is not certain which part is which.
 */

import { recordIn, recordsIn } from '../json.js';

export type Place = { scheme?: string; port?: number } & ({ service: string; namespace: string } | { host: string });
/** What is known about where it runs. `spaces` are the names of other namespaces, as far as anybody told. */
export type Here = { namespace: string; services: ReadonlySet<string>; spaces: ReadonlySet<string> };
/**
 * `as` is the name of the setting, or of the file it is in. `map` is the ConfigMap it comes from, and it is `whole`
 * when everything in there comes along: nobody picked this one.
 */
export type Setting = { as: string; text: string; map?: string; whole?: true; file: boolean };

const SCHEME = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}$/i;
const HOST = /^([a-z0-9](?:[-a-z0-9.]*[a-z0-9])?)\.?(?::(\d{1,5}))?$/i;
/** This machine, any machine, and the address where a cloud keeps what it knows about this one. */
const ITSELF = /^(localhost|127\.[\d.]+|0\.0\.0\.0|169\.254\.[\d.]+)$/;

/** The words in a name: `dbHost`, `DB_HOST` and `--db.host` are all `db` and `host`. */
const wordsIn = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const isAboutAHost = (name: string): boolean => /(host|hostname|server|addr|address|endpoint|url|uri|broker|upstream|backend|proxy|peer)s?$/.test(wordsIn(name).at(-1) ?? '');
/** Its value is nobody's business, whatever it looks like. */
export const isSecret = (name: string): boolean => !isAboutAHost(name) && wordsIn(name).some((word) => /(pass|passwd|password|pwd|secret|token|key|credential)s?$/.test(word));
const OTHER_WORDS = new Set(('name user username login db database schema driver dialect engine type kind connection store storage cache profile active role group '
  + 'prefix queue topic level mode env environment index table realm client id app application component module process tier stage label tag version namespace ns').split(' '));
/** Its value says what something is or what it is called, and `postgres` is a good answer to that too. */
function isAboutSomethingElse(name: string): boolean {
  const words = wordsIn(name);
  const last = words.at(-1)?.replace(/s$/, '') ?? '';
  // Of the flags with one letter only `-h` is about a host. `DD_SERVICE` is what Datadog calls the program itself.
  return OTHER_WORDS.has(last) || (last.length < 2 && last !== 'h') || /^(dd )?service$/.test(words.join(' '));
}

/**
 * What this host is, or undefined for one that is nowhere.
 * @param certain whether it can only be an address, so that one nobody knows is a Service that is missing
 */
function placeOf(text: string, here: Here, certain: boolean, scheme?: string): Place | undefined {
  const [, name = '', digits] = (text.length < 270 && HOST.exec(text)) || [];
  if (name === '' || ITSELF.test(name)) return undefined;
  const labels = name.toLowerCase().split('.');
  const port = digits === undefined ? undefined : Number(digits);
  const more = { ...(scheme !== undefined && { scheme }), ...(port !== undefined && { port }) };
  const inside = (service: string, namespace: string): Place => ({ service, namespace, ...more });
  const [last = '', before = ''] = [labels.at(-1), labels.at(-2)];

  const svc = labels.indexOf('svc', 2);
  if (svc !== -1) return inside(labels[svc - 2]!, labels[svc - 1]!);
  // `kafka-0.kafka` is one pod of the Service kafka.
  if (labels.length === 1 || (labels.length === 2 && /-\d+$/.test(before) && here.services.has(last))) {
    return certain || here.services.has(last) ? inside(last, here.namespace) : undefined;
  }
  if (last === here.namespace && here.services.has(before)) return inside(before, last);
  // A namespace called dev, and the internet has a .dev as well. Between Services it is rarely https on port 443.
  if (last !== here.namespace && here.spaces.has(last) && !(scheme === 'https' && port === undefined)) return inside(before, last);
  return { host: labels.join('.'), ...more };
}

/**
 * The places in an address: `u:p@one:1,two:2/path`. None when it may be somebody's password that comes first:
 * `user:pa/ss@host` is not how it should be written, and it is written.
 * @param open whether there is an `@` further on, so that this may only be a part of it
 */
function hostsIn(address: string, here: Here, open: boolean): string[] {
  const end = address.search(/[/?#;|()&]/);
  const authority = end === -1 ? address : address.slice(0, end);
  const at = authority.lastIndexOf('@');
  if (at === -1 && (open || address.includes('@')) && !here.services.has(authority)) return [];
  return authority.slice(at + 1).split(',');
}

/**
 * What a text names. With the name of a `setting` the text is its value, and can be nothing but a host. A
 * file has more in it: there a word is only a word, and a link to some documentation is no place it calls.
 */
export function placesIn(text: string, here: Here, setting?: string): Place[] {
  if (setting !== undefined && isSecret(setting)) return [];
  const found = new Map<string, Place>();
  const add = (place: Place | undefined): void => {
    if (place !== undefined && (setting !== undefined || !('host' in place))) found.set(JSON.stringify(place), place);
  };

  /** Addresses, each with everything that follows it: that can have another one in a query. */
  const inAddresses = (run: string, open: boolean): void => {
    for (const one of run.split(/[,;|](?=[a-z][a-z0-9+.-]{0,30}:\/\/)/i)) {
      const start = one.indexOf('://');
      const [scheme] = SCHEME.exec(one.slice(Math.max(0, start - 40), Math.max(0, start))) ?? [];
      if (scheme === undefined) continue;
      const [, key = ''] = /([\w.-]+)=$/.exec(one.slice(Math.max(0, start - 80), start - scheme.length)) ?? [];
      if (isSecret(key)) continue;
      for (const host of hostsIn(one.slice(start + 3), here, open)) add(placeOf(host, here, setting !== undefined, scheme.toLowerCase()));
    }
  };
  /** Names without one, which takes something that says it is a place: a port, a longer name, or what it is the value of. */
  const inWords = (run: string, open: boolean): void => {
    for (const piece of run.slice(run.lastIndexOf('@') + 1).split(/[,;|()[\]{}&]+/)) {
      const [, key = '', value = ''] = /^(?:([\w.-]+)=)?(.*)$/.exec(piece) ?? [];
      const host = value.replace(/[/?#].*$/, '');
      const place = isSecret(key) || (open && host.includes(':')) ? undefined : placeOf(host, here, /\.svc(\.|:|$)/.test(host));
      if (place === undefined) continue;
      const said = isAboutAHost(key) || (key === '' && setting !== undefined && isAboutAHost(setting));
      if ('host' in place ? said && /\.[a-z]{2,}(:|$)/i.test(host) : said || /[:.]/.test(host)
        || (key === '' && host === text.trim() && setting !== undefined && !isAboutSomethingElse(setting))) add(place);
    }
  };
  for (const line of text.split('\n')) {
    const runs = line.split(/[\s"'`<>\\]+/);
    const last = runs.findLastIndex((run) => run.includes('@'));
    runs.forEach((run, i) => { (run.includes('://') ? inAddresses : inWords)(run, i < last); });
  }
  return [...found.values()];
}

type Maps = ReadonlyMap<string, Readonly<Record<string, string>>>;
/**
 * Without a text it's something nobody can know from here: it comes out of a Secret, or it's only there once
 * it runs. `space` is for the name of the namespace, which is often the name of a Service as well.
 */
type Value = { text?: string; map?: string; whole?: true; space?: true };
/** This many characters at most come in for the names in one text. Each could have the one before it in it twice. */
const ROOM = 4096;

/** `http://$(HOST):80` the way the program gets it. What nobody can know is a `_`, and that is never the name of a place. */
function fill(text: string, known: (name: string) => string | undefined): string {
  let room = ROOM;
  return text.replace(/\$(?:\$|\(([\w.-]+)\))/g, (_, name?: string) => {
    if (name === undefined) return '$';
    const value = isSecret(name) ? undefined : known(name);
    if (value === undefined || value.length > room) return '_';
    room -= value.length;
    return value;
  });
}

/** The variables of a container. What is in `env` goes before `envFrom`, and can be made out of anything above it. */
function variablesOf(container: Record<string, unknown>, maps: Maps, namespace: string): Map<string, Value> {
  const [own, given] = [new Map<string, Value>(), new Map<string, Value>()];
  for (const { configMapRef, prefix } of recordsIn(container.envFrom)) {
    const { name: map } = recordIn(configMapRef);
    if (typeof map === 'string') for (const [key, text] of Object.entries(maps.get(map) ?? {})) given.set((typeof prefix === 'string' ? prefix : '') + key, { text, map, whole: true });
  }
  for (const { name, value, valueFrom } of recordsIn(container.env)) {
    if (typeof name !== 'string') continue;
    const { configMapKeyRef, fieldRef } = recordIn(valueFrom);
    const { name: map, key } = recordIn(configMapKeyRef);
    own.set(name, typeof map === 'string' ? { text: maps.get(map)?.[String(key)], map }
      : typeof value === 'string' ? { text: fill(value, (one) => (own.get(one) ?? given.get(one))?.text) }
        : recordIn(fieldRef).fieldPath === 'metadata.namespace' ? { text: namespace, space: true } : {});
  }
  for (const [name, value] of given) if (!own.has(name)) own.set(name, value);
  return own;
}

/**
 * Everything the pods of this spec are told when they start: their variables, their arguments and the files
 * that come out of a ConfigMap. What a Secret has in it is never read, so nothing in there is found.
 */
export function settingsOf(spec: unknown, maps: Maps, namespace: string): Setting[] {
  const found: Setting[] = [];
  const add = (as: string, text: string | undefined, { map, whole }: Value = {}, file = false): void => {
    if (text !== undefined) found.push({ as, text, ...(map !== undefined && { map }), ...(whole && { whole }), file });
  };
  const { containers, initContainers, volumes } = recordIn(spec);
  for (const container of [...recordsIn(initContainers), ...recordsIn(containers)]) {
    const variables = variablesOf(container, maps, namespace);
    for (const [name, value] of variables) if (!value.space) add(name, value.text, value);
    let flag = '';
    for (const given of [container.command, container.args].flat()) {
      if (typeof given !== 'string') continue;
      const word = fill(given, (name) => variables.get(name)?.text);
      const [, name, value] = /^(--?[\w.-]+)(?:=([^]*))?$/.exec(word) ?? [];
      if (name === undefined) add(flag, word); else if (value !== undefined) add(name, value);
      flag = value === undefined ? name ?? '' : '';
    }
  }
  const files = ({ name: map, items }: Record<string, unknown>): void => {
    if (typeof map !== 'string') return;
    const wanted = Array.isArray(items) ? recordsIn(items).map(({ key }) => key) : undefined;
    for (const [key, text] of Object.entries(maps.get(map) ?? {})) if (wanted?.includes(key) ?? true) add(key, text, { map, whole: true }, true);
  };
  for (const { configMap, projected } of recordsIn(volumes)) {
    files(recordIn(configMap));
    for (const source of recordsIn(recordIn(projected).sources)) files(recordIn(source.configMap));
  }
  return found;
}
