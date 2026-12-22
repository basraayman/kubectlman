import { describe, expect, it } from 'vitest';
import { freeze, KUBECTL_VERBS, parseCommand, readsManifest, renderCommand, stillNeeds } from '../src/command.js';
import { COMMANDS, commandList } from '../src/commands.js';
import { classify } from '../src/gate.js';

const root = (verb: string): string => verb.split(' ')[0]!;
/** Not offered: what the app refuses, and what only talks about kubectl itself. */
const LEFT_OUT = ['alpha', 'config', 'kuberc', 'kubectl', 'plugin', 'proxy', 'completion', 'help', 'options'];

describe('the commands the bar offers', () => {
  it('are all of those of kubectl, but for the ones that make no sense here', () => {
    expect(new Set(COMMANDS.map((c) => root(c.verb)))).toEqual(new Set([...KUBECTL_VERBS].filter((v) => !LEFT_OUT.includes(v))));
    expect(new Set(COMMANDS.map((c) => c.verb)).size).toBe(COMMANDS.length);
  });

  it('each come with an example of that command, which needs nothing more and is not refused', () => {
    for (const platform of ['linux', 'win32'] as const) for (const { verb, example } of commandList(platform)) {
      expect(example.startsWith(`kubectl ${verb}`), example).toBe(true);
      const argv = freeze(example);
      expect([example, stillNeeds(argv)]).toEqual([example, undefined]);
      // `edit` never reaches the gate as itself: see `editAsGet`.
      if (verb !== 'edit') expect([example, classify(argv, { plugins: [] }, platform).decision]).not.toEqual([example, 'reject']);
    }
  });

  it('leave out cp on Windows, where kubectl takes no path for it', () => {
    const verbs = (platform: NodeJS.Platform) => commandList(platform).map((c) => c.verb);
    expect(verbs('darwin').filter((v) => !verbs('win32').includes(v))).toEqual(['cp']);
  });

  it('say which of them the fields can hold, and that is true', () => {
    for (const { verb, fields } of commandList()) {
      const asked = { verb, kind: 'pods', name: 'web', flags: [] };
      expect([verb, parseCommand(`kubectl ${verb} pods`).kind === 'structured']).toEqual([verb, fields]);
      if (fields) expect(parseCommand(renderCommand(asked))).toEqual({ kind: 'structured', value: asked });
    }
  });

  it('say which take the manifest in the editor', () => {
    expect(commandList().filter((c) => c.manifest).map((c) => c.verb)).toEqual(['apply', 'create', 'replace', 'diff']);
    for (const c of commandList()) expect([c.verb, readsManifest(freeze(c.example))]).toEqual([c.verb, c.manifest]);
  });

  it('are offered on what kubectl finds a pod for, which no cluster says', () => {
    for (const verb of ['logs', 'exec', 'attach', 'port-forward']) {
      expect([verb, commandList().find((c) => c.verb === verb)!.only]).toEqual([verb, expect.arrayContaining(['deployments', 'statefulsets', 'services', 'jobs'])]);
    }
  });

  it('say which ask first', () => {
    const asks = commandList().filter((c) => c.asks).map((c) => c.verb);
    expect(asks).toEqual(expect.arrayContaining(['delete', 'exec', 'apply', 'rollout restart', 'drain']));
    for (const verb of ['get', 'logs', 'edit', 'rollout status', 'diff', 'top']) expect(asks).not.toContain(verb);
  });
});

describe('readsManifest', () => {
  it('is about -f -, however it is written', () => {
    for (const t of ['kubectl apply -f -', 'kubectl apply -f-', 'kubectl create --filename=- -n shop', 'kubectl -n shop diff --filename -', 'kubectl delete -f -']) {
      expect([t, readsManifest(freeze(t))]).toEqual([t, true]);
    }
    for (const t of ['kubectl apply -f /x.yaml', 'kubectl logs -f web', 'kubectl exec web -- cat -f -', 'kubectl get pods', 'kubectl cp - web:/x']) {
      expect([t, readsManifest(freeze(t))]).toEqual([t, false]);
    }
  });
});
