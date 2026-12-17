# kubectlman

A local workbench for `kubectl`. Build a command, run it against a target you picked, and see
exactly what happened.

![The kubectlman window, running kubectl get pods against a local cluster](docs/images/workbench.png)

Nothing leaves your machine. The service binds `127.0.0.1` and makes no outbound connection of its
own. The only network traffic is kubectl talking to your cluster.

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

The command bar, the gate, receipts, history, the cluster panel and credential-plugin grants all
work. The verb and resource lists come from the cluster in front of you and what RBAC permits you
there, so a custom resource shows up without anyone having written it down. You can download a
kubectl from the app and pin one per target.

There is a YAML editor with completion, hover and validation. Schemas come from the cluster's own
`/openapi/v3`, so what it offers you is what the server in front of you actually accepts, including
your CRDs, and not what some bundled copy of Kubernetes 1.36 thinks. Validation runs locally with
no cluster at all; validating against the cluster is a server dry-run you ask for per use, because
it is a write path with `--dry-run` on it rather than a read.

Validating locally first is worth more than it sounds: a broken Deployment produced four
diagnostics locally where `kubectl apply --dry-run=server` reported one and stopped.

Where a field names another object, such as `configMapKeyRef.name`, `serviceAccountName` or a
RoleBinding's `roleRef`, the suggestions are the objects in that namespace. Which kind to look for
is read out of the schema rather than a list in this app, so it works for a CRD nobody here has
heard of, and the names are read when the editor asks for a completion rather than as you type.

The cluster tab in the sidebar browses what the cluster is running and pulls objects out of it as
manifests. `status`, `uid`, `resourceVersion`, `creationTimestamp` and `managedFields` come off on
the way in, which is what makes an object applicable again. Enhance shows what else can be changed,
one group per transform, with the whole-file diff underneath and a tick box per group. Formatting is
a group of its own and starts off, so a real change cannot hide inside a reindent.

Secrets are never offered and never ingested. `kubectl get` on a Secret needs a confirmation these
reads do not carry, so the type is listed with that reason rather than hidden. Read one from the
command bar, where you can confirm it.

Collections are files. Each one is a YAML file holding commands and ingested manifests side by
side in folders, in a directory you can `git init`. What you pull out of a cluster is written to one
before the editor opens it, so closing the window does not lose it, and what comes back out is byte
for byte what went in. The manifest in the file still applies.

Drag an item to another folder or to another place in the list, and the file is rewritten. The grip
on each row works from the keyboard too: focus it and the arrow keys move the item, Home and End
send it to either end. If another window saved the file first, the move is applied to the file as it
now stands rather than refused, and the rail says so. An item cannot be dragged between
collections: that would be two file writes with nothing atomic between them.

**Export sends a collection to somebody; import takes one.** Export hands over the file as it is on
disk, comments included, so what they receive is byte for byte what `git show` would print in your
repository. Import reads a file back and writes it in this app's own format, so only the fields
this version models reach your collection directory. The rail says when a file was rewritten that
way. Importing a file you already have is refused by filename rather than overwriting it, and you
are asked whether to load it as a second collection.

**An exported collection carries what the collection carries.** For one you typed, that is commands.
For one you ingested, that is whole objects out of a cluster, stripped of `status` and `uid` but
otherwise complete, including fields nobody looked at on the way in. It carries no run output, no
receipt and no credential, because none of those is ever written into one of these files. Read it
before you send it.

Environments are files too, each a named set of values for the `{{name}}` in a request, switchable
from the bar beside the target and remembered across restarts. A value fills a variable and can never be anything else. One that
reads `--kubeconfig=/tmp/x`, `delete` or `; rm -rf /` is either refused or handed to kubectl as a
single argument. Variables are substituted before the command is frozen and classified, and one
sitting in a verb or a flag name is refused outright.

Run history stays out of your collections. A run records which saved request it came from, so a
collection can show its own history, and nothing of a receipt is ever written into a collection
file.

The MCP endpoint and the testing surface do not exist yet.

Three things will bite you, so they go here rather than in a footnote.

**Cloud clusters need one command before they work.** If your kubeconfig authenticates with
`exec`, which covers EKS, GKE, AKS and anything calling `aws eks get-token`,
`gke-gcloud-auth-plugin` or `kubelogin`, no credential plugin runs until you grant it:

```sh
kubectlman plugins                  # what your kubeconfig needs, and what granting it means
kubectlman plugins grant aws        # then type yes
```

Until you do, those contexts fail with kubectl's own `policy set to "DenyAll"`. Client certificates
and static tokens need nothing, which covers docker-desktop, kind and minikube. This has never run
against a real EKS, GKE or AKS cluster, only against a stand-in plugin and a local API server, so
the first thing to break will be something nobody has seen.

**A green CI badge does not mean it runs on your platform.** CI is green on macOS, Ubuntu and
Windows, and the built service starts and serves its page on all three. But the Windows leg skips
every test that spawns a child process, so no kubectl command has ever run on Windows, and the
desktop window has only ever been opened on macOS.

**`kubectl exec` does not reach the cluster**, even non-interactively. Use your terminal.

What has actually been checked by running it:

| | verified | not verified |
|---|---|---|
| platforms | macOS by hand; CI green on all three | no kubectl command has ever run on Windows; no window has opened on Windows or Linux |
| clusters | docker-desktop v1.36.1 | any remote cluster; any server older than 1.30 |
| cloud auth | a stand-in plugin on loopback | real EKS, GKE or AKS: no STS, OIDC or device-code prompt has ever run |
| installers | built on all three; macOS installed from the published DMG and used | the Windows and Linux installers have never been launched by anyone |
| signing | nothing is signed | notarization, asar integrity and auto-update all depend on signing |
| the editor | completion, hover, local validation and cluster dry-run, all run against docker-desktop | any cluster but that one; the editor has never been opened on Windows or Linux |
| ingest | browsed and pulled a ConfigMap and the coredns Deployment off docker-desktop | a cluster with CRDs, or one where RBAC narrows what you may list |
| collections | written, hand-edited, re-read and re-applied against docker-desktop; a hand edit under the window was refused rather than overwritten | a collection written by one machine and opened on another; a file on a network share |
| export and import | exported from the window and the bytes matched the file on disk; re-imported, refused by filename, and loaded as a copy when asked | any browser but Chromium; the desktop window, where a download goes through Electron rather than the browser's own downloader |
| dragging an item | dragged between folders and reordered against docker-desktop, and moved with the arrow keys from the grip; a move over a revision another window had already written landed and said so | a touch screen, where there is no drag event of this kind at all |

A kubectl found on your PATH is used as-is and the receipt says it was never verified. One this app
downloaded is checked against a SHA-256 served from the same origin as the binary, which catches
corruption but not a compromised origin. Signature verification is not performed. The receipt always
says which applies.

## Install

You need a `kubectl` on your PATH and a kubeconfig. For the app, that is all.

### Download a build

**[Latest release](https://github.com/basraayman/kubectlman/releases/latest)** has macOS (Apple
Silicon and Intel), a Windows installer, and AppImage, deb and rpm for Linux.

Nothing is signed, so your operating system will get in the way first. On macOS you will either be
told the app "is damaged", which it is not, that being what Gatekeeper says about anything it
cannot check, or it will open from a hidden read-only copy without telling you. One command after
dragging it to Applications avoids both:

```sh
xattr -dr com.apple.quarantine /Applications/kubectlman.app
```

On Windows, SmartScreen shows "Windows protected your PC" and hides the Run anyway button behind
the **More info** link. There is no publisher to show, because nothing signed it.

[CONTRIBUTING.md](CONTRIBUTING.md) has the per-platform detail, which artifact is yours, the
checksums, and which of these has ever actually been launched.

### Or run from a clone

Node 22 or newer. This is also the only way to get the CLI, which the installers do not include.

```sh
git clone https://github.com/basraayman/kubectlman
cd kubectlman
npm install
npm run build
```

Then start either front end:

```sh
npm run serve      # browser: prints one URL with a launch token in the fragment
npm run app        # desktop window
```

`npm run serve` prints something like `open http://127.0.0.1:60133/#token=...`. The token stays in
the fragment, so no server ever receives it and no log records it. Each launch issues a new one
into a `0600` file.

Both front ends talk to the same service, so whichever you start second attaches to the one already
running. Quitting the window stops only a service it started itself, never one you started with
`npm run serve`.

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

Set `KUBECTLMAN_DATA` to an absolute path to move all of it, which is how you run a scratch
instance beside your real one. Without it, a second engine overwrites the first's `port` and
`token`, and since those are how the CLI and the desktop app find a running engine, the first one
keeps running while nothing can reach it. A relative value is refused rather than ignored.

`runs/` holds the newest 500 receipts at mode `0700`, with credential-shaped values removed and
Secret output withheld. It is still your cluster's data. It carries its own `.gitignore` so it
cannot be committed by accident.

`collections/` holds one YAML file per collection, up to a megabyte and 500 items each, and it is
the one directory here meant to be committed. It carries no `.gitignore`, because a receipt holds cluster output and a collection is
something you send to someone. `git init` in `collections/` picks up collections and no receipt.
Hand-editing a file is fine. Saving from the window rewrites it, so a comment you added by hand
does not survive that; exporting does not rewrite it, so a comment does survive being sent to
somebody.

The sidebar reads 50 collections at a time and says how many there are in all, because listing them
means parsing each file: 50 files took 10 ms on this machine and 134 took 24 ms, so a directory of a
thousand would cost about 200 ms on every save if the list were not paged. It pages in filename
order, which is the name a collection was created with. Renaming one does not move it in the list.

`environments/` holds the variable values a request fills `{{name}}` from, one file per
environment, at mode `0600`, and not in `collections/`: sharing a collection should not carry your
values with it. They are plain text and this is not a secret store. Put a namespace or an image tag
in one, not a token.

`credential-plugins.json` holds the plugins you have granted, at mode `0600`, beside the launch
token. Each entry is one absolute path. Editing it by hand is fine. An entry that is not an
absolute, normalised path gets ignored with a warning rather than passed to kubectl, which would
reject the whole kuberc over one bad line and then fail every command you ran.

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
