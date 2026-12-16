# The manifest editor: writing, ingesting and enhancing YAML

**Status:** design, not built. Written 16 December 2026.
**Covers** the design's milestone 5 (schema pipeline and editor) and milestone 6 (path-aware
completion), plus the ingest-and-enhance flow, which the milestone list never named separately and
which is a third feature rather than part of either.

## Intent

Three things that the original brief bundled together and that are better built as three:

1. **Write a manifest from scratch**, with completion that knows what may go where.
2. **Ingest an existing file** and enhance it: correct formatting, object names, descriptors and
   labels, presented as a diff to commit or discard.
3. **Validate** before anything reaches a cluster.

They share an editor and a schema pipeline. They do not share much else.

## Decisions already made by the owner

- **Monaco**, not CodeMirror. Costs roughly 5 MB and a worker setup that has to work in both the
  browser and the sandboxed Electron window.
- **Validate locally first.** Cluster validation is available, opt-in, and warned about.
- **Enhance rewrites the whole file and shows a diff**, which the user commits or discards, rather
  than offering per-fix suggestions IDE-style.

## Where schemas come from

**The cluster, lazily, one group at a time.** Measured on docker-desktop, server v1.36.1:

| | measured |
|---|---|
| Documents under `/openapi/v3` | **47** |
| `api/v1` | **1554 KiB** |
| `apis/apps/v1` | **694 KiB** |
| Cache key | **the server's own `hash=` parameter on every document URL** |

Two things follow. Fetching all 47 eagerly would cost tens of megabytes per cluster, so the editor
fetches only the group-version a document actually names and caches it under the hash the server
gave. The hash changes when the schema changes, which means invalidation is Kubernetes' problem
rather than ours, including when a CRD is installed or upgraded while the app is open.

**Bundling upstream schemas for built-in types and asking the cluster only about CRDs was
considered and rejected.** It is wrong, not merely redundant: built-in schemas differ by cluster
version, so a bundled 1.36 schema offered against a 1.28 cluster proposes fields that cluster does
not have. That is the same skew problem the version work addresses, reintroduced somewhere it
cannot be seen. The cluster is authoritative about its own built-ins for exactly the reason it is
authoritative about its CRDs.

A bundled upstream schema has one honest use: **offline**. With no cluster reachable, completion
from a bundled schema is better than none, provided the editor says which it is using. A
suggestion sourced from a bundle is a guess about your cluster; a suggestion sourced from the
cluster is a fact about it, and the two must not look the same.

## Completion

Path-aware, at the tier the owner picked: keys, schema values, and live cluster values.

The position in the document determines the schema node, so `spec:` offers `template`, `replicas`
and `selector`, and `apiVersion` offers nothing from that node because it is not under it. Enum
fields offer their enum. Fields that name a live object, such as a `configMapRef`, offer what the
cluster actually has.

Live values are where this gets expensive and where it can mislead. A completion listing cluster
objects is a read against the cluster on a keystroke. It needs debouncing, caching, and a visible
difference between "these are the ConfigMaps in this namespace" and "we have not asked". An empty
list that means "we did not look" and an empty list that means "there are none" are different
answers and must not render identically.

## Enhance, and how to show its diff

The design already commits to **AST-only transforms**: the enhancer parses, operates on the tree,
and re-emits. That has a consequence worth exploiting rather than discovering later.

**Each transform knows what it changed and why, so the diff can be grouped by intent without
inferring anything from the text.** A rewrite of a neglected manifest typically produces:

- formatting: indentation, key order, quote style, document separators
- added recommended labels (`app.kubernetes.io/name` and friends)
- an `apiVersion` migrated off something deprecated
- required fields filled in
- deprecated fields removed

Shown as 200 changed lines, that is unreviewable, and a diff nobody can review is a diff everybody
accepts blindly. Shown as five groups, each with a count, each independently acceptable, it is a
decision a person can actually make: take the label additions and the apiVersion migration, leave
the reformatting alone.

So: **group by transform, accept or reject per group, with the whole-file diff underneath.**
Monaco's diff editor renders the file view; the grouping is our layer above it, built from what the
transforms report rather than from a text diff. The owner asked whether individual or grouped is
better. Grouped, because the groups are free, and because "180 of these 200 lines are whitespace"
is the single most useful thing a reviewer can be told.

Formatting-only changes deserve one more affordance: they should be separable and default to off
for an ingested file, because a diff where the real change is buried in a reindent is how a bad
edit gets waved through.

## Validation

**Locally first.** Parse, then check against the cached schema: unknown fields, wrong types,
missing required fields, bad enum values. No network, no permissions, runs on a keystroke.

**Against the cluster, on request, with a warning.** `kubectl apply --dry-run=server` catches what
no schema can: admission webhooks, quotas, defaulting, conflicts with what is already there. It is
the only way to find out whether a manifest will actually be accepted.

The warning has to say the true thing rather than a vague one. A server dry-run is not a read:

- It sends the manifest to the cluster, including anything sensitive in it.
- **It runs admission webhooks, which are arbitrary code written by whoever installed them.** A
  webhook that logs, counts, calls out to another service or mutates external state does all of
  that on a dry run. "Dry" constrains what the API server persists, not what a webhook does.
- It requires create or update permission on that resource, so it can fail for reasons that say
  nothing about the manifest.
- It appears in the audit log, attributed to the user.

"This sends your manifest to the cluster and runs its admission webhooks, which can have side
effects of their own" is accurate and short enough to read. "Potentially unsafe" is not, because it
does not say what to weigh.

Server validation must also go through the existing gate rather than around it. A dry-run apply is
still an apply-shaped command, and the gate is the single authority on what runs.

## Monaco, specifically

Two constraints the existing app imposes. The page is one `app.js` with no framework, so Monaco
arrives as a module rather than as the reason to adopt a build system for everything else. And the
Electron window runs sandboxed with no preload and no Node in the page, so Monaco's workers must
load from the same loopback origin as everything else; a worker configuration that reaches for a
CDN will be blocked, correctly, by the navigation lockdown.

Monaco ships its own YAML tokenizer but no YAML language service. Completion, validation and hover
come from our schema pipeline, registered as a completion provider against the position-to-schema
mapping above. The existing `yaml` dependency already parses with position information via
`parseDocument`, and the design requires that path rather than `parse(…, {logLevel:'silent'})`,
which returns partial data including secrets on error.

## Left to the builder

- **Where the position-to-schema mapping lives.** It is needed by completion, validation and hover,
  and should exist once.
- **How a multi-document file behaves.** `---` separated manifests of different kinds, where each
  document needs a different schema, and where enhance may change one and not another.
- **What happens with no schema**: an unknown CRD, an unreachable cluster, a `kind` nobody serves.
  Degrading to plain YAML editing is fine. Silently offering bundled guesses as though they were
  cluster facts is not.
- **Whether enhance ever runs unasked.** It should not, but the boundary between "format on save"
  and "rewrite on save" needs stating before someone implements the first and ships the second.
- **Monaco's real cost in the packaged app**, measured rather than quoted from its README. The
  current artifacts are already 115 MiB.

## Sequence

The schema pipeline comes first and is the only part all three features need. Completion second,
since it is the pipeline plus a provider. Local validation third, from the same mapping. Ingest and
enhance last: it depends on the pipeline, and its diff grouping depends on transforms that do not
exist yet.
