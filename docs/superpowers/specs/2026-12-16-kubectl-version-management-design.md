# kubectl version management, per-target binaries, and preferences

**Status:** implemented in this branch
**Design authority:** [kubectlman design](2026-12-15-kubectlman-design.md), goal 5 and *Security*
**Owner decisions this implements:** bootstrap with whatever kubectl is present; per target; new
targets default to the latest release; a version the user has set stays set; warn on skew rather
than act; preferences covers kubectl, appearance, and storage and history.

## What existed, and what was actually missing

`download.ts` already fetched and installed a release, and `binaries.ts` already discovered,
recorded and re-verified one. **None of it was reachable**: the service exposed `GET /v1/binaries`
and nothing else, so the UI could list what it discovered and could neither install nor choose.
That gap — not the download machinery — is what this work closes.

## Corrections to the brief that shaped this

### 1. There is no cosign verification, and the UI must not imply there is

The brief described `installRelease()` as verifying "cosign signature verification against a pinned
identity and issuer". It does not. `verify.ts` ships exactly one verifier, `Sha256Verifier`, whose
own comment says so: *"Signature verification is not performed, so the signature state is always
'unavailable': this is honest, not a pass."* `sigstore-limitation.test.ts` is an upstream tripwire
recording why — Kubernetes publishes detached cosign artifacts with no Rekor bundle, and
`@sigstore/verify` 4.1.5 cannot verify that shape safely.

This matters because installing is the act this work makes reachable. **Every new surface states
`signature: unavailable` and says what a checksum from the same origin as the binary does and does
not prove.** The install route returns what it verified rather than a boolean, and the preferences
window renders that verbatim. Nothing here says "verified".

`docs/status.md` and `SECURITY.md` were already honest about this. The new surfaces match them.

### 2. "Latest" means `stable.txt`. It does not mean `latest.txt`

Measured against dl.k8s.io on 2026-12-16:

```
stable.txt        v1.37.4
latest.txt        v1.39.0-alpha.0
stable-1.34.txt   v1.34.13
stable-1.99.txt   404
```

`latest.txt` is a **pre-release alpha**. Mapping the owner's word "latest" onto it would install an
alpha onto a workstation, and `installRelease`'s own `/^v\d+\.\d+\.\d+$/` allowlist would then
refuse the version it had just been told to fetch. **"Latest" resolves to `stable.txt`
throughout**, and `latest.txt` is not offered at all.

### 3. Node's `headers.warning` is ambiguous, so the proxy reads `rawHeaders`

Node joins duplicate `Warning` headers with `", "` in `IncomingMessage.headers`. Kubernetes
admission warnings **contain `", "` inside the quoted text** — measured:

```
Warning: 299 - "would violate PodSecurity \"restricted:latest\": allowPrivilegeEscalation != false
(container \"c\" must set securityContext.allowPrivilegeEscalation=false), unrestricted
capabilities (container \"c\" must set securityContext.capabilities.drop=[\"ALL\"]), ..."
```

So splitting the joined value on `", "` shreds one warning into four. `rawHeaders` keeps each
header line separate (verified), and that is what the capture listener reads.

## What a real cluster actually sends

The brief asked this to be verified rather than assumed. Against docker-desktop, server v1.36.1:

- **No API deprecation warnings are reachable on this cluster.** `kubectl api-versions` lists 22
  groups and **every one is at `v1`** — there is no `v1beta1` served, so there is nothing to be
  warned about. A request to a known-deprecated path (`flowcontrol.apiserver.k8s.io/v1beta3`)
  answers `404 NotFound`, not a warning.
- **Admission warnings are live and are the same mechanism.** A namespace labelled
  `pod-security.kubernetes.io/warn=restricted` produces a real `Warning: 299 - "..."` response
  header on a server dry-run create, measured through `kubectl proxy` with curl, and `kubectl`
  prints the same text to its own stderr.

So the header is worth capturing, but **the honest claim is narrower than "shows you deprecated
APIs"**: on a current single-version cluster the field will usually be empty, and what populates it
in practice is admission — Pod Security, validating webhooks, and the apiserver's own field
warnings. The receipt labels it `warnings`, not `deprecations`, for that reason.

## The workflow

### Bootstrapping

A kubectl must already exist to learn a server's version, because the design keeps credentials with
kubectl rather than speaking to the API server directly, and that does not change. `kubectl version`
tolerates very wide skew, so **any discovered binary is enough to learn a server's version** — after
which a matching one can be installed and selected. This is the owner's decision and it is what
makes the first run possible on a machine with no managed install.

### Choosing, per target

A target is `(context, namespace, server)` derived from kubeconfig and keyed by `Target.id`, which
is the context name. The choice is stored beside it in preferences rather than on the target, because
targets are re-derived from kubeconfig on every read and a choice written into one would not survive
the next `aws eks update-kubeconfig`.

```ts
type BinaryChoice =
  | { kind: 'latest' }                    // newest installed managed binary, else bootstrap
  | { kind: 'version'; version: string }  // pinned to one managed install
  | { kind: 'path'; path: string };       // pinned to one discovered binary, PATH included
```

**`latest` is a resolution rule, not an install trigger.** This reconciles the two owner decisions
that otherwise collide — "new targets default to the latest release" and "installing is explicit".
A target on `latest` uses the newest binary this app has installed; if there is none it falls back
to the bootstrap pick and says so, and the preferences window offers the install rather than
performing one. Nothing downloads without a click.

**A pinned version never moves.** `{ kind: 'version' }` and `{ kind: 'path' }` are only ever changed
by the user. If a pinned version is not installed, the run does not silently fall back to another
binary — resolution reports the miss and the target's row says what is missing. Falling back
quietly is the one behaviour "no silent changes, ever" rules out.

### Why that one: the receipt

`Receipt.selection` carries the choice that was in force and one sentence saying why this binary ran:

```
selection: { choice: {kind:'latest'}, reason: 'newest binary this app installed (v1.37.4)' }
selection: { choice: {kind:'version',version:'v1.34.13'}, reason: 'pinned to v1.34.13 for this target' }
selection: { choice: {kind:'latest'}, reason: 'no managed install yet, so the bootstrap pick was used' }
```

This is a separate field from `provenance`, deliberately. `provenance` answers *what is known about
these bytes*; `selection` answers *why this binary and not another*. Collapsing them would let a
pinned-and-verified install read the same as an accidental one. `storable()`'s field allowlist is
extended by hand, which is the designed behaviour — a new `Receipt` field is a compile error there
until someone decides whether it may be stored.

### Skew

kubectl supports a server within **one minor version** either way. `checkSkew()` is a pure function
over two `gitVersion` strings and returns a verdict plus a message; the route that calls it learns
the server version by running `kubectl version -o json` through the ordinary run pipeline, so the
gate, the capture proxy and redaction all apply and `version` is already on the read allowlist.

It **warns and offers; it never installs.** The verdict names the version that would fix it — the
server's own minor at its latest patch, which is exactly what `stable-1.<minor>.txt` answers — and
the user clicks it or does not.

Pre-release and vendor-suffixed versions (`v1.39.0-alpha.0`, `v1.30.5-eks-1234`) parse for their
major and minor and are compared on those; the patch and suffix are ignored, because the support
policy is stated in minors.

### Installing

`POST /v1/binaries/install` is the only network-touching route in the service, and it is explicit,
reports what it verified, and leaves nothing behind on failure — the last of those it already got
for free, because `installRelease` stages into a private temp directory inside the cache and
atomically renames, and the `finally` removes the staging directory on every path.

Two things this adds:

- **One install at a time**, per version, in-process. Two concurrent installs of the same version
  would race on the staging-to-destination rename; `wx` would make one of them fail with a
  confusing `EEXIST` rather than a refusal. The route serialises them instead.
- **Re-discovery afterwards.** `main.ts` discovers binaries once at launch because each candidate
  costs a `kubectl version --client` child. An install invalidates that, so the route refreshes the
  cached report rather than leaving the UI to poll a list that cannot change.

Removal deletes `<cacheDir>/<version>/` and nothing else. It refuses a version that is not
`/^v\d+\.\d+\.\d+$/`, for the same reason the install does — it becomes a path segment.

## Preferences

Three areas, which is what the owner picked:

- **kubectl** — the per-target choice, what is installed, what is available, install and remove.
- **Appearance** — light, dark, follow the system.
- **Storage and history** — where data lives, how many runs are kept, and clearing history.

**It is a dialog in the page, not a second Electron window.** The window is a front end onto the
same service and is given nothing the browser is not; it has **no preload**, deliberately, so there
is no bridge for a native window to tell the page to open a panel. A dialog in the page works in both
front ends from one implementation and keeps that property. The Electron menu gets a Preferences
item that is a no-op reminder of the in-page control rather than a privileged channel.

Appearance is a `data-theme` attribute on `<html>` driving CSS custom properties, with `system`
reading `prefers-color-scheme`. It is applied before the first paint from the prefs fetch; the
inline bootstrap style in `index.html` stays dark because it is replaced within one round trip.

`keep` (runs retained) is validated into `[1, MAX_KEEP]` and is read by `prune()` on every write,
so lowering it takes effect on the next run rather than at a restart.

## Security posture: nothing here weakens the model

- The install route is behind the same bearer, `Host` and `Origin` checks as every other route.
- `assertTrustedUrl` still pins `dl.k8s.io`; the release listing uses the same `get()` and therefore
  the same host pin, size cap and timeout. **No GitHub API call was added**, which would have been
  the easy way to list releases and would have introduced a second trusted origin.
- A `Warning` header is **attacker-influenceable text from a server**. It is redacted through
  `redactText` with the same literals as the body, reaches the DOM through `textContent` like all
  command output, and is never rendered as markup.
- Preferences hold no credential. The file is `0600` beside the token, because it names paths.
- The install route does not accept a URL, a path, or an architecture from the caller — only a
  version string matched against an allowlist. The os/arch are the host's, resolved server-side.

## What is deliberately not here

- **Signature verification**, which is blocked upstream. When sigstore-js fixes the zero-threshold
  path, `sigstore-limitation.test.ts` starts failing and that is the signal.
- **Auto-update of a pinned version.** The owner asked to "warn with upgrades"; the skew warning is
  the measured half. A "a newer patch of your pinned minor exists" notice is a small addition on top
  of the channel listing and is not built here.
- **Removing the binary a target is pinned to** is refused rather than cascading into a choice
  change, because changing a user's pin on their behalf is the thing they said not to do.
