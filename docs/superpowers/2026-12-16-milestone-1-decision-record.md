# kubectlman milestone 1 — decision record

**What this is.** An abstract of work that git history describes only partly. The commits say what
changed; this says *why*, what was measured to decide it, and what was deliberately left undone.
Written when milestone 1 merged, from a 2,445-line execution ledger that was scratch and is not
committed.

**History note.** On 16 December 2026 this repository's history was rewritten before it went public:
the commit author and committer were changed on all 71 commits, and three stale `Co-authored-by`
trailers from the original prototype were removed. Every SHA changed. The content did not: the
rewritten tree is byte-identical to the one before. SHAs quoted in this document were repointed in
the same pass. If you find an older SHA quoted anywhere outside this repository, it refers to a
commit that no longer exists by that name.

**The diff.** `d9bd43a..e4f6ea6` — 53 commits, merged as `e4f6ea6`. 714 tests across 16 files.
`git log --no-merges d9bd43a..e4f6ea6` lists the work; `git show e4f6ea6` carries the summary.

- Design (the authority): [`specs/2026-12-15-kubectlman-design.md`](specs/2026-12-15-kubectlman-design.md)
- Adversarial review of that design: [`specs/2026-12-15-design-review-findings.md`](specs/2026-12-15-design-review-findings.md)
- Plan: [`plans/2026-12-15-kubectlman-milestone-1.md`](plans/2026-12-15-kubectlman-milestone-1.md)

---

## 1. What the commits already tell you

Commit subjects are accurate and specific. A `feat(engine)` is original work; a `fix(engine)`
following it is almost always a review finding closed in a fix round. The sequence
`feat → fix → fix` around the gate and the redaction layer is review history, not churn.

Two commits need their context stated, because the subject alone misleads:

- **`revert(engine): drop the explain passthrough, which returned input verbatim`** — the reverted
  code was a *cosmetic cleanup folded into a fix round with one review seat left*. It added a brand
  new allowlist path to the redaction layer; a two-line prefix disabled the opaque-token scrub for
  the rest of the stream. Reverting rather than tightening was the call. The process lesson is the
  durable part: a cleanup is not free when it lands in the last available review slot.
- **`fix(engine): keep diff a read; the file rule covers only get and describe`** — this looks like a
  loosening. It is, and it was contested. `diff` stays classified as a read, which is only safe
  because the redaction layer owns the hazard. That dependency was later verified live rather than
  argued: `classify(['diff','-f','secret.yaml'])` is `allow` with `touchesSecrets.stdout === false`,
  so `redactDiff` really is the layer that holds it and really is reachable.

## 2. The measurements the design rests on

These are empirical facts about kubectl, Node and the toolchain, each established by running
something rather than reasoning about it. They are the most perishable thing the ledger held: they
appear nowhere in the code except as behaviour, and a future change that contradicts one will look
correct right up until it ships. All against **kubectl v1.36.1 on macOS, docker-desktop**.

### kubectl's own surface

| Measured | Result |
|---|---|
| Commands in `kubectl --help` | **43** (a naive grep counts 44 — one line is `kubectl` itself) |
| Commands in `kubectl __complete ""` | **45** — the same 43, plus `help` and `options` |
| Commands in neither listing | **`alpha`** — cobra hides it from completion too; 33 plausible hidden names were probed and it is the only one |
| `kubectl alpha --help` | exits **0** with **empty stdout** (its line goes to stderr); `kubectl notacommand --help` exits **1**. Telling a hidden command from a non-command needs the **exit status**, never the output |
| `KUBECTL_VERBS` size | **47** = 46 root commands + the literal `kubectl` |

### Flags are per-command, not global

`-f` is `--follow` and **boolean** on `logs`; `--filename` and **takes a value** on `apply` and
seventeen others. Three shorthand letters differ by command: **`-f`, `-p`, `-w`**. `kubectl logs -f web-1`
reaches the server looking for a pod named `web-1`. `-k, --kustomize=''` takes a value —
`kubectl diff -k` fails with `flag needs an argument: 'k' in -k`.

**This is why the flag table is generated from the binary and pinned as a version-named fixture.**
Flat sets keyed by spelling cannot express arity-per-command, so a difference can only ever surface
as a bug. Three corrections to the hand-written table were found by *using* it, never by reviewing it.

### Transport and credentials

- **client-go sends no `Authorization` header over plain `http://`.** Verified at `-v=9`: with
  `user: {token: …}` the header is absent, though `config view --raw` confirms the token is loaded.
  `username`/`password` behave the same. This is why the capture proxy's session secret rides the
  kubeconfig's **server path**, not the user entry — the obvious placement is not implementable.
- **`--accept-hosts=^127\.0\.0\.1$` matches the host without its port.** `Host: 127.0.0.1:<port>` → 200,
  `localhost:<port>` → 403, `evil.example` → 403. Had this been otherwise the whole chain would 403.
- **Removing `--reject-paths=` restores kubectl's own filter**: pod `exec` → 403, `attach` → 403.
  `portforward` → 404 from the API server, i.e. **it still gets through** — the documented exception.
- **`--request-timeout` does not bound the process.** Fired at 1 s against a blackhole address,
  kubectl kept retrying; the run ended at the **2006 ms SIGKILL**. The kill is the only real bound,
  and `execFile`'s `timeout` needs `killSignal: 'SIGKILL'` to deliver it.
- **A minimal child environment is sufficient.** `version --client -o json` returns JSON and
  `get pods` reaches the network with only HOME, KUBECONFIG, PATH, TMPDIR and USER — and even with
  no HOME at all.

### The kuberc gate bypass, closed

With `~/.kube/kuberc` aliasing `getn` → `get pods`, kubectl **dispatches the alias without the
app's managed `--kuberc` flag** and reports `unknown command "getn"` with it. A `defaults` entry
injected `-o json` into `version --client` without the flag, not with it. The managed flag must be
spliced **after the dispatched command name**, where nothing can eat it.

### Language and library traps

- `yaml`'s `parse(…, {logLevel:'silent'})` returns **partial data including secrets** on a parse
  error. `parseDocument`/`parseAllDocuments` plus `doc.errors` is the only safe path.
- `yaml`'s `uniqueKeys` check is **quadratic, but only on distinct keys**: 20k keys = 1,241 ms,
  40k = 5,426 ms, 80k = 26,379 ms, 160k = **157,799 ms**, against 556 ms with the check off. A
  realistic 2.6 MB pod list is 620 ms vs 631 ms — which is why a first measurement on repeated keys
  showed nothing. The remedy is `uniqueKeys:false` plus an O(n) `Set` per map: **573 ms at 160k**.
- JavaScript's `toLowerCase()` folds **U+212A (Kelvin sign) to `k`**, so `kindOf` fails closed when
  more than one key folds to `kind`.
- In JS regex, `$` matches **before a trailing newline**, and `\d` is **ASCII-only**.
- `execFile` does **not** forward `detached` to `spawn`.
- TypeScript 5.9.3 accepts `module: node20`; `node22` does not exist.
- BSD `sed -E` and `grep -E` do not support `\s` — use `[[:space:]]`.

### Windows, measured on the first CI runs (16 December 2026)

Added when CI first ran on `windows-2025`. Everything above was measured on macOS and most of it is
platform-independent; these are not.

- **`path.win32.isAbsolute` is not Go's `filepath.IsAbs`.** Node calls a rooted path with no volume
  absolute — `\configs\app.yaml`, `/usr/local/bin/aws` — and Go refuses both, because
  `volumeNameLen` is 0. Go is right about the consequence: Windows resolves such a path against the
  process's **current drive**, so it names a different file on every drive. Two predicates in this
  engine turned on the question and both were wrong on Windows; they now share `namesOneFile` in
  `paths.ts`. A drive letter plus separator, or a UNC share, is the only spelling that pins a file.
- **`path.win32.resolve` is not `filepath.Clean`.** It reads the process's current directory, and
  its per-drive directory for `C:x`, so on a Windows host `resolve('/usr/local/bin/aws')` is
  `D:\usr\local\bin\aws` — a drive nobody named. `normalize` is the lexical one, but it keeps a
  trailing separator that `Clean` strips, so it cannot replace `resolve` in a `Clean`-stability
  check either. `resolve` is `Clean` and nothing more **only** for a path that already names a
  volume, which is why `isGrantableCommand` now checks that first.
- **`path.delimiter` is `;`.** An assertion spelling a PATH with `:` asserts POSIX.
- **Vitest's default test timeout is 5 s, and a synchronous test body cannot be interrupted**, so
  an over-budget synchronous test reports `Test timed out in 5000ms` only once it has finished —
  the number in the message is the budget, never the cost.
- **The redaction scan costs 2.5–6.9 s for a 2.26 MB document on CI-class hardware**: ubuntu-24.04
  2532 ms, macos-15 3822 ms then 4612 ms, windows-2025 6861 ms then 6478 ms, against ~1010 ms on an
  M-series laptop. Note the macOS pair: with the scanner itself untouched it reached **92% of
  vitest's 5 s default**, so the budget that Windows broke was within a few hundred milliseconds of
  breaking on a platform already called green. Of a ~790 ms laptop scan, ~513 ms is `yaml`'s own
  `parseAllDocuments` — the parse this section requires, because the alternative returns partial
  data including secrets. Windows is 1.8x macOS and 2.7x Linux here; the 4 MiB cap therefore admits
  roughly 4.5–12 s of synchronous, single-threaded work during which the service answers nothing.
  See §5 item 8.
- **The runners vary by 3x.** `checks duplicates in linear time` took 1956 ms and then 5950 ms on
  ubuntu-24.04 on byte-identical code, an hour apart (runs 49748314346 and 49750258869). A
  wall-clock budget in this suite is a ceiling that separates orders of magnitude, not a
  measurement; the budgets now say which, and carry the numbers.

## 3. Decisions whose reasoning is not in the commit

97 rulings were recorded during execution. These changed what got built and cannot be recovered
from the diff:

**Tightened beyond the spec.** Four flags added to the spec's denylist (`--kuberc`,
`--certificate-authority`, `--user`, `--cluster`) after it was found incomplete. `edit` rejected
rather than confirmed — it hangs on a pipe like an interactive exec. `config view --raw` rejected.
`run -i`/`--attach` refused outright. `storable()` made an allowlist rather than a denylist. Argv
redaction placed at **receipt assembly**, not at the storage boundary, so no later caller can bypass
it. *Each costs over-refusal if wrong.*

**Limits accepted, failing closed.** Whole-stream withholding for operator logs and 32-brace
streams; the type-coercion duplicate gap; `addCred`'s missing shape floor; a column-0 credential key
in a document that does not parse as Kubernetes; `logs -fp` over-withholding in one spelling. *Each
costs corrupted or withheld output rather than a retained credential.*

**Structural.** Run history lives in the OS data directory, never the collection directory, 0700/0600,
with a `.gitignore` of `*`. The 409 confirmation body keeps the verbatim argv, because the HMAC covers
exactly those words. `/v1/runs/:id` keeps env and PATH, which are display-only and never stored.

**The Go/Wails implementation was deleted**, recoverable at `803f2be`.

## 4. What was deliberately not done

- **`installRelease` and `listReleases` are unreachable from `src`.** There is no route, CLI command
  or UI affordance for downloading a kubectl. The install record is exercised only by tests. The
  README no longer claims otherwise.
- ~~**Exec credential plugins are deny-all** (`managedKuberc(dir, [])`), so EKS and GKE fail at the
  proxy. Grants are krew-only. This is a milestone 2 design question, not a bug.~~ **DONE.** Built
  as plugin grants that fail closed: `credential-plugins.json` at `0600`, `kubectlman plugins` to
  see and change it, and a kuberc written per run naming only the plugin that target needs. The
  krew `Grants` type is untouched and still krew-only; credential plugins are a separate store, a
  separate route and a separate word, because conflating the two is how a krew grant would have
  become a credential grant. *Still open:* no real EKS/GKE/AKS cluster has ever been used — see
  `docs/status.md`.
- **The milestone's own open question is structurally unanswerable from this branch.** Each run
  starts a fresh `kubectl proxy` and stops it in `finally`, so every run pays one credential-helper
  round and ~300 ms of startup; combined with deny-all, whether the proxy retires the ~94-invocation
  cost cannot be answered in either direction. *Update:* deny-all is no longer the obstacle — a
  granted plugin runs — but the measurement still needs a real cloud cluster, and the per-run proxy
  lifetime above is unchanged. Still open, for a different reason than when this was written.
- **The confirmation dialog meets none of the design's dialog requirements** — effect rather than
  verb, mandatory interaction delay, focus-steal protection, per-caller rate limit, typed
  confirmation above a threshold. It was a demo slice pulled forward out of order and is now the
  shipped UI. It owes those five.

## 5. Gaps carried forward, highest value first

The numbering is kept as written, so that anything citing "§5 item n" still lands where it did.
An item closed after the record was written says so, and says what is left.

1. ~~**`documentation: true` is the one path in the redaction layer that returns input rather than a
   marker.**~~ **CLOSED.** It rested on kubectl's own flag validation: the gate reached `allow` +
   `documentation: true` for `explain -f ./secret.yaml`, `explain --raw /api` and
   `explain -o go-template=…` alike, because the documentation short-circuit ran before the flag
   rules. Closed by `documentationOutput` in `gate.ts`, which the exposure short-circuit and
   `run.ts` both ask: a documentation verb earns the exemption only while every flag in the argv
   is on an allowlist, and an `explain` the allowlist cannot account for is now **withheld**
   rather than exempted. The flag assertions the review named are in `gate.test.ts` as well, and
   both halves are needed — the table carries flag names and arity and has nothing to say about a
   flag's *values*, so no assertion over it can pin "explain's `-o` takes only `plaintext`", and a
   version mismatch skips the byte-diff anyway (item 5).
   *Residual:* the allowlist admits every non-denied kubectl global flag, on the stated grounds
   that none of them changes what a command writes to **stdout**.
2. ~~**Relative paths that are not file-flag values** resolve against the *service's* working
   directory.~~ **CLOSED.** `localPathSites` in `command.ts` now reads every local path in an argv,
   not only a file flag's value, and the gate's relative-path refusal and the service's resolution
   both read it: `cp`'s local side (by kubectl's own rule — `extractFileSpec` splits on the first
   colon, so a word with any colon is a `[[namespace/]pod:]path` remote spec and is not
   rewritten, and which side is local follows the direction of the copy),
   `cluster-info dump --output-directory`, `kustomize`'s directory, and the directory `kustomize`
   defaults to when none is named. The child's `cwd` is still the service's own — the words are
   rewritten instead, so every path the gate classifies is visible in the argv it classified.
   Verified end to end against kubectl v1.36.1 and docker-desktop: `cluster-info dump` wrote under
   the caller's directory and nothing under the service's; `cp` resolved one side and left the pod
   spec alone in both directions; bare `kustomize` rendered the caller's kustomization.
   *Also found and fixed, which this item did not name:* `kustomize -o ./out.yaml` **writes a file**
   and is **allowed without confirmation** — verified, it created the file under the service's
   directory. Same family, same table, so it is closed in the same change.
   *Residual, newly named:* a `kustomize` target that is relative but not spelled with a leading
   `.` (`kustomize overlay`) is left alone, because kustomize also accepts remote targets with no
   URL scheme — verified, `kustomize github.com/kubernetes-sigs/kustomize/examples/helloWorld`
   fetches from GitHub and exits 0 while `gitlab.com/org/repo` is read as a local directory.
   Telling them apart means re-implementing kustomize's repo detection, which is the kind of guess
   this codebase does not make. A flag of unknown arity before a positional also stops the
   positional walk rather than refusing, so `cp --newflag ./a pod:/b` keeps the old behaviour; the
   consequence is the status quo rather than a new grant, and `cp` is confirm-gated with the argv
   shown.
   *Behaviour change worth a release note:* bare `kubectl kustomize` is now **rejected** for a
   caller that sends no working directory (the browser), because its implicit `.` is the caller's
   directory and nobody can resolve it. The CLI sends one, so it is unaffected. `gate.test.ts`'s
   verb-coverage table records `kustomize: 'reject'` for the bare form and a separate test keeps
   the verb itself classified as a read.
3. **Layer A of the capture proxy has no authentication of its own** and `kubectl proxy` offers no
   mechanism to give it any. Narrowed (loopback bind, one host pattern, OS-assigned port never
   written down, one-run lifetime, default exec/attach refusal) and documented, not closed. The real
   answers are `--unix-socket` or dropping layer A.
4. ~~**Lifting the credential-plugin deny-all must drop `node_modules/.bin` from the child PATH in the
   same change**, or a dependency shipping a helper-named shim becomes a credential-helper path.~~
   **CLOSED**, in the same change, and the measurement was worse than this item assumed: `npm start`
   prepends **six** entries, not one — `<repo>/node_modules/.bin`, then one per directory up to `/`
   (`/Users/<me>/git`, `/Users/<me>`, `/Users`, `/`), plus npm's `node-gyp-bin`. Only the first
   exists. The other four are paths **any process running as the user can create**, ahead of
   `/opt/homebrew/bin`, so the hazard was not only "a dependency ships a shim" but "anything local
   can plant one". `dropInjectedPathEntries` removes them in `resolvePath`, not in `childEnv`,
   because `resolved.path` is also what `discoverBinaries` walks for kubectl and what a plugin grant
   is resolved against — grant-time and run-time resolution have to agree, and one sanitising point
   is what keeps them in step.
   *Also found, which this item did not name:* an allowlist entry that is not `filepath.Clean`-stable
   (or empty) makes kubectl fail at **startup**, exit 1, on every invocation carrying that kuberc —
   `kubectl version --client` and runs needing no plugin included. One bad grant would have stopped
   the whole app, so `isGrantableCommand` guards the write and the read both.
   *And:* kubectl's own two policy refusals (`plugin "aws" not allowed: policy set to "DenyAll"`,
   `plugin path "aws" is not permitted by the credential plugin allowlist`) were not in
   `HELPER_SHAPES`, while `credentialHelperPaths` deliberately makes no literal of a bare `aws` on
   the stated grounds that the shape rules covered it. They did not. Fixed in the same change, since
   lifting deny-all is what makes those two messages common.
5. **The flag table is pinned to one kubectl version and a mismatch skips rather than fails**, so a
   user on v1.37 silently gets v1.36.1's arities. Fallbacks over-refuse — with one exception:
   `shorthandLetters` stops at the first letter the *pinned* table says takes a value, so if a later
   release turns one of those into a boolean, a `-s` behind it is read as part of a glued value and
   the `--server` denial is missed. That is an under-refusal direction.
6. **`-o jsonpath`, `go-template` and `custom-columns` withhold the whole of stdout.** Correct and
   fail-closed, and the largest product consequence of the redaction design — it contradicts the
   CLI's own promise about piping into `jq`.
7. **`isSecretPath` matches any path segment containing "secret"**, so a namespace named `*secret*`
   destroys every body in its trace. Worth a release note.
8. **The redaction scan is single-threaded and costs seconds.** §2's local-DoS note, now measured:
   2.26 MB takes ~2.5 s on Linux, 3.8–4.6 s on macOS and 6.5–6.9 s on Windows, so the 4 MiB cap admits
   something like 4.5–12 s per stream during which the event loop runs nothing else. Most of it is
   the YAML parse that ruling 1 requires, so it is not a loop to tighten — it is the price of
   parsing properly, and the remedy, if one is wanted, is a worker rather than a faster scan.
9. **`resolvePluginCommand` does not append `PATHEXT`,** so on Windows a kubeconfig whose
   `exec.command` is a bare `aws` resolves to nothing and cannot be granted, while kubectl's own
   `exec.LookPath` would find `aws.exe`. `aws eks update-kubeconfig` writes a bare `aws` on every
   platform, so this is the common EKS case, and credential plugins are unusable on Windows for
   anyone whose kubeconfig does not spell the extension. Not fixed because the fix needs a
   measurement against kubectl on Windows that nothing here can make: Go's `findExecutable` checks
   `name+ext` for each `PATHEXT` entry and checks the bare name **only** when it already has an
   extension, so an emulation written from the published source rather than from behaviour could
   produce a grant path kubectl does not match — which fails closed, silently.

## 6. Verification status, stated plainly

**Updated 16 December 2026.** What this section said until then was: *"CI has never run on any
platform. The branch had no remote for its whole life. Only macOS was exercised. `proxy.test.ts`
carried four unguarded `#!/bin/sh` stand-ins and no platform guard until the final wave; the
Windows leg has never been green because it has never run."* All of that was true when it was
written, and the first sentence of it stopped being true the same day the repository went public.

**CI now runs on every push on macos-15, ubuntu-24.04 and windows-2025, and all three are green.**
First green on all three at `eaf13c9`, run
[49754240709](https://github.com/basraayman/kubectlman/actions/runs/49754240709). Each leg runs
`npm ci`, `npm run typecheck` and `npm test`.

### What the first Windows run cost

**17 failures across 5 files, and all 17 were test-side**: sixteen assertions that wrote the result
of a path API as a POSIX literal — asserting "macOS" where they meant "wherever the user is
standing" — plus one timeout inherited from vitest rather than chosen.

**Two product bugs came out of reading those failures, neither of which had failed a test of its
own.** They are the same mistake twice, and both are about what "absolute" means on Windows:

- `isGrantableCommand` (grants.ts) asked `path.win32.isAbsolute`, which accepts a rooted path with
  no volume. A grant must name one exact binary; a drive-less path names a different one on every
  drive. Worse, such a path was accepted as absolute and then refused one line later as "not
  normalised", with a replacement computed by `path.win32.resolve` — which is not `filepath.Clean`
  and reads the process's own drive — so the app told the user to grant a path on a drive they had
  never named.
- `isRelativeFilePath` (command.ts) asked `path.isAbsolute`, with the same consequence one layer
  down: `-f \configs\app.yaml` from a user standing on `E:` was called absolute, left unresolved,
  and read by kubectl from the **service's** drive. A different file of the same name is what
  gate.ts calls "the one outcome nobody can detect", and preventing it is what §5 item 2 is about.
  Found by going looking for the first bug's twin, not by a failing test — and fixing it then broke
  twenty-odd gate assertions on Windows, which is how a bug with no test of its own turns out to
  have had plenty of tests that assumed it.

Both now ask one predicate, `namesOneFile` in paths.ts, so the resolution layer and the grant layer
cannot drift. See §2's Windows subsection for the measurements.

### What the Windows leg does not cover

`run.test.ts` skips all 56 of its tests on Windows and `proxy.test.ts` skips 23 of 36, so **the
Windows leg exercises no child process, no proxy and no end-to-end run** — including
`POST /v1/run > resolves the caller's relative file paths against the cwd it sends`, which is the
only test of the resolution the second product bug lives in. One assertion in `command.test.ts`
runs only on a Windows host to cover the drive substitution directly; it is the whole of the
Windows evidence for that path, and it says so in its skip on every other platform.

**102 of 835 tests are skipped on Windows** (733 pass) against 6 on macOS (829 pass) and
2 on Linux (833 pass). A green Windows badge therefore means "the pure logic agrees on
Windows", not "the app runs on Windows" — nobody has yet run the service there. Unskipping
`run.test.ts` and `proxy.test.ts` on Windows is the single highest-value thing left, and it is not
a test-fixture job: those files spawn `#!/bin/sh` stand-ins.

### The flag table's oracle

The generated flag table's byte-diff is a true external oracle **on a machine with kubectl v1.36.1
on PATH**, and no CI leg installs kubectl, so it remains a developer-laptop property rather than a
pipeline guarantee. Where the byte-diff skips, the chain collapses to three literal assertions.

## 7. Errors made and corrected, so they are not re-made

Recorded because each cost real time and the fix is not obvious from the result.

- **A single-point probe cannot see a differential property.** `classify(['help','get'], {plugins:['help']})`
  returning `allow` was read as a grant covering a built-in. It was not: `help` is a read verb,
  allowed as a built-in, and the grant changes nothing. The property is whether the decision
  *differs* with a grant present — measured across all 46 commands, **0 decisions change**. Run the
  pair, not the point.
- **A performance rationale measured on the wrong input shape proves nothing.** The quadratic
  `uniqueKeys` cost appears only on *distinct* keys; a first measurement on `a: b` repeated took the
  linear path and showed nothing.
- **Changing a flag is not changing a route.** One fix altered the parse flag but left the fall-through
  intact, so a duplicate-key document still reached the weaker scrub and returned a Secret
  byte-for-byte.
- **Widening a credential-literal list shreds ordinary output.** Adding `exec.args` literals turned
  `configmap/app-config` into `[redacted]map/app-[redacted]` and mislabelled it `credential-helper`.
- **Three tests were written around defects rather than at them**, and a fourth used a credential
  flag with no `=` to keep. Reverting a fix and counting the resulting failures is what caught them —
  that practice found most of what the reviews did not.
- Assorted factual slips, each corrected by an agent that measured: the kubectl command count (44,
  then 41, both wrong — it is 43), `dl.k8s.io` redirecting (it does not — HTTP/2 200, no `Location`),
  and the number of unguarded shebangs in `proxy.test.ts` (three, then four — it is four).

---

## Appendix — every ruling, in the order made

Headlines only; the reasoning for the load-bearing ones is in §3 and §5 above. Preserved verbatim
from the execution ledger before it was deleted, so the record is complete rather than nearly so.

- R1 — approval tokens need the launch secret.
- R2 — `Binary` records its digest.
- R3 — the route owns the pipeline; `runCommand` stays argv-based.
- R4 — `.
- R5 — Task 1 removes the superseded Go/Wails implementation.
- R6 — `module: node20`, not `node22`.
- R7 — run history goes in the OS data directory, not the repo.
- R8 — Windows file modes: accept with a real mitigation, not a bare skip.
- R9 — `Origin: null` stays accepted.
- R10 — Task 1 owns the loopback listener.
- R11 — Task 2 does not probe PATH.
- R12 — a context that cannot be targeted must say so, not vanish.
- R13 — the host-dependent `path.
- R14 — the helper command path stays in the warning detail.
- R15 — the YAML parse-error leak is Critical, not Important.
- R16 — strip userinfo from the server URL.
- R17 — the plan's kuberc instruction is wrong and would have broken every invocation.
- R18 — kuberc: flag and env var are MUTUALLY EXCLUSIVE.
- R20 — the 5s login-shell timeout is fiction.
- R21 — Task 4 signature verification: mapped by direct probe before dispatch.
- R22 — do NOT commit the kubectl binary as a test fixture.
- R23 — the plan's gate verb lists are incomplete.
- R24 — CORRECTION TO R21.
- R25 — my R2 was imprecise and the reviewer caught it.
- R26 — raising two of the reviewer's Minors into the fix round.
- R27 — `-n {{ns}}` must not be refused.
- R28 — CONFIRMED BYPASS of the task's security property.
- R29 — raising the reviewer's Minor 1, because Task 6 depends on it.
- R30 — the spec's hard flag denylist is INCOMPLETE.
- R32 — Task 6 implementer runs on the most capable model, not the session default.
- R33 — the gate's full verb classification, decided here so the implementer does not guess.
- R34 — accepting the implementer's stricter `cluster-info dump`.
- R35 — also accepting `config view --raw` rejecting rather than confirming.
- R36 — `edit` must be REJECTED, not confirmed.
- R37 — accepting the two new exports from `command.
- R38 — both Criticals VERIFIED against kubectl v1.
- R39 — folding five Minors into this round.
- R40 — `diff` stays READ.
- R41 — accepting `auth -n=prod can-i` changing from confirm to allow.
- R42 — THREE open items, all verified by me, all fixed in round 3.
- R43 — accepting three deliberately changed gate expectations.
- R44 — adding the interpolate refusal the implementer left to my judgment.
- R45 — CRITICAL, verified by me, fixed in round 5.
- R46 — correcting R43.
- R47 — accepting the implementer's deviation, which is better than my instruction.
- R48 — accepting `-t attach web-1` confirming rather than rejecting.
- R50 — parking `-f <word> logs`, the deviation's one live gap.
- R51 — parking the glued-shorthand over-refusal.
- R52 — parking pre-verb space-form `--raw`.
- R53 — the implementer's proxy concern is partly resolved, by me, not by it.
- R54 — C1 CONFIRMED by me.
- R55 — C2: the kind-less backstop is conditioned on an INVERTED flag.
- R56 — I1: the allowlist is not actually an allowlist for `metadata.
- R58 — the 1 MiB cap is right for RETENTION and wrong as a blanket rule.
- R59 — prep for Task 8, verified: the minimal child environment is sufficient.
- R60 — `uniqueKeys: false` converts a withheld document into a verbatim Secret leak.
- R62 — the oversize/secret-context ordering is a hazard MY round-2 ruling created.
- R63 — correcting R60.
- R64 — my R60 fix was incomplete: I changed the flag but not the ROUTE.
- R65 — my R57 widening created a new defect: the `exec.
- Ruling: resume the same implementer for round 5 rather than escalating a tier.
- R69 — BLOCKING, and the process error behind it is MINE.
- Ruling: REVERT the explain passthrough rather than tighten it, and park the cosmetic bug.
- R70 — CI HAS NEVER RUN, on any platform.
- R71 — `--request-timeout` does not bound the process, measured against a real kubectl.
- R73 — Task 8 found a real gap in Task 7's work: layer A was missing `--kuberc`.
- Ruling: `Receipt.
- R75 — CRITICAL: the app's own flags are appended AFTER a user `--`, so they never reach kubectl.
- R77 — the test covering R76 passes through a DIFFERENT rule.
- Ruling: accept the reviewer's `-f` adjudication — exempt `diff`, keep withholding `apply`.
- Ruling: extend the env/path ruling to the argv — `Receipt.
- Ruling: accept `KUBERC: 'off'` in binaries.
- R79 — ruling: MOVE argv redaction into `storable()`, in this task, rather than Task 9.
- R80 — ruling: the gate must REFUSE `run -i`/`--attach`, not merely mark it.
- R81 — ruling: accept the implementer's placement over my instruction.
- R82 — ruling: move the splice point to AFTER the dispatched command name.
- Ruling: the 409 confirmation body keeps the verbatim argv.
- R83 — the security property behind R75 is now DEMONSTRATED, not asserted.
- R84 — BLOCKING: round 2's own fix retains nearly the whole credential when it contains `=`.
- R86 — the per-verb arity damage was wider than the review stated.
- Ruling: `logs -fp` stays fail-closed and parked.
- R88 — ruling: a history entry carrying a redaction marker must not be silently re-runnable.
- Ruling: no separate `redact` pass on write, against the brief.
- Ruling: `/v1/runs/:id` keeps env and PATH.
- R89 — ruling: fix the orphaned `.
- R90 — ruling: fix `listRuns` reading whole files.
- R91 — ruling: make `storable()` an allowlist.
- Ruling: accept the port file.
- Ruling: keep `--yes`, as built.
- R92 — the live receipt shows PATH "resolved from: process", including `node_modules/.
- R96 — ruling: the browser's copy of the approval encoding must be pinned by a test.
- R97 — three deviations from my brief, each measured, each accepted.
- R98 — CARRY the version-pinned flag table.
- R99 — CARRY `cp` and `cluster-info dump --output-directory`.
- R100 — CARRY the two LOW hardening gaps, surfaced to the owner rather than fixed.
- R101 — three of the wave's own claims were overstated, and the re-review corrected them.
- R102 — the generated table's real floor, sharpened.
