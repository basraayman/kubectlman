# Security model

## What this does and does not defend against

kubectlman runs kubectl on your machine, as you, with your credentials. A program already running as
your user can read your kubeconfig and run kubectl itself. **Nothing here can change that, and this
document does not pretend to.**

What it defends is narrower and worth stating exactly:

- Your credentials are not copied, stored or re-transmitted. They stay in the kubeconfig and in
  kubectl's own credential helpers.
- No credential reaches the browser, the CLI, run history, or a future MCP client.
- A command that would change the cluster does not run because you mistyped it or because something
  else asked the service to run it.
- What a command actually did is recorded, so you can check afterwards.

## Credentials

The engine parses your kubeconfig to build a list of targets: context, namespace, server. It never
reads `kubectl config view`, which does not redact `exec` arguments or environment.

**One field of the `users` block leaves the engine, and only one:** `exec.command`, the name of a
credential plugin, served by `GET /v1/plugins` and nowhere else. Consent cannot be asked for without
naming the binary being consented to. `GET /v1/targets` does not carry it, nor does a receipt, a
trace or a history entry. `args`, `env`, tokens and key material never leave the engine at all.

A target is derived without connecting. Importing a kubeconfig contacts nothing.

## The loopback service

- Binds `127.0.0.1` only.
- Requires a per-launch 256-bit bearer token, written to a `0600` file in the data directory. On
  Windows, file modes cannot enforce this and the protection is the folder's per-user ACL.
- Validates the `Host` header on every request, so a DNS-rebinding attempt from a page you visit
  cannot reach it.
- Validates `Origin`.
- Serves the UI under a Content-Security-Policy that stops anything it displays from fetching or
  framing another origin.

The token is delivered in the URL fragment, which browsers do not send to servers and which does not
appear in server logs.

## Downloading a kubectl

`POST /v1/binaries/install` is the only route in the service that touches the network, and the only
one that writes an executable to disk. It is behind the same bearer, `Host` and `Origin` checks as
everything else, and it happens only when you ask for it — nothing downloads on a timer, on a
target switch, or because a skew check said something.

- The caller supplies a **version string and nothing else**. No URL, no path, no architecture: the
  host's own os/arch are resolved server-side and the version is matched against
  `/^v\d+\.\d+\.\d+$/` before it becomes either a URL segment or a path segment.
- Downloads are pinned to `dl.k8s.io` and its CDN, after redirects, by `assertTrustedUrl`. The
  release listing goes through the same fetch helper, so it inherits that pin, a 4 KB size cap and a
  timeout. **No second origin was introduced** — the GitHub releases API would have been the easy
  way to enumerate versions and is deliberately not used.
- The blob is held in memory under a 128 MB cap, verified, written into a private temp directory
  inside the cache, and only then atomically renamed into place at mode 0700. A failure at any point
  leaves no half-installed binary, and the staging directory is removed on every path out.
- **What is verified is a SHA-256 published beside the binary, by the same origin as the binary.**
  That detects a corrupted or truncated download. It does not detect a compromised origin.
  Signature verification is not performed: Kubernetes publishes detached cosign artifacts with no
  Rekor bundle, which `@sigstore/verify` cannot verify safely (see
  `packages/engine/test/sigstore-limitation.test.ts`, which is a tripwire for the day it can).
  Every surface that reports an install states this, in those words.
- Before every exec the binary is re-hashed against the digest recorded when it was installed, so a
  binary swapped after verification does not run.

Preferences (`prefs.json`) hold no credential. The file is `0600` beside the launch token because it
names filesystem paths, and a stored binary path is validated as naming one file — not merely as
"absolute", which on Windows is not the same thing.

## The desktop window

The window is a second front end onto that same service, not a privileged one. It is given nothing
the browser is not.

- It loads `http://127.0.0.1:<port>` — the same origin, the same page, the same bearer. **No
  exemption was added to the service for it**: its first `GET /` arrives without a bearer and gets
  the same 401 challenge a browser gets.
- `contextIsolation`, `sandbox`, no `nodeIntegration`, **no preload** and no `webview`. There is
  nothing for a bridge to expose, because everything the page does it does with `fetch` and the
  token. Verified in the running window: the page has no `require`, no `process`, no `module` and
  no injected global.
- Navigation and window-opening are blocked to every origin but the service's, on `will-navigate`,
  `will-frame-navigate`, `will-redirect`, `setWindowOpenHandler` and `will-attach-webview`, hooked
  on every `webContents` as it is created. Origins are compared parsed, never as a string prefix —
  `127.0.0.1:60133.example.com` and `127.0.0.1:601330` both begin with the right text. `window.open`
  is denied outright rather than handed to the OS browser, because the page renders cluster output
  and that would make any string it displays a URL your browser visits.
- The window runs in an **in-memory session**, so nothing it holds — the fragment included — is
  written to disk.
- The token reaches the window in the fragment and nowhere else. The engine's launch line carries
  it on stdout, so the child's stdout is discarded at the pipe and only stderr is kept; it is in no
  argv, which every process on the machine can read from `ps`.
- **`ELECTRON_RUN_AS_NODE` is disabled**, with `NODE_OPTIONS`, `--inspect` and `file://` extra
  privileges. A signed Electron binary with that fuse left on is a trusted general-purpose Node
  interpreter that anything on the machine can borrow, and no code in the app can prevent it —
  the app does not run at all when the binary is borrowed that way. Measured: with the fuse on,
  `ELECTRON_RUN_AS_NODE=1 Electron -e 'console.log(process.version)'` printed `v24.23.0`; with it
  off, nothing runs. The fuses are applied to a built binary, so until packaging exists they must
  be applied by hand with `npm run app:fuses`.
- The app stops only a service **it started itself**, never one it found.

## The gate

Every command follows the same path, in this order: **interpolate variables, classify, freeze the
argv, execute exactly that array.** Nothing is re-resolved after approval, and `execFile` is always
called with an absolute path and an argv array, never through a shell.

A `{{variable}}` may never expand into a position where kubectl would read a verb or a flag name.

The flag denylist is absolute, for every caller: `--server`, `--kubeconfig`, `--token`,
`--insecure-skip-tls-verify`, `--username`, `--password`, `--client-certificate`, `--client-key`,
`--as`, `--as-group`, `--as-uid`, `--as-user-extra`, `--tls-server-name`, `--profile`,
`--profile-output`, `--kuberc`, `--certificate-authority`, `--user`, `--cluster`.

The child's `PATH` has npm's injected `node_modules/.bin` directories removed. `npm start` prepends
one per directory from the package up to the filesystem root; all but the first do not exist and can
be created by any process running as you, and they sit ahead of `/opt/homebrew/bin`. With credential
plugins allowed to run, `command: aws` would otherwise resolve through them.

The child gets a minimal explicit environment and an app-managed `--kuberc`. It never inherits
`KUBECONFIG`, `KUBERC`, `KUBECTL_*`, or proxy and TLS variables. The managed kuberc is spliced after
the dispatched command name, because kubectl resolves a kuberc alias *before* reading flags placed
earlier, which would otherwise let an alias dispatch without the app's policy.

An approval is an HMAC over the exact frozen words, keyed by the launch token. It cannot be moved to
another command and does not survive a restart. The service never issues one; anyone who can read
the token file can compute one, which is why that file is `0600`.

## Credential plugins

A kubeconfig user with an `exec` block names a binary that kubectl runs, as you, to mint a cluster
credential. **None runs unless you have granted it.** The managed kuberc sets
`credentialPluginPolicy: DenyAll` on a fresh install, and grants live in `credential-plugins.json`
at mode `0600` beside the launch token.

The kuberc is written **per run**, naming only the plugin that run's target needs. A run against
docker-desktop carries `DenyAll` even while `aws` is granted for an EKS context, so a grant made for
one cluster is not live for commands that never needed it.

What a grant actually covers, measured against kubectl v1.36.1 rather than assumed:

- **The allowlist matches `command` and nothing else.** An entry carrying deliberately wrong `args`
  still ran the plugin, and an `env` entry was ignored in favour of the kubeconfig's own. This was
  an assumption the design rested on; it is now a measurement. A grant therefore covers that binary
  **whatever arguments and environment your kubeconfig gives it**, and editing those later needs no
  new grant. The consent text says so, because it is the part most likely to surprise.
- **Both sides are resolved, then compared exactly.** kubectl puts the kubeconfig's `exec.command`
  and the allowlist entry each through `exec.LookPath` when they are not absolute, and compares the
  results. So a grant for `/opt/homebrew/bin/aws` does cover a kubeconfig saying `command: aws` —
  but only while PATH resolves it there.
- **A grant is always an absolute path.** A bare name would hand the decision to PATH, which can
  change between granting and running. The app resolves bare names itself, against the same PATH the
  child gets, and shows you the exact file before you grant it.
- **The same basename elsewhere does not match**, and **symlinks are not followed** on either side.
  Those two properties are what make an absolute grant mean something.
- **No prefix and no glob.** A directory, `dir/*` and `prefix*` all deny.

A grant is not a sandbox. Granting means that binary runs with your cluster credentials whenever a
target needs it, and anything that can write to that path inherits the grant.

The plugin's output is a credential and stays where kubectl keeps it. It is produced inside layer A
of the capture proxy, which is the only process that reads your kubeconfig; its stderr is drained
and dropped, and layer A's error body for a failed plugin is `text/plain`, which the capture
listener withholds rather than records. Verified end to end with a stand-in plugin: the token it
minted reached the API server and appeared in none of the receipt, the recorded calls, run history
or the history files on disk.

## The capture proxy

To record API calls, each run starts a two-layer chain:

```
kubectl --server=http://127.0.0.1:<B>/<secret>   ->   layer B (ours)   ->   layer A (kubectl proxy)   ->   your cluster
                                                      records calls         attaches credentials
```

**Layer B** requires a 32-byte per-session secret, carried in the kubeconfig's server path, and
checks the `Host` header. A failure is a 403 that is neither forwarded nor recorded, and says
nothing about which check failed. The secret rides the path rather than a token in the user entry
because client-go sends no `Authorization` header over plain `http://` at all; that was measured at
`-v=9`, not assumed. It is stripped before forwarding, where credential headers are stripped.

**Layer A has no authentication of its own**, and `kubectl proxy` has no mechanism to give it any.
Any local process that finds the port can reach it and will be talking to your cluster as you.
What bounds this rather than closing it: it binds loopback, accepts one host pattern, takes an
OS-assigned port that is never written down, lives only for the length of one run, and refuses
`exec` and `attach` by kubectl's own default. The honest answers are a unix socket or removing layer
A, which is the design's open transport question.

The gate refuses the `proxy` verb for exactly the reason this section exists.

## Redaction

Output is redacted at capture, before anything is written or returned: Secret `data` and
`stringData`, `.dockerconfigjson`, `Impersonate-*` headers, `Cookie`, credential-shaped flag values,
and literals taken from the kubeconfig's own exec configuration. A credential-plugin refusal names
the helper (`plugin "aws" not allowed: policy set to "DenyAll"`); the name is replaced and the
reason kept, so the message still tells you to run `kubectlman plugins`.

Where a document cannot be scanned safely, the whole stream is withheld with a reason
(`secret-context`, `oversize`, `unscannable`) rather than partially scrubbed. `--raw` in the CLI
prints the child's own bytes instead, which is your screen and your credentials.

Run history lives in the OS data directory, never in a collection directory, at mode `0700` with
its own `.gitignore`.

## Capability discovery

What the app shows you about a cluster — the types it serves, the verbs on them, what RBAC permits
you — is **output from a server, and is treated as untrusted**. Every read goes through the ordinary
run pipeline: the gate classifies it, the capture proxy records it, and its receipt is stored with
the redacted stdout like any other command's. It is parsed field by field rather than trusted, and
it reaches the page through `textContent` and an option's text, never as markup, a URL or an
attribute a browser would fetch.

**What is parsed is the verbatim stream, not the retained one, and that is deliberate.**
`redactText` skips its document reducers only for a documentation verb, and the gate counts
exactly one of those (`explain`). Everything discovery runs is therefore reduced — and a reduced
discovery document is not a safer version of the answer, it is a different and quietly wrong one.
Measured on this cluster: reducing `api-resources -o json` turned 67 resource types into 65, and
reducing `auth can-i --list` cut 2,007 bytes to 524. Both still parse. A capability ruled out by a
row that redaction removed is a false negative with nothing to show for it. Tests in
`capabilities.test.ts` pin that damage, so the reason survives as something that fails rather than
as a comment.

Nothing unredacted is persisted by any of this. The verbatim bytes exist in memory for as long as
the parse takes; the receipt written to disk holds the redacted copy; what leaves the route is
structured fields each validated on its own; and free text in a note comes from the redacted
stderr instead. The capability answer itself is never written to disk.

Three boundaries it does not cross:

- **It never decides what may run.** The destructive-or-read marker beside a verb is `classify()`'s
  own verdict, asked of the gate rather than copied into a table. It is advisory: the gate
  classifies the real argv again when the command is sent, and a command that needs confirmation
  still gets it however the capability was labelled.
- **It cannot answer for anyone but you.** `--as` and `--as-group` are denied flags and the capture
  proxy strips `Impersonate-*`, so a capability list is always the real user of the selected target.
- **It widens nothing.** The only place it touches the run path is cache invalidation, which
  deletes a cached answer and can never add one.

A permission list that could not be read is reported as **unknown**, never as permitted, and a
subresource whose schema was not read is reported as **unconfirmed**, never as served. An
incomplete catalogue is named rather than quietly served short: where the server advertises an API
group that returned no resources, the group is listed in the answer's notes.

Group and version strings out of a server's discovery document become segments of a `--raw` URL,
so they are checked against the DNS shapes the API itself uses before they are put in one. The
gate allows the whole `/openapi/v3/` subtree, so that check is what stops a group carrying a path
segment somewhere else.

## Reporting

See [SECURITY.md](../SECURITY.md). Please do not open a public issue for a vulnerability.
