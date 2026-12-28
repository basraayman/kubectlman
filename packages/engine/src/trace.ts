/**
 * What the app is allowed to remember. Every byte of command output and every wire body passes
 * through here before it is stored, shown to an LLM, or written to a trace file.
 *
 * The design rule is: redact a whole region whose contents are untrusted, never recognise a
 * secret by what it looks like. A Secret is therefore reduced to an ALLOWLIST of fields (name,
 * namespace, type, labels, ...); everything else is dropped, whatever it is called. `data`,
 * `stringData`, `.dockerconfigjson`, `tls.key`, a key a user invented, the last-applied
 * annotation that carries a second copy of the data, and fields no one has thought of yet all
 * go the same way, because none of them is on the list.
 *
 * Three entry points:
 *
 *   redact      a parsed wire body (the proxy's view), keyed by request path
 *   redactText  a raw byte stream, stdout or stderr (the runner's view)
 *   redactArgv  the command line itself, whose credential-bearing flag values the user typed
 *
 * The text path FAILS CLOSED. It can be handed truncated documents, diffs, klog output with a
 * response body inline, binary, or something enormous. "Cannot parse this" means "withhold it".
 * The only way text survives untouched is by parsing as a document with nothing to remove, or by
 * showing no structure at all (prose, such as an error message).
 *
 * Pattern matching is used in exactly these places, and they are backstops, not the rule:
 *   - the shape of exec-credential-plugin errors (the helper path is also replaced by exact
 *     string when the caller supplies it: see credentialHelperPaths);
 *   - PEM blocks and long base64-looking tokens in text that did not parse. This cannot catch a
 *     short secret in unstructured prose (`the password is hunter2`), or a long one that is all
 *     lowercase or all digits.
 */

import os from 'node:os';
import { isFlag, locateCommandName, longFlagName } from './command.js';
import { isScalar, parse as parseYaml, parseAllDocuments, stringify as stringifyYaml, visit } from 'yaml';

export const WITHHELD = '[redacted]';

/**
 * Above this a stream is not scanned, and so is not retained: the trace gets a marker and
 * `withheld: 'oversize'`. The cap bounds retention, not the data path: the caller still holds
 * the original output and may show it to the user, who owns those credentials. It must never
 * store or send it onward (trace file, MCP response).
 */
export const MAX_TEXT_BYTES = 4 * 1024 * 1024;

/**
 * Why a stream was not retained. Distinct reasons, because the caller treats them differently.
 *
 * `streamed` is not one `redactText` ever returns: it is the reason a receipt for a LONG-LIVED run
 * carries, where the output went to the page line by line and no copy of it was kept. It is here
 * rather than in `run.ts` so that the four reasons a receipt can give are one list, and a page
 * rendering them has one place to read.
 */
export type WithheldReason = 'secret-context' | 'bare-values' | 'oversize' | 'unscannable' | 'streamed';
export type RedactTextResult = { text: string; redacted: string[]; withheld?: WithheldReason };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/* ---------------------------------------------------------------- structured bodies */

const SECRET_TOP = new Set(['apiVersion', 'kind', 'type', 'immutable']);
const SECRET_META = new Set([
  'name', 'namespace', 'uid', 'resourceVersion', 'creationTimestamp', 'deletionTimestamp', 'generation', 'labels',
]);
const LIST_META = new Set(['resourceVersion', 'continue', 'remainingItemCount']);

/**
 * The `kind` of an object, matched case-insensitively because Go's decoder is. When more than one
 * key folds to `kind` (`KIND: ConfigMap` beside `kind: Secret`) the decoder and this function could
 * disagree about which one counts, and a decoy is the only reason to write that: treat it as a Secret.
 */
function kindOf(o: Obj): string | undefined {
  let found: string | undefined;
  for (const [k, v] of Object.entries(o)) {
    if (k.toLowerCase() !== 'kind' || typeof v !== 'string') continue;
    if (found !== undefined) return 'Secret';
    found = v.trim();
  }
  return found;
}

/** Kubernetes label syntax. A base64 value ends in `=` or contains `+`/`/`, so a smuggled Secret value mostly fails it. */
const LABEL_KEY = /^(?:[A-Za-z0-9.-]{1,253}\/)?[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const LABEL_VALUE = /^(?:[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?$/;

function keepOnly(o: Obj, allowed: ReadonlySet<string>, removed: Set<string>, prefix = ''): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === 'labels' && allowed.has(k) && isObj(v)) {
      // Allowlisted by name, so the contents still have to be shown to be what the name says:
      // string values only. An alias or a nested object here would carry the whole data map.
      const labels: Obj = {};
      for (const [lk, lv] of Object.entries(v)) {
        if (typeof lv === 'string' && LABEL_KEY.test(lk) && LABEL_VALUE.test(lv)) labels[lk] = lv;
        else removed.add(`${prefix}labels.${lk}`);
      }
      out[k] = labels;
    } else if (allowed.has(k) && k !== 'labels' && (typeof v !== 'object' || v === null)) out[k] = v;
    else removed.add(prefix + k);
  }
  return out;
}

function secretView(o: Obj, removed: Set<string>): Obj {
  const out = keepOnly(o, new Set([...SECRET_TOP, 'metadata']), removed);
  if (isObj(o.metadata)) out.metadata = keepOnly(o.metadata, SECRET_META, removed, 'metadata.');
  else if ('metadata' in o) removed.add('metadata');
  return out;
}

function secretList(o: Obj, removed: Set<string>): Obj {
  const out = keepOnly(o, new Set(['apiVersion', 'kind', 'metadata', 'items']), removed);
  if (isObj(o.metadata)) out.metadata = keepOnly(o.metadata, LIST_META, removed, 'metadata.');
  if (Array.isArray(o.items)) out.items = o.items.map((i) => forceSecret(i, removed));
  return out;
}

/** Treat `node` as Secret content regardless of what it says it is. */
function forceSecret(node: unknown, removed: Set<string>): unknown {
  if (Array.isArray(node)) {
    removed.add('body');
    return node.map((n) => forceSecret(n, removed));
  }
  if (!isObj(node)) {
    if (node !== null && node !== undefined && node !== '') removed.add('body');
    return node === null || node === undefined ? node : WITHHELD;
  }
  if (kindOf(node)?.toLowerCase() === 'status') return walk(node, removed, false);
  if (Array.isArray(node.items)) return secretList(node, removed);
  if (typeof node.type === 'string' && isObj(node.object) && Object.keys(node).length <= 2) {
    return { type: node.type, object: forceSecret(node.object, removed) }; // watch event
  }
  return secretView(node, removed);
}

const JSONISH = /[{[]\s*"/;
const SECRET_KIND_TEXT = /kind["']?\s*[:=]\s*["']?[A-Za-z]*secret/i;

function walkString(s: string, removed: Set<string>): string {
  if (JSONISH.test(s)) {
    const before = removed.size;
    let parsed: unknown;
    try {
      parsed = JSON.parse(s);
    } catch {
      removed.add('embedded-json');
      return WITHHELD; // looks like structure, will not parse: cannot be shown to be safe
    }
    const walked = walk(parsed, removed, false);
    if (removed.size === before) return s;
    return JSON.stringify(walked);
  }
  if (SECRET_KIND_TEXT.test(s)) {
    removed.add('embedded-secret');
    return WITHHELD;
  }
  return s;
}

/**
 * @param known true when a parent list has already said what these items are, which is what
 *   lets a ConfigMapList's kind-less items keep their data while a bare kind-less object loses it.
 */
function walk(node: unknown, removed: Set<string>, known: boolean): unknown {
  if (typeof node === 'string') return walkString(node, removed);
  if (Array.isArray(node)) return node.map((n) => walk(n, removed, known));
  if (!isObj(node)) return node;

  const kind = kindOf(node);
  const k = kind?.toLowerCase();
  if (k !== undefined) {
    if (k.includes('secret')) return k.endsWith('list') ? secretList(node, removed) : secretView(node, removed);
    if (k === 'tokenrequest' || k === 'tokenreview' || k === 'execcredential') {
      const out = keepOnly(node, new Set(['apiVersion', 'kind', 'metadata']), removed);
      if (isObj(node.metadata)) out.metadata = keepOnly(node.metadata, new Set(['name', 'namespace']), removed, 'metadata.');
      return out;
    }
  }
  // A bare `List` says nothing about its items; only a typed list (ConfigMapList) vouches for them.
  const listItemsKnown = k !== undefined && k !== 'list' && k.endsWith('list');
  const out: Obj = {};
  for (const [key, v] of Object.entries(node)) {
    if (k === undefined && !known && (key.toLowerCase() === 'data' || key.toLowerCase() === 'stringdata') && v !== undefined) {
      removed.add(key); // a kind-less object cannot be shown not to be a Secret
      continue;
    }
    if (k === 'config' && key === 'users' && Array.isArray(v)) {
      removed.add('users[].user');
      out[key] = v.map((u) => (isObj(u) ? { name: u.name } : WITHHELD));
      continue;
    }
    out[key] = walk(v, removed, key === 'items' && listItemsKnown);
  }
  return out;
}

/** Resource segments that make everything beneath them untrusted, whatever the body claims. */
function pathSegments(path: string): string[] {
  return path.split('?')[0]!.split('#')[0]!.toLowerCase().split('/').filter(Boolean);
}
const isSecretPath = (segs: string[]) => segs.some((s) => s === 'secrets' || s.includes('secret'));
const isTokenPath = (segs: string[]) =>
  segs.includes('token') || segs.includes('tokenreviews') || segs.includes('tokenrequests') || segs.includes('authentication.k8s.io');

/**
 * Redact a parsed wire body. `redacted` names what was removed, so the receipt can say what was
 * hidden rather than hiding that it hid something.
 */
export function redact(path: string, body: unknown): { body: unknown; redacted: string[] } {
  try {
    return redactUnsafe(path, body);
  } catch {
    // Fail closed, as redactText does: this runs inside an HTTP handler, and `walk` recurses.
    return { body: WITHHELD, redacted: ['unscannable'] };
  }
}

function redactUnsafe(path: string, body: unknown): { body: unknown; redacted: string[] } {
  const removed = new Set<string>();
  const segs = pathSegments(path);
  let out: unknown;
  if (isTokenPath(segs) && body !== undefined && body !== null) {
    removed.add('body');
    out = WITHHELD;
  } else if (isSecretPath(segs)) {
    out = forceSecret(body, removed);
  } else {
    out = walk(body, removed, false);
  }
  return { body: out, redacted: [...removed].sort() };
}

/* ---------------------------------------------------------------- credential helper */

/** A cloud region is not an account identifier, and is a word in ordinary output. */
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
/** Args that are only a flag name carry nothing and would be replaced everywhere they occur. */
const BARE_FLAG = /^--?[A-Za-z][A-Za-z-]*$/;

/**
 * Strings in a kubeconfig that name the credential helper or identify the account it logs in
 * to, for removal by exact match: `exec.command` (only if it looks like a path or identifier: a bare
 * `aws` or `kubectl` is not a literal, and the error-shape rules cover it), `exec.args` (AWS and GKE carry account ids
 * and role ARNs there), `exec.env` values, and the legacy `auth-provider` `cmd-path`/`cmd-args`.
 * Unparseable input yields nothing.
 */
export function credentialHelperPaths(kubeconfigText: string): string[] {
  let doc: unknown;
  try {
    doc = parseYaml(kubeconfigText);
  } catch {
    return [];
  }
  if (!isObj(doc) || !Array.isArray(doc.users)) return [];
  const out: string[] = [];
  /**
   * A command, argument or env value is a literal replaced everywhere, so it has to look like an account
   * identifier (a digit, `:`, `/`, `@` or `.`) and be long enough not to be a word: `prod`, `eks`,
   * `get-token` and `eu-west-1` would otherwise shred namespace and resource names in ordinary output.
   */
  const addArg = (v: unknown) => {
    if (typeof v === 'string' && v.length >= 8 && /[0-9:/@.]/.test(v) && !BARE_FLAG.test(v) && !REGION.test(v)) out.push(v);
  };
  /** A static credential: always removed, however short. */
  const addCred = (v: unknown) => {
    if (typeof v === 'string' && v.length >= 4) out.push(v);
  };
  for (const u of doc.users) {
    const user = isObj(u) && isObj(u.user) ? u.user : undefined;
    if (!user) continue;
    for (const k of ['token', 'password', 'client-key-data']) addCred(user[k]);
    const exec = user.exec;
    if (isObj(exec)) {
      addArg(exec.command);
      if (Array.isArray(exec.args)) exec.args.forEach(addArg);
      if (Array.isArray(exec.env)) for (const e of exec.env) if (isObj(e)) addArg(e.value);
    }
    const cfg = isObj(user['auth-provider']) ? (user['auth-provider'] as Obj).config : undefined;
    if (isObj(cfg)) {
      addArg(cfg['cmd-path']);
      for (const a of String(cfg['cmd-args'] ?? '').split(/\s+/)) addArg(a);
      for (const k of ['id-token', 'refresh-token', 'access-token', 'client-secret']) addCred(cfg[k]);
    }
  }
  return out;
}

const HELPER_SHAPES: readonly RegExp[] = [
  /(exec: executable )("[^"]*"|\S+)()/g,
  /(fork\/exec )([^\n]*?)(: )/g,
  /(exec: )("[^"]*")(: executable file not found)/g,
  /(exec: )([^\s"]+)(: (?:not found|no such file))/g,
  /(exec plugin:? )(\S+)( returned| failed| not found)/g,
  /*
   * The two refusals kubectl v1.36.1 produces when the credential-plugin policy stops a helper,
   * copied from the binary's own output:
   *
   *   getting credentials: plugin "aws" not allowed: policy set to "DenyAll"
   *   getting credentials: plugin path "aws" is not permitted by the credential plugin allowlist
   *
   * With plugin grants shipped these are the most common credential-plugin errors this app will
   * ever produce, and neither was covered. `credentialHelperPaths` deliberately makes no literal
   * of a bare `aws` — as an exact string it would shred ordinary output — on the stated grounds
   * that the error-shape rules cover it. For these two shapes that claim was false, and a
   * kubeconfig saying `command: aws` is the normal EKS case rather than an unusual one.
   *
   * The command is echoed as the kubeconfig writes it, not as kubectl resolved it (measured: a
   * bare command yields a bare name here), so the quoted form is what has to be matched. The
   * reason is deliberately left intact: it is the whole diagnostic value of the message.
   */
  /(plugin (?:path )?)("[^"]*"|\S+)( not allowed: policy set to| is not permitted by the credential plugin allowlist)/g,
];

/* ---------------------------------------------------------------- text */

/** An absolute path under a user's home names the user. Credential-plugin errors are full of them. */
const HOME_PATHS: readonly RegExp[] = [
  /\/(?:Users|home)\/[^/\s:'"]+(?:\/[^\s:'"]*)?/g,
  /[A-Za-z]:\\Users\\[^\\\s]+(?:\\[^\s:'"]*)?/g,
];
const PEM = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const OPAQUE = /[A-Za-z0-9+/_=-]{32,}/g;

function isOpaque(tok: string): boolean {
  return /[a-z]/.test(tok) && /[A-Z]/.test(tok) && /[0-9]/.test(tok);
}

function parseJsonLines(text: string): unknown[] | undefined {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2) return undefined;
  const out: unknown[] = [];
  for (const l of lines) {
    try {
      out.push(JSON.parse(l));
    } catch {
      return undefined;
    }
  }
  return out;
}

function redactJson(text: string, removed: Set<string>): string | undefined {
  const t = text.trim();
  if (!/^[{[]/.test(t)) return undefined;
  try {
    return JSON.stringify(walk(JSON.parse(t), removed, false), null, 2) + '\n';
  } catch {
    /* fall through to JSON lines */
  }
  const lines = parseJsonLines(t);
  return lines && lines.map((l) => JSON.stringify(walk(l, removed, false))).join('\n') + '\n';
}

/** Keys a Kubernetes object has at its top level. Seeing one means a failed parse was a document that failed, not prose. */
const DOC_SIGNAL = /^[ \t]*["']?(?:kind|apiVersion|metadata|data|stringData|items)["']?[ \t]*:/im;

/**
 * A parse error withholds when the text shows document keys (a truncated or malformed Secret is
 * exactly this), and falls to the scrub when it does not: kubectl's own errors are prose full of
 * colons ("getting credentials: exec: ..."), which is YAML-invalid and must stay readable.
 * Pattern limit: a malformed document with none of those keys is scrubbed, not withheld.
 */
function unreadable(text: string): undefined {
  if (DOC_SIGNAL.test(text)) throw new Error('YAML parse error: cannot be scanned');
  return undefined;
}

/**
 * Every exit that means "this looks like a document and I could not read it" THROWS, which
 * `redactText` turns into `withheld: 'unscannable'`. Returning `undefined` routes to the free-text
 * scrub, which keeps unindented lines, so it is reserved for input that is not a document at all.
 */
function redactYaml(text: string, removed: Set<string>): string | undefined {
  // The parser allocates per nesting level; a megabyte of `{{{{` is hundreds of MB. It must run before the parse,
  // and it withholds either way, so it does not matter that an alias check cannot precede it.
  if (/[{[]{32}/.test(text)) throw new Error('YAML nesting: cannot be scanned');
  let docs;
  try {
    // uniqueKeys is off because the parser's own check is quadratic in distinct keys (minutes on a
    // big ConfigMap); duplicates are found below in linear time and withheld.
    docs = parseAllDocuments(text, { prettyErrors: false, uniqueKeys: false });
  } catch {
    return unreadable(text);
  }
  const parts: string[] = [];
  for (const d of docs) {
    if (d.errors.length > 0 || d.warnings.length > 0) return unreadable(text);
    // An alias lets one value appear somewhere the walk treats as harmless. kubectl never emits one.
    let hazard: string | undefined;
    visit(d, {
      Alias() { hazard = 'alias'; return visit.BREAK; },
      Map(_key, map) {
        // Go's decoder keeps the last duplicate; reading either one is weaker than withholding.
        const seen = new Set<string>();
        for (const pair of map.items) {
          const k = isScalar(pair.key) ? `${typeof pair.key.value}:${String(pair.key.value)}` : JSON.stringify((pair.key as { toJSON?: () => unknown } | null)?.toJSON?.() ?? null);
          if (seen.has(k)) { hazard = 'duplicate key'; return visit.BREAK; }
          seen.add(k);
        }
        return undefined;
      },
    });
    if (hazard !== undefined) throw new Error(`YAML ${hazard}: cannot be scanned`);
    const v: unknown = d.toJS({ maxAliasCount: 50 });
    if (v === null || v === undefined) continue;
    if (typeof v !== 'object') return undefined; // a bare scalar is prose, not a document
    // A kind-less map cannot be shown not to be a fragment of a Secret (a tail cut off a stream).
    // This one stays a scrub: it is not a Kubernetes document, and is most of what `logs` prints.
    if (isObj(v) && kindOf(v) === undefined) return undefined;
    parts.push(stringifyYaml(walk(v, removed, false)));
  }
  return parts.length === 0 ? undefined : parts.join('---\n');
}

const STRUCTURE_AT = /\{|\[\s*["{]/;
/** `{.items[0].metadata.name}`: a piece of a template. With no colon in it there is no value in it either. */
const TEMPLATE = /\{(?:(?:\.|range )[^{}:\n]*|end)\}/g;
const KEY_LINE = /^[+-]?\s*(?:-\s+)?(?:"[^"]*"|'[^']*'|[\w.\-/]+)\s*:(?:\s|$)/;

const WRITTEN_OUT_SECRET = /^\s*["']?kind["']?\s*:\s*["']?\w*secret/im;
/**
 * A line of `kubectl describe` with a credential typed into the object itself. One that comes from a
 * Secret says which, in `<…>`, and that is worth reading.
 */
const TYPED_CREDENTIAL = /^\s*(?:-\s+)?(?!(?:SecretName|TokenExpirationSeconds):)[\w.-]*(?:passw|pwd|token|secret|credential|apikey|[_-]key)[\w.-]*:\s+(?!<)\S|:\/\/[^/\s:@]*:[^/\s@]+@/i;

/**
 * Free text: scrub what looks like structure, leave prose. Used only when nothing parsed.
 *
 * `description` is for `kubectl describe`, which is nothing but indented `Key: value` lines. Those
 * stay, unless one of them holds a credential, or a Secret is written out somewhere in the text.
 */
function scrubFreeText(text: string, removed: Set<string>, description = false): string {
  const fine = description && !WRITTEN_OUT_SECRET.test(text);
  const out: string[] = [];
  let withheld = false;
  const push = (line: string, w: boolean) => {
    if (w) {
      if (!withheld) out.push('[redacted: unparsed structure]');
      withheld = true;
    } else {
      out.push(line);
      withheld = false;
    }
  };
  for (let line of text.split('\n')) {
    const at = line.replace(TEMPLATE, (m) => '.'.repeat(m.length)).search(STRUCTURE_AT);
    if (at >= 0) {
      const tail = line.slice(at).trimEnd();
      let replacement: string;
      try {
        replacement = JSON.stringify(walk(JSON.parse(tail), removed, false));
      } catch {
        replacement = '[redacted: unparsed structure]';
        removed.add('line');
      }
      line = line.slice(0, at) + replacement;
    }
    const indented = /^[+-]|^\s/.test(line);
    const structural = fine ? TYPED_CREDENTIAL.test(line)
      : indented && (KEY_LINE.test(line) || /^\s+(?:-\s+\S|["{}[\]])/.test(line));
    if (structural) removed.add('line');
    push(line, structural);
  }
  return scrubOpaque(out.join('\n'), removed);
}

function scrubOpaque(text: string, removed: Set<string>): string {
  return text.replace(OPAQUE, (m) => {
    if (!isOpaque(m)) return m;
    removed.add('token');
    return WITHHELD;
  });
}

const DIFF_HEAD = /^(?:diff |--- |\+\+\+ |index |new file|deleted file|similarity|rename |old mode|new mode)/;
const KIND_IN_HEADER = /(?:^|\.)v\d+(?:(?:alpha|beta)\d+)?\.([A-Z][A-Za-z0-9]*)\./;

function redactDiff(text: string, removed: Set<string>): string | undefined {
  const lines = text.split('\n');
  if (!lines.some((l) => /^@@ /.test(l) || /^diff /.test(l))) return undefined;
  const sections: string[][] = [[]];
  for (const l of lines) {
    if (l.startsWith('diff ') && sections[sections.length - 1]!.length > 0) sections.push([]);
    sections[sections.length - 1]!.push(l);
  }
  return sections
    .map((sec) => {
      let h = 0;
      while (h < sec.length && DIFF_HEAD.test(sec[h]!)) h++;
      const head = sec.slice(0, h);
      const body = sec.slice(h);
      if (body.every((l) => l === '')) return sec.join('\n');
      // kubectl names the files <group>.<version>.<Kind>.<namespace>.<name> under LIVE-*/MERGED-*.
      const m = /\/(?:LIVE|MERGED)-[^/\s]*\/(\S+)/.exec(head[0] ?? '');
      const kind = m ? KIND_IN_HEADER.exec(m[1]!)?.[1] : undefined;
      const safe = kind !== undefined && !/secret/i.test(sec.join('\n'));
      if (safe) return scrubOpaque(sec.join('\n'), removed);
      removed.add('diff');
      return [...head, '[redacted: diff body withheld, it may contain Secret values]', ''].join('\n');
    })
    .join('\n');
}

export type RedactTextOptions = {
  /** Exact strings to remove wherever they occur: the credential helper paths. */
  literals?: readonly string[];
  /** kubectl only knows the address of this app's proxy. What it says about that is about the cluster. */
  address?: { ours: string; theirs: string };
  /**
   * The command read, or may have read, Secrets (`namesSecrets` in the gate). Output that is
   * nothing but Secret values (`-o jsonpath='{.data.password}'`) has no structure to recognise,
   * so context is the only thing that can protect it: the whole stream is withheld.
   */
  secretContext: boolean;
  /** `secretContext` is only so because of the format (`bare` in the gate). It changes what is said, not what is kept. */
  bare?: boolean;
  /**
   * The caller knows FROM THE ARGV that this stream is API schema documentation — `kubectl
   * explain`, whose argument is a resource type and never a live object — so the document
   * reducers are skipped and an explain page is not withheld for looking like a truncated
   * Secret. Everything else still runs: the literals, the credential-helper shapes, home paths,
   * PEM blocks and the opaque-token scrub.
   *
   * Never inferred from the bytes. An earlier attempt recognised explain output by its shape,
   * and a two-line prefix was then enough to turn the scrub off for the rest of a stream. Only
   * a caller that resolved the verb itself may set this, and `secretContext` still wins: it is
   * checked first.
   */
  documentation?: boolean;
  /** The caller knows from the argv that this is what `kubectl describe` printed. */
  description?: boolean;
  /**
   * This input is one HTTP header value, not a stream of output — so the document reducers are
   * skipped for a reason that needs no argv: a header is a single short quoted string and cannot
   * BE a Kubernetes document, truncated or otherwise. Everything targeted still runs: literals,
   * credential-helper shapes, home paths, PEM blocks and the opaque-token scrub.
   *
   * Separate from `documentation` rather than borrowed from it. The two reach the same branch but
   * assert different things — `documentation` is a claim about a verb that only a caller holding
   * the argv may make — and a header has no argv to make it from.
   *
   * Measured, which is why this exists: a real PodSecurity admission warning contains
   * `securityContext.capabilities.drop=["ALL"]`, and `scrubFreeText`'s structure detector
   * (`/\{|\[\s*["{]/`) fires on `["ALL"]` and replaces the rest of the line with
   * `[redacted: unparsed structure]`. The single most common warning a cluster sends was being
   * truncated mid-sentence by a reducer written for `kubectl logs`.
   */
  headerValue?: boolean;
};

const BARE_VALUES = '[redacted: this format leaves out the names, so a password looks like any other value. Use -o json or -o yaml]';

/**
 * Redact a raw output stream. `literals` are exact strings to remove wherever they occur: pass
 * the credential helper paths from credentialHelperPaths.
 */
function redactTextUnsafe(input: string, opts: RedactTextOptions): RedactTextResult {
  // Secret context first: an over-cap stream from a command that reads Secrets must not carry the benign reason.
  if (opts.secretContext && input.length > 0) {
    if (opts.bare) return { text: BARE_VALUES, redacted: ['bare-values'], withheld: 'bare-values' };
    return { text: '[redacted: output of a command that reads Secrets is not stored]', redacted: ['secret-context'], withheld: 'secret-context' };
  }
  const bytes = Buffer.byteLength(input, 'utf8');
  if (bytes > MAX_TEXT_BYTES) {
    return { text: `[redacted: ${bytes} bytes withheld, over the ${MAX_TEXT_BYTES} byte cap]`, redacted: ['oversize'], withheld: 'oversize' };
  }
  const removed = new Set<string>();
  let text = opts.address === undefined ? input : input.replaceAll(opts.address.ours, opts.address.theirs);
  // Longest first: a short literal (`aws`) must not break up a longer one that contains it.
  for (const lit of [...(opts.literals ?? []), os.homedir()].sort((x, y) => y.length - x.length)) {
    if (lit.length >= 2 && text.includes(lit)) {
      text = text.split(lit).join(WITHHELD);
      removed.add(lit === os.homedir() ? 'home-path' : 'credential-helper');
    }
  }
  for (const re of HELPER_SHAPES) {
    text = text.replace(re, (_m, a: string, b: string, c: string) => {
      if (b === WITHHELD || b === `"${WITHHELD}"`) return _m;
      removed.add('credential-helper');
      return `${a}${WITHHELD}${c}`;
    });
  }
  for (const re of HOME_PATHS) {
    text = text.replace(re, () => {
      removed.add('home-path');
      return WITHHELD;
    });
  }
  text = text.replace(PEM, () => {
    removed.add('pem');
    return WITHHELD;
  });

  // Not a document, by two different routes: a verb the caller resolved (`documentation`, stated
  // from the argv and never recognised from the bytes) or an HTTP header value, which cannot be
  // one. Both skip the document reducers and keep every targeted scrub.
  if (opts.documentation === true || opts.headerValue === true) {
    return { text: scrubOpaque(text, removed), redacted: [...removed].sort() };
  }

  const structured = opts.description === true ? undefined
    : redactJson(text, removed) ?? redactDiff(text, removed) ?? redactYaml(text, removed);
  if (structured === undefined) return { text: scrubFreeText(text, removed, opts.description), redacted: [...removed].sort() };
  // A document we did not change keeps its original bytes; re-serialising is only for output we altered.
  return { text: removed.size === 0 ? text : structured, redacted: [...removed].sort() };
}

/** Fail closed: any exception while scanning withholds the whole stream. */
export function redactText(input: string, opts: RedactTextOptions): RedactTextResult {
  try {
    return redactTextUnsafe(input, opts);
  } catch {
    return { text: '[redacted: output could not be scanned and was withheld]', redacted: ['unscannable'], withheld: 'unscannable' };
  }
}

/** In a sentence: a header, what comes before the `@` of an address, and a setting with a value. */
const CREDENTIALS: readonly [RegExp, string][] = [
  [/\b(bearer|basic)\s+[\w+/=.~-]{16,}/gi, `$1 ${WITHHELD}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\n]*@/gi, `$1${WITHHELD}@`],
  [/([\w.-]*(?:password|passwd|pwd|secret|token|api[-_]?key)[\w.-]*=)(?:"[^"\n]*"?|'[^'\n]*'?|\S+)/gi, `$1${WITHHELD}`],
];

/**
 * A sentence about an object. A cluster says most of it, and a program can write what it wants when it
 * stops. `headerValue` is for the cluster: without it, a taint takes everything after its first `{` along.
 */
export function redactWords(words: string): string {
  const clean = CREDENTIALS.reduce((text, [found, instead]) => text.replace(found, instead), words);
  return redactText(clean, { secretContext: false, headerValue: true }).text;
}

/* ---------------------------------------------------------------- output arriving over time */

/**
 * Above this, a run of bytes with no newline in it is not scanned and not passed on. A log line is
 * newline-terminated by definition, so anything this long is not one, and scanning half of it is
 * the thing this whole file exists not to do.
 */
export const MAX_STREAM_LINE_BYTES = 256 * 1024;

const OVERLONG = '[redacted: a line longer than the scan cap was withheld]\n';

/** A redactor for output that arrives in pieces. See `createStreamRedactor`. */
export type StreamRedactor = {
  /**
   * Scan what is complete and return what may be sent on. `''` means "nothing is complete enough
   * to scan yet", which is the normal answer for a chunk that ends mid-line.
   */
  push(chunk: string): string;
  /** The tail, scanned. Call once, when the child's stream has ended. */
  flush(): string;
  /** Every category removed so far, sorted. What a receipt reports. */
  categories(): string[];
};

/**
 * `-----BEGIN …-----` and its `-----END …-----`, which are the one piece of structure in this file
 * that can span a read boundary and still has to be recognised.
 */
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]+-----/g;
const PEM_END = /-----END [A-Z0-9 ]+-----/;

/** True when `text` leaves the reader inside a key: a BEGIN with no END after it. */
function entersPem(text: string): boolean {
  let last = -1;
  PEM_BEGIN.lastIndex = 0;
  for (let m = PEM_BEGIN.exec(text); m !== null; m = PEM_BEGIN.exec(text)) last = m.index;
  return last !== -1 && !PEM_END.test(text.slice(last));
}

/**
 * Redaction for output that arrives over time, for `logs -f` and anything else long-lived.
 *
 * **The unit of scanning is a complete line, not a read.** A read boundary falls wherever the
 * kernel put it, so `redactText` applied per read would be asked about half a token — and half a
 * token matches nothing, which is the failure mode that makes "redact each chunk" worse than
 * useless: it reports that scanning happened. So a chunk that ends mid-line is held until the
 * rest of the line arrives, and nothing of it goes out before then.
 *
 * Line framing alone is still not enough, and the gap is a measured one rather than a theoretical
 * one. A PEM body line can be uppercase and digits only; `isOpaque` requires all three character
 * classes, deliberately, so that ordinary words survive — so a key's middle line passes the
 * free-text scrub untouched, and a key whose `-----BEGIN` was in one read and whose `-----END` is
 * in another has no read that contains both. This therefore carries ONE bit of state across
 * reads: whether the reader is inside a key. While it is, nothing goes out.
 *
 * Everything else is `redactText` itself, called on the complete-line prefix: the literals, the
 * credential-helper shapes, the home paths, the document reducers and the opaque-token scrub, with
 * its own fail-closed behaviour intact. There is deliberately no second redaction implementation
 * here — the whole point of this file is that there is one.
 *
 * `secretContext` withholds the stream and says so ONCE. Repeating `redactText`'s marker per chunk
 * would send the shape of the stream in markers, which is the one thing a withheld stream must
 * not do.
 */
export function createStreamRedactor(opts: RedactTextOptions): StreamRedactor {
  const removed = new Set<string>();
  let carry = '';
  let inPem = false;
  let said = false;

  /** Scan one or more complete lines, with the across-reads key state applied around them. */
  const complete = (text: string): string => {
    let block = text;
    if (inPem) {
      const end = PEM_END.exec(block);
      removed.add('pem');
      if (end === null) return '';
      block = block.slice(end.index + end[0].length);
      inPem = false;
      // Whatever follows the END on its own line is ordinary output and is scanned below.
      if (block === '' || block === '\n') return block;
    }
    const r = redactText(block, opts);
    for (const c of r.redacted) removed.add(c);
    // Asked of the input, not of the output: `redactText` has already replaced the tail of an
    // unterminated key with the marker, so the answer is not in what it returned.
    if (entersPem(block)) inPem = true;
    return r.text;
  };

  /** A run of bytes with no newline that has outgrown the cap. Fails closed, key state included. */
  const dropOverlong = (text: string): string => {
    removed.add('unscannable');
    if (entersPem(text)) inPem = true;
    return OVERLONG;
  };

  return {
    push(chunk) {
      if (opts.secretContext) {
        if (chunk === '' || said) return '';
        said = true;
        removed.add(opts.bare ? 'bare-values' : 'secret-context');
        return opts.bare ? `${BARE_VALUES}\n` : '[redacted: output of a command that reads Secrets is not streamed]\n';
      }
      carry += chunk;
      const cut = carry.lastIndexOf('\n');
      if (cut === -1) {
        if (Buffer.byteLength(carry, 'utf8') <= MAX_STREAM_LINE_BYTES) return '';
        const overlong = carry;
        carry = '';
        return dropOverlong(overlong);
      }
      const block = carry.slice(0, cut + 1);
      carry = carry.slice(cut + 1);
      // The complete lines first, then the verdict on a tail that cannot be one: order matters,
      // because `complete` is what moves the key state that `dropOverlong` then reads.
      const out = complete(block);
      if (Buffer.byteLength(carry, 'utf8') <= MAX_STREAM_LINE_BYTES) return out;
      const overlong = carry;
      carry = '';
      return out + dropOverlong(overlong);
    },
    flush() {
      const tail = carry;
      carry = '';
      if (tail === '') {
        // An unterminated key is still a key. Nothing of it was ever sent and nothing is now.
        if (inPem) removed.add('pem');
        return '';
      }
      return complete(tail);
    },
    categories: () => [...removed].sort(),
  };
}

/* ---------------------------------------------------------------- the command line itself */

/**
 * Flags whose VALUE the user typed, and whose value is the credential. These are the only way a
 * secret reaches the cluster from a command line rather than a file, and the argv is remembered
 * for every run: in the receipt, in history, and in whatever an agent is shown. Nothing
 * downstream can recover a value removed here, and nothing downstream has to remember to.
 *
 * Two shapes, and telling them apart is the whole of the rule. `--from-literal` and `--from-file`
 * take `key=value`, so the key is kept and only the value side goes; for every other flag here the
 * value is ONE opaque string and the whole of it goes. Keeping the key for those four retained
 * almost all of a credential: `--docker-password=QWxhZGRpbjpvcGVuIHNlc2FtZQ==` kept 26 of its 28
 * characters, because base64 padding is not a separator. A GCR `_json_key` password is worse — the
 * first `=` is padding inside the private key, so nearly the whole service-account key survived.
 *
 *   --from-literal     `key=value`: the key stays, the value goes
 *   --from-file        `key=path` or bare `path`: the key stays when there is one
 *   --env              `NAME=value` for a container: the name stays. The same words go after `set env`
 *   --from-env-file    a path, every line of which is a `KEY=secret` pair
 *   --docker-password  a registry password, whole
 *   --docker-username  half of that credential pair
 *   --docker-email     an email address, which is the user, not the cluster
 *   --key / --cert     `create secret tls`: the same path class as `--from-file`, and the private
 *                      key's path is exactly what that flag names
 *
 * Not scoped to `create secret`: the same `--from-literal` on a ConfigMap is a secret the user
 * typed too, and scoping it would mean a subcommand-resolution bug became a leak. Not stopped at
 * `--` either, for the same reason — `exec pod -- app --from-literal=p=hunter2` is a credential
 * on a command line like any other. The cost both ways is a filename missing from a stored
 * receipt while the verbatim argv is still on screen.
 *
 * `--docker-server` is deliberately absent: a registry hostname is infrastructure, it identifies
 * nobody, and it is what makes the stored command intelligible at all.
 */
const KEYED_CREDENTIAL_FLAGS: ReadonlySet<string> = new Set(['--from-literal', '--from-file', '--env']);

/** The rest, whose value is one opaque string with no key side to keep. */
const OPAQUE_CREDENTIAL_FLAGS: ReadonlySet<string> = new Set([
  '--from-env-file', '--docker-password', '--docker-username', '--docker-email', '--key', '--cert',
]);

/**
 * What replaces one flag's value. For a `key=value` flag the key names the field and is not the
 * field's contents, so it stays; for everything else the whole value goes, because an `=` inside
 * it is part of the secret (base64 padding) and not a separator.
 */
function redactFlagValue(flag: string, value: string): string {
  if (!KEYED_CREDENTIAL_FLAGS.has(flag)) return WITHHELD;
  const eq = value.indexOf('=');
  // `--env=prod` after a `--` is a word of some other program.
  if (eq === -1) return flag === '--env' ? value : WITHHELD;
  return `${value.slice(0, eq)}=${WITHHELD}`;
}

/** A piece of an object typed on the command line, unless it is plainly about something else, such as `replicas`. */
const redactPiece = (json: string): string => (/\b(?:stringData|data|env)\b|pass|secret|token|cred/i.test(json) ? WITHHELD : json);

/**
 * What `kept` leaves out of `words`, to take it out of what came back as well: a value that was typed
 * can end up in an object that is no Secret. Only what a password could be. A plain word or a number
 * is all over a cluster, and the record would be about nothing without it.
 */
export function typedValues(words: readonly string[], kept: readonly string[]): string[] {
  const found = words.flatMap((word, i) => {
    if (word === kept[i]) return [];
    const from = Math.max(0, kept[i]?.indexOf(WITHHELD) ?? 0);
    return word.slice(from).replace(/"[^"]*"\s*:/g, ' ').match(/[^\s"'{}[\],=:\\]{6,}/g) ?? [];
  });
  return [...new Set(found)].filter((v) => /[^a-z]/i.test(v) && !/^[\d.]+$/.test(v)).sort((a, b) => b.length - a.length);
}

/**
 * The argv as it may be remembered: the value of every credential-bearing flag replaced, the key
 * kept readable, every other word untouched. `create secret generic db --from-literal=p=hunter2`
 * is remembered as `--from-literal=p=[redacted]`, which still says what the command did.
 *
 * Every occurrence is replaced, not the first; both spellings are covered. A flag given as two
 * words takes the next word whatever it looks like, because pflag does — `--from-literal
 * --dry-run=client` passes `--dry-run=client` as the literal, so that is what gets replaced.
 *
 * Idempotent, so a receipt that is redacted twice is unchanged: the value side of
 * `--from-literal=p=[redacted]` is already the marker.
 */
export function redactArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  const at = locateCommandName(argv);
  const verb = at.kind === 'name' ? argv[at.index] : undefined;
  const setsEnv = at.kind === 'name' && verb === 'set' && argv.slice(at.index + 1).find((w) => !isFlag(w)) === 'env';
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    const name = longFlagName(word);
    const variable = setsEnv && !/^(?:-l|--selector)$/.test(argv[i - 1] ?? '') ? /^(?:-e=?)?[A-Za-z_][\w.-]*(?==)/.exec(word)?.[0] : undefined;
    if (variable !== undefined) { out.push(`${variable}=${WITHHELD}`); continue; }
    const piece = verb === 'patch' && word.startsWith('-p') ? word.slice(0, word[2] === '=' ? 3 : 2)
      : name === '--patch' || name === '--overrides' ? word.slice(0, name.length + 1) : undefined;
    if (piece !== undefined) {
      out.push(piece + redactPiece(word.slice(piece.length)));
      if (piece === word && argv[i + 1] !== undefined) out.push(redactPiece(argv[++i]!));
      continue;
    }
    if (!KEYED_CREDENTIAL_FLAGS.has(name) && !OPAQUE_CREDENTIAL_FLAGS.has(name)) {
      out.push(word);
      continue;
    }
    if (word.includes('=')) {
      out.push(`${name}=${redactFlagValue(name, word.slice(name.length + 1))}`);
      continue;
    }
    out.push(word);
    const value = argv[i + 1];
    if (value !== undefined) {
      out.push(redactFlagValue(name, value));
      i++;
    }
  }
  return out;
}
