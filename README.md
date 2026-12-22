# kubectlman

A local workbench for `kubectl`. Build a command, run it against a target you picked, and see
exactly what happened.

![The kubectlman window, running kubectl get pods against a local cluster](docs/images/workbench.png)

The service binds `127.0.0.1` and sends nothing about you or your clusters anywhere. kubectl talks to
your cluster. The app itself makes two kinds of request. Opening Preferences asks `dl.k8s.io` which
kubectl versions exist, and downloading one fetches it from there. The button under About asks
`api.github.com` whether there is a newer kubectlman, and nothing asks that until you press it.

## The receipt

Every run produces one. It holds the argv that was actually executed, including the flags the app
spliced in; which binary ran and where it came from; the exit code and duration; and every
Kubernetes API call the command made, with status and timing.

![The Receipt tab, showing executed argv, provenance and wire calls](docs/images/receipt.png)

"found on PATH and never verified by this app" is the honest answer about a kubectl you already
had. A binary the app downloaded and checked says something different, and the receipt is where
you can tell them apart.

The CLI prints the same thing:

```
$ kubectlman run --explain -- kubectl get pods -n kube-system
NAME                       READY   STATUS    RESTARTS   AGE
coredns-589f44dc88-bbksl   1/1     Running   3          33d
...

  command   kubectl get pods -n kube-system
  target    docker-desktop
  binary    /Users/you/.docker/bin/kubectl  v1.36.1  (found on PATH, never verified)
  exit 0    44 ms
  calls     GET /api/v1/namespaces/kube-system/pods  200  4 ms
            GET /api                                 200  7 ms
```

## What works today

**The command bar** runs kubectl through a gate, writes a receipt for every run, and keeps the
history. Verbs and resources come from the cluster in front of you and from what RBAC permits you
there, so your CRDs appear without anyone writing them down. It starts on your kubeconfig's current
context, or the cluster you picked last. Type `get pods` or `k get pods` and it knows what you mean. A
pipe or a redirect is refused, because there is no shell here to act on one. The name box offers the
objects there are. You can download a kubectl from the app and pin one per target.

**Tabs** hold one command or manifest each, with its cluster and its result. Something opened from a
table, a collection or the history gets its own tab once you have used the one in front, and a
command keeps running in its tab while you work in another. The keys are Postman's: ⌘T, ⌘W, ⌘S and
Enter to send (Ctrl on Windows and Linux; a browser keeps the first two for itself).

**Results** come up as what they are. Every name in a table opens a menu: describe, logs, YAML, open
it in the editor, delete. JSON and YAML are coloured and searchable, any other output can be filtered,
and all of it can be copied. A run in History opens with the output it had. Values that look like
credentials stay hidden until you press Show, and the stored copy does not have them.

**The editor** does completion, hover and validation against schemas from the cluster's own
`/openapi/v3`, so it offers what your server accepts, CRDs included, rather than what a bundled
copy of Kubernetes thinks. Validation runs locally with no cluster at all, and catches more than
the server does: a broken Deployment produced four diagnostics locally where
`kubectl apply --dry-run=server` reported one and stopped. Validating against the cluster is a
server dry-run you ask for each time, because it is a write path with `--dry-run` on it.

Where a field names another object, such as `configMapKeyRef.name` or a RoleBinding's `roleRef`,
completion offers the objects in that namespace. Which kind to look for comes out of the schema, so
it works for a CRD this app has never heard of.

**Save** puts a command or a manifest in a collection, or writes it back to the item it came from. It
re-reads the file first, so a change another window made is not lost. Closing a tab or the window
with unsaved changes asks first. **Apply to the cluster** sends it to the cluster
and asks first, saying what apply means: a field this manifest leaves out is removed from the live
object, and there is no undo. It is a separate route from the dry run rather than a flag on it, and
the approval is tied to the exact words being run, so a confirmation you gave to a dry run cannot
become a write.

**Browse** lists what a cluster is running and pulls objects out of it as manifests,
stripping `status`, `uid`, `resourceVersion`, `creationTimestamp` and `managedFields` so the result
applies again. A namespace field scopes what is listed; empty follows the command bar. Select
all works per group and across the whole list, and beside Ingest a readout shows the limit and
how many selected objects it would leave out. The limit is a preference: `all` by default, a
ceiling of 2000, set in Preferences under Storage & history.
Enhance shows what else could change, one group per transform with a diff and a tick
box each; formatting is its own group and starts off, so a real change cannot hide inside a
reindent. Secrets are never offered and never ingested, and the type is listed with that reason
rather than hidden. Read one from the command bar, where you can confirm it.

**Collections are files.** One YAML file each, holding commands and ingested manifests in folders,
in a directory you can `git init`. Export hands over the file exactly as it sits on disk, comments
included; import writes a file back in this app's own format and says so when it rewrote one.
Importing a file you already have is refused by name rather than overwriting it. Drag an item
between folders, or move it with the arrow keys from the grip on its row. A move that lands after
another window saved the file is applied to the file as it now stands, and the rail says so.

**Environments are files too**, each a named set of values for the `{{name}}` in a request. A value
fills a variable and can never be anything else: one reading `--kubeconfig=/tmp/x`, `delete` or
`; rm -rf /` is either refused or handed to kubectl as a single argument. Variables are substituted
before the command is frozen and classified, and one sitting in a verb or a flag name is refused.

**Before you send someone a collection, read it.** One you typed carries commands. One you ingested
carries whole objects out of a cluster, complete but for `status` and `uid`, including fields nobody
looked at on the way in. It carries no run output, no receipt and no credential, because none of
those is ever written into these files, and run history is kept outside the collection directory
entirely.

**Output that takes a while shows up as it is written.** That covers `logs -f`, `get -w`,
`events -w`, `wait`, `rollout status`, `drain` and `port-forward`. They end when you press Stop, when
the page goes away, when the engine stops, when the command finishes, or after an hour, whichever is
first. You see the output as kubectl wrote it and nothing of it is stored: run history keeps the line
and byte counts and why it ended.

Every other command has a limit: 30 seconds for a read, 10 minutes for one that asks you to confirm.
Stop ends it sooner. Stopping a command does not undo what it had already asked the cluster to do.

`exec` runs as a bounded one-shot, not a stream. `port-forward` runs as a stream, described below.
`attach` does not run, and the MCP endpoint and the testing surface do not exist yet.

Four things will bite you.

**Cloud clusters need your permission once.** A kubeconfig that authenticates with `exec`, which
covers EKS, GKE, AKS and anything calling `aws eks get-token`, `gke-gcloud-auth-plugin` or
`kubelogin`, runs no credential plugin until you allow it. Pick such a cluster and the window says
which program it needs and offers to allow it. Preferences lists them under Sign-in, where you can
take it back. From a terminal it is `kubectlman plugins grant aws`. Client certificates and static
tokens need nothing, which covers docker-desktop, kind and minikube.

**A green CI badge does not mean it runs on your platform.** The Windows leg skips every test that
spawns a child process, so no kubectl command has ever run there.

**`kubectl exec` reaches the cluster as a one-shot you confirm.** The gate asks first, and the
frozen words you approved are the words that run. An interactive `-i`/`-t` form is still refused
outright, and `attach` still does not reach the cluster: the proxy's reject list is narrowed to
`attach` alone for an exec run and left at kubectl's default otherwise, so attach is answered with
403 before the apiserver sees it, measured on v1.36.1. Use your terminal for an interactive
session.

**`port-forward` runs as a stream.** The socket is kubectl's own, bound to loopback only
(`--address` is refused before the confirm), and it lives and dies with the child: Stop, a closed
page, a stopped engine, the command ending by itself, or the hour ceiling, whichever is first.
The history row and the Receipt tab show the port kubectl printed, and claim none it did not.

What has actually been checked by running it:

| | verified | not verified |
|---|---|---|
| platforms | macOS by hand; CI green on all three | no kubectl has run on Windows; no window has opened on Windows or Linux |
| clusters | docker-desktop v1.36.1 | any remote cluster; any server older than 1.30 |
| cloud auth | a stand-in plugin on loopback | real EKS, GKE or AKS: no STS, OIDC or device-code prompt has run |
| installers | built on all three; macOS installed from the DMG and used | the Windows and Linux installers have never been launched |
| signing | nothing is signed | notarization, asar integrity and auto-update all need signing |
| editor | completion, hover, local validation, cluster dry-run, on docker-desktop; the unsaved-changes prompt in a browser and in the macOS window | any other cluster; never opened on Windows or Linux |
| save, apply | saving an edit back to a collection file, on docker-desktop; apply asks first with the right warning and the right words | the apply itself: nothing has been written to a cluster from this button |
| results | in a browser against docker-desktop: tables from `get pods -A`, `get all -A` and `get nodes`, every row action except confirming a delete, JSON and YAML, a run reopened from History | a table with CRD columns; a server with a very long listing |
| tabs, saving | in a browser, and in the macOS window through its menu | the keys themselves in the macOS window; the menu on Windows or Linux |
| output as it arrives | in a browser against docker-desktop: `logs -f`, `get -w`, `wait` and `rollout status`, and Stop; for `logs -f` also the tab closed mid-stream, the engine stopped mid-stream, the followed pod deleted, the proxy killed under it | `drain` and `events -w` against a real cluster; a cluster that is slow rather than gone |
| stopping a command | against a scripted `kubectl`: stopped before it starts, while it runs, and by closing the app | a `delete` held up by a finalizer on a real cluster |
| exec | a one-shot on docker-desktop, kubectl v1.36.1, through the CLI and the browser: gated and confirmed, output `hi`, exit 0, the upgrade recorded as 101 | the Windows leg, which skips child-process tests; any remote cluster; `kubectl cp`, still unreachable |
| port-forward | a stream on docker-desktop, kubectl v1.36.1, in a browser: the Forward button, the confirm, curl 200 through 127.0.0.1:18080, a loopback-only bind, Stop, the port kubectl printed recorded in the receipt, shown in the ending line, the Receipt tab and the history row; tab closed and engine SIGTERMed mid-forward, zero kubectl and zero layer A left in both | Windows; any remote cluster; a forward over an hour |
| ingest | a ConfigMap and the coredns Deployment off docker-desktop; in a browser there: the namespace field, select all per group and across the browse, the limit readout and its over-limit hint, and the limit preference across a reload | a cluster with CRDs, or where RBAC narrows what you may list; a truncated ingest end to end, the engine's note exercised only against a stub kubectl |
| collections | written, hand-edited, re-read and re-applied; a hand edit under the window was refused rather than overwritten | one machine's file opened on another; a network share |
| export, import | bytes matched the file on disk; re-import refused by name, loaded as a copy when asked | any browser but Chromium; the desktop window, where Electron does the download |
| dragging | between folders, reordered, and moved by arrow keys; a move over another window's write landed and said so | a touch screen, which has no drag event of this kind |

A kubectl found on your PATH is used as-is and the receipt says it was never verified. One this app
downloaded is checked against a SHA-256 served from the same origin as the binary, which catches
corruption but not a compromised origin. Signature verification is not performed. The receipt always
says which applies.

## Install

You need a `kubectl` on your PATH and a kubeconfig. For the app, that is all.

**[Releases](https://github.com/basraayman/kubectlman/releases)**: macOS (Apple
Silicon and Intel), a Windows installer, AppImage, deb and rpm.

Nothing is signed, so your OS will get in the way first. On macOS you are told the app "is damaged",
which it is not: that is what Gatekeeper says about anything it cannot check. One command after
dragging it to Applications:

```sh
xattr -dr com.apple.quarantine /Applications/kubectlman.app
```

On Windows, SmartScreen hides the Run anyway button behind **More info**. There is no publisher to
show, because nothing signed it. [CONTRIBUTING.md](CONTRIBUTING.md) has the per-platform detail,
the checksums, and which artifacts have ever been launched.

**Or run from a clone**, which is also the only way to get the CLI. Node 22 or newer:

```sh
git clone https://github.com/basraayman/kubectlman && cd kubectlman
npm install && npm run build
npm run serve      # browser: prints one URL with a launch token in the fragment
npm run app        # desktop window
```

The token stays in the URL fragment, so no server receives it and no log records it; each launch
issues a new one into a `0600` file. Both front ends talk to the same service, so whichever you
start second attaches to the one already running. Quitting the window stops only a service it
started itself.

## The CLI

```sh
alias kubectlman='node packages/cli/dist/index.js'

kubectlman targets
kubectlman run -- kubectl get pods -n kube-system
kubectlman runs --limit 10
kubectlman show <id>
kubectlman plugins                            # credential plugins needed, and which are granted
kubectlman plugins grant <command>            # let that binary authenticate you to a cluster
kubectlman plugins revoke <command>
```

`plugins grant` prints what granting does and asks you to type `yes`. With no terminal it refuses
unless you pass `--yes`, so a script cannot grant a credential plugin by accident.

kubectl's stdout goes to stdout and its stderr to stderr, while the receipt and everything the CLI
says itself go to stderr. So `kubectlman run -- kubectl get pods -o json | jq` works.

Exit codes are the child's own, plus `124` timeout, `128+n` signal, `64` usage, `69` service
unreachable, `70` unexpected answer, `77` refused, `78` confirmation declined or impossible.

## What it refuses to do

Every command is parsed into a frozen argv and classified before anything runs. It fails closed, so
a command it cannot read is refused or queried rather than waved through.

![The confirmation prompt for reading a Secret, showing the frozen argv](docs/images/gate.png)

An approval is an HMAC over those exact frozen words, keyed by the launch token. You cannot move it
to a different command, and it does not survive a restart.

**Refused outright.** `config`, `kuberc`, `plugin` and `proxy`, which would dismantle the app's own
protections or open a second listener. `edit` and the interactive `-i`/`-t` forms, which hang on a
pipe. `alpha`, which holds something different in every kubectl release. Flags that redirect the
connection or the identity, such as `--kubeconfig`, `--server`, `--token` and `--as`, because the
app supplies the target.

**Asks first.** Anything that changes cluster state, anything that reads Secrets, and any command
whose effect it cannot determine.

**Runs no credential plugin you have not granted.** kubectl's `credentialPluginPolicy` is `DenyAll`
on a fresh install. Each run gets an allowlist naming only the plugin that run's target needs, so a
run against docker-desktop carries `DenyAll` even while `aws` is granted for an EKS context.

Secret output never reaches history. The receipt records that it was withheld and why.

[SECURITY.md](SECURITY.md) describes the gate, the proxy chain, and what each layer does
and does not protect.

## Where things are stored

| platform | location |
|---|---|
| macOS | `~/Library/Application Support/kubectlman` |
| Linux | `$XDG_DATA_HOME/kubectlman`, else `~/.local/share/kubectlman` |
| Windows | `%LOCALAPPDATA%\kubectlman` |

`KUBECTLMAN_DATA`, an absolute path, moves all of it: that is how you run a scratch instance beside
your real one. A relative value is refused rather than ignored.

`runs/` keeps the newest 500 receipts at `0700`, with credential-shaped values removed and Secret
output withheld. It is still your cluster's data, and it carries its own `.gitignore`.

`collections/` is the one directory meant to be committed, one YAML file per collection, up to a
megabyte and 500 items each. It carries no `.gitignore`, so `git init` there picks up collections
and no receipts. Hand-editing is fine; saving from the window rewrites the file and a hand-written
comment will not survive that, while exporting does not rewrite it and a comment does. The sidebar
pages 50 at a time in filename order, because listing means parsing each file (134 files, 24 ms
here), so renaming a collection does not move it in the list.

`environments/` holds the values a request fills `{{name}}` from, at `0600`, deliberately not in
`collections/`: sharing a collection should not carry your values with it. They are plain text and
this is not a secret store. Put a namespace or an image tag in one, not a token.

`credential-plugins.json` lists the plugins you have granted, at `0600`, one absolute path each.
An entry that is not an absolute, normalised path is ignored with a warning rather than passed to
kubectl, which would reject the whole kuberc over one bad line and fail every command after it.

## Relationship to Postman

kubectlman borrows the interaction model Postman made familiar: a request builder beside a response
pane, collections in a sidebar, environments you switch between, and a history of what you ran.
People already know how to drive it, which is the point of the resemblance.

No Postman code, assets or trademarks are used, and nothing here talks to Postman's services.
**Postman is a trademark of Postman, Inc. This project is not affiliated with, endorsed by, or
sponsored by Postman, Inc.** Kubernetes and kubectl are trademarks of The Linux Foundation.

## Working on it

```sh
npm install
npm test
npm start         # prints a loopback URL with a launch token
```

Building it, the traps, the package layout and the conventions for a change are in
[CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through [SECURITY.md](SECURITY.md), not the
issue tracker.

## License

Apache-2.0. See [LICENSE](LICENSE).

Free for any use, commercial included. What it asks in return is attribution: section 4(d) requires
that [NOTICE](NOTICE) is reproduced in anything you redistribute, so the credit travels with the
code into a product or a fork. You also keep the copyright headers and state what you changed.
There is no copyleft, no field-of-use restriction and no fee.
