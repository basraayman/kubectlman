# What has and has not been verified

Every claim here was checked by running the thing. Where something was not checked, this page says
so instead of staying quiet about it.

| | Verified | Not verified |
|---|---|---|
| **Platforms** | macOS, by hand. CI green on all three. | No kubectl command has ever run on Windows. No window has opened on Windows or Linux. |
| **Clusters** | docker-desktop v1.36.1 | Any remote cluster. Any server older than 1.30. |
| **Cloud auth** | A stand-in plugin on loopback | Real EKS, GKE or AKS. No STS, OIDC, token caching or device-code prompt has ever run. |
| **Installers** | Built on all three. macOS installed from the published DMG and used. | Windows and Linux installers have never been launched by anyone. |
| **Signing** | Nothing is signed | Notarization, asar integrity and auto-update all depend on signing and none of them exists. |

If you are deciding whether to point this at a cluster you care about, the short answer is that it
is fine against a local cluster on macOS, and the first run against a cloud cluster will be the
first run anyone has done.

The mechanics behind these findings, including the three Windows path bugs and the measurements that
produced a wrong answer first, are in [engineering-notes.md](engineering-notes.md).

## Platforms

CI runs on every push on macos-15, ubuntu-24.04 and windows-2025, and all three are green. Each leg
runs `npm ci`, `npm run typecheck`, `npm test`, `npm run build` and `npm run smoke`.

`npm run smoke` starts `node dist/main.js` as a child on every leg and checks that it listens,
writes its launch files, refuses `GET /` without a bearer and serves the page with one. The service
has therefore been started on all three platforms.

**That is all the Windows leg proves.** `run.test.ts` skips every test on Windows and `proxy.test.ts`
skips 23 of 36, so the Windows leg exercises no kubectl child, no capture proxy and no end-to-end
run. The service boots there; nothing has ever run a command there. Unskipping those two files is
the highest-value work left, and it is not a fixture job, because they spawn `#!/bin/sh` stand-ins.

Only macOS has been exercised by hand, with Node 22, kubectl v1.36.1 and a local docker-desktop
cluster.

## Authentication to clusters

Exec credential plugins work once you grant them, and have never run against a real cloud cluster.

A kubeconfig user with an `exec` block names a binary kubectl runs to mint a credential. The managed
kuberc is `credentialPluginPolicy: DenyAll` on a fresh install, so nothing runs until you say so:

```
kubectlman plugins                  # what is needed, what it resolves to, what granting means
kubectlman plugins grant aws
```

The kuberc is written per run with only the plugin that run's target needs, so a run against
docker-desktop carries `DenyAll` even while `aws` is granted for an EKS context.

Measured against kubectl v1.36.1, with a stand-in plugin that prints a valid `ExecCredential` and
logs each invocation:

- Before the grant, a run fails with kubectl's own `policy set to "DenyAll"` and the plugin does not
  execute. After the grant the same run succeeds, exit 0, four recorded wire calls.
- The credential the plugin minted reached a local API server and appeared in none of the receipt,
  the recorded calls, the run history, or the history files on disk.
- Revoking restores the refusal and the plugin stops running.
- The allowlist matches `command` only. An entry with deliberately wrong `args` still ran the
  plugin. kubectl resolves both the kubeconfig's command and the allowlist entry through PATH and
  compares exactly: the same basename elsewhere does not match, symlinks are not followed, and there
  is no prefix or glob matching.
- An empty or non-normalised allowlist entry is a global failure, not a bad grant. kubectl refuses
  the whole kuberc and exits 1 on every invocation carrying it, `kubectl version --client` included.
  The grant store refuses to write one and drops one that a hand-edited file carries.

**What cannot be measured from here is a real EKS, GKE or AKS context.** There is no cloud cluster
to test against. The stand-in is a shell script on loopback: no STS, no OIDC, no token caching, no
device-code prompt, no 2-second cold start. Treat the first run against a real cloud cluster as
untested, because it is.

Clusters that authenticate with a client certificate or a static token need no grant at all, which
covers docker-desktop, kind and minikube.

Three smaller findings:

- Revoking a grant leaves the `kuberc-<hash>` file that allowlist was written to sitting in the data
  directory. It is inert, because the path a run uses is derived from the current grants every time
  and the gate refuses `--kuberc` for every caller, but it is a file describing a permission you
  withdrew and nothing deletes it yet.
- An interactive helper (`interactiveMode: Always`) runs with no terminal, so a helper that needs to
  prompt fails rather than asking. The report and the consent text both say so.
- npm's injected `node_modules/.bin` entries are stripped from the resolved PATH. `npm start`
  prepends one per directory up to the filesystem root; all but the first do not exist and are
  writable by any process running as you. This was inert while plugins were deny-all. It is not now.

## Commands that do not reach the cluster

`kubectl exec` and `kubectl attach`, even non-interactively. The capture proxy's lower half is
`kubectl proxy`, which refuses the pod `exec` and `attach` subresources by default. The app used to
switch that refusal off ahead of a later milestone, which meant anything that found the port could
exec into a pod as you. The override is gone, so the gate will ask you to confirm
`kubectl exec web-1 -- ls` and the proxy will then refuse it. Use your terminal.

`port-forward` is deliberately still reachable through the proxy, and the gate asks before it runs.

## The kubectl binary it runs

`GET /v1/releases` lists what dl.k8s.io publishes for your host, `POST /v1/binaries/install`
installs one, and the preferences window drives both. This is the only outbound network call the
service makes, and it happens only when you ask for it.

**Provenance is weaker than the word suggests.** Sigstore signature verification is blocked
upstream, so a kubectl this app installed is checked against a checksum served from the same origin
as the binary. That catches corruption and truncation. It does not catch a compromised origin. Every
surface says so: `GET /v1/releases` carries a `verification` block stating it in full, the install
reply carries the same `provenance` sentence the receipt will, and a test asserts that the word
"verified" appears nowhere in the release listing.

A kubectl found on your PATH is used as-is and the receipt says it was never verified. A kubectl in
the app's cache with no install record beside it is reported as unverifiable: it runs, but it is
never preferred over your PATH. The receipt always says which of these applies.

Measured on macOS 27.3: v1.37.4 fetched and installed in 1213 ms, the file and its directory at mode
0700, no staging directory left behind, discovered as managed, and it runs. Untested on Windows and
Linux.

**Gatekeeper does not block it, for a reason that is not the obvious one.** The file carries no
`com.apple.quarantine` attribute at all, because quarantine is applied by a downloading
*application* through LaunchServices rather than by the kernel on write, so a binary written by
Node's `fetch` never gets one. `spctl -a -t exec` does report `rejected`, because upstream kubectl
is ad-hoc signed rather than Developer-ID signed, but Gatekeeper only consults that assessment for
quarantined files.

## Which kubectl each target uses

Per target, stored in `prefs.json`, and it survives a restart. A target set to `latest` uses the
newest kubectl this app has installed, and the one already on your machine until there is one.
`latest` is a resolution rule, not an install trigger: nothing downloads without a click.

A version you pin stays pinned. If it is missing, the run is refused with 503 and a message naming
the version, rather than quietly falling back to another binary.

The receipt carries `selection` beside `provenance`. `provenance` is what is known about those
bytes; `selection` is why those bytes.

The skew check warns and never acts. `POST /v1/targets/:id/skew` learns the server version by
running `kubectl version -o json` through the ordinary pipeline (gate, capture proxy, managed
kuberc, redaction) and reports whether the pair is within kubectl's ±1 minor support policy, with
the version that would fix it. Clicking that fix is a separate, explicit install.

Verified against docker-desktop (server v1.36.1): installed v1.34.13, pinned the target to it, ran
with it (receipt: "pinned to v1.34.13 for this target"), got "kubectl 1.34 is 2 minor versions
behind the server 1.36" with `fix: {minor: "1.36"}`, then re-pinned to an uninstalled version and
watched the run refuse rather than substitute. **Only ever against one local cluster**, with no
cloud context and no vendor-suffixed server version.

## Deprecation and admission warnings

The capture proxy records the API server's `Warning` headers onto each wire call. That is how a
request touching a deprecated API is reported, and also how Pod Security, validating webhooks and
field validation report back. The field is called `warnings`, not `deprecations`, because the app
does not pretend to know which kind it is carrying.

**On a current cluster this will usually show you nothing.** docker-desktop v1.36.1 serves 22 API
groups and every one of them is at `v1`, so there is no deprecated version to warn about, and a
request to a known-deprecated path answers 404 rather than a warning. What populates the field in
practice is admission. Measured: a namespace labelled `pod-security.kubernetes.io/warn=restricted`
produces a real `Warning: 299 - "..."` on a server dry-run create, captured whole.

## What the cluster says you can do

The command bar's verb list is what the cluster in front of you serves on the resource you selected,
and what RBAC permits you there. The resource suggestions are the types the cluster actually serves,
so a custom resource appears in both without anyone having written it down.
`POST /v1/targets/:id/capabilities` is the route; the reasoning and the measurements are in
[the decisions document](superpowers/specs/2026-12-16-capability-discovery-decisions.md).

Verified against a real cluster as two different identities: docker-desktop v1.36.1, once as
`kubernetes-admin` and once as a ServiceAccount with a narrow Role, using that account's own token
in a second kubeconfig. Not impersonation, which this app cannot do at all, because the gate denies
`--as`. What was watched happen:

- A Role granting `get` on `pods/log` and `create` on `pods/exec` produced `kubectl logs` and
  `kubectl exec` as available, and `attach` and `port-forward` as denied and not selectable.
- A `resourceNames` rule produced `get · only only-this-one`, with `wait` denied because a
  name-scoped rule grants no `watch`, and `create` denied because `create` cannot be name-scoped.
- The same account in a namespace its Role does not cover had one capability on pods:
  `kubectl explain`, which needs no API access.
- A CRD created while the app was open was found in all four spellings kubectl accepts, with its
  `scale` subresource derived from its own schema. Deleting it through the app made it disappear
  from the catalogue on the next look.
- `kubectl scale` is offered on Deployments and on that custom resource, and not at all on Pods,
  ConfigMaps or Nodes.

It costs four HTTP requests on one proxy session, about 110 ms end to end on loopback, plus one
request per group-version for subresources, on demand (1.59 MB and about 130 ms for the core group).
**That number does not transfer to a remote cluster and is not an estimate of one.**

**Not verified: any remote cluster, any pre-1.30 server, and Windows.** The route's tests live in
the `POST /v1/run` suite, which the Windows leg skips because it spawns child processes. The
capability model itself is pure, is covered by 69 tests that run on all three platforms including
CRLF input, and does no path work.

## The open question the design rests on

The transport design assumes a proxy chain retires the cost of repeated credential-helper
invocations, about 94 per schema load, measured against a stub. **It has never been measured against
a real EKS or GKE context, and remains open.**

Deny-all is no longer the reason. A granted plugin now runs, so the measurement is possible in
principle, but it needs a real cloud cluster whose helper does network work a shell script does not,
and there is none to hand. Measuring against the stand-in would answer a question nobody asked: it
returns in microseconds, so any proxy chain wins against it by construction.

What can be said is that each run still starts a fresh `kubectl proxy` and stops it in `finally`, so
every run pays one credential-helper round and roughly 300 ms of startup. For a real helper that
figure is a floor, not an estimate.

## How it is installed and run

**There are installers and nothing is signed.** `npm run package` builds them and a workflow builds
all three platforms on a tag. v0.1.0 is published as a pre-release with ten assets: two DMGs and two
zips for macOS, an installer and a portable zip for Windows, an AppImage, a deb and an rpm for
Linux, and a checksum file. Signing and notarization are open, and Windows signing needs
FIPS-140-2-L2 hardware keys. What that costs a user is in [packaging.md](packaging.md).

**All three platforms build. Only the macOS build has ever been launched.** The contents check
passed on each leg and all three archives hold the same 963 entries.

The published macOS DMG was downloaded, checksummed against the published file, given the quarantine
flag a browser download carries, mounted, dragged to `/Applications` and opened the way a user opens
it. The window came up at 1280x820, found docker-desktop, resolved `kubectl v1.36.1` at
`~/.docker/bin/kubectl` with **PATH taken from a login shell**, and ran `kubectl get nodes` at exit
0 in 46 ms with three wire calls and a full receipt. A second copy, launched from a directory with
no repository anywhere near it, served its own page and held no file open under the source tree.

That login-shell detail matters: a GUI launch inherits launchd's PATH, not your shell's, so without
that fallback the app would find no kubectl at all for anyone whose kubectl is not in `/usr/bin`. It
is known to work under a real LaunchServices launch on macOS and is untested on the other two.

**The Windows and Linux artifacts have never been launched**, here or anywhere. They were built,
downloaded, unpacked and read: the deb's payload and the Windows portable zip were both opened on
this machine and checked file by file, and their fuse wires read back. That is a statement about the
contents of a file, not about a running program.

`npm run build` emits `packages/engine/dist/`, and `node dist/main.js` runs the service on plain
Node with no flags. The experimental-flags path (`npm start`) is the development path only, and
nothing is packaged from it. The engine has also been seen running on Electron's bundled Node
24.23.0.

## Tests

`npm test` runs 1092 tests across 21 files covering the engine, the CLI and the desktop app's
discovery layer, including live runs against a real kubectl and a real cluster where one is present,
skipping cleanly where not. They are not a substitute for the platform runs above.

`npm run smoke` is separate and deliberately so. The tests import `src/*.ts` through vitest, so they
pass whether or not the engine can be emitted and whether or not the emitted tree carries the page.
The smoke run starts the built service as a child and checks that it boots on plain Node, writes its
launch files, refuses `GET /` without a bearer, and serves the page with one.
