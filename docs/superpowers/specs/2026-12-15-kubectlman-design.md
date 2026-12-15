# kubectlman: design

**Status:** pending owner approval
**Supersedes:** [v0.1 Kubernetes desktop design](2026-12-15-kubernetes-desktop-design.md) and the vertical slice built from it
**Review record:** [Design review findings](2026-12-15-design-review-findings.md) — six independent reviewers, most findings reproduced against a live cluster

## Intent

A Postman-style workbench for `kubectl`. The unit of work is a command you compose, name, save, organise, re-run and share — not a cluster you browse. macOS, Linux and Windows.

The reason for building it, in the owner's words: easier management of kubectl, and **a simpler understanding of what is actually happening when a command runs**. That second clause is the differentiator. Nothing else in this space shows you the command it ran and the HTTP it produced — k9s hides it, Lens and Headlamp hide it, the Kubernetes MCP servers hide it twice over. That ground is unoccupied, and it is the ground this project stands on.

This replaces an earlier read-only cluster browser. That code is expendable and constrains nothing.

## Goals

1. Compose a kubectl command through a GUI and see the exact command line it produces, continuously, without asking.
2. Save, organise, name and re-run commands; run one request against several targets without editing it.
3. Make what happened legible afterwards: the resolved command, the resolved environment, the wire traffic, timings, exit code, stderr.
4. Author and repair manifests with cluster-accurate completion, validation and field documentation.
5. Pin and switch the kubectl binary doing the work, including downloading one.
6. Assert on outcomes and run a folder of requests as a check suite.
7. Let an LLM drive the whole tool through MCP, discovering what is available rather than being configured per tool.

## Non-goals

- Reimplementing kubectl. The app composes and runs commands; it never reimplements a verb.
- Being a cluster dashboard. The cluster tree finds object names; it does not monitor health. No metrics, graphs or alerting.
- A hosted or multi-user service.
- Helm, Kustomize and operator-specific tooling.
- Drop-in shell and exit-code compatibility with kubectl.

## Anti-goals

Outcomes that would make this a failure even if it technically worked:

- **A GUI that hides what it did.** If you cannot see and copy the exact command, the tool has failed at its purpose.
- **A command bar that rewrites what you typed.** Worse than hiding, because it breaks trust silently.
- **Silently rewriting a manifest.** An imported file that no longer matches the one in your repo, with no diff shown, is a bug regardless of how correct the rewrite was.
- **Leaking cluster secrets into a git repository.** Saved runs, traces and exported collections are the obvious vector, and it is a security incident that looks like a feature working correctly.
- **Confirmation fatigue.** A dialog clicked through without reading transfers responsibility while changing nothing.
- **An LLM reaching a cluster without a human seeing the resolved command.** Note this covers reads: a cluster's reads include every Secret in it.
- **Completion that lies.** Suggesting fields a cluster will reject, or synthesising values a tool cannot know, is worse than no completion because it is trusted.

## Constraints

- **Three platforms, equally.** macOS, Linux, Windows — tested natively, reported separately, never inferred from one another.
- **Priorities, in the owner's order:** extensibility, adherence to standards, human maintainability. Leanness is desirable but is the first thing to sacrifice, ahead of local runtime performance. Install size is the cheapest currency; do not trade responsiveness for it.
- **Credentials stay where kubectl keeps them.** The app reads kubeconfig and relies on its mechanisms. It does not store credentials and does not transfer them to any renderer or browser.
- **PATH resolution is a first-class concern, not a detail.** A GUI-launched app inherits launchd's PATH, not the login shell's, so `gke-gcloud-auth-plugin`, `aws`, `kubelogin` and krew plugins are not found. This is the most likely first-run failure on every platform. The resolved PATH and child environment are user-visible, user-editable, and shown in the trace beside the resolved command — which turns the worst failure mode into the feature the project exists for.
- **Apache-2.0.**
- Collections and targets are plain files on disk, diffable and git-friendly. Run history and traces are not, and live elsewhere.

## Scope

**The owner has reaffirmed the full scope after being shown the review's count — eighteen major subsystems, six of them multi-month on their own, of which the review judged only four to serve the stated purpose.** This is recorded as the owner's decision, made with that information. Nothing below is trimmed.

What follows from that: **milestone order carries the weight that scope cutting would have.** The sequence in *Delivery* front-loads the differentiator and the single largest technical risk, so that if the project runs long it runs long with the valuable part already working.

## Approaches considered

### Delivery shape — decided

**One long-lived local service, with two front ends onto it.** The engine runs as a local HTTP service. The UI is served over loopback and opens in the user's own browser. An Electron window is a second front end onto the same service, not its host. The CLI and the MCP server are further clients.

The owner asked for both front ends. That resolves the dominant review finding: four reviewers independently concluded the engine must be a long-lived service rather than a library three clients link against — arriving via credential-helper cost, via trace capture, via "who shows the confirmation when no GUI is running," and via "the daemon problem dissolves if the daemon is the product." Headlamp ships exactly this shape.

What it buys: GUI, CLI and MCP become clients of one *running* thing, so there is a single writer for collections and one process to supervise. The MCP server exists whether or not a window is open, which the Electron-only design could not answer. Monaco's workers need `http://` rather than `file://`, which a served UI gets for free and an Electron production build works around.

What it costs, honestly: loopback binding means authentication is mandatory from day one rather than optional (see *Security*), and the browser front end has no native menu bar, tray or OS file dialogs — which is part of why the Electron shell is also being built.

### Runtime — decided previously, unchanged

TypeScript end to end. Rejected: **Tauri/Rust** (wins only on the axis ranked last, loses on maintainability, and inherits WebKitGTK's Linux problems) and **Wails/Go** (lost its two supports when `client-go` left the design, and the hard half of this app is the editor, which is entirely frontend). Both rejections were independently confirmed sound. A **VS Code extension** was offered and declined: it would hand over Monaco, a real out-of-process YAML language server and all packaging costs, at the price of not owning the window, which a two-pane layout with a stacked command bar needs.

**Correction to the earlier record.** Two claims previously used to justify Electron do not survive checking and are withdrawn: that Chromium offers better perceived editor performance than WebKitGTK (no supporting source exists), and that choosing Electron retires the Linux unknown (it relocates it to Chromium-on-Wayland — fractional-scaling blur, IME flags, dead-key regressions). The honest argument stands on its own: Monaco is developed and tested against Chromium, every Electron editor exercises that path daily, and the failure modes are known and searchable.

## Decided design

### Owner's decisions

**The command bar is stacked, both rows always visible.** A structured row — verb, kind, name, namespace — above the literal command line in monospace, two-way bound.

**Degradation is specified, because kubectl has no grammar.** kubectl's positional forms exist only as prose usage strings and differ per verb; `--`, shell quoting, `-o jsonpath=...`, `get pods,svc` and unknown plugins cannot be modelled by the structured row. When parsing fails, the structured row enters a visible *unstructured* state and **the text remains authoritative**. The dropdowns never silently win. This is a named anti-goal, so it is design, not implementation.

**The cluster tree sits above collections**, collapsible, with a draggable splitter.

**Request bodies are an editor with a YAML/JSON format selector**, per request.

**kubectl versions are selectable and downloadable in-app**, defaulting to the host OS and architecture.

**Ingest is three separate imports:** kubeconfig to targets; live cluster objects to request bodies and scaffolded folders; YAML files to the manifest authoring surface.

**Enhance rewrites everything and shows a reviewable diff** that the user commits or discards.

**Completion goes to tier 3** — path-aware keys, schema-known values, and values that exist in the selected target.

**Destructive commands fail closed, with per-plugin trust grants** (see *Security*).

**Assertions and the runner are in version 1.**

**Extensions are full trust, declared plainly** (see *Extensibility*).

**MCP: the LLM connects once and asks the app what it can do.**

### Targets, not environment variable bags

A Postman environment is a bag of strings with no identity. A kubeconfig context is a binding of endpoint, CA, credential and default namespace, and four features need to resolve "which cluster is this": the cluster tree, the schema fetch, the skew check, and live completion. Flattening one into the other serves neither.

- A **target** is (context, namespace, kubectl binary). Derived from kubeconfig, never hand-authored, re-synced when kubeconfig changes on disk — which it does, whenever `aws eks update-kubeconfig`, `gcloud`, `tsh` or `kubelogin` runs.
- **Variables** are a separate, small, orthogonal string bag for `{{app}}`, `{{release}}`.
- **Namespace is a per-run axis, not a target.** A run names one context and a *set* of namespaces, and the response pane shows one tab per namespace. This serves the obvious case — one request against ten namespaces — which the Postman model leaves unserved, and avoids a platform engineer with 40 contexts opening the app to find 40 environments.

### kubectl is the only interface to a cluster

Operations, kubeconfig, discovery and schema all go through the selected binary. No Kubernetes client library. This removes a dependency class and makes the privilege boundary legible, which is what makes the flag denylist below implementable in one place.

**Correction to the earlier record.** The previous justification — "the schema comes from the same binary running the command, so the two can never disagree" — is wrong. `kubectl get --raw` is a passthrough; the schema comes from the *cluster*, and any client with the same credentials gets identical bytes. The property is real and valuable, and it belongs to the cluster. The real skew runs the other way and is worth stating: a pinned old kubectl has an older client-side `apply` and field-manager implementation than the schema it fetched, so a manifest that validates can still be mangled. The version manager makes that more likely, not less, and warning does not help because the failure is silent and inside `apply`. Prefer `--dry-run=server` and `kubectl diff` wherever a mutating verb is involved; the server is the only authority that cannot be skewed.

**One long-lived `kubectl proxy` per target for engine-initiated reads.** Process-per-operation re-invokes exec credential helpers twice per spawn — measured at ~94 invocations to load one cluster's schema, which with `aws eks get-token` in the path is one to three minutes before the editor can complete anything. client-go does not cache exec credentials across processes (KEP-541), which is why third-party caching plugins exist. The proxy authenticates once per token lifetime; the engine then speaks loopback HTTP for discovery, schema, field docs and completion lookups. One-shot spawns remain for the user's own composed command, which must be a literal invocation — that is the entire point of the product. Raw spawn cost is ~23ms and is not the problem; nobody should optimise it.

### The trace comes from the transport, not from klog

The earlier plan — run kubectl at high verbosity and parse the log — does not survive. `-v=8` truncates bodies to 1024 bytes; `-v=9` to 10240; only `-v=10` is complete, at ~105 klog lines for a trivial `get pods` and ~700KB for a single schema fetch. At `-v>=7` the response line loses its verb and URL, so correlation is positional and breaks whenever kubectl fans out. Headers use klog's multi-line block form, so no line-oriented parser works. The emitting call sites move between releases, and the app deliberately supports arbitrary kubectl versions.

Instead the engine owns the transport. The user's command is pointed at the engine's loopback proxy, which captures real requests, real responses, real timings and real correlation, untruncated and structured, identically across kubectl versions — including for streams. `-v=6` is kept as a cheap cross-check. Clean stdout/stderr separation, which is verified, is what makes the rest tractable.

**The trace is the differentiator, so it is milestone 1, not a deferred detail.** It also carries the resolved command, the resolved target, and the resolved PATH and child environment.

### A response is a discriminated union

Eleven of kubectl's 43 top-level commands are streaming, interactive or long-running, and `logs -f` and `exec` are the two a platform engineer runs most. A run-to-completion model cannot be retrofitted without rewriting the engine, the IPC layer, the response pane and the MCP surface at once, so the shape is fixed on day one:

- `{terminated}` — stdout, stderr, exit code, duration.
- `{stream}` — append-only bounded buffer, cancellable (`logs -f`, `get --watch`).
- `{session}` — a PTY (`exec -it`, `attach`, `debug`). `node-pty`; ConPTY on Windows. Piped stdin fails with "Unable to use a TTY", so this is not optional.
- `{tunnel}` — local address, active-session list, killable, surviving tab switches (`port-forward`, `proxy`).

Every request carries an explicit `--request-timeout`; the default is `0`, meaning no timeout, and a blackholed API server blocks indefinitely. Children are killed on timeout and on cancellation.

**Interactive exec credential helpers cannot work without a TTY** — device-code and browser-SSO flows fail with "exec plugin cannot support interactive mode". Detect `interactiveMode: Always|IfAvailable` when reading kubeconfig and tell the user to pre-authenticate, or allocate a PTY for the auth subprocess deliberately.

### Introspection: `__complete` first, a hand-written table for grammar

`kubectl __complete` is cobra's completion endpoint, which every shell completion already calls. It returns the complete per-command-correct flag list *including the globals `--help` omits*, each with a description; real flag enums; the subcommand tree; live context names; and live object names. Diagnostics go to stderr, so stdout is clean. Rich Go completions have shipped through it since v1.22 — below any version anyone can still usefully download — which is a far stronger contract in practice than help text. `--help` is kept only for flag types and defaults, where the default-value syntax gives five clean shapes.

**The "nothing is hardcoded" claim is withdrawn and narrowed.** It holds for verbs and flags. It does not hold for:

- **Positional grammar**, which exists only as prose across ~101 leaf commands. Hand-write it for the verbs actually supported. That is honest work, measured in a week, versus a quarter spent inferring it wrongly.
- **krew plugins.** A plugin is an arbitrary executable with no help contract — `kubectl faketest --help` simply runs the plugin. Names are discoverable; flags are not, and never will be. For plugins the UI degrades to a free-text command line, which is a fine answer, stated rather than promised away.

`x-kubernetes-group-version-kind` *is* on the component schema in OpenAPI v3, so kind-to-schema mapping genuinely is derivable without a table. That half holds.

### The schema and editor pipeline

Named here rather than left to the builder, because it is the load-bearing component of goal 4 and two of its three acceptance criteria currently fail against stock libraries.

- **One combined schema document per cluster with shared `$defs`** — 1.01MB measured, against 8.15MB for naive per-kind bundles. Resolve GVK to `$ref` directly. **Do not use `oneOf` across kinds for matching**: a combined `oneOf` over 137 GVKs offers `podCIDR`, `awsElasticBlockStore` and `taints` under a Deployment's `spec:` and collapses validation into one useless diagnostic — the "completion that lies" anti-goal, reached by the obvious shortcut.
- **One Monaco model per YAML document.** Association in monaco-yaml is per *file*, so everything after the first `---` currently gets no completion and no diagnostics at all (upstream issue #946, open since v1.15). The alternative — injecting a `$schema` marker comment into each document — would write into the user's buffer, which is an anti-goal. Splitting into models per document keeps stock library behaviour.
- **Hoist the sibling `description` over `allOf`.** Kubernetes wraps `$ref`'d properties as `{description, default, allOf:[{$ref}]}`, and hover resolves through the ref to the target type instead — so hovering `maxSurge` explains what `IntOrString` is. This affects 1,126 of 5,432 fields, 21%, and precisely the structural ones. Completion items show the right text, so hover and completion currently disagree with each other.
- **Inject `additionalProperties: false` per node during conversion**, skipping any subtree marked `x-kubernetes-preserve-unknown-fields`. It appears zero times in Kubernetes OpenAPI, so typos — the most common manifest error — are never flagged; and monaco-yaml's global switch is unusable because real CRDs depend on the opposite.
- **Synthesise `title`** from the last dotted segment and **inject `default: {}`** on object-typed properties lacking it; otherwise the editor offers `io.k8s.api.apps.v1.DeploymentSpec` as a completion item and `selector`'s insert text writes invalid YAML.
- **Handle both int-or-string shapes** — built-ins use `format: int-or-string` with `oneOf`; CRDs use `anyOf` with `x-kubernetes-int-or-string` and a pattern.
- **Bundle `$defs` rather than dereferencing.** `JSONSchemaProps` is genuinely recursive, so inlining stack-overflows on `apiextensions.k8s.io/v1`.
- **Validate converted schemas with a real ajv in the service**, because monaco-yaml stubs ajv out and a bad conversion otherwise fails silently.
- **Fetch group-versions in parallel**, cached on (API server version, CRD list resourceVersion), not per session.
- **Bundle the offline schema set** rather than fetching it from a third-party repository at runtime, or stop calling it offline.
- **State the limit:** `x-kubernetes-validations` (CEL) cannot be expressed in JSON Schema — 58 in Gateway API alone — so the editor will accept some manifests the apiserver rejects. Server-side dry-run is the backstop.

Measured and reassuring: schema size is a memory-and-startup cost, not a responsiveness one. Warm completion was 7ms and typing 3ms at 1MB.

**monaco-yaml, corrected.** It is not "the same engine behind VS Code's YAML support": it vendors `yaml-language-server` 1.23.0 as a build-time devDependency inside a web worker, imported from internal paths, while upstream is on 2.0.0 — unchoosable, unupgradable, unpatchable. It also permits only one configured instance and destroys its worker after 120s idle and on every schema update. Running `yaml-language-server` as a real LSP server in its own process and speaking LSP to Monaco is what VS Code actually does, controls the version, and fits "adherence to standards"; that is the direction, and the fallback is to keep monaco-yaml and say plainly in this document that the language server version is a third party's transitive pin.

### Tier 3 completion

Nothing in OpenAPI marks an object reference. The only signal is the enclosing Go type name plus English prose, and it is polymorphic — `LocalObjectReference` serves ten fields meaning different kinds. So **tier 3 rests on a curated path-to-kind table**, seeded from type-name heuristics (`*VolumeSource`, `*KeySelector`, `*EnvSource`) and shipped as a user-editable data file. **The table cannot cover CRDs**, which inverts the usual argument: tiers 1 and 2 cover Argo Rollouts and Istio; tier 3 covers built-ins. Say so rather than implying otherwise.

**Never fire a lookup from a keystroke.** Prefetch once per target selection with a single batched `kubectl get configmaps,secrets,serviceaccounts,pvc,storageclass -o name` through the proxy, cache on (context, namespace) with a TTL, and have the provider return cached-or-nothing synchronously. Invalidate on target switch and explicit refresh. Do not try to be live.

### Enhance

- **Every transform is an AST edit** on `yaml`'s `Document`. Never parse-and-re-serialize: that destroys comments, renames anchors, and `toJS()` throws outright on multi-document files. The AST path round-trips comments, anchor names, quote style and block scalars faithfully.
- **Never touch scalar quote style.** `yaml` writes YAML 1.2, kubectl reads YAML 1.1: `COUNTRY: "NO"` re-serialized to `COUNTRY: NO` is read by kubectl as `false`, and `"1.10"` loses precision. A reformat that is *correct* produces a manifest the cluster reads differently.
- **Never coerce types** in `ConfigMap.data`, `Secret.stringData` or `env[].value` — all string-typed by schema, so coercion is always wrong there.
- **Never synthesise a label value.** `part-of` and `component` are organisational facts a tool cannot know; inventing them is the "completion that lies" anti-goal. Report the missing labels; let the user supply values.
- **Detect anchored and aliased nodes before editing.** The common `&labels`/`*labels` idiom means adding a label to `metadata.labels` propagates into `spec.selector.matchLabels`, which is immutable — so a manifest that applied cleanly now fails, and the diff looks innocuous. Refuse and explain, or materialise the anchor first.
- Reformatting is a **separate, opt-in, labelled transform**, not part of "all transforms at once".

### Assertions and the runner

In scope by the owner's decision. Two constraints follow from the review and are design, not implementation:

- **Compile to kubectl, do not reimplement it.** Three of the four named assertion types are `kubectl wait --for=` flags and the fourth is a count. A request carries an optional *settle condition* that the app renders as real `--for=` flags, visible in the command bar — so the user sees that waiting is a kubectl concept, which serves the stated purpose and honours the non-goal against reimplementing verbs.
- **Assert against the trace's HTTP status, not the exit code.** Every error class exits 1, and `-o json` is ignored for errors, so the exit code carries roughly one bit. Owning the transport is what makes real assertions possible.
- **Record the hazard:** a passing assertion over eventually-consistent state is not evidence — `condition=Available` can be true mid-rollout. Confident green checkmarks over racy reads are actively harmful in a tool whose premise is understanding what happened. Settle conditions are how that is mitigated; the UI must not present an un-settled pass as a pass.

### Security

The gate **fails closed, with per-plugin trust grants**, replacing the fixed destructive-verb list. The earlier model did not bind, for reasons verified live: the verb is not `argv[1]`; `kubectl <anything>` executes `kubectl-<anything>` from `PATH`, which no name-based classifier can see; the worst capabilities are global flags on read verbs; kuberc rewrites the effective command after approval; and `{{var}}` could expand into the verb position.

- **Allowlist known-read built-ins** — `get`, `describe`, `logs`, `events`, `explain`, `api-resources`, `top`, `version`, `diff`, `auth can-i`. Confirm everything else, including unknown verbs. This captures `taint`, `rollout restart`, `rollout pause`, `replace`, `set`, `label --overwrite`, `create clusterrolebinding`, `create token`, `debug node/x`, `run --overrides`, `expose --type=LoadBalancer`, `certificate approve`, `auth reconcile`, `proxy --disable-filter`, `cp`, `attach`, `uncordon` and `edit` without enumerating them.
- **A krew plugin can be granted trust once per plugin**, after which it runs without prompting. This is how the frictionless-plugin promise survives: as an opt-in grant rather than an ungated default. Plugins are never auto-exposed to MCP.
- **Hard-denylist these flags for every caller, GUI included:** `--server`, `--kubeconfig`, `--token`, `--insecure-skip-tls-verify`, `--username`, `--password`, `--client-certificate`, `--client-key`, `--as`, `--as-group`, `--as-uid`, `--as-user-extra`, `--tls-server-name`, `--profile`, `--profile-output`. The app supplies the server, context and credentials from the selected target. Impersonation returns later as a deliberate first-class field with its own confirmation, because testing RBAC by impersonating a service account is a real workflow and a differentiator — but never as a free-text flag.
- **Treat secret reads as gated.** `get`/`describe` on Secrets, `config view --raw`, and any `--raw` path matching `/secrets` confirm. Allowlist `--raw` paths; `--raw` also exists on `create`, `replace` and `delete`.
- **Interpolate, then classify, then freeze the argv, then execute that exact array.** Never re-resolve after approval. `{{…}}` may never expand into the verb position or into a flag name.
- **Pass an app-managed `--kuberc` and a minimal explicit child environment** on every invocation, so the displayed command is the effective command. Never inherit `KUBECONFIG`, `KUBERC`, `KUBECTL_*`, proxy or TLS variables.
- **Always `execFile` with an argv array and an absolute binary path. Never `shell: true`.** On Windows this means refusing `.bat`/`.cmd` plugins rather than shelling out, since Node refuses to spawn them without a shell and a shell re-opens argument injection.
- **The confirmation dialog states the effect, not the verb**, computed from `--dry-run=server` or `kubectl diff` where possible: "this will DELETE 47 objects across 3 namespaces in **prod**", with the count and target rendered larger than the command string. `apply --prune` is a mass delete whose dialog would otherwise read "apply". For verbs with no diff, show the affected object list. Typed confirmation of the target name above a threshold. Never render attacker-controlled strings — object names, annotations, an LLM-supplied reason — as explanatory text. `kubectl diff` is also a first-class request type.
- **The dialog names its caller** with distinct styling, a mandatory short interaction delay, focus-steal protection, and a per-caller rate limit that degrades to "deny this caller for ten minutes" rather than re-prompting.
- **The gate is an engine-level invariant: no approval token, no execution.** Because the engine is a service rather than a library, there is one place to enforce it and it holds for the CLI and MCP equally. The CLI's non-interactive path is an explicit, documented decision to be made at implementation: either it cannot mutate, or a `--yes` flag spends the guarantee visibly.
- **Authenticate the loopback endpoint.** A per-launch 256-bit token in a `0600` file, required as a bearer; reject any request whose `Host` is not the bound loopback address; validate `Origin`. `Host` validation, not `Origin`, is the real defence against DNS rebinding, since after rebinding the browser treats the request as same-origin. On macOS and Linux prefer a unix socket at `0600`, which removes the class. Bind explicitly to `127.0.0.1`, never `0.0.0.0`. Do not serve the server card unauthenticated — it would let a page fingerprint the app and enumerate your production cluster names before attacking.
- **Treat all command output as untrusted.** A tenant who can write a log line or a ConfigMap annotation in their own namespace can inject instructions that an LLM then reads. Output never re-enters a tool call unreviewed.
- **kubeconfig: parse to create targets; do not connect on import.** An exec `command` may be relative to the config file's directory, so a repo containing a kubeconfig and a helper is a self-contained payload. Require an explicit per-target Connect that names the binary and arguments it is about to run. Ship a managed kuberc with `credentialPluginPolicy: Allowlist` — upstream added it in v1.35 for exactly this, and the default is `AllowAll`. Refuse relative `command` paths.
- **Never ingest `kubectl config view` into stored files.** It does not redact exec `args` or `env`, only tokens and keys, and real kubeconfigs carry vendor secrets there. Read an explicit field allowlist: context names, namespaces, cluster server URLs. Never materialise the `users` block outside the engine.
- **Redact at capture, not at render.** Scrub `data` and `stringData` on Secret and ServiceAccount-token objects, `.dockerconfigjson`, and `Impersonate-*` and `Cookie` headers before a trace is persisted. `Authorization` is already masked by client-go; response bodies never were. **Traces and run history live outside the collection directory, gitignored by default**, with explicit opt-in and a scrub pass on export. Never attach a raw trace to an MCP response.
- **Verify cosign signatures, not just checksums.** `kubectl.sig` and `kubectl.cert` are published beside every binary; a checksum from the same server proves only transit integrity. Verify with the pinned release identity and OIDC issuer. Download to a private temp directory, verify, then atomically rename into a `0700` cache; re-verify immediately before each exec or hold an open descriptor across verify-to-exec, because verify-then-exec is a TOCTOU window and the default Windows install directory is user-writable. Resolve kubectl by absolute path from that cache; reject symlinks.

### MCP

- **In-band capability discovery.** A small stable tool set, one of which reports what is currently available — targets, verbs, resources, CRDs, plugins, collections. Chosen over one tool per verb × resource, which would be unusable. Note `notifications/tools/list_changed` is unreliable in practice; the design survives because capability data comes from calling a tool, not from the tool list.
- **Streamable HTTP against the current 2026-07-28 revision**, not the shape described earlier: the GET stream endpoint is removed, there are no protocol-level sessions, and server-to-client requests use the current mechanism rather than requests on an SSE stream. Settle this against the spec before pinning the SDK major line.
- **`.mcpb` bundles are the primary installation path.** Editing other applications' config files reinvents a standard in the one place the earlier design chose to build instead of adopt, while ranking standards second. Where config writing is offered at all it is a documented last resort: exact diff, exact path, explicit per-client approval, atomic write with backup, no dropped keys, removal on uninstall.
- **Destructive verbs over MCP require client elicitation support and fail closed, visibly, when it is absent.** Elicitation is capability-gated and the client renders the UI, so the app does not own the pixels of its own confirmation. The rich dialog is the GUI's; a plain-text equivalent is the MCP path's. Both get written.
- **No stdio shim built on `ELECTRON_RUN_AS_NODE`.** That fuse is the one Electron's own guidance says to disable. If a shim is needed at all it is a standalone single-file Node build that resolves the service at runtime rather than baking an absolute bundle path into a third party's config, which auto-update would silently break.

### Extensibility

**Full trust, declared plainly** — the owner's decision, and what VS Code actually does: its extension host has the same permissions as the editor, Workspace Trust is not a sandbox, and Node's `vm` is documented as not a security mechanism.

- **Install-time consent naming exactly what is granted:** "this extension can read your kubeconfig and run commands against every cluster you can reach."
- **A publisher and signature story** for distributed extensions.
- **Explicit per-collection consent on first import of any collection containing scripts, showing the scripts** — because collections are shared as git repositories, and cloning one and pressing Run would otherwise execute a stranger's JavaScript against your clusters.
- **Recorded decision: there is no runtime boundary.** This document states it so that nobody later assumes one exists.

### Storage and concurrency

- Collections, requests, targets, variables and assertions are plain git-friendly files.
- Run history, responses and traces are a separate local store, outside the collection directory, gitignored by default. History is required: "make what happened legible afterwards" is a goal, and the earlier design persisted nothing.
- **The service is the single writer.** This is the concurrency answer, and it is a consequence of the delivery shape rather than a mechanism bolted on; multiple MCP clients each spawning their own engine would otherwise guarantee lost collections and a corrupted introspection cache.

## Delivery

Milestone order carries the weight scope cutting would have. The sequence front-loads the differentiator and the largest risk.

1. **Service, transport, receipt.** The local service; kubectl discovery and the version manager with cosign verification; the proxy; run a command; capture real wire traffic; show the resolved command, target, PATH and environment. CLI client. *This proves the riskiest and most valuable thing first.*
2. **Collections, targets, history.** Files on disk, single writer, run history, namespace as a per-run axis.
3. **The command bar.** Structured row driven by `__complete`, raw row authoritative, two-way bound, with the unstructured degradation state.
4. **Streaming and interactive.** `logs -f`, PTY `exec`, `port-forward` session management.
5. **Schema pipeline and editor.** Conversion, per-document models, tiers 1 and 2, hover documentation, server dry-run validation, `kubectl diff`.
6. **Tier 3 completion.** Prefetch, cache, curated path-to-kind table.
7. **Enhance.** AST-only transforms, anchor detection, reviewable diff.
8. **Assertions and the runner.** Settle conditions compiling to `kubectl wait`.
9. **MCP.** Authenticated endpoint, in-band discovery, `.mcpb`, elicitation.
10. **Extensions.** Full-trust API with consent and signing.
11. **Electron shell and packaging.**

**Starting in parallel at milestone 1, because of procurement lead time:** Apple Developer enrolment and notarization, and Windows signing — which needs FIPS-140-2-L2 hardware keys, and whose absence means unsigned installers rebuild SmartScreen reputation on every release. macOS auto-update does not work at all without signing, so this gates a feature rather than polishing one.

**Linux packaging:** AppImage, deb and rpm, first-party; AUR and nixpkgs left to the community; **Flatpak and Snap explicitly out of scope**, recorded with the reason — a development tool that executes host binaries with host credentials is what Flathub's requirements exclude, `flatpak-spawn --host` is the bypass they name, and Snap strict confinement cannot call the host's kubectl at all. The browser front end is the answer for users on those platforms.

## Verification

- The engine is testable without a webview; that is a reason it exists. Unit-test command composition, `__complete` parsing, interpolation, argv freezing, the gate's classification, the schema conversion and the Enhance transforms against fixtures. The conversion pipeline and the transforms urgently need fixture tests — most of the review's editor findings are exactly what those would have caught.
- Exercise mutating flows against a disposable namespace on a local cluster and remove the resources afterwards. Live mutating tests on all three platforms' CI is not practically available; Linux-only live coverage with the gap reported is acceptable.
- Test the three platforms natively and report separately. Add to the per-platform cases: **Linux Wayland fractional scaling and IME/dead-key input**, **Windows ConPTY and `.cmd` credential-helper shims**, **macOS TCC-protected kubeconfig paths**, and **PATH resolution under a desktop/Dock launch on all three**.
- Measure the credential-helper cost against a real EKS or GKE context before milestone 1 is called done. It is the assumption the whole transport design rests on.
- Report which platforms and runtime paths have actually been verified, and which have not.

## Left to the builder

- Package versions and the MCP SDK v2 package names; pin at implementation time.
- The on-disk schema for collections, requests, targets, variables and assertions.
- The service's process supervision per platform, and how the Electron shell discovers and attaches to a running service.
- The `__complete` parser's cache shape and invalidation.
- Whether `yaml-language-server` runs as a real LSP server from the start or monaco-yaml is kept with its transitive pin recorded.
- Runner sequencing, and whether runs can be diffed against previous runs.
- The CLI's non-interactive mutation policy, from the two options named under *Security*.
