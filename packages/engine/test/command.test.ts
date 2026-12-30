import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KUBECTL_FLAG_TABLE } from '../src/generated/kubectl-v1.38.0.js';
import {
  canWatch, copyDirection, editAsGet, expandHome, filePathSites, findVariables, flagArity, freeze, insertFlags,
  interpolate, InterpolationError, isRelativeFilePath, localPathSites, locateCommandName, locateVerb, namespaceOf,
  outputShape, parseCommand, ParseError, quoteCommand, renderCommand, resolveLocalPaths, shortFlagTakesValue, shorthandLetters,
  splitLine, stillNeeds, streamsOutput, type Structured, withKubectl, wordsIn,
} from '../src/command.js';

function structured(text: string): Structured {
  const p = parseCommand(text);
  if (p.kind !== 'structured') throw new Error(`expected structured, got: ${p.reason}`);
  return p.value;
}

function reasonOf(text: string): string {
  const p = parseCommand(text);
  if (p.kind !== 'unstructured') throw new Error('expected unstructured');
  return p.reason;
}

describe('parseCommand', () => {
  it('parses a simple get into a structured form', () => {
    expect(structured('kubectl get pods -n kube-system')).toEqual({
      verb: 'get',
      kind: 'pods',
      namespace: 'kube-system',
      flags: [],
    });
  });

  it('parses a name, long and short flags and both value spellings', () => {
    // `get`, not `describe`: `kubectl describe` has no `-o` at all, which the hand-written flag
    // table could not say and the generated one does ("unknown shorthand flag: 'o' in -o", v1.36.1).
    expect(structured('kubectl get pod web-1 --namespace=prod -o wide -A --show-labels')).toEqual({
      verb: 'get',
      kind: 'pod',
      name: 'web-1',
      namespace: 'prod',
      flags: [
        { name: '-o', value: 'wide', enabled: true },
        { name: '-A', enabled: true },
        { name: '--show-labels', enabled: true },
      ],
    });
    // And a flag the verb does not define is refused rather than guessed at, in either spelling.
    expect(parseCommand('kubectl describe pod web-1 -o wide')).toEqual({
      kind: 'unstructured',
      reason: 'the flag -o is not recognised, so it is unclear whether it takes a value',
    });
    expect(parseCommand('kubectl get pods --timeout 5s').kind).toBe('unstructured');
    expect(structured('kubectl get pods --output json').flags).toEqual([
      { name: '--output', value: 'json', enabled: true },
    ]);
  });

  it('keeps {{variables}} as plain values in the structured form', () => {
    expect(structured('kubectl get pods -n {{ns}}').namespace).toBe('{{ns}}');
  });

  it.each([
    ['kubectl get pods -- x', /a -- in it/],
    ['kubectl exec "my pod" -- sh', /quoted/],
    ['kubectl get pods,svc', /several resource types/],
    ["kubectl get -o jsonpath='{.items[*].metadata.name}'", /quoted/],
    ['kubectl node-shell node-1', /not one of kubectl's own commands/],
  ])('falls back to unstructured for %s', (text, reason) => {
    const p = parseCommand(text);
    expect(p.kind).toBe('unstructured');
    if (p.kind === 'unstructured') expect(p.reason).toMatch(reason);
  });

  it('does not call a real verb unknown when the reason is something else', () => {
    for (const text of ['kubectl rollout', 'kubectl config use-context dev', 'kubectl create ns shop']) {
      expect(reasonOf(text)).not.toMatch(/own commands/);
      expect(reasonOf(text)).toMatch(/has no fields/);
    }
  });

  it.each([
    ['kubectl get pods --frobnicate', /--frobnicate/],
    ['kubectl get pod/web-1', /kind\/name/],
    ['kubectl get pods a b', /more than one object/],
    ['kubectl -n prod get pods', /before the verb/],
    ['kubectl get pods -n a -n b', /namespace.*more than once/],
    ['kubectl get pods -n', /needs a value/],
    ['kubectl get "my pods"', /quoted/],
    ['kubectl', /no verb/],
    ['', /empty/],
    ['kustomize build x', /kubectl/],
    ['kubectl get pods "unterminated', /unbalanced/],
  ])('explains why %j is unstructured', (text, reason) => {
    expect(reasonOf(text)).toMatch(reason);
  });

  it('round-trips structured -> text -> structured without changing the text', () => {
    const s: Structured = {
      verb: 'get',
      kind: 'pods',
      name: 'web-1',
      namespace: 'kube-system',
      flags: [
        { name: '-o', value: 'yaml', enabled: true },
        { name: '--selector', value: 'app=web', enabled: true },
        { name: '--show-labels', enabled: true },
      ],
    };
    const text = renderCommand(s);
    expect(text).toBe('kubectl get pods web-1 -n kube-system -o yaml --selector=app=web --show-labels');
    const back = structured(text);
    expect(back).toEqual(s);
    expect(renderCommand(back)).toBe(text);
  });

  it('normalises equivalent spellings to one canonical text', () => {
    const a = renderCommand(structured('kubectl get -n x pods --output=json'));
    const b = renderCommand(structured('kubectl get pods --namespace x --output json'));
    expect(a).toBe('kubectl get pods -n x --output=json');
    expect(b).toBe('kubectl get pods -n x --output=json');
  });
});

describe('renderCommand', () => {
  it('omits disabled flags but keeps them in the structure', () => {
    const s: Structured = {
      verb: 'get',
      kind: 'pods',
      flags: [
        { name: '-A', enabled: false },
        { name: '-o', value: 'wide', enabled: true },
      ],
    };
    expect(renderCommand(s)).toBe('kubectl get pods -o wide');
  });

  it('quotes values so the rendered text freezes back to the same words', () => {
    const s: Structured = {
      verb: 'get',
      kind: 'pods',
      namespace: "it's a ns; rm -rf $HOME",
      flags: [{ name: '--selector', value: 'a b', enabled: true }],
    };
    expect(freeze(renderCommand(s))).toEqual([
      'get',
      'pods',
      '-n',
      "it's a ns; rm -rf $HOME",
      '--selector=a b',
    ]);
  });

  it('leaves {{variables}} bare so the template stays a template', () => {
    expect(renderCommand({ verb: 'get', kind: 'pods', namespace: '{{ns}}', flags: [] })).toBe(
      'kubectl get pods -n {{ns}}',
    );
  });

  it('refuses structure that would render a different command than it describes', () => {
    expect(() => renderCommand({ verb: 'get', kind: '--all', flags: [] })).toThrow(TypeError);
    expect(() => renderCommand({ verb: 'get', name: 'x', flags: [] })).toThrow(TypeError);
    expect(() => renderCommand({ verb: '-n', flags: [] })).toThrow(TypeError);
    expect(() =>
      renderCommand({ verb: 'get', flags: [{ name: 'force', enabled: true }] }),
    ).toThrow(TypeError);
  });
});

describe('interpolate', () => {
  it('substitutes a value into an argument position', () => {
    expect(interpolate('kubectl get pods -n {{ns}}', { ns: 'prod' })).toBe('kubectl get pods -n prod');
    expect(interpolate('kubectl get pods --selector=app={{app}}', { app: 'web' })).toBe(
      'kubectl get pods --selector=app=web',
    );
    expect(interpolate('kubectl get pods {{ name }}', { name: 'web-1' })).toBe('kubectl get pods web-1');
  });

  it.each(['kubectl {{action}} pods', 'kubectl get pods {{flag}}=x', 'kubectl get pods --{{f}}'])(
    'refuses %s because the variable lands in a verb or flag position',
    (t) =>
      expect(() => interpolate(t, { action: 'delete', flag: '--force', f: 'force' })).toThrow(
        InterpolationError,
      ),
  );

  it('refuses variables in verb or flag-name position even when the variable is unknown', () => {
    expect(() => interpolate('kubectl {{action}} ns prod', {})).toThrow(InterpolationError);
    expect(() => interpolate('kubectl get pods --{{f}}=1', {})).toThrow(InterpolationError);
    expect(() => interpolate('kubectl get pods -{{f}}', {})).toThrow(InterpolationError);
    expect(() => interpolate('{{bin}} get pods', { bin: 'kubectl' })).toThrow(InterpolationError);
  });

  it('refuses a variable in a quoted verb or flag position too', () => {
    expect(() => interpolate('kubectl "{{action}}" pods', { action: 'delete' })).toThrow(InterpolationError);
    expect(() => interpolate("kubectl get pods '--{{f}}'", { f: 'force' })).toThrow(InterpolationError);
  });

  it('refuses a value that would turn an argument into a flag', () => {
    expect(() => interpolate('kubectl get pods {{n}}', { n: '--all-namespaces' })).toThrow(InterpolationError);
    expect(() => interpolate('kubectl get pods "{{n}}"', { n: '-A' })).toThrow(InterpolationError);
    // an empty value must not let the following literal become a flag
    expect(() => interpolate('kubectl get pods {{e}}-A', { e: '' })).toThrow(InterpolationError);
  });

  it('allows a dash that is not at the start of the token', () => {
    expect(interpolate('kubectl get pods --selector={{s}}', { s: '-x' })).toBe(
      'kubectl get pods --selector=-x',
    );
  });

  it('never lets a value add, split or break out of a word', () => {
    const evil = "web-1 -n prod; $(id) `id` 'q\" x";
    for (const text of [
      'kubectl get pods {{v}}',
      "kubectl get pods '{{v}}'",
      'kubectl get pods "{{v}}"',
      'kubectl get pods --selector=x={{v}}',
    ]) {
      const argv = freeze(interpolate(text, { v: evil }));
      expect(argv).toHaveLength(3);
      expect(argv.slice(0, 2)).toEqual(['get', 'pods']);
      expect(argv[2]).toContain(evil);
    }
  });

  it('does not re-expand a value that itself looks like a variable', () => {
    expect(freeze(interpolate('kubectl get pods {{a}}', { a: '{{b}}', b: 'x' }))).toEqual(['get', 'pods', '{{b}}']);
  });

  it('does not match inherited object properties as variables', () => {
    expect(interpolate('kubectl get pods {{constructor}}', {})).toBe('kubectl get pods {{constructor}}');
    expect(findVariables('kubectl get pods {{constructor}}')).toEqual(['constructor']);
  });

  it('leaves an unknown variable untouched and reports it', () => {
    const out = interpolate('kubectl get pods -n {{ns}} {{missing}}', { ns: 'prod' });
    expect(out).toBe('kubectl get pods -n prod {{missing}}');
    expect(findVariables(out)).toEqual(['missing']);
  });

  it('does not put the value in the error message', () => {
    expect(() => interpolate('kubectl {{a}} pods', { a: 's3cret' })).toThrow(/\{\{a\}\}/);
    try {
      interpolate('kubectl {{a}} pods', { a: 's3cret' });
    } catch (e) {
      expect((e as Error).message).not.toContain('s3cret');
    }
  });
});

describe('interpolate and the verb position', () => {
  it.each([
    ['kubectl -n {{ns}} get pods', 'kubectl -n prod get pods'],
    ['kubectl --namespace {{ns}} get pods', 'kubectl --namespace prod get pods'],
    ['kubectl --namespace={{ns}} get pods', 'kubectl --namespace=prod get pods'],
    ['kubectl --context {{c}} -n {{ns}} get pods', 'kubectl --context prod -n prod get pods'],
    ['kubectl -A get pods {{ns}}', 'kubectl -A get pods prod'],
  ])('allows %s', (t, expected) => {
    expect(interpolate(t, { ns: 'prod', c: 'prod' })).toBe(expected);
    expect(freeze(expected)).toContain('get');
  });

  it('still refuses a variable in the verb position with no flag before it', () => {
    expect(() => interpolate('kubectl {{action}} ns prod', { action: 'delete' })).toThrow(/verb position/);
  });

  it('still refuses a variable in the verb position after a value flag has its value', () => {
    expect(() => interpolate('kubectl -n prod {{action}} pods', { action: 'delete' })).toThrow(/verb position/);
    expect(() => interpolate('kubectl -A {{action}} pods', { action: 'delete' })).toThrow(/verb position/);
  });

  it('refuses after a flag of unknown arity and says the position is ambiguous', () => {
    for (const t of [
      'kubectl --frob {{x}} get pods',
      'kubectl --frob {{x}}',
      'kubectl --frob y {{x}}',
      // the variable is not adjacent to the first unknown flag
      'kubectl --frob 5s --insecure-skip-tls-verify {{x}} pods',
      'kubectl --frob 5s --other-frob {{x}} pods',
      'kubectl --frob 5s -n prod {{x}} pods',
    ]) {
      expect(() => interpolate(t, { x: 'delete' })).toThrow(/ambiguous/);
      expect(() => interpolate(t, { x: 'delete' })).not.toThrow(/in the verb position/);
    }
  });

  it('refuses a variable after a flag whose arity differs between commands', () => {
    // `-w` is `--watch` (a boolean) on `get` and `events` and `--www` (a value) on `proxy`, so
    // with no command resolved it has NO arity, and the generated table says so rather than
    // picking one. Still refused — by the ambiguity rule instead of the dispatch rule.
    const t = 'kubectl -w events {{x}} --all';
    expect(() => interpolate(t, { x: 'delete' })).toThrow(InterpolationError);
    expect(() => interpolate(t, { x: 'delete' })).toThrow(/ambiguous/);
  });

  it.each([
    'kubectl --force events {{x}} --all',
    'kubectl -A events {{x}} --all',
    'kubectl --recursive events {{x}} --all',
    'kubectl --show-labels events {{x}} --all',
  ])('refuses a variable where cobra would dispatch, in %s', (t) => {
    // `--force` is a boolean to the verb, so locateVerb reads the verb as `events` and this
    // variable as a resource kind — but cobra eats `events` and dispatches on the variable, so
    // `x=delete` would hide a delete inside a template that reads as a list of events.
    expect(() => interpolate(t, { x: 'delete' })).toThrow(InterpolationError);
    expect(() => interpolate(t, { x: 'delete' })).toThrow(/would dispatch on/);
    // Distinct from the verb-position message, which would not match the words the user counts.
    expect(() => interpolate(t, { x: 'delete' })).not.toThrow(/in the verb position/);
  });

  it('does not refuse after a boolean flag root does define', () => {
    expect(interpolate('kubectl --warnings-as-errors get {{kind}}', { kind: 'pods' })).toBe(
      'kubectl --warnings-as-errors get pods',
    );
    expect(interpolate('kubectl --insecure-skip-tls-verify get {{kind}}', { kind: 'pods' })).toBe(
      'kubectl --insecure-skip-tls-verify get pods',
    );
  });

  it('still calls it the verb position when both rules name the same word', () => {
    expect(() => interpolate('kubectl --warnings-as-errors {{action}} ns', { action: 'delete' }))
      .toThrow(/in the verb position/);
  });
});

describe('global flags of known arity', () => {
  it('locates the verb after --request-timeout and refuses a variable there', () => {
    const t = 'kubectl --request-timeout 5s --insecure-skip-tls-verify {{action}} pods';
    expect(() => interpolate(t, { action: 'delete' })).toThrow(/verb position/);
    expect(interpolate('kubectl --request-timeout {{t}} get pods', { t: '5s' })).toBe(
      'kubectl --request-timeout 5s get pods',
    );
  });
  it.each([
    '--as', '--as-group', '--as-uid', '--as-user-extra', '--cache-dir', '--certificate-authority',
    '--client-certificate', '--client-key', '--cluster', '--context', '--kubeconfig', '--kuberc',
    '--log-flush-frequency', '--password', '--profile', '--profile-output', '--request-timeout',
    '--tls-server-name', '--token', '--user', '--username', '--vmodule', '-n', '--namespace',
    '-s', '--server', '-v', '--v',
  ])('%s takes a value', (flag) => {
    expect(locateVerb([flag, 'x', 'get'])).toEqual({ kind: 'verb', index: 2 });
  });
  it.each(['--disable-compression', '--insecure-skip-tls-verify', '--match-server-version', '--warnings-as-errors'])(
    '%s takes no value',
    (flag) => expect(locateVerb([flag, 'get'])).toEqual({ kind: 'verb', index: 1 }),
  );
});

describe('locateVerb', () => {
  it('finds the verb with no flags before it', () => {
    expect(locateVerb(['get', 'pods'])).toEqual({ kind: 'verb', index: 0 });
  });
  it('skips a value flag and its value, in all spellings', () => {
    expect(locateVerb(['-n', 'prod', 'get', 'pods'])).toEqual({ kind: 'verb', index: 2 });
    expect(locateVerb(['--namespace', 'prod', 'delete'])).toEqual({ kind: 'verb', index: 2 });
    expect(locateVerb(['--namespace=prod', 'get'])).toEqual({ kind: 'verb', index: 1 });
    expect(locateVerb(['--context', 'a', '-n', 'b', 'get'])).toEqual({ kind: 'verb', index: 4 });
  });
  it('does not consume a word after a boolean flag', () => {
    expect(locateVerb(['-A', 'get', 'pods'])).toEqual({ kind: 'verb', index: 1 });
    expect(locateVerb(['--all-namespaces', '--show-labels', 'get'])).toEqual({ kind: 'verb', index: 2 });
  });
  it('reports ambiguity after a flag of unknown arity instead of guessing', () => {
    expect(locateVerb(['--frob', 'delete', 'pods'])).toEqual({ kind: 'ambiguous', candidates: [1, 2] });
    expect(locateVerb(['-x', 'delete'])).toEqual({ kind: 'ambiguous', candidates: [1] });
  });
  it('lists every later non-dash word as a candidate, not just the next one', () => {
    expect(locateVerb(['--frob', '5s', '--insecure-skip-tls-verify', 'delete', 'pods'])).toEqual({
      kind: 'ambiguous',
      candidates: [1, 3, 4],
    });
  });
  it('treats an unknown flag followed by another flag, or nothing, as unambiguous', () => {
    expect(locateVerb(['--frob', '-A', 'get'])).toEqual({ kind: 'verb', index: 2 });
    expect(locateVerb(['--frob=1', 'get'])).toEqual({ kind: 'verb', index: 1 });
    expect(locateVerb(['--frob'])).toEqual({ kind: 'none' });
    expect(locateVerb([])).toEqual({ kind: 'none' });
  });
  it('returns none when a value flag swallows the last word', () => {
    expect(locateVerb(['-n', 'prod'])).toEqual({ kind: 'none' });
  });
});

describe('locateCommandName', () => {
  it('finds the name with no flags before it', () => {
    expect(locateCommandName(['get', 'pods'])).toEqual({ kind: 'name', index: 0 });
  });

  it('lets a flag root does not define eat the word after it, as cobra does', () => {
    // Verified against kubectl: `--force events delete --all` routes to delete, and
    // `--force events` answers "unknown flag: --force" rather than running events.
    expect(locateCommandName(['--force', 'events', 'delete', '--all'])).toEqual({ kind: 'name', index: 2 });
    expect(locateCommandName(['--recursive', 'pods', 'delete', '--all'])).toEqual({ kind: 'name', index: 2 });
    expect(locateCommandName(['-A', 'get', 'pods'])).toEqual({ kind: 'name', index: 2 });
    expect(locateCommandName(['--force', 'top', 'drain', 'node-1'])).toEqual({ kind: 'name', index: 2 });
  });

  it('keeps the next word after a boolean flag root does define', () => {
    expect(locateCommandName(['--warnings-as-errors', 'get', 'pods'])).toEqual({ kind: 'name', index: 1 });
    expect(locateCommandName(['--insecure-skip-tls-verify', 'delete', 'ns'])).toEqual({ kind: 'name', index: 1 });
    expect(locateCommandName(['--disable-compression', 'get', 'pods'])).toEqual({ kind: 'name', index: 1 });
  });

  it('treats the help flag as a word-eater, since root has not registered it at Find time', () => {
    // cobra adds the help flag in execute(), which runs after Find. Nothing is exploitable
    // (help short-circuits), but the walker must not pretend root defines it.
    expect(locateCommandName(['-h', 'get'])).toEqual({ kind: 'none' });
    expect(locateCommandName(['--help', 'get'])).toEqual({ kind: 'none' });
    expect(locateCommandName(['get', '--help'])).toEqual({ kind: 'name', index: 0 });
  });

  it('skips a self-contained flag without consuming anything', () => {
    expect(locateCommandName(['--namespace=prod', 'get'])).toEqual({ kind: 'name', index: 1 });
    expect(locateCommandName(['-nprod', 'get'])).toEqual({ kind: 'name', index: 1 });
    expect(locateCommandName(['-As', 'get'])).toEqual({ kind: 'name', index: 1 });
  });

  it('consumes the value of a global flag that takes one', () => {
    expect(locateCommandName(['-n', 'prod', 'get', 'pods'])).toEqual({ kind: 'name', index: 2 });
    expect(locateCommandName(['--context', 'a', '-n', 'b', 'get'])).toEqual({ kind: 'name', index: 4 });
  });

  it('stops rather than consume the only word left, as cobra does', () => {
    expect(locateCommandName(['--force', 'events'])).toEqual({ kind: 'none' });
    expect(locateCommandName(['-n', 'prod'])).toEqual({ kind: 'none' });
    expect(locateCommandName(['--show-labels'])).toEqual({ kind: 'none' });
  });

  it('takes no name from past a -- separator, or from an empty or bare-dash word', () => {
    expect(locateCommandName(['--', 'get', 'pods'])).toEqual({ kind: 'none' });
    expect(locateCommandName(['get', '--', 'pods'])).toEqual({ kind: 'name', index: 0 });
    expect(locateCommandName(['', 'get', 'pods'])).toEqual({ kind: 'name', index: 1 });
    expect(locateCommandName(['-', 'get'])).toEqual({ kind: 'name', index: 1 });
    expect(locateCommandName([])).toEqual({ kind: 'none' });
  });

  it('differs from locateVerb exactly where cobra differs from the verb’s own flags', () => {
    const argv = ['--force', 'events', 'delete', '--all'];
    expect(locateVerb(argv)).toEqual({ kind: 'verb', index: 1 }); // "events": a read
    expect(locateCommandName(argv)).toEqual({ kind: 'name', index: 2 }); // "delete": what runs
  });
});

describe('freeze', () => {
  it('returns an argv array with no shell metacharacter interpretation', () => {
    expect(freeze('kubectl get pods -n "my ns"')).toEqual(['get', 'pods', '-n', 'my ns']);
  });

  it('does not expand $(…) or backticks', () => {
    expect(freeze('kubectl get $(whoami)')).toEqual(['get', '$(whoami)']);
    expect(freeze('kubectl get `whoami`')).toEqual(['get', '`whoami`']);
    expect(freeze('kubectl get "$(whoami)" "`whoami`"')).toEqual(['get', '$(whoami)', '`whoami`']);
  });

  it('does not expand variables, globs, braces, tilde or operators', () => {
    expect(freeze('kubectl get $HOME ${HOME} * ? [a] {a,b} ~ a;b a|b a&&b >x')).toEqual([
      'get', '$HOME', '${HOME}', '*', '?', '[a]', '{a,b}', '~', 'a;b', 'a|b', 'a&&b', '>x',
    ]);
  });

  it('drops only the leading kubectl', () => {
    expect(freeze('kubectl get kubectl')).toEqual(['get', 'kubectl']);
  });

  it('follows POSIX quoting rules', () => {
    expect(freeze("kubectl get 'a b' \"c d\" e\\ f")).toEqual(['get', 'a b', 'c d', 'e f']);
    expect(freeze("kubectl get 'a\\b' \"a\\\"b\" \"a\\$b\" \"a\\nb\"")).toEqual([
      'get', 'a\\b', 'a"b', 'a$b', 'a\\nb',
    ]);
    expect(freeze("kubectl get a'b c'\"d e\"")).toEqual(['get', 'ab cd e']);
    expect(freeze("kubectl get '' \"\"")).toEqual(['get', '', '']);
    expect(freeze("kubectl get '{{x}}' {{ y }}")).toEqual(['get', '{{x}}', '{{', 'y', '}}']);
  });

  /** Without this, `apply -f C:\app.yaml` asked kubectl for `C:app.yaml`. */
  it('keeps the backslashes of a path as Windows writes it', () => {
    const file = 'C:\\Users\\Ümit\\app.yaml';
    for (const [typed, word] of [[file, file], [`--filename=${file}`, `--filename=${file}`], ['C:\\\\Users\\\\Ümit\\\\app.yaml', file],
      ['c:\\apps\\', 'c:\\apps\\'], ['~\\app.yaml', '~\\app.yaml'], [`'${file}'`, file], [`"${file}"`, file]] as const) {
      expect([typed, freeze(`kubectl apply ${typed}`)]).toEqual([typed, ['apply', word]]);
      expect(freeze(quoteCommand(['apply', word]))).toEqual(['apply', word]);
    }
    expect(wordsIn(splitLine(`kubectl get pods >${file}`)!.output!.to)).toEqual([file]);
    expect(wordsIn(`cat ~\\app.yaml`, 'C:\\Users\\me')).toEqual(['cat', 'C:\\Users\\me\\app.yaml']);
    // Everywhere else it escapes, as in a shell.
    expect(freeze('kubectl get a\\.b app\\ c x:C:\\d')).toEqual(['get', 'a.b', 'app c', 'x:C:d']);
  });

  it('asks for quotes when a backslash in such a path comes before a space', () => {
    expect(() => freeze('kubectl apply -f C:\\apps\\ -n shop')).toThrow(/quotes/);
    expect(freeze('kubectl apply -f "C:\\Program Files\\app.yaml"')).toEqual(['apply', '-f', 'C:\\Program Files\\app.yaml']);
  });

  it('takes the same words from a line whatever is filled in before a backslash', () => {
    for (const after of [' --force', String.raw`"" --force "'"' \'`, String.raw`'' --force '"'" \"`, String.raw`\ --force`]) {
      const line = `kubectl get pods {{x}}\\${after}`;
      let words: string[] | undefined;
      try { words = freeze(interpolate(line, { x: 'C:' })); } catch { /* refused is fine too */ }
      if (words !== undefined) expect([after, words.includes('--force')]).toEqual([after, freeze(line.replace('{{x}}', 'x')).includes('--force')]);
    }
    expect(splitLine('kubectl get pods C:\\| sh')).toBeUndefined();
    expect(freeze(interpolate('kubectl apply -f C:\\{{x}}', { x: "a' --force '" }))).not.toContain('--force');
  });

  it('treats tabs and newlines as separators and a backslash-newline as a continuation', () => {
    expect(freeze('kubectl\tget\npods')).toEqual(['get', 'pods']);
    expect(freeze('kubectl get po\\\nds')).toEqual(['get', 'pods']);
  });

  it.each(['kubectl get "x', "kubectl get 'x", 'kubectl get x\\', 'kubectl get "x\\"'])(
    'throws ParseError for unbalanced quoting in %j',
    (t) => expect(() => freeze(t)).toThrow(ParseError),
  );

  it.each(['', '   ', 'helm get pods', 'kubectl'])('throws ParseError for %j', (t) =>
    expect(() => freeze(t)).toThrow(ParseError),
  );

  it('freezes interpolated text to exactly the words the template showed', () => {
    const argv = freeze(interpolate('kubectl get pods -n {{ns}}', { ns: 'a b' }));
    expect(argv).toEqual(['get', 'pods', '-n', 'a b']);
  });
});

describe('insertFlags', () => {
  const F = ['--request-timeout=5s', '--kuberc=/p/kuberc'];

  it('puts them immediately after the dispatched command name', () => {
    expect(insertFlags(['get', 'pods'], F)).toEqual(['get', ...F, 'pods']);
    // A global flag before the verb: the name is not at index 0, and `-n` keeps its own value.
    expect(insertFlags(['-n', 'prod', 'get', 'pods'], F)).toEqual(['-n', 'prod', 'get', ...F, 'pods']);
    // Subcommands resolve past a `--name=value` flag, so one splice point serves every depth.
    expect(insertFlags(['create', 'secret', 'generic', 'db'], F)).toEqual(['create', ...F, 'secret', 'generic', 'db']);
  });

  it('never lands past a `--`, nor immediately before it', () => {
    expect(insertFlags(['exec', 'web-1', '--', 'printenv'], F)).toEqual(['exec', ...F, 'web-1', '--', 'printenv']);
    // The case the position exists for: `-c` takes a value and sits last in the flag region, so
    // anything inserted after it becomes its value instead of a flag.
    expect(insertFlags(['exec', 'web-1', '-c', '--', 'sh'], F)).toEqual(['exec', ...F, 'web-1', '-c', '--', 'sh']);
    expect(insertFlags(['diff', '-k', './overlay', '--', 'x'], F)).toEqual(['diff', ...F, '-k', './overlay', '--', 'x']);
  });

  it('puts them after a PLUGIN’s own words, because kubectl hands the plugin everything', () => {
    // Measured with a plugin that prints its arguments: after the name it sees
    // `[--request-timeout=5s] [--kuberc=P] [mysecret]` and reads a flag as its `$1`. kubectl
    // pre-parses --kuberc out of the whole line, so the flag still works from the end -- and it
    // is needed there, because a `~/.kube/kuberc` alias hijacks a plugin name outright.
    expect(insertFlags(['view-secret', 'db'], F)).toEqual(['view-secret', 'db', ...F]);
    expect(insertFlags(['node-shell', 'node-1', '--', 'sh'], F)).toEqual(['node-shell', 'node-1', ...F, '--', 'sh']);
    // A built-in is still a built-in, including the ones that look like nouns.
    expect(insertFlags(['version', '--client'], F)).toEqual(['version', ...F, '--client']);
    expect(insertFlags(['plugin', 'list'], F)).toEqual(['plugin', ...F, 'list']);
  });

  it('falls back to the flag region when there is no command name to follow', () => {
    // The gate refuses both of these for having no verb, so neither reaches a child; the
    // fallback only has to keep the flags out of the program's own words.
    expect(insertFlags(['--', 'printenv'], F)).toEqual([...F, '--', 'printenv']);
    expect(locateCommandName(['-n'])).toEqual({ kind: 'none' });
    expect(insertFlags(['-n'], F)).toEqual(['-n', ...F]);
  });

  it('changes nothing when there are no flags to add', () => {
    expect(insertFlags(['get', 'pods'], [])).toEqual(['get', 'pods']);
  });
});

describe('per-verb flag arity', () => {
  /**
   * Enumerated BY HAND from `kubectl <verb> --help` (v1.38.0), keeping only the letters whose
   * arity differs between verbs, and kept after the table became generated: this is the
   * independent reading that the generator must agree with. `kubectlhelp.test.ts` checks the
   * generated table against the binary; this checks it against a human's eyes.
   *
   * A flag printed as `--name=''`/`=[]`/`=0` takes a value; `=false`/`=true` is a boolean.
   * Nothing else differed: `-c`, `-l`, `-o` and `-L` take a value everywhere they are defined,
   * and `-A`, `-R`, `-i`, `-t`, `-q` are boolean everywhere.
   */
  const MEASURED: Readonly<Record<string, { value: string[]; bool: string[] }>> = {
    '-f': {
      value: ['annotate', 'apply', 'autoscale', 'create', 'debug', 'delete', 'describe', 'diff',
        'edit', 'exec', 'expose', 'get', 'label', 'patch', 'replace', 'scale', 'wait'],
      bool: ['logs'], // --follow
    },
    '-p': { value: ['patch', 'proxy'], bool: ['logs'] },      // --patch/--port vs --previous
    '-w': { value: ['proxy'], bool: ['events', 'get'] },      // --www vs --watch
  };

  for (const [flag, { value, bool }] of Object.entries(MEASURED)) {
    it(`reads ${flag} as kubectl defines it per verb`, () => {
      for (const verb of value) expect([verb, flagArity(flag, verb)]).toEqual([verb, 'value']);
      for (const verb of bool) expect([verb, flagArity(flag, verb)]).toEqual([verb, 'bool']);
    });
  }

  it('reports no arity at all for a flag two commands define differently', () => {
    // The thesis of the generated table, as behaviour. With no command in hand, `-f` is neither
    // `--filename` nor `--follow`; the hand-written table had to pick one, and picking `value` is
    // what made `kubectl logs -f web-1` read as a file.
    for (const flag of ['-f', '-p', '-w', '--raw']) {
      expect([flag, flagArity(flag)]).toEqual([flag, 'unknown']);
    }
    expect(flagArity('--definitely-not-a-flag')).toBe('unknown');
    // The LONG spellings do not collide — `--filename` and `--follow` are different names for the
    // same letter — so they keep an answer. It is the letters that have no arity of their own.
    expect(flagArity('--filename')).toBe('value');
    expect(flagArity('--follow')).toBe('bool');
  });

  it('falls back to what some command defines only when the command itself is unknown', () => {
    // A krew plugin: kubectl does not parse its words at all, so refusing to read an ordinary
    // spelling would cost something and buy nothing.
    expect(flagArity('-c', 'view-secret')).toBe('value');
    // A flag the named command does NOT define is unknown, not borrowed from another command.
    // `kubectl get pods --timeout 5s` really is "unknown flag: --timeout" on v1.36.1.
    expect(flagArity('--timeout', 'get')).toBe('unknown');
    expect(flagArity('-o', 'describe')).toBe('unknown');
    // A global applies everywhere, including to a command the table has never heard of.
    expect(flagArity('--namespace', 'get')).toBe('value');
    expect(flagArity('-n', 'view-secret')).toBe('value');
    expect(flagArity('--insecure-skip-tls-verify', 'logs')).toBe('bool');
  });

  it('splits a shorthand cluster by the verb’s own arity', () => {
    // `-fc app`: on logs the f is a boolean, so the cluster continues to the c that takes `app`.
    expect(shorthandLetters('-fc', 'logs')).toEqual(['f', 'c']);
    expect(shorthandLetters('-fc', 'apply')).toEqual(['f']);
    expect(shortFlagTakesValue('f', 'logs')).toBe(false);
    expect(shortFlagTakesValue('f', 'apply')).toBe(true);
  });

  it('locates the word after a verb’s boolean flag, which is otherwise eaten as its value', () => {
    expect(locateVerb(['-f', 'web-1'], 'logs')).toEqual({ kind: 'verb', index: 1 });
    // With no verb, `-f` has no arity, so the position is ambiguous rather than guessed.
    expect(locateVerb(['-f', 'web-1'])).toEqual({ kind: 'ambiguous', candidates: [1] });
    expect(locateVerb(['--follow', 'web-1'], 'logs')).toEqual({ kind: 'verb', index: 1 });
    // And the other direction: a value flag still hides the word after it.
    expect(locateVerb(['-f', 'pod.yaml', 'secret'], 'apply')).toEqual({ kind: 'verb', index: 2 });
    expect(locateVerb(['-p', '{"spec":{}}', 'secret'], 'patch')).toEqual({ kind: 'verb', index: 2 });
  });

  it('reads a glued shorthand cluster as self-contained, in every spelling kubectl accepts', () => {
    // Testing the whole word against the tables made every glued spelling ambiguous, which left
    // the gate inconsistent across one verb: `-nprod get pods` confirmed while `get pods -nprod`
    // allowed. kubectl reads the cluster letter by letter, and so does this.
    for (const word of ['-nprod', '-n=prod', '-owide', '-ojson', '-Aowide']) {
      expect([word, locateVerb([word, 'get', 'pods'], 'get')]).toEqual([word, { kind: 'verb', index: 1 }]);
    }
    // A bare value-taking letter still takes the next word.
    expect(locateVerb(['-n', 'prod', 'get'], 'get')).toEqual({ kind: 'verb', index: 2 });
    // All-boolean clusters move on by one word, and the word after them is not eaten.
    expect(locateVerb(['-AR', 'get', 'pods'], 'get')).toEqual({ kind: 'verb', index: 1 });
    // A letter the verb does not define makes the whole cluster unreadable, which fails closed.
    expect(locateVerb(['-zq', 'get', 'pods'], 'get')).toEqual({ kind: 'ambiguous', candidates: [1, 2] });
  });
});

/*
 * A working directory these tests can resolve against on any platform, and the paths values
 * resolve to inside it. `resolveLocalPaths` uses `path.resolve`, which is right: on Windows a
 * drive-less `/work` is resolved against the process's CURRENT DRIVE, so the answer there is
 * `D:\\work\\x.yaml` and not `/work/x.yaml`. Written as POSIX literals these assertions said
 * "macOS" where they meant "wherever the user is standing", so they are built with the same API
 * the code uses. What they pin is unchanged: which word is rewritten, where in the word the value
 * lands, and which words are left exactly as they were.
 */
const WORK = path.resolve('/work');
const APP = path.join(WORK, 'app');
/** The absolute path a value spelled relative to WORK (or to APP) names. */
const at = (...parts: string[]): string => path.join(WORK, ...parts);

describe('local file paths in an argv', () => {
  it('finds a file-flag path in every spelling kubectl accepts', () => {
    const paths = (argv: string[]): string[] => filePathSites(argv).map((s) => s.value);
    expect(paths(['apply', '-f', 'x.yaml'])).toEqual(['x.yaml']);
    expect(paths(['apply', '-f=x.yaml'])).toEqual(['x.yaml']);
    expect(paths(['apply', '-fx.yaml'])).toEqual(['x.yaml']);
    expect(paths(['apply', '--filename', 'x.yaml'])).toEqual(['x.yaml']);
    expect(paths(['apply', '--filename=x.yaml'])).toEqual(['x.yaml']);
    expect(paths(['apply', '-Rf', 'x.yaml'])).toEqual(['x.yaml']);
    expect(paths(['apply', '-Rfx.yaml'])).toEqual(['x.yaml']);
    expect(paths(['apply', '-k', './overlay'])).toEqual(['./overlay']);
    expect(paths(['apply', '--kustomize=./overlay'])).toEqual(['./overlay']);
    // Both, in order, and both sides of the verb.
    expect(paths(['-f', 'a.yaml', 'apply', '-f', 'b.yaml'])).toEqual(['a.yaml', 'b.yaml']);
    // After `--` the words belong to another program.
    expect(paths(['exec', 'web-1', '--', 'cat', '-f', 'x.yaml'])).toEqual([]);
  });

  it('does not read `logs -f` as a path, which is what makes rewriting them safe', () => {
    // The reason this lives beside the flag table. On `logs`, `-f` is `--follow` and the word
    // after it is the POD: a rewriter that trusted the spelling would replace `web-1` with a file
    // path, in the most common command this app will ever run.
    for (const argv of [
      ['logs', '-f', 'web-1'], ['logs', '--follow', 'web-1'], ['logs', '-fp', 'web-1'],
      ['logs', '-f', 'web-1', '-c', 'app'],
    ]) expect([argv.join(' '), filePathSites(argv)]).toEqual([argv.join(' '), []]);
    expect(resolveLocalPaths(['logs', '-f', 'web-1'], WORK)).toEqual(['logs', '-f', 'web-1']);
  });

  it('calls a path relative only when a working directory would change what it names', () => {
    for (const value of ['x.yaml', './x.yaml', '../x.yaml', 'dir/x.yaml', '.', '..']) {
      expect([value, isRelativeFilePath(value)]).toEqual([value, true]);
    }
    for (const value of [
      path.resolve('/abs/x.yaml'),        // already absolute, spelled for the host platform
      '-',                                // stdin
      '',                                 // no path at all; the gate has its own answer for this
      'https://example.test/x.yaml',      // kubectl fetches these
      'http://example.test/x.yaml',
      'HTTPS://example.test/x.yaml',
    ]) expect([value, isRelativeFilePath(value)]).toEqual([value, false]);
  });

  it('calls a drive-less Windows path relative, because the current drive names the file', () => {
    /*
     * PRODUCT BUG on Windows, same root cause as `isGrantableCommand`'s: `path.isAbsolute` accepts
     * a rooted path with no volume, and Windows then reads it against the process's CURRENT DRIVE.
     * A user standing on `E:` who writes `-f \configs\app.yaml` meant `E:\configs\app.yaml`;
     * left unresolved it reached kubectl verbatim and was read from the SERVICE's drive, which is
     * a different file of the same name — "the one outcome nobody can detect" (gate.ts), and the
     * reason the CLI sends its working directory at all.
     *
     * Judged by platform rather than by the host, so this holds wherever the suite runs.
     */
    for (const v of ['/configs/app.yaml', '\\configs\\app.yaml', '/c/configs/app.yaml']) {
      expect([v, path.win32.isAbsolute(v)]).toEqual([v, true]);        // what node says
      expect([v, isRelativeFilePath(v, 'win32')]).toEqual([v, true]);  // what Windows does
    }
    // A volume pins the file, so these are not relative and are left exactly as written.
    for (const v of ['C:\\configs\\app.yaml', 'c:/configs/app.yaml', '\\\\server\\share\\app.yaml']) {
      expect([v, isRelativeFilePath(v, 'win32')]).toEqual([v, false]);
    }
    // POSIX is untouched: there is one root, and it names one file.
    expect(isRelativeFilePath('/configs/app.yaml', 'linux')).toBe(false);
    expect(isRelativeFilePath('/configs/app.yaml', 'darwin')).toBe(false);
  });

  it('resolves a drive-less Windows path against the caller, not the service', (ctx) => {
    // The consequence of the rule above, end to end through `resolveLocalPaths`. `resolve` is the
    // HOST's, so only a Windows host can show a drive being substituted; the rule itself is pinned
    // on every platform by the test above, which is where a regression would be caught off
    // Windows. This is the extra assurance the Windows leg can give and no other leg can.
    if (process.platform !== 'win32') {
      ctx.skip('substituting a drive letter is something only a Windows host can do');
      return;
    }
    expect(resolveLocalPaths(['apply', '-f', '\\configs\\app.yaml'], 'E:\\proj')[2])
      .toBe('E:\\configs\\app.yaml');
    expect(resolveLocalPaths(['apply', '-f', 'C:\\configs\\app.yaml'], 'E:\\proj')[2])
      .toBe('C:\\configs\\app.yaml');  // a volume already names one file; left alone
  });

  it('resolves a relative path in place, keeping the spelling the user wrote', () => {
    expect(resolveLocalPaths(['apply', '-f', './x.yaml'], WORK))
      .toEqual(['apply', '-f', at('x.yaml')]);
    expect(resolveLocalPaths(['apply', '--filename=./x.yaml'], WORK))
      .toEqual(['apply', `--filename=${at('x.yaml')}`]);
    expect(resolveLocalPaths(['apply', '-f=x.yaml'], WORK)).toEqual(['apply', `-f=${at('x.yaml')}`]);
    expect(resolveLocalPaths(['apply', '-fx.yaml'], WORK)).toEqual(['apply', `-f${at('x.yaml')}`]);
    expect(resolveLocalPaths(['apply', '-Rfx.yaml'], WORK)).toEqual(['apply', `-Rf${at('x.yaml')}`]);
    expect(resolveLocalPaths(['apply', '-k', 'overlay'], APP))
      .toEqual(['apply', '-k', path.join(APP, 'overlay')]);
    // `..` climbs out of APP and back into WORK, which is the whole point of resolving it here.
    expect(resolveLocalPaths(['apply', '-f', '../x.yaml'], APP))
      .toEqual(['apply', '-f', at('x.yaml')]);
    // Several, and the words around them are left exactly as they were.
    expect(resolveLocalPaths(['-f', 'a.yaml', 'apply', '-n', 'prod', '-f', 'b.yaml'], WORK))
      .toEqual(['-f', at('a.yaml'), 'apply', '-n', 'prod', '-f', at('b.yaml')]);
  });

  it('leaves alone what a working directory cannot change', () => {
    for (const argv of [
      ['apply', '-f', path.resolve('/abs/x.yaml')],  // absolute, spelled for the host platform
      ['apply', '-f', '-'],
      ['apply', '-f', 'https://example.test/x.yaml'],
      ['get', 'pods', '-o', 'yaml'],
      ['apply', '-f'],
    ]) expect([argv.join(' '), resolveLocalPaths(argv, WORK)]).toEqual([argv.join(' '), argv]);
  });

  it('rewrites a glued value without disturbing the letters in front of it', () => {
    // `-Rfx.yaml` is `-R -f x.yaml`: the replacement has to keep `-Rf` and swap only the tail,
    // which is why the site records where the value sits rather than searching for it again.
    const out = resolveLocalPaths(['apply', '-Rf./a/b.yaml'], WORK);
    expect(out[1]).toBe(`-Rf${at('a', 'b.yaml')}`);
    // A value containing the flag's own letters is still only replaced at the tail.
    expect(resolveLocalPaths(['apply', '-ff.yaml'], WORK)).toEqual(['apply', `-f${at('f.yaml')}`]);
  });
});

/**
 * Local paths that no file flag names. Milestone 1 resolved `-f`/`-k` values and refused the ones
 * nobody could resolve; these three resolved against the SERVICE's working directory instead —
 * wherever it was started, which is nobody's project. `cp`'s entire purpose is local paths.
 */
describe('local paths that no file flag names', () => {
  const values = (argv: string[]): string[] => localPathSites(argv).map((s) => s.value);

  it('reads the local side of kubectl cp, and only the local side', () => {
    // kubectl's own rule, verified against v1.36.1: `extractFileSpec` splits on the FIRST colon,
    // so any colon anywhere makes the word a `[[namespace/]pod:]path` remote spec.
    // `cp ./odd:dir/f pod:/remote` is answered "one of src or dest must be a local file
    // specification", because kubectl read `./odd` as a pod name.
    expect(values(['cp', './local', 'pod:/remote'])).toEqual(['./local']);
    expect(values(['cp', 'pod:/remote', './local'])).toEqual(['./local']);
    expect(values(['cp', 'ns/pod:/remote', 'local/dir'])).toEqual(['local/dir']);
    expect(values(['cp', '-c', 'app', './local', 'pod:/remote'])).toEqual(['./local']);
    expect(values(['cp', '--retries=3', './local', 'pod:/remote'])).toEqual(['./local']);
    expect(values(['cp', '--container', 'app', './local', 'pod:/remote'])).toEqual(['./local']);
    expect(values(['cp', './odd:dir/f', 'pod:/remote'])).toEqual([]);
    expect(values(['cp', '/abs/local', 'pod:/remote'])).toEqual(['/abs/local']);
  });

  it('rewrites cp’s local side and leaves the pod spec exactly as it was', () => {
    expect(resolveLocalPaths(['cp', './local', 'pod:/remote'], WORK))
      .toEqual(['cp', at('local'), 'pod:/remote']);
    // Which side is local depends on the direction of the copy.
    expect(resolveLocalPaths(['cp', 'pod:/remote', './local'], WORK))
      .toEqual(['cp', 'pod:/remote', at('local')]);
    expect(resolveLocalPaths(['cp', 'ns/pod:/var/run/secrets', 'out'], WORK))
      .toEqual(['cp', 'ns/pod:/var/run/secrets', at('out')]);
    // A flag's value is not a positional: `-c app` must survive untouched.
    expect(resolveLocalPaths(['cp', '-c', 'app', 'out', 'pod:/remote'], WORK))
      .toEqual(['cp', '-c', 'app', at('out'), 'pod:/remote']);
    // `-` is not stdin to cp — kubectl answers "- doesn't exist in local filesystem".
    expect(resolveLocalPaths(['cp', '-', 'pod:/remote'], WORK)).toEqual(['cp', '-', 'pod:/remote']);
  });

  it('rewrites cluster-info dump’s output directory, in both spellings', () => {
    // Verified: both spellings write the tree under the process's own directory.
    expect(resolveLocalPaths(['cluster-info', 'dump', '--output-directory=./out'], WORK))
      .toEqual(['cluster-info', 'dump', `--output-directory=${at('out')}`]);
    expect(resolveLocalPaths(['cluster-info', 'dump', '--output-directory', './out'], WORK))
      .toEqual(['cluster-info', 'dump', '--output-directory', at('out')]);
    // `-o` on cluster-info dump is an output FORMAT, which is why the table is per command.
    expect(resolveLocalPaths(['cluster-info', 'dump', '-o', 'json'], WORK))
      .toEqual(['cluster-info', 'dump', '-o', 'json']);
  });

  it('rewrites kustomize’s directory, the one it writes to, and the one it defaults to', () => {
    expect(resolveLocalPaths(['kustomize', './overlay'], WORK)).toEqual(['kustomize', at('overlay')]);
    expect(resolveLocalPaths(['kustomize', '.'], WORK)).toEqual(['kustomize', WORK]);
    expect(resolveLocalPaths(['kustomize', '../base'], APP)).toEqual(['kustomize', at('base')]);
    // Bare `kubectl kustomize` is `kubectl kustomize .`: verified, both report the same directory.
    expect(resolveLocalPaths(['kustomize'], WORK)).toEqual(['kustomize', WORK]);
    // `-o` on kustomize really is a path — it WROTE the file, with no confirmation.
    expect(resolveLocalPaths(['kustomize', './overlay', '-o', './out.yaml'], WORK))
      .toEqual(['kustomize', at('overlay'), '-o', at('out.yaml')]);
    expect(resolveLocalPaths(['kustomize', '-o', './out.yaml'], WORK))
      .toEqual(['kustomize', WORK, '-o', at('out.yaml')]);
  });

  it('leaves a kustomize target that is not spelled as a path alone', () => {
    /*
     * Verified against kubectl v1.36.1 (kustomize v5.8.1):
     * `kustomize github.com/kubernetes-sigs/kustomize/examples/helloWorld` is FETCHED from GitHub
     * and exits 0, while `example.com/foo` and `gitlab.com/org/repo` are read as local
     * directories. Which bare words kustomize claims as a repo spec is kustomize's own grammar,
     * and re-implementing another program's grammar is what this file does not do. A leading `.`
     * is the one spelling no repo spec has, so those resolve and nothing else is touched.
     */
    for (const target of [
      'github.com/kubernetes-sigs/kustomize/examples/helloWorld',
      'https://github.com/org/repo//overlay?ref=v1',
      'overlay',
      'a/b',
    ]) {
      expect([target, resolveLocalPaths(['kustomize', target], WORK)])
        .toEqual([target, ['kustomize', target]]);
    }
  });

  it('reads nothing as a path for a verb that has none', () => {
    for (const argv of [
      ['get', 'pods'], ['logs', '-f', 'web-1'], ['delete', 'ns', 'prod'],
      ['exec', 'web-1', '--', 'cp', './a', './b'],   // another program's words
      ['cluster-info'], ['cp'],
    ]) expect([argv.join(' '), values(argv)]).toEqual([argv.join(' '), []]);
  });

  it('pins the per-command path flags to the generated flag table', () => {
    // These are read as paths because kubectl defines them as value-taking on those commands,
    // and a regenerated table that changed either arity has to be looked at rather than trusted.
    const dump = KUBECTL_FLAG_TABLE.commands['cluster-info dump']!;
    expect(dump.value).toContain('--output-directory');
    // `--output-directory` is defined by that ONE subcommand and by nothing else in the table,
    // which is what makes reading it wherever `cluster-info` is dispatched cost nothing.
    expect(
      Object.entries(KUBECTL_FLAG_TABLE.commands)
        .filter(([, f]) => [...f.value, ...f.bool].includes('--output-directory'))
        .map(([name]) => name),
    ).toEqual(['cluster-info dump']);
    // `-o` is an output FORMAT on that subcommand and a PATH on kustomize: the same spelling,
    // which is the whole reason the table above is keyed by command.
    expect(dump.value).toContain('-o');
    expect(KUBECTL_FLAG_TABLE.commands['kustomize']!.value).toEqual(
      expect.arrayContaining(['--output', '-o']),
    );
    // And cp defines no path-valued flag at all: its paths are positional.
    expect(KUBECTL_FLAG_TABLE.commands['cp']!.value).toEqual(['--container', '--retries', '-c']);
  });

  it('still reads every file-flag path the narrower view did', () => {
    expect(values(['apply', '-f', './x.yaml'])).toEqual(['./x.yaml']);
    expect(values(['apply', '-Rfx.yaml'])).toEqual(['x.yaml']);
    expect(values(['-f', 'a.yaml', 'apply', '-f', 'b.yaml'])).toEqual(['a.yaml', 'b.yaml']);
    expect(values(['logs', '-f', 'web-1'])).toEqual([]);
  });
});

/*
 * Which argvs take the streaming transport. This picks a TRANSPORT and decides nothing about
 * permission: every one of these is classified by the gate exactly as it would be without it, and
 * the tests that say so are in gate.test.ts and service.test.ts.
 */
describe('streamsOutput', () => {
  const streams = (text: string) => streamsOutput(freeze(text));

  it('is a logs with a follow, in every spelling of the flag', () => {
    expect(streams('kubectl logs -f web-1')).toBe(true);
    expect(streams('kubectl logs --follow web-1')).toBe(true);
    expect(streams('kubectl logs --follow=true web-1')).toBe(true);
    // Clustered: `-f` is --follow and `-p` is --previous, both booleans on logs.
    expect(streams('kubectl logs -fp web-1')).toBe(true);
  });

  it('is not a logs without one', () => {
    expect(streams('kubectl logs web-1')).toBe(false);
    expect(streams('kubectl logs --tail=20 web-1')).toBe(false);
  });

  /*
   * `-f` is a filename on `get` and a boolean on `logs`, which is the same verb-aware read every
   * other scan in this project needs. A transport chosen by looking for `-f` anywhere would send
   * `get -f pod.yaml` down a path with no deadline on it.
   */
  it('reads -f with the dispatched command\'s own arity, not as a bare letter', () => {
    expect(streams('kubectl get -f /tmp/pod.yaml')).toBe(false);
    expect(streams('kubectl apply -f /tmp/pod.yaml')).toBe(false);
  });

  it('takes the word cobra dispatches on, so a flag before the verb does not hide it', () => {
    expect(streams('kubectl -f web-1 logs')).toBe(true);
  });

  it('stops at `--`, after which the words belong to another program', () => {
    expect(streams('kubectl exec web-1 -- tail -f /var/log/app')).toBe(false);
    expect(streams('kubectl logs web-1 -- -f')).toBe(false);
  });

  /*
   * A port-forward is the stream itself: the verb IS the long-lived shape, so no flag asks for
   * it. This is the verb-driven shape; `logs --follow` is the flag-driven one.
   */
  it('is a port-forward, whose verb is the stream', () => {
    // The frozen form, as every caller passes it: `freeze` strips the `kubectl` word.
    expect(streamsOutput(['port-forward', 'pod/x', '8080:80'])).toBe(true);
    expect(streams('kubectl port-forward pod/web-1 8080:80')).toBe(true);
  });

  /*
   * Everything that prints and then goes on. Run to its end, a watch showed nothing for thirty
   * seconds and was then killed and reported as a success; a `wait` or a rollout longer than that
   * was killed before it could answer.
   */
  it('is a watch, on get and on events, in every spelling', () => {
    for (const text of [
      'kubectl get pods -w', 'kubectl get pods --watch', 'kubectl get pods --watch-only',
      'kubectl get pods -Aw', 'kubectl events -w', 'kubectl events --watch',
    ]) expect([text, streams(text)]).toEqual([text, true]);
    expect(streams('kubectl get pods -owide')).toBe(false);
    expect(streams('kubectl get pods -l w')).toBe(false);
  });

  it('is a command that waits for the cluster', () => {
    expect(streams('kubectl wait --for=condition=Ready pod/web-1 --timeout=5m')).toBe(true);
    expect(streams('kubectl drain node-1 --ignore-daemonsets')).toBe(true);
    expect(streams('kubectl rollout status deployment/web')).toBe(true);
    expect(streams('kubectl rollout -n shop status deployment/web')).toBe(true);
    for (const text of ['kubectl rollout restart deployment/status', 'kubectl rollout history deployment/web', 'kubectl rollout']) {
      expect([text, streams(text)]).toEqual([text, false]);
    }
  });

  it('is attach, which goes on for as long as the container does, and not exec', () => {
    expect(streams('kubectl attach web-1')).toBe(true);
    expect(streams('kubectl exec web-1 -- ls')).toBe(false);
  });

  /*
   * Presence decides, as it does for the gate's own `--tty` read and for the same reason: telling
   * Go's `--follow=0`/`f`/`FALSE` from an enabled one is more machinery than the case is worth.
   * The cost is one odd spelling taking a transport that ends the moment kubectl exits.
   */
  it('reads a disabled follow as a follow, because presence is what it asks', () => {
    expect(streams('kubectl logs --follow=false web-1')).toBe(true);
  });

  it('answers false for an argv with no command name at all', () => {
    expect(streamsOutput([])).toBe(false);
    expect(streamsOutput(['--follow'])).toBe(false);
  });
});

describe('namespaceOf', () => {
  const of = (text: string): string | undefined => {
    const where = namespaceOf(freeze(text));
    return where.kind === 'named' ? where.name : where.kind;
  };

  it('reads every spelling of -n, on either side of the verb', () => {
    for (const text of [
      'kubectl delete pod web -n shop', 'kubectl delete pod web -nshop', 'kubectl delete pod web -n=shop',
      'kubectl delete pod web --namespace shop', 'kubectl delete pod web --namespace=shop',
      'kubectl -n shop delete pod web',
    ]) expect([text, of(text)]).toEqual([text, 'shop']);
  });

  it('takes the last one, as kubectl does', () => {
    expect(of('kubectl get pods -n a -n b')).toBe('b');
  });

  it('reads the one in front of the pod in a cp, which wins over -n', () => {
    expect(of('kubectl cp shop/web:/tmp/a /tmp/a')).toBe('shop');
    expect(of('kubectl cp /tmp/a shop/web:/tmp/a -n other')).toBe('shop');
    expect(of('kubectl cp /tmp/a web:/tmp/a -n other')).toBe('other');
    expect(of('kubectl cp /tmp/a web:/tmp/a')).toBe('unset');
    expect(of('kubectl exec web -- cp shop/web:/a /b')).toBe('unset');
  });

  it('lets -A win over a namespace, alone or in a cluster of letters', () => {
    for (const text of ['kubectl delete pods -A --all', 'kubectl get pods -n shop --all-namespaces', 'kubectl get pods -Aw']) {
      expect([text, of(text)]).toEqual([text, 'all']);
    }
    expect(of('kubectl get pods -n shop --all-namespaces=false')).toBe('shop');
  });

  it('says when the command names none, and does not read past --', () => {
    expect(of('kubectl delete pod web')).toBe('unset');
    expect(of('kubectl exec web -- tool -n shop -A')).toBe('unset');
  });

  it('does not take another flag\'s value for a namespace', () => {
    expect(of('kubectl get pods -l -n')).toBe('unset');
    expect(of('kubectl logs web -c -A')).toBe('unset');
  });
});

describe('withKubectl', () => {
  it('reads what people paste and what people type', () => {
    expect(withKubectl('$ kubectl get pods')).toBe('kubectl get pods');
    expect(withKubectl('k get pods')).toBe('kubectl get pods');
    expect(withKubectl('  $ k get pods')).toBe('kubectl get pods');
    expect(withKubectl('get pods')).toBe('kubectl get pods');
    expect(withKubectl(' logs -f web')).toBe('kubectl logs -f web');
  });

  it('leaves everything else for the reader to refuse', () => {
    for (const text of ['kubectl get pods', 'helm list', 'kget pods', 'keep', '{{x}} pods', '$HOME/bin/kubectl get pods', '']) {
      expect(withKubectl(text)).toBe(text);
    }
  });
});

describe('a Go template beside {{variables}}', () => {
  const text = "kubectl get pods -o go-template='{{range .items}}{{.metadata.name}}{{else}}none{{end}}' -n {{ns}}";
  it('does not take the template’s own words for variables', () => {
    expect(findVariables(text)).toEqual(['ns']);
    expect(interpolate(text, { ns: 'shop', end: 'x' })).toBe(text.replace('{{ns}}', 'shop'));
  });
  it('still has a variable called end when nothing around it is a template', () => {
    expect(findVariables('kubectl logs web --since-time={{end}}')).toEqual(['end']);
  });
});

describe('the verbs that name one object as kind/name', () => {
  it('render that way, and read back', () => {
    const s: Structured = { verb: 'logs', kind: 'deployments', name: 'web', namespace: 'shop', flags: [] };
    expect(renderCommand(s)).toBe('kubectl logs deployments/web -n shop');
    expect(structured('kubectl logs deployments/web -n shop')).toEqual(s);
    expect(renderCommand({ verb: 'exec', kind: 'pods', name: 'web', flags: [] })).toBe('kubectl exec pods/web');
    expect(renderCommand({ verb: 'port-forward', kind: 'services', name: 'web', flags: [] })).toBe('kubectl port-forward services/web');
  });
  it('leave the kind out until there is a name, because kubectl would take it for a pod', () => {
    expect(renderCommand({ verb: 'logs', kind: 'pods', flags: [] })).toBe('kubectl logs');
  });
  it('read a bare name as a pod, which is how kubectl reads it', () => {
    expect(structured('kubectl logs web-1 --tail=5')).toMatchObject({ verb: 'logs', kind: 'pods', name: 'web-1' });
    expect(structured('kubectl logs -l app=web')).toEqual({ verb: 'logs', flags: [{ name: '-l', value: 'app=web', enabled: true }] });
    expect(reasonOf('kubectl logs web-1 app')).toMatch(/^it has more after the name/);
  });
  it('leave what has no field as it is written: the ports, and what runs in the container', () => {
    const web = { kind: 'svc', name: 'web', namespace: 'shop' };
    expect(parseCommand('kubectl port-forward svc/web 8080:80 -n shop  {{port}}:443')).toEqual({
      kind: 'structured', value: { verb: 'port-forward', ...web, flags: [] }, rest: '8080:80 {{port}}:443',
    });
    const inside = `-- sh -c 'ls "$HOME" | wc' -n x`;
    expect(parseCommand(`kubectl exec -it svc/web -n shop ${inside}`)).toEqual({
      kind: 'structured', value: { verb: 'exec', ...web, flags: [{ name: '-i', enabled: true }, { name: '-t', enabled: true }] }, rest: inside,
    });
    expect(parseCommand('kubectl exec web-1')).not.toHaveProperty('rest');
    // Only letters that take no value can be read apart: the next word belongs to this `c`.
    expect(reasonOf('kubectl exec -ic app web-1 -- sh')).toMatch(/-ic is not recognised/);
  });
});

describe('rollout, whose second word says what it does', () => {
  it('is a command of its own with each of them', () => {
    const s: Structured = { verb: 'rollout restart', kind: 'deployment', name: 'web', namespace: 'shop', flags: [] };
    expect(renderCommand(s)).toBe('kubectl rollout restart deployment/web -n shop');
    for (const text of ['kubectl rollout restart deployment/web -n shop', 'kubectl rollout restart deployment web -n shop']) expect(structured(text)).toEqual(s);
  });
  it('reads one word as the type, which is how kubectl reads it', () => {
    expect(structured('kubectl rollout status deployment --timeout=5s'))
      .toEqual({ verb: 'rollout status', kind: 'deployment', flags: [{ name: '--timeout', value: '5s', enabled: true }] });
    expect(renderCommand({ verb: 'rollout status', kind: 'deployment', flags: [] })).toBe('kubectl rollout status deployment');
  });
  it('is nothing else with two words', () => {
    expect(renderCommand({ verb: 'get pods', flags: [] })).toBe("kubectl 'get pods'");
    expect(renderCommand({ verb: 'rollout nonsense', flags: [] })).toBe("kubectl 'rollout nonsense'");
    expect(parseCommand('kubectl rollout nonsense deployment/web').kind).toBe('unstructured');
  });
});

describe('the other verbs the dropdown offers', () => {
  it('keep the fields, so choosing one does not lock them', () => {
    expect(structured('kubectl scale deployments web --replicas=3')).toMatchObject({ verb: 'scale', kind: 'deployments', name: 'web' });
    for (const verb of ['explain', 'wait', 'patch', 'label', 'annotate', 'edit', 'expose', 'autoscale', 'top']) {
      expect(structured(`kubectl ${verb} pods`)).toEqual({ verb, kind: 'pods', flags: [] });
    }
  });
});

describe('expandHome', () => {
  const HOME = path.resolve('/home/me');
  it('reads ~ as the home folder where a command names a local path, as a shell would', () => {
    for (const [argv, at, want] of [
      [['cp', 'web:/tmp/a.txt', '~/Downloads/a.txt'], 2, path.join(HOME, 'Downloads', 'a.txt')],
      [['cp', '~', 'web:/tmp'], 1, HOME],
      [['apply', '-f', '~/x.yaml'], 2, path.join(HOME, 'x.yaml')],
      [['apply', '--filename=~/x.yaml'], 1, `--filename=${path.join(HOME, 'x.yaml')}`],
    ] as const) expect([argv, expandHome(argv, HOME)[at]]).toEqual([argv, want]);
  });
  it('leaves every other ~ alone', () => {
    for (const argv of [
      ['cp', 'web:~/a', '/tmp/a'], ['cp', '~other/a', 'web:/tmp'], ['get', 'pods', '~/x'],
      ['exec', 'web', '--', 'ls', '~/x'], ['logs', '-f', '~/x'],
    ]) expect(expandHome(argv, HOME)).toEqual(argv);
  });
});

describe('editAsGet', () => {
  it('is the get that reads the one object an edit is about', () => {
    for (const [text, want] of [
      ['kubectl edit deploy/web', 'get -o yaml deploy/web'],
      ['kubectl edit deploy web -n shop', 'get -o yaml deploy web -n shop'],
      ['kubectl -n shop edit cm app -o yaml', '-n shop get cm app -o yaml'],
      ['kubectl edit svc/web --output=yaml', 'get svc/web --output=yaml'],
    ] as const) expect([text, editAsGet(freeze(text))]).toEqual([text, { argv: want.split(' ') }]);
  });
  it('refuses what it would do differently from kubectl, and names it', () => {
    for (const [text, why] of [
      ['kubectl edit', /which object/], ['kubectl edit deploy', /which object/], ['kubectl edit deploy web api', /one object/],
      ['kubectl edit deploy/web svc/web', /one object/], ['kubectl edit deploy,svc web', /one object/],
      ['kubectl edit -f /tmp/x.yaml', /-f/], ['kubectl edit deploy web --save-config', /--save-config/],
      ['kubectl edit deploy web --subresource=status', /--subresource/], ['kubectl edit deploy web -o json', /YAML/],
      ['kubectl get deploy web', /kubectl edit/],
    ] as const) expect([text, editAsGet(freeze(text))]).toEqual([text, { refused: expect.stringMatching(why) }]);
  });
});

describe('copyDirection', () => {
  it.each([
    [['cp', '/tmp/a', 'web:/tmp/a'], 'to'],
    [['cp', '-c', 'app', '/tmp/a', 'shop/web:/tmp/a'], 'to'],
    [['cp', 'web:/tmp/a', '/tmp/a'], 'from'],
    [['-n', 'shop', 'cp', 'web:/tmp/a', '/tmp/a', '--retries=2'], 'from'],
    [['cp', 'a:/x', 'b:/x'], undefined],
    [['cp', '/x', '/y'], undefined],
    [['cp', 'a:/x'], undefined],
    [['get', 'a', 'b:c'], undefined],
  ])('of %j is %s', (argv, way) => { expect(copyDirection(argv)).toBe(way); });
});

describe('stillNeeds', () => {
  const needs = (text: string) => stillNeeds(freeze(text));
  it('says what is missing from a command that cannot work yet', () => {
    expect(needs('kubectl logs')).toMatch(/name/);
    expect(needs('kubectl attach')).toMatch(/name/);
    for (const verb of ['get', 'describe', 'edit', 'delete', 'top', 'explain', 'rollout status', 'expose']) expect([verb, needs(`kubectl ${verb}`)]).toEqual([verb, expect.stringMatching(/resource/)]);
    expect(needs('kubectl edit deploy')).toMatch(/name/);
    expect(needs('kubectl rollout restart deployment')).toMatch(/name/);
    expect(needs('kubectl expose deployment web')).toMatch(/--port/);
    expect(needs('kubectl autoscale deployment web')).toMatch(/--max/);
    expect(needs('kubectl delete pods')).toMatch(/name/);
    expect(needs('kubectl exec pods/web')).toMatch(/-- /);
    expect(needs('kubectl port-forward pods/web')).toMatch(/8080:80/);
    expect(needs('kubectl scale deployments web')).toMatch(/--replicas/);
    expect(needs('kubectl wait pods web')).toMatch(/--for/);
    expect(needs('kubectl label pods web')).toMatch(/key=value/);
    expect(needs('kubectl patch pods web')).toMatch(/-p/);
  });
  it('says nothing about one that can', () => {
    for (const text of [
      'kubectl get pods', 'kubectl get -f /x.yaml', 'kubectl get --raw /version', 'kubectl rollout status deployment/web', 'kubectl rollout restart deployment web',
      'kubectl rollout restart deployment -l a=b', 'kubectl edit svc/web', 'kubectl expose deploy web --port=80', 'kubectl attach web', 'kubectl logs web', 'kubectl logs -l app=web', 'kubectl logs -f deploy/web', 'kubectl delete pods web',
      'kubectl delete pods --all', 'kubectl delete pod/web', 'kubectl delete -f /x.yaml', 'kubectl delete pods -l a=b', 'kubectl exec web -- ls',
      'kubectl port-forward pods/web 8080:80', 'kubectl scale deployments web --replicas=3', 'kubectl wait pods web --for=delete',
      'kubectl label pods web a=b', 'kubectl label pods web a-', 'kubectl patch pods web -p {}', 'kubectl patch pods web --patch-file=/x', 'kubectl label pods --all a=b',
    ]) expect([text, needs(text)]).toEqual([text, undefined]);
  });
});

describe('the log of one pod of a workload', () => {
  const more = (text: string): unknown => outputShape(freeze(`kubectl ${text}`));

  it('says what makes it the log of all of them, and leaves out what is there already', () => {
    for (const [text, flags] of [
      ['logs deploy/web', '--all-pods --timestamps --tail=1000'], ['logs statefulsets.apps/db -n shop -c app', '--all-pods --timestamps --tail=1000'],
      ['logs deploy/web --timestamps --since=1h', '--all-pods'], ['logs deploy/web --tail 5', '--all-pods --timestamps'], ['logs deploy/web --limit-bytes=9 --since-time=2026-12-29T00:00:00Z', '--all-pods --timestamps'],
      ['logs -f deploy/web', '--all-pods --timestamps --tail=1000 --max-log-requests=50'], ['logs deploy/web --follow --max-log-requests=9', '--all-pods --timestamps --tail=1000'],
    ]) expect([text, more(text!)]).toEqual([text, { format: 'log', more: flags }]);
  });

  it('says nothing when it is about one pod, or has all of them', () => {
    for (const text of ['logs web', 'logs pod/web', 'logs pods/web', 'logs po/web', 'logs Pod/web', 'logs web app', 'logs -l app=web', 'logs deploy/web --all-pods', 'logs deploy/web -- x'])
      expect([text, more(text)]).toEqual([text, { format: 'log' }]);
  });
});

describe('canWatch', () => {
  it('is for a table that kubectl keeps up to date with -w behind it', () => {
    for (const text of ['get pods', 'get pods -n shop -o wide', 'get pods -A -l app=web', 'get pod web', 'get deploy/web', '-n shop get pods --show-labels']) {
      expect([text, canWatch(freeze(`kubectl ${text}`))]).toEqual([text, true]);
    }
  });
  it('is not for more than one type or a few objects, which kubectl refuses, nor for anything else', () => {
    for (const text of [
      'get all', 'get pods,svc', 'get pod a b', 'get pod/a pod/b', 'get pod/a svc/b', 'get -f x.yaml', 'get pods -- x',
      // It would leave out the order.
      'get pods --sort-by=.metadata.name', 'get pods -w', 'get pods -o yaml', 'get pods --no-headers', 'get --raw /version', 'top pods', 'logs web',
    ]) expect([text, canWatch(freeze(`kubectl ${text}`))]).toEqual([text, false]);
  });
});

describe('outputShape', () => {
  const shape = (text: string) => outputShape(freeze(text));
  it('says which kind a table lists, and where', () => {
    expect(shape('kubectl get pods')).toEqual({ format: 'table', kind: 'pods' });
    expect(shape('kubectl get pods -n shop -o wide')).toEqual({ format: 'table', kind: 'pods', namespace: 'shop' });
    expect(shape('kubectl get deploy/web -n shop')).toEqual({ format: 'table', kind: 'deploy', namespace: 'shop' });
    expect(shape('kubectl top pods -A')).toEqual({ format: 'table', kind: 'pods' });
    // Each row names its own kind here.
    expect(shape('kubectl get pods,svc -n shop')).toEqual({ format: 'table', namespace: 'shop' });
    expect(shape('kubectl get all')).toEqual({ format: 'table' });
  });
  it('knows a document by the flag that asked for it', () => {
    for (const text of ['kubectl get pods -ojson', 'kubectl get pods --output=json', 'kubectl version -o json', 'kubectl get --raw /version']) {
      expect([text, shape(text)]).toEqual([text, { format: 'json' }]);
    }
    expect(shape('kubectl apply -f /x.yaml -o yaml')).toEqual({ format: 'yaml' });
  });
  it('knows a log, followed or not', () => {
    for (const text of ['kubectl logs web', 'kubectl logs -f web -c app', 'kubectl -n shop logs -l app=web --prefix']) {
      expect([text, shape(text)]).toEqual([text, { format: 'log' }]);
    }
  });
  it('says which object it is about when that is one with its name', () => {
    const one = { kind: 'pod', name: 'web' };
    expect(shape('kubectl describe pod web')).toEqual({ format: 'text', one });
    expect(shape('kubectl -n shop describe pod/web')).toEqual({ format: 'text', one: { ...one, namespace: 'shop' } });
    expect(shape('kubectl get pod web -o yaml -n shop')).toEqual({ format: 'yaml', one: { ...one, namespace: 'shop' } });
    expect(shape('kubectl get deployments.v1.apps/web -ojson')).toEqual({ format: 'json', one: { kind: 'deployments.v1.apps', name: 'web' } });
    for (const text of ['get pods', 'get pod web db', 'get pod/web svc/web', 'get pods,svc', 'get pods,svc web', 'get pods -l app=web', 'create deployment web --image=nginx --dry-run=client']) {
      expect([text, shape(`kubectl ${text} -o yaml`)]).toEqual([text, { format: 'yaml' }]);
    }
  });
  it('is plain text for the rest', () => {
    for (const text of ['kubectl get pods -o name', 'kubectl get pods --no-headers', 'kubectl describe pods', 'kubectl describe pod web db', 'kubectl exec web -- cat x -o json']) {
      expect([text, shape(text)]).toEqual([text, undefined]);
    }
  });
});
