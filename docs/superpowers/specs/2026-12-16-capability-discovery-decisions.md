# Capability discovery: what was decided, and what the cluster actually said

**Status:** built, 16 December 2026. Companion to
[the design](2026-12-16-capability-discovery-design.md), which set the goals and the anti-goals
and left five questions to whoever built it. This answers those five, records three places the
design turned out to be wrong, and says plainly what is still unverified.

Everything measured here is against the one cluster available: **docker-desktop, server v1.36.1,
kubectl v1.36.1, on loopback**. Where a number would not transfer to a remote cluster, it says so.

## What it costs, through this app

A complete pass is **four HTTP requests on one proxy session**:

| read | requests | what it answers |
|---|---|---|
| `kubectl api-resources -o json` | 2 | every type the server serves, its API verbs, its scope |
| `kubectl get --raw /apis` | 1 | every group the server advertises, reachable or not |
| `kubectl auth can-i --list -n <ns>` | 1 | what RBAC permits this user in one namespace |

and one more, **on demand, per group-version**, for subresources:

| `kubectl get --raw /openapi/v3/<group-version>` | 1 | every type's subresources in that group-version |

Measured end to end through `POST /v1/run`, so these include the gate, the proxy chain, redaction
and the receipt: `api-resources -o json` 60 ms (35 ms in the child), `auth can-i --list` 52 ms,
`get --raw /apis` ~50 ms, `get --raw /openapi/v3/api/v1` 127 ms for 1.59 MB, and
`/openapi/v3/apis/apps/v1` 73 ms for 0.71 MB. A warm page answer is ~1.4 ms.

**None of this transfers to a remote cluster and it is not an estimate of one.** Two round trips
on loopback says nothing about two round trips plus TLS plus a credential-helper invocation.
`docs/status.md` already records that each proxy session costs roughly 300 ms plus one helper
round on a context that has one, and that figure has never been measured against a real EKS or
GKE context either. Sharing one session across the pass is what keeps that cost paid once rather
than three times; it does not make the cost known.

## The five questions the design left open

### 1. Caching and invalidation

**Decided: an in-memory cache keyed by (target, namespace, kubectl binary), a ten-minute TTL, an
explicit refresh, and invalidation on any command the gate did not classify as a plain read.**

Ten minutes because that is kubectl's own discovery TTL, so this app does not invent a second
freshness policy for the same data.

Not kubectl's cache on disk, and that is a measured decision rather than a preference. That cache
is keyed by server URL (`~/.kube/cache/discovery/127.0.0.1_18099/…`), and every run of this app
points kubectl at a fresh loopback port with a fresh session secret, so **it never hits for us**.
Reusing it would mean reading a directory kubectl writes for a URL that no longer exists.

The binary is in the key because a per-target kubectl can be changed in the preferences window
while the app is open, and a different kubectl can report a different catalogue.

A TTL alone is not enough and the design said so: a CRD installed or a RoleBinding bound while the
app is open changes the answer immediately. The service sees every command that could do either,
so it drops the target's cached answer whenever `classify()` did not return `allow`. That is
deliberately coarse — working out which writes can alter a catalogue would be a second model of
what commands do — and the only cost of being coarse is one more pass. **Invalidation can only
drop an answer, never add one, so it cannot widen anything.**

Verified live: with the answer warm, `kubectl get ns` through the app left it warm, `kubectl label
namespace …` dropped it, and deleting a CRD through the app made the next look return 67 types
instead of 68 with no refresh asked for and no TTL wait.

### 2. The two shapes of `auth can-i --list`

**Decided: `unrestricted` is its own shape, not a rules list that happens to contain a wildcard.**

An administrator's answer is `*.*  []  []  [*]`. Rendering that as a narrowing produces the
design's third anti-goal directly: four hundred rows for exactly the population most likely to
open the feature first. Named as unrestricted, the permission dimension simply stops narrowing,
the catalogue does the work, and the line in the UI is one sentence: *RBAC does not narrow what
you may do here.*

There is a third shape the design did not name and it matters more than it looks: **`unknown`**.
A permission list that could not be read — the command failed, the output did not parse — is
never reported as permitted. An unreadable answer must not read as a yes.

The scoped shape is parsed by **bracket matching, not by splitting on whitespace**. Two properties
of kubectl's real output make whitespace splitting wrong: the verb column is a space-separated
list *inside* its brackets (`[get list watch patch]`), and a non-resource row's first column is
empty, so word position does not determine column. A row that still does not match is counted in
`unparsed` and reported, because "I read 9 of 31 rows" and "I read all 31" must not look the same.

Two RBAC rules are encoded because getting either wrong is a false positive:

- **A rule with `resourceNames` grants no collection verb.** A collection request carries no name
  to match, and `create` cannot be name-restricted at all. Treating such a rule as granting `list`
  would offer `kubectl get secrets` to someone who may read exactly one Secret.
- **RBAC is additive.** A broad rule beside a name-scoped one grants the broad thing. Reporting
  the narrower would hide a capability the user has.

### 3. Remote-cluster cost

**Not decided, because it is not measured.** See above. It is stated as unmeasured in the code,
in `docs/status.md` and here, and no number in this repository should be read as an estimate of it.

### 4. Partial discovery

**Decided: compare what `api-resources` returned against what `/apis` advertises, and name the
difference.**

This needed measuring, because what kubectl actually does is worse than the design assumed. With
an APIService whose backing Service does not exist, `kubectl api-resources` **omitted the group,
exited 0 and wrote nothing at all to stderr**. The design says "kubectl prints a warning and
continues"; under aggregated discovery it does not. The aggregated document marks the group's
version `freshness: Stale` with no resources, and kubectl drops it silently.

So the difference between the two lists is the only evidence this app can get. Measured with the
broken APIService in place: `api-resources` returned 67 resources across 20 named groups, and
`get --raw /apis` listed 21. That one group is named in the answer's `notes`, which the page shows
in the left rail beside the kubeconfig's own warnings.

That is the whole reason `get --raw /apis` is in the pass at all. It answers nothing on its own —
`get --raw` does not send the aggregated `Accept` header, so it returns the legacy `APIGroupList`
with group names and no resources. Group names are exactly what is needed.

### 5. Namespace scope

**Decided: one namespace at a time — because kubectl offers nothing else.**

`kubectl auth can-i --list -A` is not a thing: *"list option can't be specified with neither
quiet, all-namespaces nor subresource options"*. The namespace defaults to the target's own,
the caller may name another, and the cache is keyed by it. Verified live against the scoped
ServiceAccount: in its own namespace it had nine capabilities on pods, and in `default`, where
its Role does not apply, it had one — `kubectl explain`, which needs no API access at all.

## Where the design was wrong

The design asked for this to be flagged. Three things, in order of how much they changed the
build.

**1. `api-resources` does not carry subresources, so source 2 is not "the same discovery
document".** The design says the subresources come "from the same discovery document" as the
types, and shows `pods/attach pods/binding pods/exec …`. That shape is the raw aggregated
document's. `kubectl api-resources` filters subresources out entirely — measured: **0 of 67
names carry a slash**, in `-o wide` and `-o json` alike, and v1.36.1 has no flag to include them.
The subresources had to come from somewhere else, which is most of the work in this change.

**2. The wire log looks like the obvious source and is not.** The capture proxy records every
response body, and kubectl's own discovery client *does* negotiate aggregated discovery over plain
loopback HTTP — verified against a recording forwarder: both `/api` and `/apis` came back as
`APIGroupDiscoveryList`, complete with subresources, 7 KB and 18 KB. It would have been two
requests and one process for everything.

It does not work. **With a warm HTTP cache the server answers `304 Not Modified` with an empty
body**, so the recorded wire call has no body to read. Measured: cold, two 200s with bodies; warm,
same cache directory and same URL, two 304s with zero bytes. A feature built on it would work on
the machine it was written on and silently return nothing later — which is precisely the failure
mode this project has been bitten by repeatedly. It is not used.

What is used instead is `/openapi/v3/<group-version>`, which is inside the one unbounded `--raw`
prefix the gate already allows. A type's subresources are exactly the segments following
`/{name}/` in its path list. That derivation was checked against the authoritative aggregated
discovery document **across every group-version on the cluster: 68 types, zero mismatches**. The
seven types with no entry at all were the create-only ones (`bindings`, the review types), whose
true subresource list is empty.

**3. "The mapping from subresource to kubectl verb is small and hand-written" is true, and the
hand-written part is more dangerous than the design implies.** Every row of it is a claim that can
be wrong in the false-positive direction, and two rows were wrong — both caught by running against
a real scoped ServiceAccount rather than by a test:

- `events` was modelled as needing `list` on the selected type. `kubectl events` lists Event
  objects: what it needs is `list` on `events`, and nothing at all on the type selected. It was
  reported available on `nodes` and unavailable on `secrets`, both read off the wrong resource.
- `rollout` was modelled as `get` + `patch` on the selected type. `kubectl rollout` dispatches on
  a closed set of kinds (Deployment, DaemonSet, StatefulSet) and errors on anything else, and
  nothing in discovery says which those are — DaemonSet has no `scale`, ReplicaSet has one and is
  not supported. A live run offered `kubectl rollout` on a Pod.

Both are gone, alongside `expose`, `autoscale`, `drain`, `cordon` and `taint`, which were excluded
from the start for the same reason. The table now holds only verbs whose requirement is a property
of the type selected.

The design's central cost claim was **right**, and it held through this app's proxy chain:
complete type discovery is two HTTP requests because aggregated discovery is GA, and a cluster
with hundreds of CRDs costs the same two. Both measurement traps it records are real, and the
`get --raw /apis` one is now load-bearing rather than a hazard.

## Why the parse reads the verbatim stream

Every read in the pass goes through the ordinary run pipeline, so its receipt is stored with the
redacted stdout like any other command's. The PARSE, though, reads `display.stdout` — the bytes
kubectl wrote — and that needs stating, because reaching for the retained copy instead looks like
the safer choice and is not.

`redactText` skips its document reducers only for a documentation verb, and the gate counts
exactly one (`explain`). Everything discovery runs is therefore reduced, and measured on this
cluster the reduction is severe: `api-resources -o json` came back as **65 resource types instead
of 67**, and `auth can-i --list` went from 2,007 bytes to **524**. Neither fails. Both parse into
a plausible, smaller, wrong answer — and a capability ruled out by a row that redaction removed is
a false negative with nothing on screen to say so. `skew.ts` reaches for `display.stdout` for the
same reason and says so at its call site; this follows that precedent rather than inventing one.

The protection is not that the bytes were cleaned. It is that **nothing unredacted is persisted
or shown**: the verbatim bytes live in memory for the length of the parse, the receipt on disk
holds the redacted copy, what leaves the route is structured fields validated one at a time, and
free text in a note comes from the redacted stderr instead. Three tests in `capabilities.test.ts`
measure the damage, so the reason is pinned by something that fails rather than by a comment.

## What the gate decides, and what this does not

`Capability.effect` is `classify()`'s own verdict on a representative argv. It is not a second
table — a table here would drift from the gate, and a `delete` would end up rendering like a
`get`. It is **advisory**: the gate classifies the real argv again when the command is sent, and
that is the decision. A capability marked permitted that turns out to need confirmation still
gets the confirmation.

Nothing in discovery widens the gate, and nothing added here can. The one place discovery touches
the run path is cache invalidation, which only ever deletes a cached answer.

Two gate properties this feature leans on rather than changes:

- `--as` and `--as-group` are **denied flags**, so this app cannot answer for an identity other
  than the target's own. The capture proxy also strips `Impersonate-*` on the way out. Discovery
  therefore always reports the real user of the selected target, which is the only honest answer.
- `--raw` paths outside the gate's allowlist are **confirmed, not allowed**. `get --raw /api/v1`
  would have carried the subresources directly and is not available, and widening the allowlist to
  a group-version prefix was not a trade this feature got to make. `/openapi/v3/` already being
  allowed is what made the fourth source possible.

## Verified, and not

**Verified against a real cluster, twice over — as `kubernetes-admin` and as a ServiceAccount with
a narrow Role, using a real token in a second kubeconfig, not impersonation:**

- The headline claim. The scoped user's Role grants `get` on `pods/log` and `create` on
  `pods/exec`; `kubectl logs` and `kubectl exec` were reported available, and `attach` and
  `port-forward`, which the Role does not name, were reported denied.
- A custom resource with no code written about it. A CRD with `status` and `scale` subresources
  was found in all four spellings kubectl accepts (`widgets`, `wi`, `Widget`,
  `widgets.capdisc.kubectlman.test`), its subresources derived from its own OpenAPI document, and
  `kubectl scale` offered on it.
- The false positive the fourth source exists to kill: `kubectl scale` is offered on Deployments
  and on the custom resource, and is **not offered at all** on Pods, ConfigMaps or Nodes.
- `resourceNames`: on `secrets`, `get` and `describe` were reported permitted *and confined to
  `only-this-one`*, `wait` denied (it needs `watch`), and `create` denied.
- Partial discovery, with a deliberately unreachable APIService.
- Cache invalidation, including a CRD deleted through the app disappearing from the catalogue on
  the next look.

**Not verified:**

- **Any remote cluster.** Nothing here has been run against EKS, GKE, AKS or any cluster behind
  TLS and a credential helper. The cost is unmeasured and the credential-helper interaction with a
  shared session is untested.
- **A pre-1.30 server**, where `/apis` returns the legacy shape to kubectl's own discovery client
  and kubectl falls back to one request per group-version. The catalogue should be unaffected
  (`api-resources -o json` prints the same thing) but the request count would not be two.
- **Windows.** The route's tests are in the `POST /v1/run` suite, which the Windows CI leg skips
  because it spawns child processes. The capability model itself is pure and its 69 tests run on
  all three platforms, CRLF input included; nothing in this change does path work.
- **An aggregated API that is reachable but slow**, and a cluster large enough to pass the
  10,000-entry cap or the 4 MiB body cap.
- **Subresource verbs on a subresource the server serves but whose own verbs differ from the
  hand-written table's claim.** The OpenAPI derivation establishes that a subresource exists; the
  API verb each kubectl verb needs on it is still a claim in the table, not something read from
  the cluster.

## What is deliberately not here

- **No cluster browser.** The tree panel already lists what exists; this answers what can be done.
- **No probing.** Nothing runs a command to find out whether it would work. Every answer comes
  from a read the user could have typed themselves.
- **No eager fetch of every group-version's schema.** 1.59 MB for the core group alone; fetching
  all 21 on a cluster switch is the "slow enough to turn off" anti-goal.
