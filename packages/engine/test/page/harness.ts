/**
 * A real page, in a real browser, against a real engine process. Only kubectl is fake.
 *
 * Everything else in this directory's neighbours reads the page's SOURCE and asserts on words in
 * it, which is how a delete dialog that named the wrong namespace, a Send button off the edge of
 * the window and a note about Nodes under `delete pod` all shipped with a green suite. These press
 * the buttons and read what a person would read.
 *
 * The engine is the launcher itself (`src/main.ts`) in a child process, so its wiring is under
 * test too. `engine.setup.ts` makes it into one file first, because that starts in half the time.
 * `kubectl` is a script on a PATH of this harness's making; it answers what a test tells it to and
 * logs what it was asked, and nothing here can reach a cluster.
 *
 * The browser is the Chrome already on the machine: `playwright-core` downloads nothing, and every
 * GitHub runner image has one. With no Chrome the files skip on a laptop and FAIL in CI, because a
 * suite that silently stopped opening a browser is the state this exists to end.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page, type Request } from 'playwright-core';
import { expect, inject } from 'vitest';

/**
 * How long to wait for something to appear. Only ever the cost of a failure: a GitHub runner can
 * take several seconds to start one of the processes behind a click.
 */
const PATIENCE = process.env.CI ? 25_000 : 8_000;
/** The options every page test is declared with. */
export const PAGE = { timeout: process.env.CI ? 90_000 : 30_000 };

const engineDir = fileURLToPath(new URL('../..', import.meta.url));

/** One scripted answer. The first rule whose `match` is found in the argv, space-joined, wins. */
export type Rule = {
  /** A regular expression over the command as typed: the app's own two flags are removed first. */
  match: string;
  stdout?: string;
  stderr?: string;
  exit?: number;
  /** Wait this long before answering. */
  delayMs?: number;
  /** Print these one at a time, `everyMs` apart, instead of `stdout`. */
  lines?: string[];
  /** The same, with nothing added: what kubectl prints does not arrive in whole lines. */
  chunks?: string[];
  everyMs?: number;
  /** Apply only while this plugin is missing from the kuberc's allowlist: a refused sign-in. */
  unlessAllowed?: string;
  /** Be a shell on a terminal: say its size, answer each line, `exit N` to leave. */
  shell?: boolean;
  /** The cluster answers 401 to it, as it does to a token that has expired. */
  refused?: boolean;
  /** The program that signs in fails, and says this. */
  unsigned?: string;
  /** Never exit. What a watch, a hung cluster or a `wait` that is not satisfied looks like. */
  hang?: boolean;
  /** Take this long to stop when it is asked to. */
  stopMs?: number;
  /**
   * Print what the test says, as it says it: see `Workbench.says`. It says what a `get -w` prints with
   * `--output-watch-events`, and without that flag there is no first column, as with kubectl itself.
   */
  watch?: boolean;
};

/** `exec` is the program it signs in with, and `program` what that is: a script for `sh`. Without one it lets everybody in. */
export type Context = { name: string; server?: string; namespace?: string; exec?: string; program?: string };

export type LaunchOptions = {
  contexts?: Context[];
  current?: string;
  rules?: Rule[];
  /** Files to put in the data directory before the engine starts, by relative path. */
  data?: Record<string, string>;
  viewport?: { width: number; height: number };
  /** With a Helm that was downloaded before. Its commands are matched and logged as `helm …`. */
  helm?: boolean;
  /** Start the engine from its sources, as `npm start` does. */
  fromSource?: boolean;
};

export type Workbench = {
  page: Page;
  /** Replace the script the fake kubectl follows, from now on. */
  rules(rules: Rule[]): void;
  /** Every command the fake was given, app flags removed, oldest first. What the app wants to know by itself is left out. */
  ran(): string[];
  /** The kubeconfig that each connection to a cluster was made with, oldest first. */
  signedInWith(): string[];
  /** The scratch directory: `data/` is the app's, `bin/` holds the fake kubectl. */
  dir: string;
  dataFile(name: string): string;
  /** The next lines of the one that watches. With none it ends. */
  says(...lines: string[]): void;
  /** Type a command and wait for the engine to have read it. */
  type(command: string): Promise<void>;
  send(): Promise<void>;
  /** Wait until an element's text matches. Fails with what it said instead. */
  sees(selector: string, text: RegExp): Promise<void>;
  /** Wait until kubectl has been started with this. Before then, stopping it stops nothing. */
  asked(command: string): Promise<void>;
  /** Wait until the page has asked everything it wants to know. It goes on by itself after what somebody does. */
  quiet(): Promise<void>;
  /** Wait until the page has written this down about its panels: a moment after the last change. */
  kept(what: 'cluster' | 'bottom' | 'open', value: unknown): Promise<void>;
  /** Load the page again, as a person pressing reload would. */
  reload(): Promise<void>;
  close(): Promise<void>;
};

/** Name, singular, whether it is in a namespace, group, kind and short names. */
type Type = readonly [string, string, boolean, string, string, readonly string[]];
const TYPES: readonly Type[] = [
  ['pods', 'pod', true, '', 'Pod', ['po']],
  ['services', 'service', true, '', 'Service', ['svc']],
  ['configmaps', 'configmap', true, '', 'ConfigMap', ['cm']],
  ['secrets', 'secret', true, '', 'Secret', []],
  ['namespaces', 'namespace', false, '', 'Namespace', ['ns']],
  ['nodes', 'node', false, '', 'Node', ['no']],
  ['deployments', 'deployment', true, 'apps', 'Deployment', ['deploy']],
];
/** The other types a map is about. */
const FOR_A_MAP: readonly Type[] = [
  ['statefulsets', 'statefulset', true, 'apps', 'StatefulSet', ['sts']],
  ['daemonsets', 'daemonset', true, 'apps', 'DaemonSet', ['ds']],
  ['cronjobs', 'cronjob', true, 'batch', 'CronJob', ['cj']],
  ['jobs', 'job', true, 'batch', 'Job', []],
  ['ingresses', 'ingress', true, 'networking.k8s.io', 'Ingress', ['ing']],
  ['networkpolicies', 'networkpolicy', true, 'networking.k8s.io', 'NetworkPolicy', ['netpol']],
  ['persistentvolumeclaims', 'persistentvolumeclaim', true, '', 'PersistentVolumeClaim', ['pvc']],
  ['horizontalpodautoscalers', 'horizontalpodautoscaler', true, 'autoscaling', 'HorizontalPodAutoscaler', ['hpa']],
  ['poddisruptionbudgets', 'poddisruptionbudget', true, 'policy', 'PodDisruptionBudget', ['pdb']],
  ['events', 'event', true, '', 'Event', ['ev']],
];

/** What a cluster says when it is asked what it serves, and what somebody may do there. */
const discovery = (types: readonly Type[]): Rule[] => [
  {
    match: '^api-resources -o json',
    stdout: JSON.stringify({
      kind: 'APIResourceList', apiVersion: 'v1', groupVersion: '',
      resources: types.map(([name, singularName, namespaced, group, kind, shortNames]) => ({
        name, singularName, namespaced, ...(group === '' ? {} : { group }), version: 'v1', kind, shortNames,
        verbs: ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'],
      })),
    }),
  },
  {
    match: '^get --raw /apis$',
    stdout: JSON.stringify({
      kind: 'APIGroupList', apiVersion: 'v1',
      groups: [...new Set(types.map((t) => t[3]).filter((g) => g !== ''))]
        .map((name) => ({ name, versions: [{ groupVersion: `${name}/v1`, version: 'v1' }], preferredVersion: { groupVersion: `${name}/v1`, version: 'v1' } })),
    }),
  },
  {
    match: '^auth can-i --list',
    stdout: 'Resources   Non-Resource URLs   Resource Names   Verbs\n*.*         []                  []               [*]\n            [*]                 []               [*]\n',
  },
  { match: '^get --raw ', stderr: 'Error from server (NotFound): the server could not find the requested resource\n', exit: 1 },
];

/** A cluster with this in it, for a map: every list has all of it, and the engine picks what it asked for. */
export const clusterOf = (objects: object[]): Rule[] => [...discovery([...TYPES, ...FOR_A_MAP]), { match: '^get [a-z.,0-9]+( -A| -n \\S+)? -o json$', stdout: listOf(objects) }];

export const PODS = [
  'NAME    READY   STATUS    RESTARTS   AGE',
  'web-1   1/1     Running   0          4d',
  'web-2   0/1     Pending   3          4d',
  '',
].join('\n');

/** What `kubectl get … -o json` prints. */
export const listOf = (items: object[]): string => JSON.stringify({ apiVersion: 'v1', kind: 'List', items });
/** A pod with one container, which waits because of this. Without a reason it is ready. */
export const podThatWaits = (name: string, reason: string, message?: string, namespace = 'default') => ({
  apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace, creationTimestamp: new Date().toISOString() },
  spec: { nodeName: 'n', containers: [{ name: 'app' }] },
  status: { phase: reason ? 'Pending' : 'Running', containerStatuses: [{ name: 'app', image: 'nginx:9', ready: !reason, state: reason ? { waiting: { reason, ...(message && { message }) } } : { running: {} } }] },
});

/** What the app reads by itself to say why a row is not ready: the objects, their pods and their events. */
const WHY = '^get ((events|pods) -n \\S+( --\\S+)?|\\S.* --ignore-not-found) -o json$';

const DEFAULTS: Rule[] = [
  { match: WHY, stdout: listOf([]) },
  { match: '^get ns -o name', stdout: 'namespace/default\nnamespace/kube-system\n' },
  { match: '^get pods?( -n \\S+)?$', stdout: PODS },
];

/** The kubectl stand-in. CommonJS, one file, driven by `plan.json` beside it. */
const FAKE = `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const argv = process.argv.slice(2);
const here = __dirname;
if (argv[0] === 'version') {
  console.log(JSON.stringify({ clientVersion: { gitVersion: 'v1.36.1' } }));
} else if (argv[0] === 'proxy') {
  fs.appendFileSync(path.join(here, 'proxies.log'), process.env.KUBECONFIG + '\\n');
  require(${JSON.stringify(fileURLToPath(new URL('../fixtures/proxy-that-signs-in.cjs', import.meta.url)))})(argv, (q, r) => {
    const said = q.url.split('?unsigned=')[1];
    if (said) process.stderr.write(decodeURIComponent(said) + '\\nE1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: getting credentials: exec: executable x failed with exit code 1\\n');
    r.statusCode = said ? 500 : /refused/.test(q.url) ? 401 : 200;
    r.setHeader('content-type', 'application/json');
    r.end('{}');
  });
} else {
  const words = argv.filter((w) => !/^--(kuberc|request-timeout|output-watch-events)=/.test(w));
  const text = words.join(' ');
  fs.appendFileSync(path.join(here, 'ran.log'), JSON.stringify(text) + '\\n');
  const rules = JSON.parse(fs.readFileSync(path.join(here, 'plan.json'), 'utf8'));
  const kuberc = (argv.find((w) => w.startsWith('--kuberc=')) || '').slice(9);
  const allowed = kuberc ? fs.readFileSync(kuberc, 'utf8') : '';
  const applies = (r) => new RegExp(r.match).test(text) && !(r.unlessAllowed && allowed.includes(r.unlessAllowed));
  const rule = rules.find(applies) || { stderr: 'fake kubectl has no rule for: ' + text + '\\n', exit: 1 };
  const finish = () => {
    if (rule.stopMs) process.on('SIGTERM', () => setTimeout(() => process.exit(1), rule.stopMs));
    if (rule.hang) { setInterval(() => {}, 1 << 30); return; }
    process.exitCode = rule.exit || 0;
  };
  if (rule.watch) {
    const said = path.join(here, 'said.txt');
    const from = argv.includes('--output-watch-events=true') ? 0 : 11;
    let n = 0;
    setInterval(() => {
      const all = fs.existsSync(said) ? fs.readFileSync(said, 'utf8').split('\\n').slice(0, -1) : [];
      for (const line of all.slice(n)) { if (line === '') process.exit(0); process.stdout.write(line.slice(from) + '\\n'); }
      n = all.length;
    }, 20);
    return;
  }
  if (rule.shell) {
    const size = () => (process.stdout.isTTY ? process.stdout.columns + 'x' + process.stdout.rows : 'no terminal');
    console.log('size ' + size());
    process.stdout.on('resize', () => console.log('now ' + size()));
    require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
      if (l.startsWith('exit ')) process.exit(Number(l.slice(5)));
      console.log('got <' + l + '>');
    });
    return;
  }
  if (rule.refused || rule.unsigned) {
    const server = /server:\\s*(\\S+)/.exec(fs.readFileSync(process.env.KUBECONFIG, 'utf8'))[1];
    http.get(server + (rule.refused ? '/api?refused' : '/api?unsigned=' + encodeURIComponent(rule.unsigned)), (r) => { r.resume(); r.on('end', answer); });
  } else answer();
  function answer() { setTimeout(() => {
    if (rule.stderr) process.stderr.write(rule.stderr);
    if (rule.stdout) process.stdout.write(rule.stdout);
    const parts = rule.chunks || (rule.lines && rule.lines.map((l) => l + '\\n'));
    if (!parts) return finish();
    let n = 0;
    const tick = () => {
      if (n < parts.length) process.stdout.write(parts[n++]);
      if (n < parts.length) setTimeout(tick, rule.everyMs || 30); else finish();
    };
    tick();
  }, rule.delayMs || 0); }
}
`;

/** Chrome where there is one. `undefined` means this machine has none. */
let launching: Promise<Browser | undefined> | undefined;
function browser(): Promise<Browser | undefined> {
  return (launching ??= chromium.launch({ channel: 'chrome' }).catch(() => undefined));
}

/**
 * Whether these files can run here. Windows is out because the fake kubectl is a shebang script,
 * which is the same reason every other child-process test in this repository skips it.
 */
export async function canOpenAPage(): Promise<boolean> {
  if (process.platform === 'win32') return false;
  if ((await browser()) !== undefined) return true;
  if (process.env.CI) throw new Error('no Chrome on this CI runner, so the page is not being tested at all');
  return false;
}

export async function closeBrowser(): Promise<void> {
  await (await launching)?.close();
  launching = undefined;
}

const OWN_COMMANDS = new RegExp(`^(api-resources|get --raw|auth can-i)|${WHY}`);

export async function launch(opts: LaunchOptions = {}): Promise<Workbench> {
  // Short, because the engine puts its sockets in here and a Mac takes a path of 103 characters.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpage-'));
  const bin = path.join(dir, 'bin');
  const data = path.join(dir, 'data');
  fs.mkdirSync(bin);
  fs.mkdirSync(data);
  for (const [name, text] of Object.entries(opts.data ?? {})) {
    fs.mkdirSync(path.dirname(path.join(data, name)), { recursive: true });
    fs.writeFileSync(path.join(data, name), text);
  }
  const rules = (list: Rule[]): void => {
    fs.writeFileSync(path.join(bin, 'plan.json'), JSON.stringify([...list, ...discovery(TYPES), ...DEFAULTS]));
  };
  rules(opts.rules ?? []);
  fs.writeFileSync(path.join(bin, 'kubectl'), FAKE, { mode: 0o755 });

  if (opts.helm === true) {
    const helm = path.join(data, 'binaries', 'helm', 'v4.3.3', 'helm');
    const program = FAKE.replace('const here = __dirname;', `const here = ${JSON.stringify(bin)};`).replace("words.join(' ')", "['helm', ...words].join(' ')");
    fs.mkdirSync(path.dirname(helm), { recursive: true });
    fs.writeFileSync(helm, program, { mode: 0o755 });
    fs.writeFileSync(`${helm}.install.json`, JSON.stringify({
      schema: 1, version: 'v4.3.3', sha256: createHash('sha256').update(program).digest('hex'), signature: 'unavailable', installedAt: new Date().toISOString(),
    }));
  }

  const contexts = opts.contexts ?? [{ name: 'dev' }];
  const kubeconfig = path.join(dir, 'kubeconfig');
  fs.writeFileSync(kubeconfig, JSON.stringify({
    apiVersion: 'v1', kind: 'Config',
    ...(opts.current !== undefined && { 'current-context': opts.current }),
    clusters: contexts.map((c) => ({ name: c.name, cluster: { server: c.server ?? 'https://example.invalid:6443' } })),
    contexts: contexts.map((c) => ({
      name: c.name,
      context: { cluster: c.name, user: c.name, ...(c.namespace !== undefined && { namespace: c.namespace }) },
    })),
    users: contexts.map((c) => ({
      name: c.name,
      user: c.exec === undefined
        ? { token: 'not-a-real-token' }
        : { exec: { apiVersion: 'client.authentication.k8s.io/v1beta1', command: c.exec, args: ['get-token'] } },
    })),
  }));
  for (const c of contexts) {
    if (c.exec !== undefined) fs.writeFileSync(path.join(bin, c.exec), `#!/bin/sh\n${c.program ?? ''}\n`, { mode: 0o755 });
  }

  const child: ChildProcess = spawn(process.execPath, opts.fromSource === true
    ? ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', './loader.mjs', 'src/main.ts']
    : [inject('engine')], {
    cwd: engineDir,
    env: {
      HOME: dir, TMPDIR: dir, KUBECONFIG: kubeconfig, KUBECTLMAN_DATA: data,
      PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = await new Promise<string>((resolve, reject) => {
    let out = '';
    const late = setTimeout(() => reject(new Error(`the engine did not start:\n${out}`)), 20_000);
    const read = (d: Buffer): void => {
      out += d.toString();
      const m = /open\s+(http:\/\/\S+)/.exec(out);
      if (m) { clearTimeout(late); resolve(m[1]!); }
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.once('exit', (code) => { clearTimeout(late); reject(new Error(`the engine exited ${String(code)}:\n${out}`)); });
  });

  const chrome = await browser();
  if (chrome === undefined) throw new Error('no browser');
  const context = await chrome.newContext({ viewport: opts.viewport ?? { width: 1280, height: 820 }, colorScheme: 'light' });
  const page = await context.newPage();
  page.setDefaultTimeout(PATIENCE);
  /** What the page is waiting for, but for the events, which never end. */
  const underway = new Set<Request>();
  let asked = 0;
  page.on('request', (r) => { if (!r.url().endsWith('/v1/events')) { underway.add(r); asked++; } });
  const over = (r: Request): void => { underway.delete(r); };
  page.on('requestfinished', over);
  page.on('requestfailed', over);

  const ready = async (): Promise<void> => {
    await page.waitForFunction(() => document.getElementById('sync')?.dataset.state === 'ok'
      && ((document.getElementById('targetPick') as HTMLSelectElement | null)?.options.length !== 0
        || /No (cluster|usable)/.test(document.getElementById('tree')?.textContent ?? '')));
  };
  await page.goto(url);
  await ready();

  const type = async (command: string): Promise<void> => {
    const answered = page.waitForResponse((r) => r.url().endsWith('/v1/command') && r.request().postData()?.includes(JSON.stringify(command).slice(1, -1)) === true);
    await page.fill('#literal', command);
    await answered;
  };

  const ran = (): string[] => {
    try {
      return fs.readFileSync(path.join(bin, 'ran.log'), 'utf8').split('\n').filter(Boolean)
        .map((l) => JSON.parse(l) as string).filter((t) => !OWN_COMMANDS.test(t));
    } catch {
      return [];
    }
  };

  return {
    page,
    rules,
    dir,
    dataFile: (name) => path.join(data, name),
    signedInWith: () => fs.readFileSync(path.join(bin, 'proxies.log'), 'utf8').split('\n').filter(Boolean),
    ran,
    asked: async (command) => {
      const until = Date.now() + PATIENCE;
      while (!ran().includes(command)) {
        if (Date.now() > until) throw new Error(`kubectl was never given "${command}"; it was given: ${ran().join(' | ')}`);
        await new Promise((r) => { setTimeout(r, 25); });
      }
    },
    says: (...lines) => { fs.appendFileSync(path.join(bin, 'said.txt'), `${lines.join('\n')}\n`); },
    type,
    send: async () => { await page.click('#send'); },
    sees: async (selector, text) => {
      const read = (): Promise<string> => page.$eval(selector, (n) => n.textContent ?? '');
      const until = Date.now() + PATIENCE;
      for (;;) {
        const said = await read().catch(() => '(no such element)');
        if (text.test(said)) return;
        if (Date.now() > until) throw new Error(`${selector} never matched ${String(text)}; it says: ${said}`);
        await new Promise((r) => { setTimeout(r, 25); });
      }
    },
    quiet: async () => {
      const until = Date.now() + 2 * PATIENCE;
      for (let before = -1; before !== asked || underway.size > 0;) {
        if (Date.now() > until) throw new Error(`the page still waits for ${[...underway].map((r) => r.url()).join(' ')}`);
        before = asked;
        // On its own clock, and longer than it waits before it asks something.
        await page.evaluate(() => new Promise((r) => { setTimeout(r, 300); }));
      }
    },
    kept: async (what, value) => {
      const file = path.join(data, 'prefs.json');
      await expect.poll(() => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).panels?.[what] : undefined)).toBe(value);
    },
    reload: async () => { await page.reload(); await ready(); },
    close: async () => {
      // A request that a test passes on may still be under way, which is no fault of that test.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
      const gone = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
      child.kill('SIGTERM');
      const hard = setTimeout(() => child.kill('SIGKILL'), 3000);
      if (child.exitCode === null && child.signalCode === null) await gone;
      clearTimeout(hard);
      // Checked after every test, whatever it was about: a `kubectl proxy` that outlives the engine
      // is an open port with somebody's cluster credentials behind it.
      const left = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(bin));
      for (const l of left) process.kill(Number.parseInt(l, 10), 'SIGKILL');
      const folders = fs.readdirSync(dir).filter((f) => f.startsWith('kubectlman-'));
      fs.rmSync(dir, { recursive: true, force: true });
      if (left.length > 0) throw new Error(`the engine left ${left.length} running:\n${left.join('\n')}`);
      if (folders.length > 0) throw new Error(`the engine left ${folders.length} temporary folders`);
    },
  };
}
