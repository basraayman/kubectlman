import { describe, expect, it } from 'vitest';
import { freeze, GLOBAL_FLAG_ARITY, KUBECTL_VERBS } from '../src/command.js';
import { KUBECTL_FLAG_TABLE } from '../src/generated/kubectl-v1.38.0.js';
import { asksForTerminal,
  approvalToken, checkApproval, classify, classifyForAssistant, documentationOutput, type Classification,
} from '../src/gate.js';

const NO_GRANTS: { plugins: string[] } = { plugins: [] };

/*
 * An absolute path spelled for the host platform. On POSIX this is the identity, so every
 * assertion below reads as it always did; on Windows it becomes `C:\work\x.yaml`, because a
 * drive-less `/work/x.yaml` is NOT absolute there -- Windows reads it against the process's
 * current drive, so it names a different file on every drive, and `isRelativeFilePath` refuses it
 * for the same reason it refuses `./x.yaml`. Without this the gate's relative-path rule was being
 * tested with a path the rule correctly calls relative.
 */
const abs = (p: string): string =>
  process.platform === 'win32' ? `C:${p.replace(/\//g, '\\')}` : p;

/** A local path `cp` can use on every system. It takes no drive letter: see its own test. */
const LOCAL = process.platform === 'win32' ? '\\\\server\\share\\x' : '/work/x';

function decisionOf(argv: string[], grants = NO_GRANTS): Classification['decision'] {
  return classify(argv, grants).decision;
}

/** The reason text, so tests can assert the gate says something true about why. */
function reasonOf(argv: string[], grants = NO_GRANTS): string {
  const c = classify(argv, grants);
  if (c.decision === 'allow') throw new Error(`expected a reason, got allow for: ${argv.join(' ')}`);
  return c.reason;
}

const READ = ['get', 'describe', 'logs', 'events', 'explain', 'api-resources', 'top', 'version', 'diff'];

describe('read verbs', () => {
  it.each(READ)('allows %s', (v) => expect(decisionOf([v, 'pods'])).toBe('allow'));

  it('hands back an allow a caller cannot mutate into everyone else’s answer', () => {
    const first = classify(['get', 'pods'], NO_GRANTS);
    expect(Object.isFrozen(first)).toBe(true);
    expect(() => {
      (first as { decision: string }).decision = 'confirm';
    }).toThrow(TypeError);
    expect(classify(['get', 'pods'], NO_GRANTS).decision).toBe('allow');
  });
});

describe('kubectl run, which is an interactive session when it attaches', () => {
  // --attach defaults to TRUE when --stdin is set, so `run -i` is `attach` by another name.
  it.each([
    ['run', 'tmp', '--image=busybox', '-i'],
    ['run', '-i', 'tmp', '--image=busybox'],
    ['run', 'tmp', '--image=busybox', '--stdin'],
    ['run', 'tmp', '--image=busybox', '-it'],
    ['run', 'tmp', '--image=busybox', '--tty'],
    ['run', 'tmp', '--image=busybox', '--attach'],
    ['run', 'tmp', '--image=busybox', '--attach=true'],
    // Presence decides, as for --tty=false: parsing Go's boolean spellings is more machinery
    // than the case is worth, and the reason names the flag it saw.
    ['run', 'tmp', '--image=busybox', '--attach=false'],
  ])('asks first, and needs a terminal: %s %s %s %s', (...argv) => {
    expect(decisionOf([...argv])).toBe('confirm');
    expect(asksForTerminal([...argv])).toBe(true);
  });

  it('still confirms a plain run, and reads the container’s own flags as the container’s', () => {
    expect(decisionOf(['run', 'tmp', '--image=busybox'])).toBe('confirm');
    expect(decisionOf(['run', 'tmp', '--image=busybox', '--', 'sh', '-i'])).toBe('confirm');
    expect(asksForTerminal(['run', 'tmp', '--image=busybox', '--', 'sh', '-i'])).toBe(false);
    // -n takes a value, so the `i` in `-ni` is part of the namespace.
    expect(decisionOf(['run', 'tmp', '--image=busybox', '-ninteractive'])).toBe('confirm');
  });
});

describe('destructive verbs', () => {
  it.each([
    'taint', 'rollout', 'replace', 'set', 'label', 'annotate', 'create', 'debug', 'run',
    'expose', 'certificate', 'attach', 'uncordon', 'apply', 'delete', 'patch',
    'scale', 'cordon', 'drain', 'autoscale',
  ])('confirms %s', (v) => expect(decisionOf([v, 'x'])).toBe('confirm'));

  /**
   * Two of rollout's subcommands only ask. Confirming them as a change taught people to press Run
   * without reading. Read by the same strict rule as `auth can-i`, so anything the gate cannot
   * account for between the two words still asks.
   */
  it('lets rollout status and history through, and nothing that could be another subcommand', () => {
    expect(decisionOf(['rollout', 'status', 'deployment/web'])).toBe('allow');
    expect(decisionOf(['rollout', 'history', 'deployment/web'])).toBe('allow');
    expect(decisionOf(['rollout', '-n', 'shop', 'status', 'deployment/web'])).toBe('allow');
    for (const argv of [
      ['rollout', 'undo', 'deployment/web'], ['rollout', 'restart', 'deployment/web'],
      ['rollout', '--revision', 'status', 'undo', 'deployment/web'],
      ['rollout', '--to-revision', 'history', 'undo', 'deployment/web'],
      ['rollout', '-w', 'status', 'restart', 'deployment/web'], ['rollout', '--', 'status'], ['rollout'],
      ['rollout', 'status', '-f', abs('/work/deploy.yaml')],
    ]) expect([argv, decisionOf(argv)]).toEqual([argv, 'confirm']);
  });

  // `cp` is swept separately because its arguments are PATHS, not a resource: a bare `x` is a
  // relative local path, which the gate refuses before it ever reaches the verb's own policy.
  it('confirms cp, whose arguments are file specs rather than a resource', () => {
    expect(decisionOf(['cp', LOCAL, 'pod:/remote'])).toBe('confirm');
    expect(decisionOf(['cp', 'pod:/remote', LOCAL])).toBe('confirm');
  });

  it('says which way cp copies, because one way writes to this machine', () => {
    expect(reasonOf(['cp', LOCAL, 'pod:/remote'])).toMatch(/from this machine into the container/);
    expect(reasonOf(['cp', 'pod:/remote', LOCAL])).toMatch(/to this machine.*replaces/);
  });

  it('refuses a - in cp, where it is a file with that name and not a stream', () => {
    for (const argv of [['cp', 'pod:/remote', '-'], ['cp', '-', 'pod:/remote']]) {
      expect([decisionOf(argv), reasonOf(argv)]).toEqual(['reject', expect.stringMatching(/stream/)]);
    }
  });

  it('refuses a drive letter in cp on Windows, where kubectl reads it as the name of a pod', () => {
    for (const argv of [['cp', 'C:\\work\\x', 'pod:/remote'], ['cp', 'pod:/remote', 'c:/work/x']]) {
      expect(classify(argv, NO_GRANTS, 'win32')).toMatchObject({ decision: 'reject', reason: expect.stringMatching(/drive letter/) });
    }
    // Anywhere else a pod may well be called c.
    expect(classify(['cp', 'c:/work/x', '/work/x'], NO_GRANTS, 'linux').decision).toBe('confirm');
  });
});

describe('verbs this milestone never runs', () => {
  it.each([
    ['config', /kubeconfig/],
    ['kuberc', /credential-plugin policy/],
    ['proxy', /proxy chain/],
    ['plugin', /third-party binary/],
    ['kubectl', /help alias/],
  ])('rejects %s', (v, why) => {
    expect(decisionOf([v, 'x'])).toBe('reject');
    expect(reasonOf([v, 'x'])).toMatch(why);
  });

  it('rejects config view --raw rather than merely confirming it', () => {
    // The plan asked for a confirmation here; `config` is rejected wholesale, which is stronger.
    expect(decisionOf(['config', 'view', '--raw'])).toBe('reject');
  });

  it('rejects an argv that still carries the binary name, so the index base cannot slip', () => {
    expect(reasonOf(['kubectl', 'get', 'pods'])).toMatch(/must not include the binary name/);
  });
});

describe('verb coverage', () => {
  /**
   * Every command kubectl has, and the decision the gate must reach for it. The oracle for
   * "every command" is `KUBECTL_VERBS`, which is now GENERATED from the binary — before that it
   * was hand-written, so this test and the table it checks shared one author and one blind spot:
   * `help` and `options` were missing from both and this passed.
   */
  const VERB_DECISIONS: Record<string, Classification['decision']> = {
    // Reject: never runs in this milestone.
    config: 'reject', kuberc: 'reject', plugin: 'reject', proxy: 'reject', kubectl: 'reject',
    edit: 'reject',
    // A hidden command: in no listing kubectl offers, and a staging area whose contents change.
    alpha: 'reject',
    // Read: no confirmation.
    'api-resources': 'allow', 'api-versions': 'allow', 'cluster-info': 'allow', completion: 'allow',
    describe: 'allow', diff: 'allow', events: 'allow', explain: 'allow', get: 'allow',
    logs: 'allow', top: 'allow', version: 'allow',
    // kubectl's own built-in help commands. Inert, and classified so that a plugin grant named
    // `help` cannot cover one.
    help: 'allow', options: 'allow',
    // Writes nothing, so no confirmation either.
    wait: 'allow',
    // Destructive.
    annotate: 'confirm', apply: 'confirm', autoscale: 'confirm', certificate: 'confirm',
    cordon: 'confirm', cp: 'confirm', create: 'confirm', delete: 'confirm', drain: 'confirm',
    expose: 'confirm', label: 'confirm', patch: 'confirm', replace: 'confirm',
    rollout: 'confirm', run: 'confirm', scale: 'confirm', set: 'confirm', taint: 'confirm',
    uncordon: 'confirm',
    // Not decided on the verb alone; bare, each of these confirms.
    auth: 'confirm', attach: 'confirm', debug: 'confirm', exec: 'confirm',
    'port-forward': 'confirm',
    // A read, and refused BARE: `kubectl kustomize` with no directory renders the one the
    // process is standing in, which for this service is nobody's. Named, it allows — see
    // "local paths that no file flag names" below.
    kustomize: 'reject',
  };

  it('covers exactly the verbs kubectl has', () => {
    expect(Object.keys(VERB_DECISIONS).sort()).toEqual([...KUBECTL_VERBS].sort());
  });

  it('decides every one of them without falling through to a default', () => {
    for (const [verb, expected] of Object.entries(VERB_DECISIONS)) {
      const c = classify([verb], NO_GRANTS);
      expect([verb, c.decision]).toEqual([verb, expected]);
      // The two fallbacks name themselves; no real verb may reach either.
      if (c.decision !== 'allow') {
        expect(`${verb}: ${c.reason}`).not.toMatch(/not a known kubectl command|not classified/);
      }
    }
  });
});

describe('unknown verbs and plugin grants', () => {
  it('confirms an unknown verb', () => expect(decisionOf(['node-shell', 'node-1'])).toBe('confirm'));

  it('says the unknown verb would run a plugin binary', () =>
    expect(reasonOf(['node-shell', 'node-1'])).toMatch(/kubectl-node-shell/));

  it('allows a granted plugin', () =>
    expect(decisionOf(['node-shell', 'node-1'], { plugins: ['node-shell'] })).toBe('allow'));

  it('does not let a grant turn a built-in verb into an allow', () =>
    expect(decisionOf(['delete', 'ns', 'prod'], { plugins: ['delete'] })).toBe('confirm'));

  it('lets no grant change the decision for ANY built-in, which is why the list is generated', () => {
    // The property the built-in fallback exists for, asserted over every command kubectl has
    // rather than over one example. It held for `delete` and failed for `help` and `options`,
    // because the hand-written command list had lost them and a grant named `help` reached the
    // plugin branch — so a GRANT covered a BUILT-IN, which must not be reachable at all.
    const why = (c: Classification): string => (c.decision === 'allow' ? '' : c.reason);
    for (const verb of KUBECTL_VERBS) {
      const bare = classify([verb], NO_GRANTS);
      const granted = classify([verb], { plugins: [verb] });
      expect([verb, granted.decision, why(granted)]).toEqual([verb, bare.decision, why(bare)]);
      // ...and neither reaches the plugin fallback, whose wording names the binary it would run.
      // (`kuberc`'s own refusal mentions credential plugins, so the check is on that sentence.)
      expect([verb, why(granted)]).not.toEqual([verb, expect.stringMatching(/would run the plugin binary/)]);
    }
    /*
     * Named as well as swept, because the sweep's own coverage is KUBECTL_VERBS: these three are
     * the commands that WERE missing from it, each for a different reason, and this fails if any
     * of them goes missing again however the list comes to be written.
     *
     *   help, options  listed by `kubectl __complete ""` and by nothing else; `kubectl --help`
     *                  gives 43 commands where completion gives 45.
     *   alpha          listed by NEITHER. cobra hides it, so no listing can find it and the
     *                  generator confirms it by probing the binary for it by name.
     *
     * All three were read as krew plugins while they were missing, which is wrong in both
     * directions: a plugin grant covered them, and the reason a user was shown named a binary
     * (`kubectl-alpha`) that is not what kubectl would run.
     */
    for (const verb of ['help', 'options', 'alpha']) {
      expect([verb, KUBECTL_VERBS.has(verb)]).toEqual([verb, true]);
      const granted = classify([verb, 'get'], { plugins: [verb] });
      expect([verb, why(granted)]).not.toEqual([verb, expect.stringMatching(/plugin binary/)]);
    }
    expect(decisionOf(['alpha'], { plugins: ['alpha'] })).toBe('reject');
    expect(decisionOf(['alpha', 'anything'], { plugins: ['alpha'] })).toBe('reject');
  });

  it('does not let a grant rescue a denied flag', () =>
    expect(decisionOf(['node-shell', '--kubeconfig', '/tmp/x'], { plugins: ['node-shell'] })).toBe('reject'));

  it('does not let an empty word stand in for the verb either way', () => {
    // cobra counts an empty word as neither a flag nor a name, so it does not hide the verb.
    expect(decisionOf(['', 'delete', 'ns', 'prod'])).toBe('confirm');
    expect(decisionOf([''])).toBe('reject');
    expect(reasonOf([''])).toMatch(/no verb/);
  });

  it('rejects a verb that looks like a path rather than a command name', () => {
    for (const verb of ['./payload', '../bin/kubectl-evil', 'dir\\plug']) {
      expect(decisionOf([verb, 'x'])).toBe('reject');
      expect(reasonOf([verb, 'x'])).toMatch(/not a valid kubectl command or plugin name/);
      // Not even with a grant: on Windows a bare name also resolves from the current directory,
      // so the gate never assumes a name it cannot read is safe.
      expect(decisionOf([verb, 'x'], { plugins: [verb] })).toBe('reject');
    }
  });
});

describe('flag denylist', () => {
  const DENIED = [
    // The spec's fifteen.
    '--server', '--kubeconfig', '--token', '--insecure-skip-tls-verify', '--username',
    '--password', '--client-certificate', '--client-key', '--as', '--as-group', '--as-uid',
    '--as-user-extra', '--tls-server-name', '--profile', '--profile-output',
    // Four more global flags that reach the same capabilities.
    '--kuberc', '--certificate-authority', '--user', '--cluster',
    // Since kubectl 1.37: sends everything it does to that address, and believes what that answers.
    '--proxy-url',
    // App-owned: the app sets the target and the timeout.
    '--context', '--request-timeout',
  ];

  it.each(DENIED)('rejects %s even on a read verb', (f) =>
    expect(decisionOf(['get', 'pods', f, 'x'])).toBe('reject'));

  it.each(DENIED)('rejects %s in equals form', (f) =>
    expect(decisionOf(['get', 'pods', `${f}=x`])).toBe('reject'));

  it('rejects --as=value in equals form', () => {
    expect(decisionOf(['get', 'pods', '--as=root'])).toBe('reject');
    expect(reasonOf(['get', 'pods', '--as=root'])).toMatch(/--as/);
  });

  it('rejects a denied flag appearing before the verb', () =>
    expect(decisionOf(['--as', 'root', 'get', 'pods'])).toBe('reject'));

  it('rejects -s, the shorthand for --server', () => {
    expect(decisionOf(['get', 'pods', '-s', 'https://evil.example'])).toBe('reject');
    expect(decisionOf(['get', 'pods', '-shttps://evil.example'])).toBe('reject');
    expect(decisionOf(['get', 'pods', '-s=https://evil.example'])).toBe('reject');
  });

  it('rejects a denied shorthand hidden in a cluster of short flags', () =>
    expect(decisionOf(['get', 'pods', '-As', 'https://evil.example'])).toBe('reject'));

  it('does not mistake a glued flag value for a denied shorthand', () =>
    // `-nsecrets` is `--namespace=secrets`: the `s` is part of the value, not `--server`.
    expect(decisionOf(['get', 'pods', '-nsecrets'])).toBe('allow'));

  it('still rejects a denied flag the app itself appends later', () =>
    // Task 8 appends --request-timeout and --kuberc after classification, never before.
    expect(decisionOf(['get', 'pods', '--request-timeout=0'])).toBe('reject'));

  it('refuses a denied flag past a -- separator, where kubectl would not read it either', () =>
    // Deliberate over-refusal: scanning the whole argv is what catches a flag before the verb,
    // and a credential flag inside an exec payload is worth refusing on its own account.
    expect(decisionOf(['exec', 'web-1', '--', 'myapp', '--token', 'x'])).toBe('reject'));

  it('does not see inside a single quoted word, and does not pretend to', () =>
    // `sh -c "curl --token x"` is one argv word, not a flag; the gate classifies words.
    expect(decisionOf(['exec', 'web-1', '--', 'sh', '-c', 'curl --token x'])).toBe('confirm'));
});

/** `--proxy-url` was new in kubectl 1.37, and until this app had heard of it, it ran without a question. */
describe('a flag the app has never heard of', () => {
  const RUNS = [
    'get pods', 'describe pod web-1', 'logs web-1', 'events', 'explain pods', 'api-resources', 'api-versions', 'cluster-info', 'completion zsh',
    'help', 'options', 'version', 'top pod', `diff -f ${abs('/x.yaml')}`, `kustomize ${abs('/x')}`, 'wait --for=delete pod/web-1',
    'auth can-i get pods', 'rollout status deploy/web', 'rollout history deploy/web',
  ];

  it('makes every command ask that otherwise does not, and says which one it is', () => {
    for (const line of RUNS) {
      expect([line, decisionOf(line.split(' '))]).toEqual([line, 'allow']);
      for (const flag of ['--brand-new', '--brand-new=x', '-Z']) {
        expect([line, flag, decisionOf([...line.split(' '), flag])]).toEqual([line, flag, 'confirm']);
      }
    }
    for (const argv of [['--brand-new=x', 'get', 'pods'], ['get', 'pods', '-AZ'], ['get', 'pods', '-n', 'prod', '--brand-new'], ['auth', 'can-i', '--list', '--brand-new']]) {
      expect([argv, classify(argv, NO_GRANTS)]).toMatchObject([argv, { decision: 'confirm', reason: expect.stringMatching(/does not know (--brand-new|-Z)\b/) }]);
    }
  });

  it('is not one that only a subcommand has, nor a value that looks like one', () => {
    for (const line of [
      'auth can-i --list -n prod', 'rollout status deploy/web --watch=false', 'rollout status deploy/web -w', 'rollout history deploy/web --revision=2',
      'top pod --containers -A', 'top pod -lapp=web --sort-by cpu', 'logs web-1 --tail -1', 'logs -fc app web-1', 'logs web-1 --since-time -x',
      'get pods -Aoyaml', 'get pods -v=6', 'get pods --help', 'get pods -h', 'get pods -- --brand-new',
    ]) expect([line, decisionOf(line.split(' '))]).toEqual([line, 'allow']);
  });

  it('is the business of the plugin, for a plugin that may run', () => {
    expect(decisionOf(['neat', 'get', 'pods', '--brand-new'], { plugins: ['neat'] })).toBe('allow');
  });

  it('cannot come with a newer kubectl for every command at once: each of those has its answer', () => {
    // Red after a new list of flags? Then decide whether the new one belongs with the refused ones.
    expect([...GLOBAL_FLAG_ARITY.keys()].filter((f) => decisionOf(['get', 'pods', `${f}=x`]) !== 'reject').sort()).toEqual([
      '--disable-compression', '--help', '--log-flush-frequency', '--match-server-version', '--namespace', '--v', '--vmodule', '--warnings-as-errors', '-h', '-n', '-v',
    ]);
  });
});

describe('secret reads', () => {
  it.each([
    ['get', 'secret'],
    ['get', 'secrets'],
    ['describe', 'secret'],
  ])('confirms %s %s', (a, b) => expect(decisionOf([a, b])).toBe('confirm'));

  it.each([
    [['get', 'secrets/db-password']],
    [['get', 'pods,secrets']],
    [['get', 'Secret']],
    [['get', 'secrets.v1.']],
    [['describe', 'secret', 'db-password']],
    [['get', '-o', 'yaml', 'secrets']],
  ])('confirms the other spellings of a Secret read: %s', (argv) => {
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toMatch(/Secret/);
  });

  it.each([
    [['get', '-f', abs('/work/secret.yaml'), '-o', 'yaml']],
    [['get', `--filename=${abs('/work/secret.yaml')}`]],
    [['get', '-k', abs('/work/overlay')]],
    [['describe', '-f', abs('/work/x.yaml')]],
    [['describe', `--kustomize=${abs('/work/overlay')}`]],
  ])('confirms a get or describe whose resource comes from a file: %s', (argv) => {
    // A filename is not a resource kind — which means the kind is unknown, and unknown is the
    // thing this module answers with confirm everywhere else. `get -f /work/secret.yaml -o yaml`
    // returns live Secret data, and `get secret` is the non-evasive spelling of the same read.
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toMatch(/comes from a file/);
  });

  it('allows diff from a file, because a file is the only way to call diff', () => {
    // Confirming here would confirm every diff and delete a first-class feature. diff is a dry
    // run; its disclosure hazard belongs to capture-time redaction (Task 7), not to the gate.
    for (const argv of [
      ['diff', '-f', abs('/work/x.yaml')],
      ['diff', '-f', abs('/work/secret.yaml')],
      ['diff', '-k', abs('/work/overlay')],
      ['diff', `--kustomize=${abs('/work/overlay')}`],
      ['diff', `--filename=${abs('/work/secret.yaml')}`, '--server-side'],
    ]) {
      expect([argv.join(' '), decisionOf(argv)]).toEqual([argv.join(' '), 'allow']);
    }
  });

  it('still reads the kind when no file flag is present', () =>
    expect(decisionOf(['get', 'pods', '-o', 'yaml'])).toBe('allow'));

  it('confirms a Secret kind written with surrounding space', () => {
    expect(decisionOf(['get', ' secrets'])).toBe('confirm');
    expect(decisionOf(['get', 'pods, secrets '])).toBe('confirm');
  });

  it('reads --raw written before the verb, where kubectl also parses it', () => {
    // kubectl parses flags on both sides of the verb; a post-verb scan never saw these.
    expect(decisionOf(['--raw=/api/v1/namespaces/kube-system/secrets', 'get'])).toBe('confirm');
    expect(reasonOf(['--raw=/api/v1/namespaces/kube-system/secrets', 'get'])).toMatch(/Secret/);
    expect(decisionOf(['--raw=/api/v1/namespaces/default/pods', 'get'])).toBe('confirm');
    expect(decisionOf(['--raw=/openapi/v3', 'get'])).toBe('allow');
  });

  it('refuses a relative file path, because the service’s directory is nobody’s', () => {
    /*
     * The branch disagreed with itself here: `kubeconfig.ts` refuses a relative exec `command`
     * because relative paths resolve against the working directory, while a run handed
     * `-f ./deploy.yaml` straight to a child whose directory is wherever `npm start` ran.
     * Reading a different file of the same name is the one outcome nobody can detect, so a caller
     * that cannot say where it is standing is told so instead.
     */
    for (const argv of [
      ['apply', '-f', './deploy.yaml'],
      ['apply', '-f', 'deploy.yaml'],
      ['apply', '-f', '../deploy.yaml'],
      ['apply', '--filename=./deploy.yaml'],
      ['apply', '-f=deploy.yaml'],
      ['apply', '-fdeploy.yaml'],
      ['apply', '-Rfdeploy.yaml'],
      ['apply', '-k', 'overlay'],
      ['apply', '--kustomize=./overlay'],
      ['-f', 'deploy.yaml', 'apply'],
      ['diff', '-f', './x.yaml'],            // diff is exempt from the Secret rule, not from this
      ['get', '-f', 'secret.yaml'],
      ['apply', '-f', abs('/abs/a.yaml'), '-f', 'b.yaml'], // one relative among absolutes is enough
    ]) {
      expect([argv.join(' '), decisionOf(argv)]).toEqual([argv.join(' '), 'reject']);
      expect([argv.join(' '), reasonOf(argv)]).toEqual([argv.join(' '), expect.stringContaining('absolute path')]);
    }
  });

  it('allows a file path a working directory cannot change', () => {
    for (const argv of [
      ['diff', '-f', abs('/work/x.yaml')],
      ['diff', '-f', '-'],                               // stdin
      ['diff', '-f', 'https://example.test/x.yaml'],     // kubectl fetches these itself
      ['diff', '-k', abs('/work/overlay')],
      ['logs', '-f', 'web-1'],                           // not a path at all: -f is --follow
      ['logs', '-fp', 'relative-looking-pod'],
    ]) expect([argv.join(' '), decisionOf(argv)]).not.toEqual([argv.join(' '), 'reject']);
  });

  it('reads a file flag written before the verb, where kubectl also parses it', () => {
    // Verified: `--filename=/no/such/file.yaml get` errors "the path does not exist", so kubectl
    // really reads the file. `-f` slipped through precisely because its arity IS known, so the
    // verb resolved cleanly past the pair.
    expect(decisionOf(['-f', abs('/work/secret.yaml'), 'get'])).toBe('confirm');
    expect(reasonOf(['-f', abs('/work/secret.yaml'), 'get'])).toMatch(/comes from a file/);
    expect(decisionOf([`--filename=${abs('/work/secret.yaml')}`, 'get'])).toBe('confirm');
    expect(decisionOf(['-k', abs('/work/overlay'), 'describe'])).toBe('confirm');
  });

  it('rejects a repeated --raw, which kubectl would resolve to the last one', () => {
    // Verified against kubectl: the last --raw wins, so inspecting the first allowed a SecretList.
    const argv = ['get', '--raw', '/version', '--raw', '/api/v1/namespaces/kube-system/secrets'];
    expect(decisionOf(argv)).toBe('reject');
    expect(reasonOf(argv)).toMatch(/more than once/);
    expect(decisionOf(['get', '--raw=/version', '--raw=/api/v1/namespaces/x/secrets'])).toBe('reject');
    expect(decisionOf(['get', '--raw', '/version', '--raw=/openapi/v3'])).toBe('reject');
    // The spelling the review found: both flags before the verb, where the old scan never looked.
    expect(decisionOf(['--raw=/version', '--raw=/api/v1/namespaces/kube-system/secrets', 'get']))
      .toBe('reject');
  });

  it('confirms get --raw on a path containing /secrets', () => {
    const argv = ['get', '--raw', '/api/v1/namespaces/kube-system/secrets'];
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toMatch(/Secret/);
  });

  it('allows get --raw on an allowlisted path', () => {
    expect(decisionOf(['get', '--raw', '/openapi/v3'])).toBe('allow');
    expect(decisionOf(['get', '--raw=/openapi/v3'])).toBe('allow');
    expect(decisionOf(['get', '--raw', '/openapi/v3/api/v1'])).toBe('allow');
    expect(decisionOf(['get', '--raw', '/version'])).toBe('allow');
  });

  it('confirms a --raw path that is not allowlisted', () => {
    expect(decisionOf(['get', '--raw', '/api/v1/namespaces/default/pods'])).toBe('confirm');
    expect(reasonOf(['get', '--raw', '/api/v1/namespaces/default/pods'])).toMatch(/--raw/);
  });

  it('confirms a --raw path that walks out of an allowlisted prefix', () =>
    expect(decisionOf(['get', '--raw', '/openapi/v3/../api/v1/namespaces/x/secrets'])).toBe('confirm'));

  it('confirms a --raw path that rides the one unbounded prefix with an escape', () => {
    // `/openapi/v3/` is the only prefix match, and the check is on literal text.
    for (const path of ['/openapi/v3/%2e%2e/api/v1/pods', '/openapi/v3//x', '/openapi/v3/a%2Fb']) {
      expect([path, decisionOf(['get', '--raw', path])]).toEqual([path, 'confirm']);
    }
  });

  it('confirms --raw with no path at all', () =>
    expect(decisionOf(['get', '--raw'])).toBe('confirm'));

  it('does not allow --raw on a destructive verb', () =>
    // `--raw` also exists on create, replace and delete.
    expect(decisionOf(['delete', '--raw', '/openapi/v3'])).toBe('confirm'));
});

describe('auth', () => {
  it('allows auth can-i, which is read-only', () =>
    expect(decisionOf(['auth', 'can-i', 'get', 'pods'])).toBe('allow'));

  it('allows auth whoami, which only asks the server who you are', () => {
    for (const argv of [['auth', 'whoami'], ['auth', 'whoami', '-o', 'yaml'], ['auth', '-n', 'prod', 'whoami']]) {
      expect([argv, decisionOf(argv)]).toEqual([argv, 'allow']);
    }
  });

  it('confirms auth reconcile, which writes RBAC', () => {
    expect(decisionOf(['auth', 'reconcile', '-f', abs('/work/rbac.yaml')])).toBe('confirm');
    expect(reasonOf(['auth', 'reconcile', '-f', abs('/work/rbac.yaml')])).toMatch(/can-i/);
  });

  it('confirms auth with no subcommand', () => expect(decisionOf(['auth'])).toBe('confirm'));

  it('allows auth can-i behind a flag that takes a value', () =>
    expect(decisionOf(['auth', '-n', 'prod', 'can-i', 'create', 'pods'])).toBe('allow'));

  it('confirms auth when a flag of unknown arity hides the subcommand', () =>
    expect(decisionOf(['auth', '--frobnicate', 'can-i', 'get', 'pods'])).toBe('confirm'));

  it('confirms when a flag that is not auth’s own stands before the subcommand', () => {
    // cobra resolves the subcommand against auth's flag set, which has no -R, -w or
    // --show-labels, and eats the next word: `auth -R can-i reconcile` routes to reconcile.
    for (const argv of [
      ['auth', '-R', 'can-i', 'reconcile', '-f', abs('/work/rbac.yaml')],
      ['auth', '-w', 'can-i', 'get', 'pods'],
      ['auth', '--show-labels', 'can-i', 'get', 'pods'],
      ['auth', '-o', 'yaml', 'can-i', 'get', 'pods'],
      ['auth', '--', 'can-i', 'get', 'pods'],
    ]) {
      expect([argv.join(' '), decisionOf(argv)]).toEqual([argv.join(' '), 'confirm']);
    }
  });

  it('reads can-i through every global flag, so none of them can hide a subcommand', () => {
    // Every global flag kubectl has, with its arity, read from the GENERATED table rather than
    // copied here: this test used to hold its own transcription of `kubectl options`, which made
    // it a second copy checking a first and left a flag missing from both undetectable. A denied
    // one rejects, the rest must still find `can-i` — never confirm, which would mean "cannot tell".
    const GLOBAL: [string, boolean][] = [...GLOBAL_FLAG_ARITY]
      .filter(([flag]) => flag.startsWith('--') && flag !== '--help')
      .map(([flag, arity]) => [flag, arity === 'value']);
    expect(GLOBAL.length).toBeGreaterThanOrEqual(29);
    for (const [flag, takesValue] of GLOBAL) {
      const spaced = takesValue ? ['auth', flag, 'x', 'can-i'] : ['auth', flag, 'can-i'];
      const equals = ['auth', `${flag}=x`, 'can-i'];
      for (const argv of [spaced, equals]) {
        expect([argv.join(' '), decisionOf(argv)]).not.toEqual([argv.join(' '), 'confirm']);
      }
    }
  });

  it('reads can-i through the shorthand spellings of the global flags', () => {
    for (const argv of [
      ['auth', '-n', 'prod', 'can-i', 'create', 'pods'],
      ['auth', '-nprod', 'can-i', 'create', 'pods'],
      ['auth', '-n=prod', 'can-i', 'create', 'pods'],
      ['auth', '-v', '6', 'can-i', 'create', 'pods'],
      ['auth', '-v=6', 'can-i', 'create', 'pods'],
    ]) {
      expect([argv.join(' '), decisionOf(argv)]).toEqual([argv.join(' '), 'allow']);
    }
  });
});

describe('cluster-info', () => {
  it('allows the plain form', () => expect(decisionOf(['cluster-info'])).toBe('allow'));

  it('confirms cluster-info dump, which emits broad cluster state', () => {
    expect(decisionOf(['cluster-info', 'dump'])).toBe('confirm');
    expect(reasonOf(['cluster-info', 'dump'])).toMatch(/dump/);
  });

  it('confirms cluster-info dump that would write to disk', () =>
    expect(decisionOf(['cluster-info', 'dump', `--output-directory=${abs('/tmp/out')}`])).toBe('confirm'));

  it('confirms dump even when a flag stands before it', () => {
    // cobra still reaches the subcommand; verified against kubectl, which takes dump's code path.
    for (const argv of [
      ['cluster-info', '--output-directory', abs('/tmp/x'), 'dump'],
      ['cluster-info', `--output-directory=${abs('/tmp/x')}`, 'dump'],
      ['cluster-info', '--frobnicate', 'dump'],
      ['cluster-info', '--', 'dump'],
    ]) {
      expect([argv.join(' '), decisionOf(argv)]).toEqual([argv.join(' '), 'confirm']);
    }
  });

  it('allows the plain form through a global flag', () => {
    expect(decisionOf(['cluster-info', '-n', 'prod'])).toBe('allow');
    expect(decisionOf(['cluster-info', '--warnings-as-errors'])).toBe('allow');
  });
});

/**
 * The relative-path refusal covers every local path in the argv, not only a file flag's value.
 * Three sat outside it and resolved against the SERVICE's working directory — wherever it was
 * started, which is nobody's project. The ruling the file-flag fix made is applied unchanged: a
 * caller that knows where it is standing resolves the path before this runs, and one that cannot
 * is told so rather than handed a different directory.
 */
describe('local paths that no file flag names', () => {
  it('refuses the ones nobody can resolve', () => {
    for (const argv of [
      ['cp', './local', 'pod:/remote'],
      ['cp', 'local', 'pod:/remote'],
      ['cp', 'pod:/remote', './local'],              // which side is local follows the direction
      ['cp', '-c', 'app', './local', 'pod:/remote'],
      ['cp', 'ns/pod:/var/run/secrets/token', 'out'],
      ['cluster-info', 'dump', '--output-directory=./out'],
      ['cluster-info', 'dump', '--output-directory', './out'],
      ['kustomize', './overlay'],
      ['kustomize', '.'],
      ['kustomize'],                                 // its default directory is the caller's
      ['kustomize', abs('/abs/overlay'), '-o', './out.yaml'],
    ]) {
      expect([argv.join(' '), decisionOf(argv)]).toEqual([argv.join(' '), 'reject']);
      expect([argv.join(' '), reasonOf(argv)])
        .toEqual([argv.join(' '), expect.stringContaining('absolute path')]);
      expect([argv.join(' '), reasonOf(argv)])
        .toEqual([argv.join(' '), expect.stringContaining('working directory')]);
    }
  });

  it('leaves alone what a working directory cannot change', () => {
    for (const argv of [
      ['cp', LOCAL, 'pod:/remote'],
      ['cp', 'pod:/remote', LOCAL],
      ['cp', 'pod:/a', 'pod2:/b'],                   // kubectl's own error, not the gate's business
      ['kustomize', abs('/work/overlay')],
      ['kustomize', 'github.com/kubernetes-sigs/kustomize/examples/helloWorld'],
      ['kustomize', abs('/work/overlay'), '-o', abs('/work/out.yaml')],
      ['cluster-info', 'dump', `--output-directory=${abs('/tmp/out')}`],
      ['cluster-info', 'dump', '-o', 'json'],        // a FORMAT on this command, not a path
    ]) expect([argv.join(' '), decisionOf(argv)]).not.toEqual([argv.join(' '), 'reject']);
  });

  it('still classifies kustomize as a read once its directory is named', () => {
    expect(decisionOf(['kustomize', abs('/work/overlay')])).toBe('allow');
    expect(decisionOf(['kustomize', abs('/work/overlay'), '--v=2'])).toBe('allow');
  });
});

describe('interactive sessions', () => {
  it('confirms a non-interactive exec', () =>
    expect(decisionOf(['exec', 'web-1', '--', 'ls'])).toBe('confirm'));

  it.each([
    [['exec', '-it', 'web-1', '--', 'sh']],
    [['exec', 'web-1', '-i', '--', 'sh']],
    [['exec', 'web-1', '--tty', '--', 'sh']],
    [['exec', 'web-1', '--stdin=true', '--', 'sh']],
    [['exec', '-ti', 'web-1', '--', 'sh']],
    [['attach', '-it', 'web-1']],
    [['debug', '-it', 'node/n1', '--image=busybox']],
  ])('asks first, and needs a terminal: %s', (argv) => {
    expect(decisionOf(argv)).toBe('confirm');
    expect(asksForTerminal(argv)).toBe(true);
  });

  it('refuses a port-forward with a flag it does not have', () =>
    expect(decisionOf(['port-forward', '-i', 'pod/web-1', '8080:80'])).toBe('reject'));

  it.each([
    [['exec', 'web-1', '--', 'ls', '-t']],
    [['exec', 'web-1', '--', 'sh', '-i']],
    [['attach', 'web-1']],
    [['logs', '-f', 'web-1']],
    [['get', 'pods']],
    [[]],
  ])('needs none for %j', (argv) => expect(asksForTerminal(argv)).toBe(false));

  it('rejects edit, which needs the editor of the page, and says where it works', () => {
    // No EDITOR in the minimal child environment, so kubectl falls back to vi against a pipe
    // nothing is attached to. patch, replace and apply do the same job without the hang.
    expect(decisionOf(['edit', 'deploy/web'])).toBe('reject');
    expect(reasonOf(['edit', 'deploy/web'])).toMatch(/opens in the editor of the app/);
    expect(decisionOf(['edit', 'configmap', 'app', '-n', 'prod'])).toBe('reject');
  });

  it.each([
    [['-it', 'exec', 'web-1', '--', 'sh']],
    [['-i=true', 'exec', 'web-1', '--', 'sh']],
    [['--stdin=true', '--tty=true', 'exec', 'web-1', '--', 'sh']],
    [['-it', 'attach', 'web-1']],
  ])('reads the flags before the verb as well: %s', (argv) => {
    // kubectl issues a byte-identical request for these as for the post-verb spelling.
    expect(decisionOf(argv)).toBe('confirm');
    expect(asksForTerminal(argv)).toBe(true);
  });

  it('does not call a lone -t before the verb interactive, because it eats the verb', () => {
    // `-t` is a one-letter flag root does not define, so cobra eats `attach` and dispatches on
    // `web-1`, which is no command at all. Confirmed rather than rejected, and never allowed.
    expect(decisionOf(['-t', 'attach', 'web-1'])).toBe('confirm');
  });

  it('does not read the remote command’s own flags as kubectl flags', () =>
    // After `--` the words belong to the program inside the container; `ls -t` is not a TTY.
    expect(decisionOf(['exec', 'web-1', '--', 'ls', '-t'])).toBe('confirm'));

  it('confirms a non-interactive port-forward', () =>
    expect(decisionOf(['port-forward', 'pod/web-1', '8080:80'])).toBe('confirm'));

  /*
   * A forward binds where kubectl says, and this app says loopback. `--address` moves the
   * listening socket onto an interface the machine also serves the network from, which is not a
   * forward a local workbench starts; the flag is refused rather than confirmed.
   */
  it.each([
    [['port-forward', '--address', '0.0.0.0', 'pod/web-1', '8080:80']],
    [['port-forward', '--address=0.0.0.0', 'pod/web-1', '8080:80']],
  ])('rejects a port-forward that would bind somewhere other than loopback: %s', (argv) => {
    expect(decisionOf(argv)).toBe('reject');
    expect(reasonOf(argv)).toMatch(/loopback-only/);
    expect(reasonOf(argv)).toMatch(/somewhere other than this machine/);
  });

  it('does not carry the address refusal to the other session verbs', () =>
    // The scan is port-forward's alone: exec with the same word keeps the confirm it always had.
    expect(decisionOf(['exec', '--address', '0.0.0.0', 'web-1', '--', 'ls'])).toBe('confirm'));
});

describe('the verb cobra will dispatch on', () => {
  it('classifies the word that runs, not the word that looks like the verb', () => {
    // Verified against kubectl: `--force` is not a root flag, so cobra eats `events` and routes
    // to `delete`, which against a live cluster deletes every Event in the namespace.
    // `events` is the one READ verb that is also a resource kind, which is what makes it bite.
    const argv = ['--force', 'events', 'delete', '--all'];
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toMatch(/kubectl delete can change cluster state/);
  });

  it.each([
    [['--force', 'events', 'delete', '--all']],
    [['--recursive', 'events', 'delete', '--all']],
    [['-A', 'events', 'delete', '--all']],
    [['-w', 'events', 'delete', '--all']],
    [['--show-labels', 'events', 'delete', '--all']],
    [['--no-headers', 'events', 'delete', '--all']],
    [['--ignore-not-found', 'events', 'delete', '--all']],
    [['--now', 'events', 'delete', '--all']],
    [['--all', 'events', 'delete', '--all']],
    [['--force', 'top', 'drain', 'node-1']],
  ])('never allows a destructive command hidden behind a word-eating flag: %s', (argv) => {
    expect([argv.join(' '), decisionOf(argv)]).not.toEqual([argv.join(' '), 'allow']);
  });

  it('names the right verb in the reason, now that the right verb is resolved', () => {
    // Previously this confirmed with "pods is not a known kubectl command…": safe, wrong sentence.
    const argv = ['--recursive', 'pods', 'delete', '--all'];
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toMatch(/kubectl delete can change cluster state/);
    expect(reasonOf(argv)).not.toMatch(/plugin binary/);
  });

  it('still resolves the verb through a boolean flag root does define', () => {
    // The fix must not over-refuse: root's own booleans consume nothing.
    expect(decisionOf(['--warnings-as-errors', 'get', 'pods'])).toBe('allow');
    expect(decisionOf(['--disable-compression', 'get', 'pods'])).toBe('allow');
    expect(decisionOf(['--warnings-as-errors', 'delete', 'ns', 'prod'])).toBe('confirm');
    expect(decisionOf(['--match-server-version', 'cluster-info', 'dump'])).toBe('confirm');
  });

  it('resolves the name past a flag of unknown arity and confirms the word it ate', () => {
    // The name is determined rather than ambiguous — cobra eats `value`, so `get` is what it
    // dispatches — but the eaten word reaches `get` as a resource argument, and the gate cannot
    // see it. "kubectl rejects the unknown flag first" holds only for a flag NO verb defines,
    // which cannot be known here, so these confirm rather than allow.
    expect(decisionOf(['--frobnicate', 'value', 'get', 'pods'])).toBe('confirm');
    expect(reasonOf(['--frobnicate', 'value', 'get', 'pods'])).toMatch(/word before the verb/);
    expect(decisionOf(['--frobnicate', 'get', 'get', 'pods'])).toBe('confirm');
    expect(decisionOf(['--frobnicate', 'get', 'delete', 'ns'])).toBe('confirm');
  });

  it('never allows a read whose resource was eaten from in front of the verb', () => {
    // Verified against kubectl: `-A get` errors "unknown shorthand flag: 'A'" because cobra ate
    // `get` and root rejects -A, while `-A secrets get` resolves `get`, which DOES define -A, and
    // runs with `secrets` as the resource — GET /api/v1/secrets?limit=500, data and all.
    const argv = ['-A', 'secrets', 'get', '-o', 'yaml'];
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toMatch(/a word before the verb becomes a resource argument/);
  });

  it.each([
    [['-A', 'secrets', 'get', '-o', 'yaml']],
    [['-w', 'secrets', 'get', '-o', 'yaml']],
    [['-R', 'secrets', 'get', '-o', 'yaml']],
    [['--show-labels', 'secrets', 'get', '-o', 'yaml']],
    [['--no-headers', 'secrets', 'get', '-o', 'yaml']],
    [['--ignore-not-found', 'secrets', 'get', '-o', 'yaml']],
    [['--show-kind', 'secrets', 'get', '-o', 'yaml']],
    [['-A', 'secret/db-password', 'get', '-o', 'yaml']],
    [['-A', 'secrets', 'describe']],
    [['-A', 'pods', 'get']],
  ])('never allows a positional eaten from before the verb: %s', (argv) => {
    expect([argv.join(' '), decisionOf(argv)]).not.toEqual([argv.join(' '), 'allow']);
  });

  it('does not over-refuse the ordinary path, where nothing is stranded', () => {
    // A flag's own value before the verb is not a stranded positional: `prod` belongs to -n.
    // This is why the check compares the two locators rather than scanning for a non-dash word.
    expect(decisionOf(['get', 'pods', '-o', 'yaml'])).toBe('allow');
    expect(decisionOf(['-n', 'prod', 'get', 'pods'])).toBe('allow');
    expect(decisionOf(['--namespace', 'prod', 'get', 'pods'])).toBe('allow');
    expect(decisionOf(['--namespace=prod', 'get', 'pods'])).toBe('allow');
    expect(decisionOf(['--warnings-as-errors', 'get', 'pods'])).toBe('allow');
    expect(decisionOf(['get', '-A', 'pods', '-o', 'yaml'])).toBe('allow');
    expect(decisionOf(['--raw=/openapi/v3', 'get'])).toBe('allow');
  });

  it('counts a word kubectl hands to the verb as stranded, degenerate ones included', () => {
    // kubectl passes both of these to `get` as positional arguments.
    expect(decisionOf(['', 'get', 'pods'])).toBe('confirm');
    expect(decisionOf(['-', 'get', 'pods'])).toBe('confirm');
  });

  it('does not let a grant cover an argv with a positional before the verb', () =>
    expect(decisionOf(['-A', 'x', 'node-shell', 'n1'], { plugins: ['node-shell'] })).toBe('confirm'));

  it('reads the pre-verb words with the DISPATCHED command’s own flag arity', () => {
    // The walk that answers "is a word stranded?" now uses the arity of the command kubectl will
    // actually dispatch, which is the arity kubectl parses these words with. Each of these was
    // recorded as wrong, and each needs a different half of that answer:

    // `-f` is `--follow`, a BOOLEAN, on logs, so `web-1` really does reach logs as the pod name.
    expect(decisionOf(['-f', 'web-1', 'logs'])).toBe('confirm');
    expect(reasonOf(['-f', 'web-1', 'logs'])).toMatch(/a word before the verb becomes a resource argument/);
    // ...and `apply` defines the same letter as `--filename`, so nothing is stranded there.
    expect(decisionOf(['-f', abs('/work/x.yaml'), 'apply'])).toBe('confirm'); // on its own account, not stranded
    expect(reasonOf(['-f', abs('/work/x.yaml'), 'apply'])).not.toMatch(/before the verb/);

    // `--raw` takes a VALUE on get, so the space form and the `=` form now agree. They did not:
    // the space form was refused as ambiguous while `--raw=/openapi/v3 get` allowed.
    expect(decisionOf(['--raw', '/openapi/v3', 'get'])).toBe('allow');
    expect(decisionOf(['--raw=/openapi/v3', 'get'])).toBe('allow');
    expect(decisionOf(['--raw', '/api/v1/namespaces/prod/secrets', 'get'])).toBe('confirm');

    // A GLUED shorthand is self-contained, so the two spellings of one flag agree across the verb.
    for (const argv of [
      ['-nprod', 'get', 'pods'], ['-n=prod', 'get', 'pods'], ['get', 'pods', '-nprod'],
      ['-AR', 'get', 'pods'], ['-owide', 'get', 'pods'],
    ]) expect([argv.join(' '), decisionOf(argv)]).toEqual([argv.join(' '), 'allow']);
  });

  it('rejects when a word-eating flag leaves only one word, as cobra resolves no command', () => {
    // kubectl answers `--force events` with "unknown flag: --force", never by running events.
    expect(decisionOf(['--force', 'events'])).toBe('reject');
    expect(reasonOf(['--force', 'events'])).toMatch(/no verb/);
  });
});

describe('an argv the gate cannot read', () => {
  it('rejects an argv with no verb at all', () => {
    expect(decisionOf([])).toBe('reject');
    expect(decisionOf(['--show-labels'])).toBe('reject');
    expect(reasonOf([])).toMatch(/no verb/);
  });
});

describe('on the output of freeze', () => {
  it('allows a frozen read', () => expect(decisionOf(freeze('kubectl get pods -n prod'))).toBe('allow'));

  it('confirms a frozen delete', () =>
    expect(decisionOf(freeze('kubectl delete ns prod --force'))).toBe('confirm'));

  it('rejects a frozen impersonation', () =>
    expect(decisionOf(freeze('kubectl --as root get pods'))).toBe('reject'));

  it('confirms a frozen Secret read', () =>
    expect(decisionOf(freeze("kubectl get secret db -o jsonpath='{.data}'"))).toBe('confirm'));
});

describe('approval binding', () => {
  // Shaped like a real launch token: 32 random bytes as hex.
  const SECRET = '9f'.repeat(32);
  const OTHER = 'a1'.repeat(32);

  it('issues a token that approves the argv it was made for', () => {
    const argv = ['delete', 'ns', 'prod'];
    expect(checkApproval(argv, approvalToken(argv, SECRET), SECRET)).toBe(true);
  });

  it('a token for one argv does not approve a different argv', () => {
    const token = approvalToken(['delete', 'pod', 'web-1'], SECRET);
    expect(checkApproval(['delete', 'ns', 'prod'], token, SECRET)).toBe(false);
    expect(checkApproval(['delete', 'pod', 'web-1', '--force'], token, SECRET)).toBe(false);
    expect(checkApproval(['delete', 'pod'], token, SECRET)).toBe(false);
  });

  it('does not approve across a relaunch, because the secret changed', () => {
    const argv = ['delete', 'ns', 'prod'];
    expect(checkApproval(argv, approvalToken(argv, SECRET), OTHER)).toBe(false);
  });

  it('binds the word boundaries, not the joined string', () => {
    // ['a','b'], ['ab'] and ['a b'] must never share a token.
    const tokens = [['a', 'b'], ['ab'], ['a b'], ['a', '', 'b']].map((a) => approvalToken(a, SECRET));
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(checkApproval(['a b'], approvalToken(['a', 'b'], SECRET), SECRET)).toBe(false);
  });

  it('refuses a token that is empty, truncated or not a token at all', () => {
    const argv = ['delete', 'ns', 'prod'];
    const token = approvalToken(argv, SECRET);
    expect(checkApproval(argv, '', SECRET)).toBe(false);
    expect(checkApproval(argv, token.slice(0, -1), SECRET)).toBe(false);
    expect(checkApproval(argv, `${token}0`, SECRET)).toBe(false);
    expect(checkApproval(argv, 'not-a-token', SECRET)).toBe(false);
  });

  it('refuses to issue or check an approval without a real launch secret', () => {
    // An empty key would make every approval verify, and silently.
    for (const bad of ['', 'short', 'f'.repeat(15)]) {
      expect(() => approvalToken(['get', 'pods'], bad)).toThrow(TypeError);
      expect(() => checkApproval(['get', 'pods'], 'f'.repeat(64), bad)).toThrow(TypeError);
    }
    expect(() => approvalToken(['get', 'pods'], undefined as unknown as string)).toThrow(TypeError);
  });

  it('returns false, not a throw, for a token that is not a string', () => {
    // The token arrives from a request body, so failing closed cannot depend on a caller's try.
    for (const bad of [undefined, null, 42, {}, [], true]) {
      expect(checkApproval(['get', 'pods'], bad as unknown as string, SECRET)).toBe(false);
    }
  });

  it('is a hex HMAC-SHA256, and does not expose the secret', () => {
    const token = approvalToken(['get', 'pods'], SECRET);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).not.toContain(SECRET);
  });
});

describe('touchesSecrets', () => {
  const touches = (argv: string[], grants = NO_GRANTS) => classify(argv, grants).touchesSecrets;

  it('is no for cp, which prints what tar says and never the file', () => {
    expect(touches(['cp', 'web:/var/run/secrets/token', LOCAL])).toEqual({ stdout: false, stderr: false });
  });
  const stdout = (argv: string[]) => touches(argv).stdout;
  const stderr = (argv: string[]) => touches(argv).stderr;

  /**
   * Every command in `kubectl --help` (v1.36.1) and whether its OWN output can carry Secret
   * material with nothing in the argv saying so, as [stdout, stderr]. Pinned against
   * KUBECTL_VERBS below, so a verb added to the command model has to state its answer rather
   * than inherit one.
   */
  const VERB_EXPOSURE: Record<string, [boolean, boolean]> = {
    'alpha': [true, true],
    'annotate': [false, false], 'api-resources': [false, false], 'api-versions': [false, false],
    'apply': [false, false], 'attach': [true, true], 'auth': [false, false],
    'autoscale': [false, false], 'certificate': [false, false], 'cluster-info': [false, false],
    'completion': [false, false], 'config': [true, true], 'cordon': [false, false],
    'cp': [false, false], 'create': [false, false], 'debug': [true, true],
    'delete': [false, false], 'describe': [false, false], 'diff': [false, false],
    'drain': [false, false], 'edit': [true, true], 'events': [false, false],
    'exec': [true, true], 'explain': [false, false], 'expose': [false, false],
    'get': [false, false], 'help': [false, false], 'options': [false, false],
    'kubectl': [true, true], 'kuberc': [true, true],
    'kustomize': [true, false], 'label': [false, false], 'logs': [false, false],
    'patch': [false, false], 'plugin': [true, true], 'port-forward': [true, true],
    'proxy': [true, true], 'replace': [false, false], 'rollout': [false, false],
    'run': [false, false], 'scale': [false, false], 'set': [false, false],
    'taint': [false, false], 'top': [false, false], 'uncordon': [false, false],
    'version': [false, false], 'wait': [false, false],
  };

  it('states an answer for every kubectl verb, with no default to forget', () => {
    expect(Object.keys(VERB_EXPOSURE).sort()).toEqual([...KUBECTL_VERBS].sort());
    for (const [verb, expected] of Object.entries(VERB_EXPOSURE)) {
      const t = touches([verb]);
      expect([verb, t.stdout, t.stderr]).toEqual([verb, expected[0], expected[1]]);
    }
  });

  /** GKE adds what looks like a token to who you are. The redactor finds it in the table, but not in JSON. */
  it('marks auth whoami once it prints the object', () => {
    expect(stdout(['auth', 'whoami'])).toBe(false);
    for (const how of [['-o', 'json'], ['-oyaml'], ['--output=jsonpath={.status}'], ['--template={{.}}']]) {
      expect([how, stdout(['auth', 'whoami', ...how])]).toEqual([how, true]);
    }
  });

  it('marks a verb it refuses outright, so un-refusing it later cannot start retaining output', () => {
    // The densest credential command there is, named rather than left to a catch-all.
    expect(decisionOf(['config', 'view'])).toBe('reject');
    expect(touches(['config', 'view'])).toEqual({ stdout: true, stderr: true });
    expect(touches(['config', 'view', '--raw'])).toEqual({ stdout: true, stderr: true });
  });

  it('marks a plugin, whose binary could be kubectl-view-secret', () => {
    expect(touches(['view-secret', 'db'])).toEqual({ stdout: true, stderr: true });
    // Even one the user granted: a grant is about running it, not about storing its output.
    expect(touches(['view-secret', 'db'], { plugins: ['view-secret'] })).toEqual({ stdout: true, stderr: true });
  });

  it('leaves an ordinary read retained on both streams', () => {
    expect(touches(['get', 'pods'])).toEqual({ stdout: false, stderr: false });
    expect(touches(['get', 'pods', '-o', 'yaml'])).toEqual({ stdout: false, stderr: false });
    expect(touches(['get', 'pods', '-o', 'json', '-n', 'prod'])).toEqual({ stdout: false, stderr: false });
    expect(touches(['logs', 'web-1'])).toEqual({ stdout: false, stderr: false });
    expect(touches(['describe', 'pod', 'web-1'])).toEqual({ stdout: false, stderr: false });
  });

  it('marks a Secret resource argument, for any verb and in any spelling', () => {
    for (const argv of [
      ['get', 'secret'], ['get', 'secrets'], ['get', 'secret/db'], ['describe', 'secrets', 'db'],
      ['get', 'pods,secrets'], ['get', 'secrets.v1.'], ['delete', 'secret', 'db'],
      ['create', 'secret', 'generic', 'db', '--from-literal=p=x'],
      ['patch', 'secret', 'db', '-p', '{}'], ['get', '-o', 'yaml', 'secret', 'db'],
    ]) expect([argv.join(' '), stdout(argv)]).toEqual([argv.join(' '), true]);
  });

  it('marks output that is bare values, because there is no structure to recognise', () => {
    for (const argv of [
      ['get', 'pods', '-o', "jsonpath={.items[0].metadata.name}"],
      ['get', 'pods', '-o=jsonpath={.x}'], ['get', 'pods', '-ojsonpath={.x}'],
      ['get', 'pods', '-o', 'go-template={{.x}}'], ['get', 'pods', '--template={{.x}}'],
      ['get', 'pods', '-o', 'custom-columns=NAME:.metadata.name'],
      ['get', 'pods', '-o', 'jsonpath-file=/tmp/t'], ['get', 'pods', '-o', 'go-template-file=/tmp/t'],
      ['get', 'pods', '-A', '-o', 'jsonpath={.x}'],
      ['get', 'pods', '-o', 'a-format-nobody-has-met'],
    ]) expect([argv.join(' '), touches(argv)]).toEqual([argv.join(' '), { stdout: true, stderr: false, bare: true }]);
    // With another reason to hide it, that is the one to give: `-o json` would not help.
    for (const argv of [['get', 'secret', 'db', '-o', 'jsonpath={.data}'], ['get', '-f', '/work/x.yaml', '-o', 'jsonpath={.x}'], ['create', 'token', 'web', '-o', 'jsonpath={.status}']]) {
      expect([argv.join(' '), touches(argv)]).toEqual([argv.join(' '), { stdout: true, stderr: false }]);
    }
    // The formats the redactor can reduce stay retained, glued spellings included: `-ojson`
    // holds a second `o`, and reading the format from the last one made it `n`.
    for (const argv of [
      ['get', 'pods', '-o', 'json'], ['get', 'pods', '-ojson'], ['get', 'pods', '-o=json'],
      ['get', 'pods', '-oyaml'], ['get', 'pods', '-Aojson'], ['get', 'pods', '--output=json'],
      ['get', 'pods', '-o', 'JSON'], ['get', 'pods', '-o', 'wide'], ['get', 'pods', '-o', 'name'],
    ]) expect([argv.join(' '), stdout(argv)]).toEqual([argv.join(' '), false]);
  });

  it('marks a resource that comes from a file or kustomization nobody read', () => {
    expect(stdout(['get', '-f', '/work/secret.yaml', '-o', 'yaml'])).toBe(true);
    expect(stdout(['get', '--filename=/work/secret.yaml'])).toBe(true);
    // `apply -f /work/secret.yaml -o yaml` really does echo the Secret's data, and -f is the only signal.
    // Without an output format these say `secret/db configured` and nothing else.
    for (const verb of ['apply', 'create', 'replace', 'delete']) {
      expect([verb, stdout([verb, '-f', '/work/secret.yaml'])]).toEqual([verb, false]);
      for (const more of [['-o', 'yaml'], ['-oyaml'], ['--output=json'], ['--template={{.data}}']]) {
        expect([verb, more, stdout([verb, '-f', '/work/secret.yaml', ...more])]).toEqual([verb, more, true]);
      }
    }
    expect(stdout(['apply', 'view-last-applied', '-f', '/work/secret.yaml'])).toBe(true);
    expect(stdout(['replace', '--raw', '/api/v1/namespaces/a/secrets/db', '-f', '/work/secret.yaml'])).toBe(true);
    expect(stdout(['apply', '-k', '/work/overlay', '-o', 'yaml'])).toBe(true);
    expect(stdout(['describe', '-k', '/work/overlay'])).toBe(true);
  });

  it('does not read `logs -f` as a file: on logs, -f is --follow', () => {
    // The same mistake as the diff one, one verb over: `-f` is `--filename` on 18 verbs and
    // `--follow` on logs (v1.36.1 `--help`), so the file rule withheld the single most common
    // invocation this app will ever run, in every spelling of it.
    for (const argv of [
      ['logs', '-f', 'web-1'],
      ['logs', 'web-1', '-f'],
      ['logs', '--follow', 'web-1'],
      ['logs', '-f', 'web-1', '-c', 'app'],
      ['logs', '-p', 'web-1'],
      ['logs', '--previous', 'web-1'],
    ]) expect([argv.join(' '), touches(argv)]).toEqual([argv.join(' '), { stdout: false, stderr: false }]);

    // The verb's own words are still read as words: a Secret argument and a verbose level still
    // mark, and `logs` is not exempt from anything but the misreading of its own flags.
    expect(stdout(['logs', '-f', 'secret/db'])).toBe(true);
    expect(stderr(['logs', '-f', 'web-1', '--v=8'])).toBe(true);
    // The glued spelling of follow-plus-previous was the one that stayed withheld, because the
    // cluster was read as one opaque word. The generated per-command table makes it readable:
    // both letters are booleans on `logs`, so `web-1` is the pod and the output is retained.
    expect(touches(['logs', '-fp', 'web-1'])).toEqual({ stdout: false, stderr: false });
    expect(stdout(['logs', '-fp', 'secret/db'])).toBe(true);
  });

  it('exempts diff, and only diff, from the file rule: redactDiff owns that hazard', () => {
    // -f/-k is the ONLY way to invoke diff, so this rule withheld 100% of diff output and left
    // redactDiff — which withholds a Secret section by its header and content — unreachable.
    expect(touches(['diff', '-f', '/work/secret.yaml'])).toEqual({ stdout: false, stderr: false });
    expect(touches(['diff', '-k', '/work/overlay'])).toEqual({ stdout: false, stderr: false });
    // Every other rule still applies to diff.
    expect(stdout(['diff', '-f', '/work/x.yaml', '-o', 'jsonpath={.data}'])).toBe(true);
    expect(stdout(['diff', '-f', '/work/x.yaml', '--template={{.x}}'])).toBe(true);
    expect(stdout(['diff', 'secret', '-f', '/work/x.yaml'])).toBe(true);
    expect(stderr(['diff', '-f', '/work/x.yaml', '--v=8'])).toBe(true);
  });

  it('marks `create token`, which writes a raw service-account JWT to stdout', () => {
    expect(stdout(['create', 'token', 'builder'])).toBe(true);
    expect(stdout(['create', 'token', 'builder', '--duration=1h'])).toBe(true);
    expect(stdout(['create', '-n', 'prod', 'token', 'builder'])).toBe(true);
    // A subcommand a flag of unknown arity hides cannot be shown not to be that one.
    expect(stdout(['create', '--unknown-flag', 'token', 'builder'])).toBe(true);
    // The other create subcommands print "x created".
    expect(touches(['create', 'deployment', 'web', '--image=nginx'])).toEqual({ stdout: false, stderr: false });
    expect(touches(['create', 'namespace', 'prod'])).toEqual({ stdout: false, stderr: false });
  });

  it('marks `run -i`, whose output is the container’s', () => {
    for (const argv of [
      ['run', 'tmp', '--image=busybox', '-i'], ['run', '-i', 'tmp', '--image=busybox'],
      ['run', 'tmp', '--image=busybox', '--stdin'], ['run', 'tmp', '--image=busybox', '-it'],
      ['run', 'tmp', '--image=busybox', '--attach'], ['run', 'tmp', '--image=busybox', '--attach=false'],
    ]) expect([argv.join(' '), touches(argv)]).toEqual([argv.join(' '), { stdout: true, stderr: true }]);
    // A plain run prints "pod/tmp created".
    expect(touches(['run', 'tmp', '--image=busybox'])).toEqual({ stdout: false, stderr: false });
    // After `--` the words belong to the container's program, where `-i` is its own flag.
    expect(touches(['run', 'tmp', '--image=busybox', '--', 'sh', '-i'])).toEqual({ stdout: false, stderr: false });
  });

  it('marks a --raw path that is not one of the endpoints known to carry no object data', () => {
    expect(stdout(['get', '--raw=/api/v1/namespaces/kube-system/secrets'])).toBe(true);
    expect(stdout(['get', '--raw', '/api/v1/namespaces/default/pods'])).toBe(true);
    expect(stdout(['get', '--raw'])).toBe(true);
    expect(stdout(['get', '--raw=/version', '--raw=/api/v1/namespaces/x/secrets'])).toBe(true);
    expect(stdout(['get', '--raw=/version'])).toBe(false);
    expect(stdout(['get', '--raw=/openapi/v3/api/v1'])).toBe(false);
  });

  it('answers the same for both spellings of --raw, so a schema read is not withheld by accident', () => {
    // `--raw` was in no arity table, so the SPACE form read as a flag of unknown arity hiding a
    // resource kind: `get --raw /openapi/v3/...` allowed and then withheld its own output, while
    // `--raw=` retained it. The engine reads schemas through this path, so the two spellings
    // disagreeing meant the app withheld its own discovery output depending on how it was written.
    for (const path of ['/openapi/v3/apis/apps/v1', '/version', '/api', '/openapi/v3']) {
      expect([path, touches(['get', '--raw', path])]).toEqual([path, { stdout: false, stderr: false }]);
      expect([path, touches(['get', `--raw=${path}`])]).toEqual([path, { stdout: false, stderr: false }]);
    }
    // ...and the hazardous paths stay marked in BOTH spellings too.
    for (const path of ['/api/v1/namespaces/prod/secrets', '/api/v1/namespaces/prod/pods']) {
      expect([path, stdout(['get', '--raw', path])]).toEqual([path, true]);
      expect([path, stdout(['get', `--raw=${path}`])]).toEqual([path, true]);
    }
  });

  it('does not read an EMPTY word as the resource kind', () => {
    // `get '' secrets -o yaml` allowed with its output RETAINED, because `''` was read as the kind
    // and names no Secret. Nothing leaked, because kubectl errors on an empty resource type before
    // issuing a request — but that is the external binary's error text standing in for the gate's
    // own rule, which is not a place the gate's safety may rest.
    expect(stdout(['get', '', 'secrets', '-o', 'yaml'])).toBe(true);
    expect(decisionOf(['get', '', 'secrets', '-o', 'yaml'])).toBe('confirm');
    expect(stdout(['describe', '', 'secrets'])).toBe(true);
    expect(stdout(['get', '', 'pods'])).toBe(true);
    // A kind really is read when there is one, so this does not become a blanket refusal.
    expect(stdout(['get', 'pods'])).toBe(false);
  });

  it('marks an argv the gate cannot read, on both streams', () => {
    expect(touches([])).toEqual({ stdout: true, stderr: true });
    expect(touches(['--show-labels'])).toEqual({ stdout: true, stderr: true });
    expect(touches(['/etc/passwd'])).toEqual({ stdout: true, stderr: true });
    // A word kubectl hands to the verb as a resource argument hides what is being read.
    expect(stdout(['-A', 'secrets', 'get', '-o', 'yaml'])).toBe(true);
    // A flag of unknown arity hides the kind.
    expect(stdout(['get', '--unknown-flag', 'secrets'])).toBe(true);
  });

  it('marks cluster-info dump, which writes every namespace’s state', () => {
    expect(stdout(['cluster-info'])).toBe(false);
    expect(stdout(['cluster-info', 'dump'])).toBe(true);
  });

  it('keeps explain retained: its argument is a type, not an object', () => {
    expect(touches(['explain', 'secret'])).toEqual({ stdout: false, stderr: false });
    expect(touches(['explain', 'secret', '--recursive'])).toEqual({ stdout: false, stderr: false });
    expect(touches(['explain', 'secret', '-o', 'plaintext'])).toEqual({ stdout: false, stderr: false });
  });

  /**
   * The documentation exemption is the one path in the redaction layer that returns INPUT rather
   * than a marker (`redactText`'s `documentation` option skips every document reducer), and five
   * separate leaks in this project came from exactly that shape. It was airtight on v1.36.1 only
   * because kubectl's own flag validation held it shut: the gate reached `allow` with
   * `touchesSecrets.stdout === false` for `explain -f ./secret.yaml`, `explain --raw=/api` and
   * `explain pods -o go-template=…` alike, and the only thing between that and a verbatim stream
   * was `unknown flag: --raw`.
   *
   * `kindAfterVerb` was changed for this reason and says so: the gate does not get to rest its
   * answer on another program's error text. So the premise is now CHECKED from the argv — an
   * explain this file cannot account for is withheld, not exempted.
   */
  it('withholds an explain stream the documentation premise does not cover', () => {
    for (const argv of [
      ['explain', '-f', './secret.yaml'],
      ['explain', '-f', '/abs/secret.yaml'],
      ['explain', '--filename=/abs/secret.yaml'],
      ['explain', '-k', '/abs/overlay'],
      ['explain', '--raw', '/api'],
      ['explain', '--raw=/api'],
      ['explain', '--raw=/api/v1/namespaces/kube-system/secrets'],
      ['explain', 'pods', '-o', 'go-template={{.metadata.name}}'],
      ['explain', 'pods', '--template={{.metadata.name}}'],
      ['explain', 'pods', '-o', 'json'],
      ['explain', 'pods', '-o', 'jsonpath={.data.password}'],
      ['explain', 'pods', '--output'],            // a format flag with no value at all
      ['explain', 'secret', '--', 'anything'],    // nothing past the separator is explain's
    ]) expect([argv.join(' '), stdout(argv)]).toEqual([argv.join(' '), true]);
  });

  it('still exempts every spelling whose output really is schema text', () => {
    for (const argv of [
      ['explain', 'secret'],
      ['explain', 'pods.spec.containers'],
      ['explain', 'secret', '--recursive'],
      ['explain', 'secret', '-R'],
      ['explain', '--api-version=v1', 'secret'],
      ['explain', 'secret', '--api-version', 'v1'],
      ['explain', 'secret', '-o', 'plaintext'],
      ['explain', 'secret', '-o=plaintext-openapiv2'],
      ['explain', 'secret', '-oplaintext'],
      ['explain', 'secret', '-Ro', 'plaintext'],
      ['explain', 'secret', '-n', 'prod'],
      ['explain', 'secret', '--help'],
    ]) expect([argv.join(' '), stdout(argv)]).toEqual([argv.join(' '), false]);
    // klog still reaches stderr, and only stderr, exactly as it does for every other verb.
    expect(touches(['explain', 'secret', '--v=9'])).toEqual({ stdout: false, stderr: true });
  });

  it('marks stderr, and only stderr, when klog verbosity puts wire data on it', () => {
    for (const argv of [
      ['get', 'pods', '--v=6'], ['get', 'pods', '--v', '8'], ['get', 'pods', '-v=9'],
      ['get', 'pods', '-v8'], ['get', 'pods', '-v', '9'], ['get', 'pods', '-Av9'],
      ['get', 'pods', '--vmodule=request=8'], ['get', 'pods', '--v=lots'],
    ]) expect([argv.join(' '), touches(argv)]).toEqual([argv.join(' '), { stdout: false, stderr: true }]);
    for (const argv of [['get', 'pods', '--v=5'], ['get', 'pods', '-v', '0'], ['get', 'pods', '-nv5']]) {
      expect([argv.join(' '), touches(argv)]).toEqual([argv.join(' '), { stdout: false, stderr: false }]);
    }
  });

  it('keeps the two streams independent, so --v=8 does not withhold a benign stdout', () => {
    expect(touches(['get', 'pods', '--v=8'])).toEqual({ stdout: false, stderr: true });
    expect(touches(['get', 'secrets'])).toEqual({ stdout: true, stderr: false });
    expect(touches(['get', 'secrets', '--v=8'])).toEqual({ stdout: true, stderr: true });
  });

  it('is frozen with the decision it came with', () => {
    const c = classify(['get', 'pods'], NO_GRANTS);
    expect(Object.isFrozen(c.touchesSecrets)).toBe(true);
    expect(() => {
      (c.touchesSecrets as { stdout: boolean }).stdout = true;
    }).toThrow(TypeError);
  });
});

/**
 * The premise tied to the table it is a claim about. All four assertions are needed: the first
 * says kubectl v1.36.1's `explain` really does define none of the flags that would turn its output
 * into object data, the second says the gate refuses the exemption for those flags even if a later
 * kubectl grows one, and the third goes red when the table is regenerated with ANY new explain
 * flag — so the exemption cannot widen by someone quietly adding a flag to the allowlist to make
 * the suite green again.
 */
describe('the documentation premise, pinned to the generated flag table', () => {
  const explain = KUBECTL_FLAG_TABLE.commands['explain']!;
  const defined = [...explain.value, ...explain.bool];
  /** The flags that would make explain print something other than a schema. */
  const CHANGES_THE_OUTPUT = ['-f', '--filename', '-k', '--kustomize', '--raw', '--template'];

  it('records that explain defines none of the flags the premise rules out', () => {
    for (const flag of CHANGES_THE_OUTPUT) {
      expect([flag, defined]).toEqual([flag, expect.not.arrayContaining([flag])]);
    }
    // And the flags it does define, with their arity, which is what the checks below read.
    expect(explain.value).toEqual(['--api-version', '--max-depth', '--output', '-o']);
    expect(explain.bool).toEqual(['--recursive', '-R']);
  });

  it('refuses the exemption for one of those flags rather than for kubectl rejecting it', () => {
    for (const flag of CHANGES_THE_OUTPUT) {
      for (const argv of [
        ['explain', 'secret', `${flag}=x`],
        ['explain', 'secret', flag, 'x'],
        ['explain', flag, 'x', 'secret'],
      ]) expect([argv.join(' '), documentationOutput(argv)]).toEqual([argv.join(' '), false]);
    }
  });

  it('accounts for every flag the table says explain defines', () => {
    for (const flag of explain.bool) {
      expect([flag, documentationOutput(['explain', 'secret', flag])]).toEqual([flag, true]);
    }
    for (const flag of explain.value) {
      // `--output` is the one flag whose VALUE decides, because the table carries names and
      // arity and cannot say that explain's `-o` takes only `plaintext`. Verified against the
      // binary: `-o json` is "unrecognized format: json", `-o plaintext` exits 0.
      const value = flag === '--output' || flag === '-o' ? 'plaintext' : 'v1';
      expect([flag, documentationOutput(['explain', 'secret', `${flag}=${value}`])])
        .toEqual([flag, true]);
    }
    expect(documentationOutput(['explain', 'secret', '-o', 'json'])).toBe(false);
  });

  it('is false for every verb that is not a documentation verb', () => {
    for (const argv of [['get', 'secret'], ['describe', 'secret'], ['diff', '-f', '/x.yaml'], []]) {
      expect([argv.join(' '), documentationOutput(argv)]).toEqual([argv.join(' '), false]);
    }
  });
});

describe('a read that can do more than read', () => {
  it.each([
    [['kustomize', abs('/w'), '--enable-helm', '--helm-command', abs('/w/x')], '--enable-helm'],
    [['kustomize', '--helm-command=/w/x', abs('/w')], '--helm-command'],
    [['kustomize', abs('/w'), '--enable-alpha-plugins'], '--enable-alpha-plugins'],
    [['kustomize', abs('/w'), '-o', abs('/w/out.yaml')], '-o'],
    [['kustomize', abs('/w'), `--output=${abs('/w/out.yaml')}`], '--output'],
    [['kustomize', abs('/w'), '--load-restrictor=LoadRestrictionsNone'], '--load-restrictor'],
  ])('asks about %j, and names the flag', (argv, flag) => {
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toContain(`${flag} `);
  });

  it.each([
    [['kustomize', 'https://example.test/x']], [['kustomize', 'github.com/org/repo']],
    [['diff', '-f', 'https://example.test/x?said=something']], [['diff', '--filename=HTTP://example.test/x']],
    [['diff', '-f', abs('/w/a.yaml'), '-f', 'https://example.test/x']], [['diff', '-k', 'https://example.test/x']],
    [['wait', '-f', 'https://example.test/x', '--for=delete']],
  ])('asks before it fetches something from elsewhere: %j', (argv) => {
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toMatch(/fetches/);
  });

  it.each(['--cache-dir', '--log-file', '--log-dir'])('refuses %s, which writes files wherever it says', (flag) => {
    expect(decisionOf(['get', 'pods', `${flag}=${abs('/w')}`])).toBe('reject');
    expect(decisionOf([flag, abs('/w'), 'get', 'pods'])).toBe('reject');
  });

  // kubectl reads `--as_group` as `--as-group`.
  it.each([
    '--insecure_skip_tls_verify', '--client_certificate=/x', '--certificate_authority=/x', '--tls_server_name=x', '--as_group=x', '--as_user_extra=x',
    '--request_timeout=0', '--cache_dir=/x', '--insecure-skip_tls-verify',
  ])('refuses %s as it does the one with dashes', (flag) => {
    expect(decisionOf(['get', 'pods', flag])).toBe('reject');
    expect(decisionOf([flag, 'get', 'pods'])).toBe('reject');
  });

  it('refuses any other flag with an underscore, and says how to write it', () => {
    expect(decisionOf(['get', 'pods', '--field_selector=x=y'])).toBe('reject');
    expect(reasonOf(['get', 'pods', '--field_selector=x=y'])).toContain('--field-selector');
    // The words of another program, and of a plugin, are theirs. So is a value.
    expect(decisionOf(['exec', 'web', '--', 'app', '--my_flag'])).toBe('confirm');
    expect(decisionOf(['myplugin', '--my_flag'])).toBe('confirm');
    expect(decisionOf(['get', 'pods', '--selector=my_label=x'])).toBe('allow');
  });
});

describe('a Secret that is not the first thing named', () => {
  it.each([
    [['get', 'cm/app', 'secret/db']], [['get', 'cm/app', 'secrets/db', '-o', 'yaml']], [['get', '-o', 'json', 'cm/app', '-n', 'x', 'Secret/db']],
    [['get', 'cm/app', 'secrets.v1./db']], [['describe', 'pod/web', 'secret/db']], [['get', 'pod/a', 'pod/b', 'pod/c', 'secret/db']],
    [['get', 'cm/app', '--', 'secret/db']], [['get', 'cm/app', '--flag-from-the-future', 'secret/db']],
  ])('asks as if it were: %j', (argv) => {
    expect(decisionOf(argv)).toBe('confirm');
    expect(reasonOf(argv)).toMatch(/on Secrets returns credentials$/);
    expect(classify(argv, NO_GRANTS).touchesSecrets.stdout).toBe(true);
  });

  it('is not one that only has the word in it', () => {
    for (const argv of [['get', 'pod', 'web', 'secret'], ['get', 'cm/secret', 'cm/x'], ['get', 'pods', '-n', 'secret/x'], ['get', 'externalsecret/a', 'sealedsecrets/b']]) {
      expect(decisionOf(argv)).toBe('allow');
    }
  });

  it('asks before waiting for a value in one, which tells whether a guess was right', () => {
    expect(decisionOf(['wait', '--for=jsonpath={.data.x}=eA', 'secret/db'])).toBe('confirm');
    expect(decisionOf(['wait', 'cm/app', 'secret/db', '--for', 'jsonpath={.data.x}=eA'])).toBe('confirm');
    expect(decisionOf(['wait', '--for=delete', 'secret/db'])).toBe('allow');
    expect(decisionOf(['wait', '--for=jsonpath={.status.phase}=Running', 'pod/web'])).toBe('allow');
  });
});

describe('what an assistant is asked about on top', () => {
  const forAssistant = (argv: string[]) => classifyForAssistant(argv, NO_GRANTS);

  it('asks before it says who the user is', () => {
    expect(forAssistant(['auth', 'whoami'])).toMatchObject({ decision: 'confirm', reason: expect.stringMatching(/who you are/) });
    expect(forAssistant(['auth', 'can-i', 'get', 'pods']).decision).toBe('allow');
  });

  it.each([
    [['diff', '-f', abs('/w/key.json')]], [['diff', '-k', abs('/w')]], [['wait', '-f', abs('/w/x.yaml'), '--for=delete']], [['kustomize', abs('/w')]],
    [['get', 'ns', '-o', `jsonpath-file=${abs('/w/x')}`]], [['get', 'ns', `--output=go-template-file=${abs('/w/x')}`]], [['get', 'ns', `-ocustom-columns-file=${abs('/w/x')}`]],
    [['get', 'ns', '-o', 'go-template-file', `--template=${abs('/w/x')}`]], [['get', 'ns', '-o', 'templatefile', `--template=${abs('/w/x')}`]],
  ])('a file on this computer: %j', (argv) => {
    expect(decisionOf(argv)).toBe('allow');
    const c = forAssistant(argv);
    expect(c.decision).toBe('confirm');
    expect(c.decision === 'confirm' && c.reason).toMatch(/file/);
  });

  it('and is otherwise the same', () => {
    for (const argv of [['get', 'pods'], ['get', 'pods', '-o', 'jsonpath={.items}'], ['get', 'secret', 'x'], ['delete', 'pod', 'x'], ['get', 'pods', '--token=x'], ['logs', '-f', 'web']]) {
      expect(forAssistant(argv)).toEqual(classify(argv, NO_GRANTS));
    }
  });
});
