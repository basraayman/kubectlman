# What has and has not been verified

Written at the milestone 1 merge. If you are deciding whether to trust this with a cluster you care
about, read the whole page.

## Platforms

**CI runs on every push on macos-15, ubuntu-24.04 and windows-2025, and all three are green.** Each
leg runs `npm ci`, `npm run typecheck`, `npm test`, `npm run build` and `npm run smoke`.

**What changed with `npm run smoke`:** until now nobody had started the service on Windows or
Linux at all. The smoke step does — it starts `node dist/main.js` as a child on every leg and
checks it listens, writes its launch files, refuses `GET /` without a bearer and serves the page
with one. **The service has therefore now been started on all three platforms**, which is a
smaller claim than it sounds and a larger one than existed before.

**What that still does not cover.** `run.test.ts` skips all of its tests on Windows and
`proxy.test.ts` skips 23 of 36, so the Windows leg exercises **no kubectl child, no capture proxy
and no end-to-end run**. The service boots there; nothing has ever run a command there. Unskipping
those two files is the single highest-value thing left, and it is not a fixture job — they spawn
`#!/bin/sh` stand-ins.

**Only macOS has been exercised by hand**, with Node 22, kubectl v1.36.1 and a local docker-desktop
cluster, and **the desktop window has only ever been opened on macOS**. No CI leg opens one; a
service that answers `/healthz` is not a window that opens.

Two Windows product bugs were found last session by reading the first Windows test failures rather
than from a failing test of their own; both were about what "absolute" means on Windows, and both
now ask one predicate (`namesOneFile` in `paths.ts`). See the milestone 1 decision record §6.

**A third was found this session, and it is the one the first two fixes missed.** They corrected the
*value* -- `isRelativeFilePath` asks `namesOneFile` of `-f deploy.yaml`. The *base* that value is
resolved against, the caller's `cwd`, was still only checked with `path.isAbsolute`. Measured:
`path.win32.isAbsolute('\project')` is true and `path.win32.resolve('\project', 'deploy.yaml')`
is `\project\deploy.yaml`, still drive-less, so kubectl reads it against its own current drive --
the same wrong-file outcome, reintroduced one level up. Now `isUsableCwd(cwd, platform)` in
`service.ts`.

The lesson worth keeping is about the test, not the bug. The obvious test -- post a bad `cwd` to
`POST /v1/run` -- passes on macOS and Linux whichever predicate is used, because POSIX's
`isAbsolute` rejects a backslash string anyway, and the Windows leg skips that whole suite. It was
written, the fix was mutated away, and it still passed on all three legs. Every predicate of this
kind now takes an explicit `platform` so both branches are exercised from one machine, and the
`skipIf(win32)` tests that were standing in for Windows coverage were replaced rather than kept.

## Authentication to clusters

**Exec credential plugins work once you grant them, and have never been run against a real cloud
cluster.** Both halves matter.

A kubeconfig user with an `exec` block names a binary kubectl runs to mint a credential. The managed
kuberc is `credentialPluginPolicy: DenyAll` on a fresh install, so nothing runs until you say so:

```
kubectlman plugins                  # what is needed, what it resolves to, what granting means
kubectlman plugins grant aws
```

The kuberc is written per run with only the plugin that run's target needs, so a run against
docker-desktop carries `DenyAll` even while `aws` is granted for an EKS context.

**What was measured**, against kubectl v1.36.1 with a stand-in plugin that prints a valid
`ExecCredential` and logs each invocation:

- A run fails before the grant with kubectl's own `policy set to "DenyAll"`, and the plugin is not
  executed. After the grant the same run succeeds, exit 0, with four recorded wire calls.
- The credential the plugin minted reached a local API server and appeared in **none** of the
  receipt, the recorded calls, the run history, or the history files on disk.
- Revoking restores the refusal and the plugin stops running.
- The allowlist matches `command` only: an entry with deliberately wrong `args` still ran the
  plugin. kubectl resolves the kubeconfig's command and the allowlist entry each through PATH and
  compares exactly; the same basename elsewhere does not match, symlinks are not followed, and there
  is no prefix or glob matching.
- A non-normalised or empty allowlist entry is not a bad grant but a **global** failure: kubectl
  refuses the whole kuberc and exits 1 on every invocation carrying it, `kubectl version --client`
  included. The grant store refuses to write one and drops one a hand-edited file carries.

**What was not measured, and cannot be from here: a real EKS, GKE or AKS context.** There is no
cloud cluster to test against. The stand-in is a shell script on loopback; it does not do STS, OIDC,
token caching, a device-code prompt, or a 2-second cold start. Treat the first run against a real
cloud cluster as untested, because it is.

Clusters that authenticate with a client certificate or a static token in the kubeconfig need no
grant at all. docker-desktop, kind and minikube are in that group.

Three related findings worth knowing:

- Revoking a grant leaves the `kuberc-<hash>` file that allowlist was written to sitting in the
  data directory. It is inert — the path a run uses is derived from the current grants every time,
  and the gate refuses `--kuberc` for every caller, so nothing can reach it — but it is a file
  describing a permission you have withdrawn, and nothing deletes it yet.

- An **interactive** helper (`interactiveMode: Always`) is run with no terminal, so a helper that
  needs to prompt fails rather than asking. The report and the consent text both say so.
- npm's injected `node_modules/.bin` entries are now stripped from the resolved PATH. `npm start`
  prepends one per directory up to the filesystem root; all but the first do not exist and are
  writable by any process running as you. While plugins were deny-all this was inert; it is not any
  more.

## Commands that do not reach the cluster

**`kubectl exec` and `kubectl attach`**, even non-interactively. The capture proxy's lower half is
`kubectl proxy`, which refuses the pod `exec` and `attach` subresources by default. The app used to
switch that refusal off ahead of a later milestone, which meant anything that found the port could
exec into a pod as you. The override is gone, so the gate will ask you to confirm
`kubectl exec web-1 -- ls` and the proxy will then refuse it. Use your terminal.

`port-forward` is deliberately still reachable through the proxy; the gate asks before it runs.

## The kubectl binary it runs

**The service can now download one.** `GET /v1/releases` lists what dl.k8s.io publishes for your
host, `POST /v1/binaries/install` installs one, and the preferences window drives both. This is the
only outbound network call the service makes, and it happens only when you ask for it.

**Provenance is weaker than the word suggests, and nothing here changed that.** Sigstore signature
verification is still blocked upstream, so a kubectl this app installed is checked against a
checksum served from the same origin as the binary. That catches corruption and truncation; it does
not catch a compromised origin. Every new surface says so: `GET /v1/releases` carries a
`verification` block stating it in full, the install reply carries the same `provenance` sentence
the receipt will, and a test asserts the word "verified" appears nowhere in the release listing and
that the page never writes a verification claim of its own.

A kubectl found on your PATH is used as-is and the receipt says it was never verified. A kubectl
sitting in the app's cache with no install record beside it is reported as unverifiable: it will
run, but it is never preferred over your PATH.

The receipt always says which of these applies. Read it rather than assuming.

**What was measured, on macOS 27.3:** v1.37.4 fetched and installed in 1213 ms, the file and its
directory at mode 0700, no staging directory left behind, discovered as managed, and it runs.
**Gatekeeper does not block it**, and the reason is worth recording because it is not the one you
would guess: the file carries **no `com.apple.quarantine` attribute at all** — quarantine is applied
by a downloading *application* through LaunchServices, not by the kernel on write, so a binary
written by Node's `fetch` never gets it. `spctl -a -t exec` does report `rejected`, because
upstream kubectl is ad-hoc (linker-signed) rather than Developer-ID signed — but Gatekeeper only
consults that assessment for quarantined files, so it does not gate execution. Untested on Windows
and Linux.

## Which kubectl each target uses

**Per target, stored in `prefs.json`, and it survives a restart.** A target set to `latest` uses the
newest kubectl this app has installed, and the one already on your machine until there is one.
`latest` is a resolution rule, not an install trigger: nothing downloads without a click.

**A version you pin stays pinned.** If it is missing, the run is refused with 503 and a message
naming the version — it does not quietly fall back to another binary. That is the behaviour the
owner asked for and the one a skew warning depends on being true.

The receipt carries `selection`, beside `provenance`: *which* kubectl and *why that one*, in one
sentence. `provenance` is what is known about those bytes; `selection` is why those bytes.

**The skew check warns and never acts.** `POST /v1/targets/:id/skew` learns the server version by
running `kubectl version -o json` through the ordinary pipeline — gate, capture proxy, managed
kuberc, redaction — and reports whether the pair is within kubectl's ±1 minor support policy, with
the version that would fix it. Clicking that fix is a separate, explicit install.

Verified against docker-desktop (server v1.36.1): installed v1.34.13, pinned the target to it, ran
with it (receipt: "pinned to v1.34.13 for this target"), got "kubectl 1.34 is 2 minor versions
behind the server 1.36" with `fix: {minor: "1.36"}`, then re-pinned to an uninstalled version and
watched the run refuse rather than substitute. **Only ever against one local cluster** — no cloud
context, no vendor-suffixed server version, and no cluster more than two minors away in anger.

## Deprecation and admission warnings

The capture proxy now records the API server's `Warning` headers onto each wire call, which is how
a request that touched a deprecated API is reported — and also how Pod Security, validating webhooks
and field validation report back. The field is called `warnings`, not `deprecations`, because the
app does not pretend to know which kind it is carrying.

**Be clear about what this will show you on a current cluster: usually nothing.** docker-desktop
v1.36.1 serves 22 API groups and **every one of them is at `v1`**, so there is no deprecated version
to be warned about; a request to a known-deprecated path answers 404, not a warning. What actually
populates the field in practice is admission. Measured: a namespace labelled
`pod-security.kubernetes.io/warn=restricted` produces a real `Warning: 299 - "..."` on a server
dry-run create, captured whole.

Two things found while building it, both worth knowing:

- Node joins duplicate `Warning` headers with `", "`, and a real PodSecurity message contains `", "`
  inside its own quoted text — so a parser reading `headers.warning` sees three warnings where the
  server sent two, two of them cut mid-sentence. The listener reads `rawHeaders`.
- The redactor's free-text structure scrubber fires on `drop=["ALL"]`, which that same message
  contains verbatim. **kubectl's own stderr is still truncated there** — that path is unchanged and
  the scrubber is right for `kubectl logs` — but the captured header is not, because header values
  skip the document reducers. So for a warning, the wire capture is the better record of the two,
  and the Receipt's wire calls are where to read it.

## What the cluster says you can do

The command bar's verb list is no longer four words in a file. It is what the cluster in front of
you serves on the resource you selected, and what RBAC permits you there. The resource suggestions
are the types the cluster actually serves, so a custom resource appears in both without anyone
having written it down. `POST /v1/targets/:id/capabilities` is the route; the reasoning and the
measurements are in
[the decisions document](superpowers/specs/2026-12-16-capability-discovery-decisions.md).

**Verified against a real cluster, as two different identities.** docker-desktop v1.36.1, once as
`kubernetes-admin` and once as a ServiceAccount with a narrow Role, using that account's own token
in a second kubeconfig — not impersonation, which this app cannot do at all because the gate denies
`--as`. What was watched happen:

- A Role granting `get` on `pods/log` and `create` on `pods/exec` produced `kubectl logs` and
  `kubectl exec` as available, and `attach` and `port-forward` as denied and not selectable.
- A `resourceNames` rule produced `get · only only-this-one`, with `wait` denied because a
  name-scoped rule grants no `watch`, and `create` denied because `create` cannot be name-scoped.
- The same account in a namespace its Role does not cover had one capability on pods:
  `kubectl explain`, which needs no API access.
- A CRD created while the app was open was found in all four spellings kubectl accepts, with its
  `scale` subresource derived from its own schema; deleting it through the app made it disappear
  from the catalogue on the next look.
- `kubectl scale` is offered on Deployments and on that custom resource, and is not offered at all
  on Pods, ConfigMaps or Nodes.

**What it costs here: four HTTP requests on one proxy session**, about 110 ms end to end on
loopback, plus one request per group-version for subresources, on demand (1.59 MB and ~130 ms for
the core group). **That number does not transfer to a remote cluster and is not an estimate of
one** — see the open question below, which this feature does not answer.

**Not verified: any remote cluster, any pre-1.30 server, and Windows.** The route's tests live in
the `POST /v1/run` suite, which the Windows leg skips because it spawns child processes; the
capability model itself is pure, is covered by 69 tests that run on all three platforms including
CRLF input, and does no path work.

Three things measured while building it that are worth knowing, because each produced a confident
wrong answer first:

- **`kubectl api-resources` does not carry subresources.** 0 of 67 names carry a slash, in
  `-o wide` and `-o json` alike. They come from `/openapi/v3/<group-version>` instead, which is
  inside the one `--raw` prefix the gate already allows; the derivation was checked against the
  server's authoritative aggregated discovery document across every group-version on the cluster,
  68 types, zero mismatches.
- **Reading discovery out of the capture proxy's wire log works exactly once.** kubectl's own
  discovery client does negotiate the aggregated document over plain loopback HTTP, bodies and
  all — and on a warm HTTP cache the server answers `304 Not Modified` with an empty body, so the
  recorded call has nothing in it. Built on that, the feature would have worked on the machine it
  was written on and silently returned nothing afterwards.
- **An unreachable aggregated API is silent.** With an APIService whose backing Service does not
  exist, `api-resources` omitted the group, exited 0 and wrote nothing to stderr. The only signal
  is that `get --raw /apis` still advertises it, which is why that read is in the pass.

## The manifest editor

An editor tab with YAML suggestions, diagnostics and an opt-in server dry run. `POST /v1/manifest`
answers all three from the cluster's own OpenAPI documents; `POST /v1/targets/:id/manifest/dry-run`
is the one thing in the tab that reaches a cluster. The reasoning is in
[the design](superpowers/specs/2026-12-16-manifest-editor-design.md).

**Schemas are the cluster's, never bundled.** They come from `/openapi/v3`, fetched lazily, only
for the group-versions a buffer actually names, and cached under the `hash=` the server put on its
own index entry — so a CRD installed while the app is open is suggested and checked the next time
it is asked for, and nothing has to know in advance that it exists.

**Verified against a real cluster.** docker-desktop v1.36.1. `/openapi/v3` lists 47 documents, 22
of them group-versions; `api/v1` is 1.59 MB and parses to 251 schemas in 5 ms; `apis/apps/v1` is
711 KB. Cold, through the engine: 130 ms for `apps/v1`, 105 ms for the core group. Warm: 9 ms to
validate, 18 ms to complete. A broken Deployment produced four diagnostics — a missing required
`selector`, a string where an integer belongs, a value outside an enum and an unknown field —
**and `kubectl apply --dry-run=server` reported only the first one it reached and stopped**, which
is the argument for validating locally first rather than a nice-to-have. The path spelling is
byte-identical to the API server's own, `spec.template.spec.containers[0].bogusField`.

**Not verified: the approved half of the dry run against a live cluster.** The 409 refusal and its
warning were driven through the real page against docker-desktop; the run that follows a
confirmation is covered by tests with the kubectl stand-in only.

Three things measured while building it:

- **Redaction mangles schemas silently, and the retained copy is the dangerous one.** Run output
  exists as the child's own bytes and as a redacted form that is safe to store, and the document
  reducers fire on everything but `kubectl explain`. On the real `api/v1`: ConfigMap loses `data`,
  Secret loses `data` and `stringData`, three schemas lose part of their
  `x-kubernetes-group-version-kind` — Secret's becomes `{"kind":"Secret"}`, with no group or
  version left to find it by — and five descriptions are replaced wholesale. **The document still
  parses.** It is a shorter, confident, wrong answer, which is the worst shape a bug can have.
  Discovery reads `receipt.display.stdout`, and a test fails if anyone swaps them.
- **A warm HTTP cache answers `304` with an empty body.** The server's index entries carry a
  `hash=` on every URL and it is tempting to pass it through. It is used here as a cache key and
  is deliberately not sent, because an answer of "no schemas" and an answer of "nothing changed"
  would arrive identically.
- **A group-version typed into a buffer is not a path.** `foo/../..` would walk out of
  `/openapi/v3/`. Three fences: `groupVersionOf` refuses a leading slash, `openApiPathFor` builds
  the path, and nothing is fetched unless the cluster's own index listed it.

**Monaco costs about one megabyte of what you download.** Two files are concatenated out of
`monaco-editor` at build time — 3.9 MB of the package's 14 MB `min/vs`, leaving behind 8.0 MB of
web workers this app does not run and 69 languages that are not YAML. In the packaged app on
arm64: `app.asar` 3.20 → 7.06 MiB, the dmg 114.67 → 115.71 MiB. The package itself stays a
devDependency and `scripts/check-artifact.mjs` fails the build if its 94 MB ever enters the
archive.

## The flag table

The gate reads argv the way kubectl does, from a table generated from the binary's own `--help`.
kubectl defines flags per command, not globally: `-f` is `--filename` on `apply` and `--follow` on
`logs`; `-p` is `--patch` on `patch` and `--previous` on `logs`. A flat list of flag names cannot
say what a word means.

`packages/engine/src/generated/kubectl-<version>.ts` holds `(command, flag) -> arity` for every
command and subcommand. The command list comes from `kubectl __complete ""`, the only listing that
includes `help` and `options` (`kubectl --help` gives 43 commands where completion gives 45), plus a
probe for commands cobra hides from both, of which `alpha` is the only one found.

Regenerate with `npm run flags:generate -w @kubectlman/engine`. A test regenerates and diffs it
against whatever kubectl is on PATH, failing on drift within a version and skipping on a different
one. **Skipping is the weak point**: on a machine with a different kubectl, the only thing checking
the table is three literal assertions, and no CI leg installs kubectl, so "kubectl v1.36.1 is on
PATH" is a developer-laptop property rather than a pipeline guarantee.

A flag the named command does not define has no arity, and the gate asks rather than guesses.

## The open question the design rests on

The transport design assumes a proxy chain retires the cost of repeated credential-helper
invocations, about 94 per schema load, measured against a stub. **It has still never been measured
against a real EKS or GKE context, and remains open.**

Deny-all is no longer the reason. A granted plugin now runs, so the measurement has become possible
in principle — but it needs a real cloud cluster, whose helper does network work a shell script does
not, and there is none to hand. Measuring it against the stand-in would answer a question nobody
asked: the stand-in returns in microseconds, so any proxy chain "wins" against it by construction.

What can be said now, which could not be said before: each run still starts a fresh `kubectl proxy`
and stops it in `finally`, so every run pays one credential-helper round and roughly 300 ms of
startup. For a real helper that figure is a floor, not an estimate. The design names this as the
assumption the whole transport rests on, so treat it as unsettled.

## How it is installed and run

**There are installers now, and nothing is signed.** `npm run package` builds them, and a
workflow builds all three platforms on a tag. Signing and notarization are still open, and Windows
signing needs FIPS-140-2-L2 hardware keys. What that costs a user is in
[packaging.md](packaging.md).

**All three platforms build. Only the macOS build has ever been launched.** Workflow run
49776876208 produced every artifact on its own platform and the contents check passed on each leg:
two DMGs and two zips on macOS, an installer and a portable zip on Windows, and an AppImage, a deb
and an rpm on Linux. All three archives hold the same 963 entries.

The macOS one was installed and used. The arm64 `.dmg` was given the quarantine flag a browser
download carries, mounted, dragged to `/Applications`, and opened the way a user opens it. The
window came up at 1280x820, found docker-desktop, resolved `kubectl v1.36.1` at
`~/.docker/bin/kubectl` with **PATH from login-shell**, and ran `kubectl get nodes` at exit 0 in
46 ms with three wire calls and a full receipt. A second copy, launched from a directory with no
repository anywhere near it, served its own page and held no file open under the source tree.

That login-shell detail is the one worth keeping: a GUI launch inherits launchd's PATH, not your
shell's, so without that fallback the app would have found no kubectl at all for anyone whose
kubectl is not in `/usr/bin`. It is now known to work under a real LaunchServices launch on macOS,
and is untested on the other two.

**The Windows and Linux artifacts have never been launched**, here or anywhere. They were built,
downloaded, unpacked and read: the deb's payload and the Windows portable zip were both opened on
this machine and checked file by file, and their fuse wires read back. That is a statement about
the contents of a file.

What exists now is a build. `npm run build` emits `packages/engine/dist/`, and `node dist/main.js`
runs the service on plain Node with no flags — the experimental-flags path (`npm start`) is the
development path only, and nothing is packaged from it. The engine was also seen running on
Electron's bundled Node 24.23.0, so the "expected to break on a version bump" worry the README
carried is at least one major version less likely than it was.

**`npm run app` opens a real window.** Verified on macOS 27.3 with Electron 45.7.0:

- The window opens at 1280x820, titled kubectlman, showing a dark "Starting the service…" splash
  within 120 ms rather than a white rectangle. When the engine cannot start at all (its `dist/`
  moved away) the window says so in 397 ms, with the child's own error, rather than sitting on the
  splash for the 45-second start timeout.
- With no service running, it started one as a `utilityProcess` and the window loaded the workbench
  with the real docker-desktop target and the real kubectl line. Pressing Send ran
  `kubectl get pods -n kube-system` and the pod list came back, exit 0 in 45 ms, with the receipt
  showing the spliced argv, the target, the binary and three wire calls.
- With a service already running from `npm run serve`, the app attached to it on the same port,
  started no engine of its own, and left it running after it quit. Quitting an app that *did* start
  one stopped it. A second `npm start -w @kubectlman/app` exited without starting a second engine.
- The renderer has no `require`, no `process`, no `module` and no injected global. Four
  renderer-initiated navigations off the origin were blocked and `window.open` returned null.
- Every web permission the origin can ask for is denied: Notification, geolocation, clipboard-read
  and getUserMedia all refused, while `crypto.subtle` (which the page needs to compute an approval)
  still works. `http://127.0.0.1` is a secure context to Chromium, so this was askable.
- The macOS menu reads "Quit kubectlman", and Copy, Paste, Select All and Reload are present.
  Reload was pressed: the page re-read the fragment, re-authenticated and came back.
- The launch token appeared in no process's argv and in no log.

**What has not been verified about the app:**

- **It has never been opened on Windows or Linux.** No CI leg opens a window, and nobody has run
  `npm run app` on either. Everything above is a macOS result.
- **The fuses have only ever been flipped on a macOS development binary.** They are applied to a
  built binary, so there is nothing to apply them to on the other two platforms until packaging
  exists. The one measurement behind them is macOS-only too: with `RunAsNode` enabled,
  `ELECTRON_RUN_AS_NODE=1 Electron -e 'console.log(process.version)'` printed `v24.23.0`; disabled,
  it ran nothing.
- **The preferences window has only been driven in a browser, never in the Electron window.**
  Everything in it was exercised against the real service in Chromium — install, remove, pin, skew,
  all three themes, both palettes measured from computed styles rather than read off a screenshot —
  but the desktop shell loads the same page from the same origin and nobody has opened the dialog
  there. The Preferences menu item in particular is untested: it is deliberately not a privileged
  channel (it only focuses the web contents, and the page's own keydown handles `⌘,`), so the thing
  to check is that the chord reaches the page rather than being swallowed by the menu.
- **There is no automated test of the window.** Electron cannot be driven by the vitest run the
  engine uses, so `packages/app`'s 27 tests cover the discovery policy and the fuse configuration
  and stop at the Electron boundary. Everything on the Electron side of that line was verified by
  running it and reading the result, once, by hand. A regression there would be silent.
- **Nothing is packaged and nothing is signed**, so none of the properties that depend on a signed
  bundle — notarization, `OnlyLoadAppFromAsar`, asar integrity, auto-update — exists yet.

## Tests

`npm test` runs 1092 tests across 21 files covering the engine, the CLI and the desktop app's
discovery layer, including live runs against a real kubectl and a real cluster where one is present,
skipping cleanly where not. They are not a substitute for the platform runs above.

`npm run smoke` is separate and deliberately so: the tests import `src/*.ts` through vitest, so they
pass whether or not the engine can be emitted and whether or not the emitted tree carries the page.
The smoke run starts the built service as a child and checks it boots on plain Node, writes its
launch files, refuses `GET /` without a bearer, and serves the page with one.
