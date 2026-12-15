# kubectlman Milestone 1: service, transport, receipt — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local service that resolves targets from kubeconfig, manages verified kubectl binaries, runs a command through a capturing proxy, and returns a receipt showing the resolved command, the resolved environment, and the HTTP calls it actually produced — driven by a CLI.

**Architecture:** One long-lived local HTTP service is the only writer and the only thing that touches credentials. Commands run as frozen argv arrays through `execFile`, never a shell. A two-layer proxy chain gives the receipt its wire data: `kubectl proxy` per target authenticates to the cluster and serves unauthenticated loopback; a capturing proxy fronts it, records request/response pairs with real correlation, and the user's kubectl is handed a credential-free kubeconfig pointing at that capturing proxy.

**Tech Stack:** TypeScript 5.9, Node 22 LTS, npm workspaces, Fastify 5, Vitest 3, `yaml` 2.x, `sigstore` for signature verification. No Kubernetes client library.

**Spec:** [docs/superpowers/specs/2026-12-15-kubectlman-design.md](../specs/2026-12-15-kubectlman-design.md)

## Global Constraints

- Node 22 LTS; TypeScript; Apache-2.0; macOS, Linux and Windows tested natively and reported separately, never inferred from one another.
- **No Kubernetes client library.** kubectl is the only interface to a cluster.
- Credentials are never stored by the app and never leave the service process. The `users` block of a kubeconfig is never materialised outside the service.
- **Always `execFile` with an argv array and an absolute binary path. Never `shell: true`, anywhere.**
- Every kubectl invocation carries an explicit `--request-timeout`; the kubectl default is `0`, meaning no timeout.
- Every kubectl invocation carries an app-managed `--kuberc` and a minimal explicit child environment. Never inherit `KUBECONFIG`, `KUBERC`, `KUBECTL_*`, proxy or TLS variables.
- These flags are rejected for every caller: `--server`, `--kubeconfig`, `--token`, `--insecure-skip-tls-verify`, `--username`, `--password`, `--client-certificate`, `--client-key`, `--as`, `--as-group`, `--as-uid`, `--as-user-extra`, `--tls-server-name`, `--profile`, `--profile-output`.
- Traces and run history live outside the collection directory and are gitignored by default.
- The service binds `127.0.0.1` only, never `0.0.0.0`.

## Review Focus

Five conditions the spec implies that no task's happy path exercises. Each has its test added to the task that owns the code.

1. **A Dock or desktop launch with no login-shell PATH** — the most likely first-run failure on every platform. `gke-gcloud-auth-plugin` and friends are absent from launchd's PATH; the service must resolve them and show what it resolved rather than failing opaquely. *(Task 3)*
2. **A kubeconfig whose exec `command` is a relative path** — a cloned repo containing a kubeconfig and a helper is a self-contained payload. Must be refused, not run. *(Task 2)*
3. **An unreachable API server** — kubectl's `--request-timeout` default of `0` means no timeout, and a blackholed address blocks indefinitely. Every invocation must bound and the child must die. *(Task 8)*
4. **A Secret in a response body** — redaction happens at capture, before anything is persisted, or secrets reach a git-adjacent store. *(Task 7)*
5. **`{{var}}` resolving to a verb or a flag name** — a variable from a shared collection becomes `delete ns prod --force` unless interpolation is forbidden in those positions and classification happens after interpolation. *(Tasks 5 and 8)*

---

## File Structure

**`packages/engine`** — the service. Owns all credential contact.

| File | Responsibility |
|---|---|
| `src/service.ts` | Fastify app, route registration |
| `src/auth.ts` | Per-launch token, `Host` and `Origin` validation |
| `src/kubeconfig.ts` | Read kubeconfig, derive targets through a field allowlist |
| `src/binaries.ts` | Resolve kubectl on PATH and in the managed cache; version detection |
| `src/download.ts` | Fetch, verify and atomically install a kubectl release |
| `src/verify.ts` | `Verifier` interface; SHA-256 and Sigstore implementations |
| `src/childenv.ts` | PATH resolution, minimal child environment, managed kuberc |
| `src/command.ts` | Command model: parse, compose, interpolate, freeze |
| `src/gate.ts` | Classify a frozen command; approval tokens; plugin grants |
| `src/proxy.ts` | `kubectl proxy` supervision and the capturing proxy |
| `src/trace.ts` | Trace model and capture-time redaction |
| `src/run.ts` | Execute a frozen argv; assemble a receipt |
| `src/store.ts` | Run history, outside the collection directory |

**`packages/cli`** — `src/index.ts`, a thin client of the service.

---

## Task 1: Workspace and an authenticated loopback service

**Files:**
- Create: `package.json`, `tsconfig.base.json`, `.gitignore`, `vitest.config.ts`
- Create: `packages/engine/package.json`, `packages/engine/tsconfig.json`
- Create: `packages/engine/src/auth.ts`, `packages/engine/src/service.ts`
- Test: `packages/engine/test/auth.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `createService(opts: ServiceOptions): FastifyInstance`, `ServiceOptions { tokenPath: string; bindHost: '127.0.0.1' }`; `issueToken(tokenPath: string): Promise<string>` writing mode `0600`; `isAllowedHost(host: string | undefined, port: number): boolean`.

- [ ] **Step 1: Write the failing tests**

```ts
describe('issueToken', () => {
  it('writes a 64-char hex token with mode 0600', async () => {
    const token = await issueToken(path.join(tmp, 'token'));
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect((await fs.stat(path.join(tmp, 'token'))).mode & 0o777).toBe(0o600);
  });
});

describe('isAllowedHost', () => {
  it.each([['127.0.0.1:7777', true], ['localhost:7777', false],
          ['evil.example', false], ['127.0.0.1:9999', false], [undefined, false]])
    ('%s -> %s', (host, ok) => expect(isAllowedHost(host as string, 7777)).toBe(ok));
});

describe('service auth', () => {
  it('rejects a request with no bearer token with 401', ...);
  it('rejects a correct token with a foreign Host header with 403', ...);
  it('rejects a request whose Origin is a web page with 403', ...);
  it('accepts a correct token with the bound Host and no Origin on GET /healthz', ...);
});
```

`localhost` is `false` deliberately: only the literal bound address is accepted, because after DNS rebinding a browser presents the attacker's name while reaching loopback.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @kubectlman/engine`
Expected: FAIL, `issueToken` is not defined.

- [ ] **Step 3: Set up the workspace**

Root `package.json` with `workspaces: ["packages/*"]`, `"type": "module"`, Vitest 3, TypeScript 5.9 targeting ES2023 with `"module": "node22"`. `.gitignore` includes `node_modules/`, `dist/`, `.superpowers/`, and the run-history directory from Task 9.

- [ ] **Step 4: Implement `auth.ts` and `service.ts`**

`issueToken` uses `crypto.randomBytes(32)` and writes with `{ mode: 0o600, flag: 'wx' }`. The Fastify `onRequest` hook checks, in order: bearer equality with `crypto.timingSafeEqual`, `isAllowedHost`, then `Origin` absent or `null`. `GET /healthz` returns `{ ok: true }`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test -w @kubectlman/engine` — Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add package.json tsconfig.base.json vitest.config.ts .gitignore packages/engine
git commit -m "feat(engine): authenticated loopback service skeleton"
```

---

## Task 2: Targets from kubeconfig

**Files:**
- Create: `packages/engine/src/kubeconfig.ts`
- Test: `packages/engine/test/kubeconfig.test.ts`, `packages/engine/test/fixtures/*.yaml`

**Interfaces:**
- Consumes: nothing.
- Produces:
```ts
type Target = { id: string; context: string; namespace: string; server: string };
type ExecWarning = { context: string; kind: 'relative-command' | 'interactive' ; detail: string };
function readTargets(kubeconfigPaths: string[]):
  Promise<{ targets: Target[]; warnings: ExecWarning[]; refusedContexts: string[] }>;
```

- [ ] **Step 1: Write the failing tests**

Fixtures: `basic.yaml` (two contexts), `exec-relative.yaml` (`exec.command: ./bin/helper`), `exec-interactive.yaml` (`interactiveMode: Always`), `exec-secrets.yaml` (exec `args` containing `--secret-key=AKIA-NOT-REAL` and `env` containing a token).

```ts
it('derives one target per context with namespace defaulting to "default"', ...);
it('honours KUBECONFIG precedence across multiple paths', ...);
it('refuses a context whose exec command is a relative path', async () => {
  const { targets, refusedContexts, warnings } = await readTargets([fixture('exec-relative.yaml')]);
  expect(targets).toHaveLength(0);
  expect(refusedContexts).toEqual(['payload']);
  expect(warnings[0].kind).toBe('relative-command');
});
it('warns but keeps a context whose helper declares interactiveMode: Always', ...);
it('never carries exec args or env into a Target', async () => {
  const json = JSON.stringify(await readTargets([fixture('exec-secrets.yaml')]));
  expect(json).not.toContain('AKIA-NOT-REAL');
  expect(json).not.toMatch(/token/i);
});
```

The last test is Review Focus item 2's companion: `Target` has four fields by construction, so the assertion pins that nothing widens it later.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/kubeconfig.test.ts -w @kubectlman/engine` — Expected: FAIL

- [ ] **Step 3: Implement `readTargets`**

Parse with `yaml`'s `parse`. Read **only** `contexts[].name`, `contexts[].context.{cluster,namespace,user}` and `clusters[].cluster.server`. Resolve the user entry solely to inspect `exec.command` and `exec.interactiveMode`; never copy `exec.args`, `exec.env`, or any other `users[]` field into the return value. Refuse a context whose `exec.command` is not absolute and not a bare name resolvable on PATH. Do not connect, probe or run anything.

- [ ] **Step 4: Run tests to verify they pass** — Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/kubeconfig.ts packages/engine/test
git commit -m "feat(engine): derive targets from kubeconfig through a field allowlist"
```

---

## Task 3: kubectl resolution and the child environment

**Files:**
- Create: `packages/engine/src/binaries.ts`, `packages/engine/src/childenv.ts`
- Test: `packages/engine/test/binaries.test.ts`, `packages/engine/test/childenv.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
```ts
type ResolvedPath = { path: string[]; source: 'process' | 'login-shell' | 'configured'; shell?: string };
function resolvePath(env: NodeJS.ProcessEnv, opts?: { configured?: string[] }): Promise<ResolvedPath>;
function childEnv(resolved: ResolvedPath, kubercPath: string, kubeconfigPath: string): NodeJS.ProcessEnv;
type Binary = { path: string; version: string; managed: boolean };
function discoverBinaries(resolved: ResolvedPath, cacheDir: string): Promise<Binary[]>;
function managedKuberc(dir: string): Promise<string>;
```

- [ ] **Step 1: Write the failing tests**

```ts
describe('resolvePath', () => {
  it('uses process PATH when it already contains more than the system defaults', ...);
  it('falls back to the login shell when PATH looks like a launchd default', async () => {
    const r = await resolvePath({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
    expect(r.source).toBe('login-shell');
  });
  it('prefers a configured PATH over both', ...);
});

describe('childEnv', () => {
  it('passes only the allowed variables', async () => {
    const env = childEnv(resolved, '/app/kuberc', '/home/u/.kube/config');
    expect(Object.keys(env).sort()).toEqual(['HOME', 'KUBECONFIG', 'PATH', 'TMPDIR', 'USER']);
  });
  it.each(['KUBERC', 'KUBECTL_EXTERNAL_DIFF', 'HTTPS_PROXY', 'SSL_CERT_FILE'])
    ('drops %s even when set in the parent', ...);
});

describe('managedKuberc', () => {
  it('writes a kuberc with credentialPluginPolicy Allowlist and an empty list', ...);
});
```

`resolvePath`'s login-shell test is Review Focus item 1.

- [ ] **Step 2: Run tests to verify they fail** — Expected: FAIL

- [ ] **Step 3: Implement `resolvePath`, `childEnv`, `managedKuberc`, `discoverBinaries`**

`resolvePath` shells the user's login shell **once, at startup only**, with a bounded timeout, and caches; it is never called per command. `childEnv` builds a fresh object rather than copying and deleting. `managedKuberc` writes `apiVersion: kubectl.config.k8s.io/v1beta1`, `kind: Preference`, `credentialPluginPolicy: Allowlist` with an empty allowlist. `discoverBinaries` runs `kubectl version --client -o json` per candidate with `execFile` and an argv array.

- [ ] **Step 4: Run tests to verify they pass** — Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/binaries.ts packages/engine/src/childenv.ts packages/engine/test
git commit -m "feat(engine): resolve kubectl and build a minimal child environment"
```

---

## Task 4: Download and verify a kubectl release

**Files:**
- Create: `packages/engine/src/verify.ts`, `packages/engine/src/download.ts`
- Test: `packages/engine/test/verify.test.ts`, `packages/engine/test/download.test.ts`

**Interfaces:**
- Consumes: `Binary` from Task 3.
- Produces:
```ts
type VerifyResult = { digest: 'ok'; signature: 'ok' | 'unavailable' | 'failed' };
interface Verifier { verify(blob: Buffer, a: { sha256: string; sig?: Buffer; cert?: Buffer }): Promise<VerifyResult>; }
function installRelease(version: string, os: string, arch: string, cacheDir: string, v: Verifier): Promise<Binary>;
function assertStillVerified(binary: Binary): Promise<void>;
type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; bytes(): Promise<Buffer> }>;
function listReleases(fetch: FetchLike): Promise<{ stable: string; hostOs: string; hostArch: string }>;
```

- [ ] **Step 1: Write the failing tests**

```ts
it('resolves the stable channel and the host os/arch', async () => {
  const r = await listReleases(stubFetch({ '/release/stable.txt': 'v1.37.4\n' }));
  expect(r.stable).toBe('v1.37.4');            // trailing newline trimmed
  expect(r.hostOs).toBe(process.platform === 'win32' ? 'windows' : process.platform);
  expect(['amd64', 'arm64']).toContain(r.hostArch);   // Node's x64 maps to amd64
});
it('rejects a blob whose sha256 does not match', ...);
it('reports signature "unavailable" when no sig or cert is supplied', ...);
it('installs atomically into a 0700 directory', async () => {
  const b = await installRelease('v1.34.0', 'darwin', 'arm64', cacheDir, verifier);
  expect((await fs.stat(path.dirname(b.path))).mode & 0o777).toBe(0o700);
  expect(b.path.startsWith(cacheDir)).toBe(true);
});
it('refuses to install over a symlink', ...);
it('assertStillVerified throws when the cached binary changed after install', async () => {
  const b = await installRelease(...);
  await fs.writeFile(b.path, 'tampered');
  await expect(assertStillVerified(b)).rejects.toThrow(/digest/i);
});
```

Network is stubbed; `installRelease` takes an injectable fetch.

- [ ] **Step 2: Run tests to verify they fail** — Expected: FAIL

- [ ] **Step 3: Implement `listReleases`, `Sha256Verifier` and `installRelease`**

`listReleases` reads `https://dl.k8s.io/release/stable.txt` and maps Node's `process.platform`/`process.arch` to Kubernetes' naming (`win32`→`windows`, `x64`→`amd64`). Download to a private temp directory, verify, then `fs.rename` into `<cacheDir>/<version>/kubectl`, creating directories with `mode: 0o700`. Use `fs.lstat` and refuse a symlink at the destination. `assertStillVerified` re-hashes the file at the recorded path and compares against the digest stored at install time.

- [ ] **Step 4: Run tests to verify they pass** — Expected: PASS

- [ ] **Step 5: Write a characterization test for Sigstore verification**

This step establishes whether `sigstore` can verify Kubernetes' separated `.sig` and `.cert` artifacts, which are cosign `verify-blob` style rather than a Sigstore bundle. Commit the real artifacts as fixtures so the test is offline and reproducible.

```bash
mkdir -p packages/engine/test/fixtures/release
B=https://dl.k8s.io/release/v1.34.0/bin/darwin/arm64/kubectl
for s in '' .sha256 .sig .cert; do curl -fsSL "$B$s" -o "packages/engine/test/fixtures/release/kubectl$s"; done
```

```ts
it('verifies the real v1.34.0 darwin/arm64 artifacts against the release identity', async () => {
  const r = await new SigstoreVerifier().verify(blob, { sha256, sig, cert });
  expect(r).toEqual({ digest: 'ok', signature: 'ok' });
});
it('reports signature "failed" when the blob does not match the signature', ...);
```

- [ ] **Step 6: Run it to see how it fails**

Run: `npx vitest run test/verify.test.ts -t Sigstore`
Expected: FAIL, `SigstoreVerifier` is not defined. Read the failure after implementing, too — it is what tells you whether the API accepts these inputs at all.

- [ ] **Step 7: Implement `SigstoreVerifier`**

Pin the certificate identity to `krel-staging@k8s-releng-prod.iam.gserviceaccount.com` and the OIDC issuer to `https://accounts.google.com`.

**If `sigstore`'s API cannot consume a separated sig and cert** — Kubernetes publishes cosign `verify-blob` artifacts, not a Sigstore bundle, and that mismatch is unconfirmed — stop and report rather than hand-rolling certificate-chain validation. `installRelease` already returns `signature: 'unavailable'`, which is a correct and honest state. Record the finding, keep the SHA-256 path, and leave the remaining steps unchecked for a follow-up. Do not write bespoke X.509 trust logic.

- [ ] **Step 8: Run the full file to verify it passes** — Expected: PASS

- [ ] **Step 9: Commit**

```bash
git add packages/engine/src/verify.ts packages/engine/src/download.ts packages/engine/test
git commit -m "feat(engine): verify and atomically install kubectl releases"
```

---

## Task 5: The command model — parse, compose, interpolate, freeze

**Files:**
- Create: `packages/engine/src/command.ts`
- Test: `packages/engine/test/command.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
```ts
type Structured = { verb: string; kind?: string; name?: string; namespace?: string;
                    flags: { name: string; value?: string; enabled: boolean }[] };
type Parsed = { kind: 'structured'; value: Structured } | { kind: 'unstructured'; reason: string };
function parseCommand(text: string): Parsed;
function renderCommand(s: Structured): string;
function interpolate(text: string, vars: Record<string, string>): string;   // throws InterpolationError
function freeze(text: string): string[];                                     // throws ParseError
class InterpolationError extends Error {}   // variable in a verb or flag position
class ParseError extends Error {}           // unbalanced quoting
```

- [ ] **Step 1: Write the failing tests**

```ts
describe('parseCommand', () => {
  it('parses a simple get into a structured form', ...);
  it.each([
    ['kubectl exec pod -- sh -c "a && b"', /argument separator/],
    ['kubectl get pods,svc',               /multiple resource types/],
    ["kubectl get -o jsonpath='{.items[*].metadata.name}'", /quoted/],
    ['kubectl node-shell node-1',          /unknown verb/],
  ])('falls back to unstructured for %s', (text, reason) => {
    const p = parseCommand(text);
    expect(p.kind).toBe('unstructured');
    expect(p.reason).toMatch(reason);
  });
  it('round-trips structured -> text -> structured without changing the text', ...);
});

describe('interpolate', () => {
  it('substitutes a value into an argument position', ...);
  it.each(['kubectl {{action}} pods', 'kubectl get pods {{flag}}=x', 'kubectl get pods --{{f}}'])
    ('refuses %s because the variable lands in a verb or flag position', (t) =>
      expect(() => interpolate(t, { action: 'delete', flag: '--force', f: 'force' }))
        .toThrow(InterpolationError));
  it('leaves an unknown variable untouched and reports it', ...);
});

describe('freeze', () => {
  it('returns an argv array with no shell metacharacter interpretation', () => {
    expect(freeze('kubectl get pods -n "my ns"')).toEqual(['get', 'pods', '-n', 'my ns']);
  });
  it('does not expand $(…) or backticks', () =>
    expect(freeze('kubectl get $(whoami)')).toEqual(['get', '$(whoami)']));
});
```

The `interpolate` cases are Review Focus item 5. `freeze` drops the leading `kubectl` because the binary is supplied by path.

- [ ] **Step 2: Run tests to verify they fail** — Expected: FAIL

- [ ] **Step 3: Implement the four functions**

`freeze` tokenises with POSIX-style quoting rules and performs no expansion of any kind. `parseCommand` recognises only the verbs in the read allowlist plus the gated built-ins this milestone needs; anything else, and anything containing `--`, a comma-joined kind, or a quoted value, becomes `unstructured` with the reason text the tests assert. `interpolate` locates each `{{…}}` by token index and rejects substitution when the token is the verb or begins with `-`.

- [ ] **Step 4: Run tests to verify they pass** — Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/command.ts packages/engine/test/command.test.ts
git commit -m "feat(engine): command model with interpolate-then-freeze"
```

---

## Task 6: The gate

**Files:**
- Create: `packages/engine/src/gate.ts`
- Test: `packages/engine/test/gate.test.ts`

**Interfaces:**
- Consumes: `freeze` from Task 5.
- Produces:
```ts
type Classification =
  | { decision: 'allow' }
  | { decision: 'confirm'; reason: string }
  | { decision: 'reject'; reason: string };
function classify(argv: string[], grants: { plugins: string[] }): Classification;
function approvalToken(argv: string[]): string;
function checkApproval(argv: string[], token: string): boolean;
```

- [ ] **Step 1: Write the failing tests**

```ts
const READ = ['get','describe','logs','events','explain','api-resources','top','version','diff'];
it.each(READ)('allows %s', (v) => expect(classify([v, 'pods'], NO_GRANTS).decision).toBe('allow'));

it.each(['taint','rollout','replace','set','label','annotate','create','debug','run',
         'expose','certificate','cp','attach','uncordon','edit','apply','delete','patch','scale'])
  ('confirms %s', (v) => expect(classify([v, 'x'], NO_GRANTS).decision).toBe('confirm'));

it('confirms an unknown verb', () =>
  expect(classify(['node-shell','node-1'], NO_GRANTS).decision).toBe('confirm'));
it('allows a granted plugin', () =>
  expect(classify(['node-shell','node-1'], { plugins: ['node-shell'] }).decision).toBe('allow'));

describe('flag denylist', () => {
  it.each(['--server','--kubeconfig','--token','--insecure-skip-tls-verify','--as','--as-group',
           '--as-uid','--client-key','--tls-server-name','--profile','--profile-output'])
    ('rejects %s even on a read verb', (f) =>
      expect(classify(['get','pods',f,'x'], NO_GRANTS).decision).toBe('reject'));
  it('rejects --as=value in equals form', ...);
  it('rejects a denied flag appearing before the verb', () =>
    expect(classify(['--as','root','get','pods'], NO_GRANTS).decision).toBe('reject'));
});

describe('secret reads', () => {
  it.each([['get','secret'],['get','secrets'],['describe','secret']])
    ('confirms %s %s', (a,b) => expect(classify([a,b], NO_GRANTS).decision).toBe('confirm'));
  it('confirms config view --raw', ...);
  it('confirms get --raw on a path containing /secrets', ...);
  it('allows get --raw on an allowlisted path', () =>
    expect(classify(['get','--raw','/openapi/v3'], NO_GRANTS).decision).toBe('allow'));
});

describe('approval binding', () => {
  it('a token for one argv does not approve a different argv', ...);
});
```

The before-the-verb test pins the verified fact that the verb is not `argv[0]`.

- [ ] **Step 2: Run tests to verify they fail** — Expected: FAIL

- [ ] **Step 3: Implement `classify`, `approvalToken`, `checkApproval`**

Scan the whole argv for denied flags in both `--flag value` and `--flag=value` forms before locating the verb. The verb is the first token not beginning with `-` and not consumed as a preceding flag's value. `approvalToken` is an HMAC over the exact argv array using the service's launch token, so approval cannot transfer between commands.

- [ ] **Step 4: Run tests to verify they pass** — Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/gate.ts packages/engine/test/gate.test.ts
git commit -m "feat(engine): fail-closed command gate with plugin grants"
```

---

## Task 7: The proxy chain and capture-time redaction

**Files:**
- Create: `packages/engine/src/proxy.ts`, `packages/engine/src/trace.ts`
- Test: `packages/engine/test/proxy.test.ts`, `packages/engine/test/trace.test.ts`

**Interfaces:**
- Consumes: `Target` (Task 2), `Binary` (Task 3), `childEnv` (Task 3).
- Produces:
```ts
type WireCall = { id: string; verb: string; path: string; status: number; ms: number;
                  requestBody?: unknown; responseBody?: unknown; redacted: string[] };
type ProxySession = { capturePort: number; kubeconfigPath: string; calls(): WireCall[]; stop(): Promise<void> };
function startProxySession(target: Target, binary: Binary, env: NodeJS.ProcessEnv): Promise<ProxySession>;
function redact(path: string, body: unknown): { body: unknown; redacted: string[] };
```

- [ ] **Step 1: Write the failing redaction tests**

```ts
it('removes data and stringData from a Secret', () => {
  const r = redact('/api/v1/namespaces/x/secrets/y',
    { kind: 'Secret', data: { password: 'cGFzcw==' }, metadata: { name: 'y' } });
  expect(r.body.data).toBeUndefined();
  expect(r.redacted).toContain('data');
  expect(JSON.stringify(r.body)).not.toContain('cGFzcw==');
});
it('removes data from every item of a SecretList', ...);
it('removes .dockerconfigjson and service-account token data', ...);
it('leaves a ConfigMap untouched', ...);
it('drops Impersonate-* and Cookie request headers', ...);
```

This is Review Focus item 4, and it is tested on `redact` directly so that it is proven before any persistence path exists.

- [ ] **Step 2: Run tests to verify they fail** — Expected: FAIL

- [ ] **Step 3: Implement `redact`**

Dispatch on `kind`, handling both single objects and `*List` items. Return the field names removed so the receipt can say what was hidden rather than hiding that it hid something.

- [ ] **Step 4: Write the failing proxy tests**

A stub upstream HTTP server stands in for `kubectl proxy`, so these tests need no cluster.

```ts
it('forwards a request to the upstream and records one call with a real status and duration', ...);
it('correlates concurrent requests independently', async () => {
  await Promise.all([get('/api/v1/namespaces'), get('/api/v1/nodes'), get('/version')]);
  const calls = session.calls();
  expect(calls.map(c => c.path).sort()).toEqual(['/api/v1/namespaces','/api/v1/nodes','/version']);
  expect(new Set(calls.map(c => c.id)).size).toBe(3);
});
it('redacts a Secret response before it is recorded', ...);
it('writes a generated kubeconfig containing no credentials', async () => {
  const text = await fs.readFile(session.kubeconfigPath, 'utf8');
  expect(text).toContain(`http://127.0.0.1:${session.capturePort}`);
  expect(text).not.toMatch(/token|client-key|exec|password/);
});
it('binds the capture listener to 127.0.0.1 only', ...);
```

Correlation is asserted explicitly because klog-based tracing could not do it — that failure is the reason this task exists.

- [ ] **Step 5: Run tests to verify they fail**

Run: `npx vitest run test/proxy.test.ts -w @kubectlman/engine`
Expected: FAIL, `startProxySession` is not defined.

- [ ] **Step 6: Implement `startProxySession`**

Layer A: spawn `kubectl proxy --address=127.0.0.1 --port=0 --reject-paths=''` with `execFile`-style argv and the Task 3 child environment, and read the chosen port from its stdout line. `--reject-paths=''` is a deliberate relaxation of a kubectl default, safe only because the listener is loopback and fronted by layer B; record it in a comment citing this plan. Layer B is a `node:http` server that proxies to layer A, assigns each exchange an id, records `WireCall` after passing bodies through `redact`, and handles upgrade requests by piping sockets so streaming verbs work in milestone 4. The generated kubeconfig has one cluster pointing at layer B over plain `http://` and a user entry with no credentials at all.

- [ ] **Step 7: Run the full suite to verify it passes** — Expected: PASS

- [ ] **Step 8: Commit**

```bash
git add packages/engine/src/proxy.ts packages/engine/src/trace.ts packages/engine/test
git commit -m "feat(engine): capturing proxy chain with capture-time redaction"
```

---

## Task 8: Run a command and assemble the receipt

**Files:**
- Create: `packages/engine/src/run.ts`
- Modify: `packages/engine/src/service.ts`
- Test: `packages/engine/test/run.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
```ts
type Receipt = {
  command: string; argv: string[]; binary: Binary; target: Target;
  path: string[]; pathSource: ResolvedPath['source']; env: Record<string, string>;
  exitCode: number | null; timedOut: boolean; durationMs: number;
  stdout: string; stderr: string; calls: WireCall[];
};
function runCommand(req: { argv: string[]; target: Target; binary: Binary;
                           approval?: string; timeoutMs: number }): Promise<Receipt>;
```
Route: `POST /v1/run` returning `Receipt`, `409` when the gate says `confirm` and no valid approval is present, `403` when it says `reject`.

- [ ] **Step 1: Write the failing tests**

```ts
it('returns a receipt whose argv, binary path, target and resolved PATH are all present', ...);
it('always passes an explicit --request-timeout to kubectl', async () => {
  const r = await runCommand({ argv: ['get','pods'], timeoutMs: 5000, ... });
  expect(r.argv).toContain('--request-timeout=5s');
});
it('kills the child and reports timedOut against an unreachable server', async () => {
  const r = await runCommand({ argv: ['get','pods'], timeoutMs: 1000, target: blackholed, ... });
  expect(r.timedOut).toBe(true);
  expect(r.durationMs).toBeLessThan(5000);
  expect(await isRunning(r)).toBe(false);
}, 10_000);
it('never invokes a shell', ...);               // spy asserts execFile, shell option absent
it('classifies after interpolation, not before', async () => {
  // The template looks like a read; the variable makes it a delete.
  const res = await postRun({ text: 'kubectl {{action}} ns prod', vars: { action: 'delete' } });
  expect(res.statusCode).toBe(403);             // InterpolationError, not a 409 to be approved
  expect(spawned).toHaveLength(0);
});
it('POST /v1/run answers 409 for a verb needing confirmation and no approval', ...);
it('POST /v1/run answers 403 for a denied flag and does not spawn anything', ...);
it('runs after a matching approval token', ...);
it('includes the wire calls the command produced', ...);
```

The timeout test is Review Focus item 3. `blackholed` points at `https://10.255.255.1:6443`, which was measured blocking past 120 seconds without a timeout.

- [ ] **Step 2: Run tests to verify they fail** — Expected: FAIL

- [ ] **Step 3: Implement `runCommand` and the route**

Order is fixed and load-bearing: interpolate, classify, check approval, `assertStillVerified` on the binary, start or reuse the proxy session, append `--request-timeout` and `--kuberc`, `execFile` the absolute binary path with the argv array and the minimal environment, and kill the process group on timeout. Nothing re-resolves after classification.

- [ ] **Step 4: Run tests to verify they pass** — Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/run.ts packages/engine/src/service.ts packages/engine/test/run.test.ts
git commit -m "feat(engine): run a gated command and return a receipt"
```

---

## Task 9: Run history, stored away from collections

**Files:**
- Create: `packages/engine/src/store.ts`
- Modify: `packages/engine/src/service.ts`
- Test: `packages/engine/test/store.test.ts`

**Interfaces:**
- Consumes: `Receipt` (Task 8).
- Produces:
```ts
type RunSummary = { id: string; at: string; command: string; targetId: string;
                    exitCode: number | null; timedOut: boolean; durationMs: number; callCount: number };
function appendRun(dir: string, r: Receipt): Promise<string>;   // returns the run id
function listRuns(dir: string, limit: number): Promise<RunSummary[]>;
function readRun(dir: string, id: string): Promise<Receipt>;
```
Routes `GET /v1/runs` and `GET /v1/runs/:id`.

- [ ] **Step 1: Write the failing tests**

```ts
it('stores a run under the history directory, not the collection directory', ...);
it('writes a .gitignore containing "*" into the history directory on first use', ...);
it('persists no Secret payload even if a receipt somehow carries one', ...);
it('lists runs newest first and bounds the list', ...);
```

- [ ] **Step 2: Run tests to verify they fail** — Expected: FAIL

- [ ] **Step 3: Implement the store**

One JSON file per run under `<dataDir>/runs/`, created `0700`, with a `.gitignore` containing `*` written on first use. Re-run `redact` on write as a belt-and-braces second pass.

- [ ] **Step 4: Run tests to verify they pass** — Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/store.ts packages/engine/src/service.ts packages/engine/test/store.test.ts
git commit -m "feat(engine): run history stored outside the collection directory"
```

---

## Task 10: The CLI client

**Files:**
- Create: `packages/cli/package.json`, `packages/cli/tsconfig.json`, `packages/cli/src/index.ts`
- Test: `packages/cli/test/cli.test.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: the service's HTTP API.
- Produces: `kubectlman targets`, `kubectlman run -- <command>`, `kubectlman runs`, `kubectlman show <id>`.

- [ ] **Step 1: Write the failing tests**

```ts
it('prints the resolved command, exit code, duration and wire calls for a run', ...);
it('prints the resolved PATH and its source when --explain is passed', ...);
it('exits non-zero and prints the reason when the gate rejects a command', ...);
it('exits non-zero with a clear message when the service is not running', ...);
it('refuses to mutate non-interactively without --yes and says so', ...);
```

The last test resolves the open question the design left: the CLI cannot mutate silently, and `--yes` spends the guarantee visibly rather than by default.

- [ ] **Step 2: Run tests to verify they fail** — Expected: FAIL

- [ ] **Step 3: Implement the CLI**

`node:util`'s `parseArgs`; everything after `--` is the command text. Read the token from the same `0600` file the service writes. Print the receipt as the *receipt*: resolved command first, then target and PATH, then exit code and duration, then one line per wire call.

- [ ] **Step 4: Run tests to verify they pass** — Expected: PASS

- [ ] **Step 5: Verify the whole milestone against a live cluster**

```bash
npm test
npm run -w @kubectlman/cli build
node packages/cli/dist/index.js run --explain -- kubectl get pods -n kube-system
```

Confirm by eye: the printed command matches what was typed, the wire calls list real paths with real statuses and durations, and the resolved PATH is shown. Then run against an unreachable target and confirm it times out rather than hanging.

- [ ] **Step 6: Document and commit**

Rewrite `README.md` for kubectlman: what it is, how to start the service, the three CLI commands, and an explicit statement of what is and is not verified per platform.

```bash
git add packages/cli README.md
git commit -m "feat(cli): drive the service and print the receipt"
```

---

## Not in this milestone

Carried by the design's later milestones and deliberately absent here: collections and saved requests, the structured command bar and `__complete` introspection, streaming and PTY responses, the schema pipeline and editor, tier-3 completion, Enhance, assertions and the runner, MCP, extensions, and the browser and Electron front ends. Milestone 1 ends with a CLI and a service, which is enough to prove the receipt — the thing nothing else in this space does.

## Open question this milestone answers

Whether the credential-helper cost measured on a stub (~94 invocations per schema load) is actually retired by the proxy chain. Measure against a real EKS or GKE context before calling the milestone done; the whole transport design rests on it.
