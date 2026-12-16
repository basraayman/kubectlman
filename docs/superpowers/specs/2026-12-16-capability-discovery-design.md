# Capability discovery: working backward from the cluster

**Status:** BUILT, 16 December 2026. The goals, non-goals and anti-goals below are what it was
built to, and they held. Three claims in it did not survive contact with the cluster and are
corrected in place, marked **Correction**; what was decided about the five open questions is in
[the decisions document](2026-12-16-capability-discovery-decisions.md) beside this one.

**Status when written:** design, not built. Written 16 December 2026 alongside the Electron app work.
**Relationship to the main design:** an addition to
`2026-12-15-kubectlman-design.md`. It is not milestone 6. Milestone 6 answers
"what may this field contain"; this answers "what can I do here at all".

## Intent

Every kubectl GUI, this one included, requires you to already know what you want.
You pick a verb, then a resource, then narrow it down. That works on a cluster you
built. It does not work on a cluster you were handed on your second day, where the
first real question is not "how do I scale this deployment" but "what is here, and
what am I allowed to touch".

Working backward means deriving the available commands from what the cluster
actually has, serves and permits, rather than from a list we maintain. Because
pods exist, `logs`, `exec` and `port-forward` are available. Because this cluster
serves `virtualmachines.kubevirt.io`, its verbs are available too, without anyone
having written a line of code about KubeVirt.

## Goals

- Answer "what can I do here" for someone who did not build the cluster.
- Derive capabilities from live state, so custom resources need no special-casing.
- Tell the user what they are **permitted** to do, not what the API theoretically
  supports.
- Feed the command bar and the gate rather than duplicating either.

## Non-goals

- Not a cluster browser. The tree panel already shows what exists.
- Not completion. Milestone 6 fills in field values; this proposes whole commands.
- Not an offline feature. With no reachable cluster there is nothing to derive.

## Anti-goals

These would make the feature a failure even if it worked as described.

- **Offering a command the user cannot run.** A false positive is worse than
  silence: it sends someone into a permission error with no idea whether the tool
  or the cluster is wrong. Precision beats coverage here.
- **Presenting a destructive command as casually as a read.** The gate exists
  because `delete` and `get` are not the same act. A capability list that renders
  them identically undoes that.
- **Looking broken for cluster admins.** An admin's permission list is a wildcard.
  If the feature renders that as "you can do everything, here are 400 commands",
  it is noise for exactly the people most likely to try it first.
- **Being slow enough to skip.** If it costs a visible pause on every cluster
  switch, people will turn it off and we will have built nothing.

## What the cluster tells you

Four sources. All are reads, and all four verbs are already classified as allowed
by the gate.

**1. Which resource types exist, and their verbs.** `api-resources -o wide` —
or the discovery documents under `/api` and `/apis` directly. Each resource
carries its own verb list from the API server:

    pods         po      v1        true  Pod        create,delete,deletecollection,get,list,patch,update,watch
    deployments  deploy  apps/v1   true  Deployment create,delete,deletecollection,get,list,patch,update,watch

Custom resources appear here with no extra work, which is the property that makes
this worth building rather than hardcoding.

**2. Which subresources those types carry.** From the same discovery document.
This is the literal form of "because there are pods, you can do XYZ":

    pods/attach  pods/binding  pods/ephemeralcontainers  pods/eviction  pods/exec
    pods/log     pods/portforward  pods/proxy  pods/resize  pods/status

`pods/log` is why `kubectl logs` works on a pod. `deployments/scale` is why
`kubectl scale` works on a Deployment and not on a ConfigMap. The mapping from
subresource to kubectl verb is small and hand-written; the set of subresources
available on this cluster is not.

> **Correction.** "From the same discovery document" is true of the raw aggregated document and
> false of any command this app may run. `kubectl api-resources` filters subresources out
> entirely — measured, 0 of 67 names carry a slash, in `-o wide` and `-o json` alike, and v1.36.1
> has no flag to include them. The listing above is the shape of `/api/v1`, which `get --raw`
> reaches only behind a gate confirmation. Subresources come instead from
> `/openapi/v3/<group-version>`, which is inside the one `--raw` prefix the gate already allows: a
> type's subresources are the segments after `/{name}/` in its path list, verified against the
> aggregated document across every group-version on the cluster with zero mismatches. It costs one
> request per group-version (1.59 MB, ~130 ms for the core group), so it is fetched on demand for
> the type the user selected rather than for the cluster.
>
> **Correction.** "The mapping from subresource to kubectl verb is small and hand-written" is
> true, and understates the risk: every row of that table is a claim that can be wrong in the
> false-positive direction. Two rows were wrong — `events` needs `list` on *events*, not on the
> selected type, and `kubectl rollout` dispatches on a closed set of kinds nothing in discovery
> declares. Both were caught by running against a real scoped ServiceAccount, not by a test. The
> table now holds only verbs whose requirement is a property of the type selected.

**3. What RBAC permits the current user.** `auth can-i --list`. This is the
dimension that has no equivalent in an HTTP API client, and it is where most of
the value is. On a scoped service account it returns a precise per-resource,
per-namespace list. On an admin it returns `*.*  []  []  [*]`, which is true and
useless.

**4. What objects actually exist.** The reads the tree panel already makes.
Needed to go from "you may delete pods" to "you may delete these eight pods".

## The model

A capability is a triple: a resource type, a verb, and the scope it applies in.
It is admitted when all three sources agree — the server serves the type, the
type declares the verb, and RBAC permits that verb on that type in that scope.
The objects that exist turn a capability into a concrete command.

The gate's classification is then applied for display, not for permission: a
capability that is permitted and destructive is shown as permitted and
destructive. Discovery never widens what the gate allows. If discovery says you
may delete a namespace and the gate requires confirmation for that, the gate
still requires confirmation.

## How it reaches the rest of the app

- **The command bar** offers verbs that exist on the selected resource, instead
  of kubectl's full verb list regardless of target.
- **The gate** can answer before the user types: this command is available, this
  one is RBAC-denied here, this one will ask you to confirm.
- **Receipts and history** are unchanged. Discovery is reads, recorded like any
  other read.

## Costs, as measured

Measured on 16 December 2026 against docker-desktop, kubectl v1.36.1, server
v1.36.1. Method: `kubectl --cache-dir=<fresh> api-resources -o wide --v=8`,
counting lines matching `round_trippers.go:527] "Request"`.

| | measured |
|---|---|
| HTTP requests for complete discovery | **2** (`/api`, `/apis`) |
| Resource types returned | 67 across 20 API groups |
| Wall clock, cold cache | 33-39 ms |
| Wall clock, warm cache | 34-35 ms |
| Discovery cache files written | 23 |

**Two requests, not one per group.** This is aggregated discovery, GA since
Kubernetes 1.30: the server returns every group's resources inline when the
client asks for `APIGroupDiscoveryList`. The consequence that matters: **a
cluster with hundreds of CRDs costs the same two round trips as this one.** The
response is larger; the number of round trips does not grow. An earlier draft of
this document warned that CRD-heavy clusters would make discovery slow. That
warning was wrong and has been removed.

Two measurement traps, recorded because both produced confident wrong answers:
`kubectl get --raw /apis` returns the legacy `APIGroupList` because `get --raw`
does not send the aggregated Accept header — it says nothing about whether the
server supports aggregation. And kubectl v1.36 logs requests in structured form
(`"Request" verb="GET" url=...`), so greps written for the older
`GET https://...` format silently count zero.

Against a local cluster the cold and warm cache timings are indistinguishable,
because each request is sub-millisecond. **This measurement does not transfer to a
remote cluster**, where two round trips plus TLS plus a possible credential-helper
invocation is the real cost. That number is unmeasured and should be measured
before the caching design is settled, not after.

## Left to the builder

- **Caching and invalidation.** kubectl already caches discovery for ten minutes
  under `~/.kube/cache/discovery`. Whether to reuse that, keep our own, or read
  through needs deciding. A CRD installed while the app is open changes the
  answer; so does a RoleBinding.
- **The two `can-i --list` shapes.** A wildcard and an enumerated list need
  different presentation. Handling only one makes the feature look broken for
  the other population.
- **Remote-cluster cost**, per the note above.
- **Partial discovery.** An unavailable aggregated API service makes discovery
  return some groups and an error for others. kubectl prints a warning and
  continues. Whether a partial capability list is shown, and how it is marked, is
  a product decision with a real failure mode: a silently incomplete list is the
  anti-goal above.

  > **Correction.** kubectl prints no warning. Measured with an APIService whose backing Service
  > does not exist: `kubectl api-resources` omitted the group, exited 0 and wrote nothing to
  > stderr. Under aggregated discovery the group's version comes back marked `freshness: Stale`
  > with no resources and kubectl drops it silently. The only signal available is the difference
  > between what `api-resources` returned (20 named groups) and what `get --raw /apis` advertises
  > (21) — which is why that third read is in the pass at all.
- **Namespace scope.** `can-i --list` is per-namespace. Whether capabilities are
  computed for the current namespace, all permitted namespaces, or on demand
  affects both cost and presentation.

## Placement

After the Electron app ships and before the completion work in milestone 6. The
command bar is a better place to spend effort once it can be driven by what the
cluster offers, and milestone 6's curated path-to-kind table overlaps with the
discovery document this feature already parses.
