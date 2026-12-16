# kubectlman

A local workbench for `kubectl`. You type a real kubectl command, pick a target, and get back a
**receipt**: the exact argv that ran, the binary and where it came from, the exit code, the
duration, and every Kubernetes API call the command made, with verb, path, status and milliseconds.

```
$ kubectlman run --explain -- kubectl get pods -n kube-system
NAME                                     READY   STATUS    RESTARTS   AGE
coredns-7c65d6cfc9-4jvxk                 1/1     Running   0          4d
...

  command   kubectl get pods -n kube-system
  target    docker-desktop
  binary    /Users/you/.docker/bin/kubectl  v1.36.1  (found on PATH, never verified)
  exit 0    44 ms
  calls     GET /api/v1/namespaces/kube-system/pods  200  31 ms
            GET /api?timeout=32s                     200   2 ms
```

Nothing leaves your machine. The service binds `127.0.0.1` only and makes no outbound connection of
its own. The only network traffic is kubectl talking to your cluster.

## Status: early, and honest about it

This is milestone 1 of a longer design: a service, a browser UI, a CLI and a desktop window.
Collections, saved requests, streaming, `exec`, an MCP endpoint and a signed installer are designed
but not built.

Three things will bite you, so they go here rather than in a footnote:

1. **Cloud clusters need one command before they work.** A kubeconfig that authenticates with
   `exec` (EKS, GKE, AKS, anything using `aws eks get-token`, `gke-gcloud-auth-plugin` or
   `kubelogin`) runs no credential plugin until you grant it:

   ```
   kubectlman plugins                  # what your kubeconfig needs, and what granting it means
   kubectlman plugins grant aws        # then type yes
   ```

   Until then those contexts fail with kubectl's own `policy set to "DenyAll"`. Client
   certificates and static tokens need nothing, which is docker-desktop, kind and minikube.
   **It has never been run against a real EKS, GKE or AKS cluster** — only against a stand-in
   plugin and a local API server — so the first thing to fail will be something nobody has seen.
2. **A green CI badge does not mean the app runs on your platform.** CI runs on macOS, Ubuntu and
   Windows and all three are green, and the built service now starts and serves its page on all
   three. But the Windows leg skips every test that spawns a child process, so **nothing has ever
   run a kubectl command on Windows**, and the desktop window has only ever been opened on macOS.
3. **`kubectl exec` does not reach the cluster**, even non-interactively. Use your terminal.

[docs/status.md](docs/status.md) has the full list, including what "verified" means for the kubectl
binary it runs.

## Install

Node 22 or newer, a `kubectl` on your PATH, and a kubeconfig.

```
git clone https://github.com/basraayman/kubectlman
cd kubectlman
npm install
npm run build
```

Then pick a front end. **Both are onto the same service** — one long-lived local engine, with the
browser and the window as two views of it. Start either; the other attaches to whatever is already
running.

**In your browser:**

```
npm run serve
```

It prints one URL with a launch token in the fragment:

```
  open   http://127.0.0.1:60133/#token=...
```

Open it. The token stays in the fragment, so it is never sent to a server or written to a log. Each
launch issues a new one into a `0600` file.

**As a desktop app:**

```
npm run app
```

The window starts the service if none is running and attaches to one if there is, then loads the
same page over `http://127.0.0.1:<port>` with the same token. It is a front end, not a host: the
window navigates nowhere but that one origin, has no preload and no Node in the page, and quitting
it stops only a service it started itself — never one you started with `npm run serve`.

**There is still no installer and nothing is signed.** `npm run app` runs the development Electron
binary out of `node_modules`. Packaging, notarization and Windows signing are the next piece of
work. If you are running the app rather than packaging it, flip the Electron fuses once per
`npm install`, which turns off `ELECTRON_RUN_AS_NODE` and three neighbours:

```
npm run app:fuses
npm run app:fuses -- --check     # read them back, change nothing
```

`npm start` still runs the engine straight from its TypeScript sources behind two experimental
flags and a resolve hook. It is the development path and nothing is packaged from it; `npm run
build` produces `packages/engine/dist/`, which runs on plain Node with no flags and is what ships.

## The CLI

```
npm run build                                 # if you have not already
alias kubectlman='node packages/cli/dist/index.js'

kubectlman targets
kubectlman run -- kubectl get pods -n kube-system
kubectlman runs --limit 10
kubectlman show <id>
kubectlman plugins                            # credential plugins needed, and which are granted
kubectlman plugins grant <command>            # let that binary authenticate you to a cluster
kubectlman plugins revoke <command>
```

`plugins grant` prints what granting does and then asks you to type `yes`. With no terminal it
refuses unless you pass `--yes`, so a script cannot grant a credential plugin by accident.

kubectl's stdout goes to stdout and its stderr to stderr, while the receipt and everything the CLI
says itself go to stderr, so `kubectlman run -- kubectl get pods -o json | jq` works.

Exit codes are the child's own, plus `124` timeout, `128+n` signal, `64` usage, `69` service
unreachable, `70` unexpected answer, `77` refused, `78` confirmation declined or impossible.

## What it refuses to do

Every command is parsed into a frozen argv, then classified before anything runs. It fails closed: a
command it cannot read is refused or queried, never waved through.

**Refused outright**: `config`, `kuberc`, `plugin` and `proxy`, which would dismantle the app's own
protections or open a second listener. `edit` and interactive `-i`/`-t` forms, which hang on a pipe.
`alpha`, which holds something different in every kubectl release. Flags that redirect the
connection or the identity, such as `--kubeconfig`, `--server`, `--token` and `--as`. The app
supplies the target.

**Asks first**: anything that changes cluster state, anything that reads Secrets, and any command
whose effect it cannot determine.

**Runs no credential plugin you have not granted.** kubectl's own `credentialPluginPolicy` is set
to `DenyAll` on a fresh install, and each run is given an allowlist naming only the plugin that
run's target needs — so a run against docker-desktop carries `DenyAll` even while `aws` is granted
for an EKS context.

An approval is an HMAC over those exact frozen words, keyed by the launch token. It cannot be moved
to a different command and does not survive a restart.

Secret output is never written to history. The receipt records that it was withheld and why.

[docs/security.md](docs/security.md) describes the gate, the proxy chain and what each layer does
and does not protect.

## Where things are stored

| platform | location |
|---|---|
| macOS | `~/Library/Application Support/kubectlman` |
| Linux | `$XDG_DATA_HOME/kubectlman`, else `~/.local/share/kubectlman` |
| Windows | `%LOCALAPPDATA%\kubectlman` |

`runs/` holds the newest 500 receipts at mode `0700`, with credential-shaped values removed and
Secret output withheld. It is still your cluster's data. It has its own `.gitignore` so it cannot
be committed by accident.

`credential-plugins.json` holds the credential plugins you have granted, at mode `0600`, beside the
launch token. Each entry is one absolute path. Editing it by hand is fine; an entry that is not an
absolute, normalised path is ignored with a warning rather than passed to kubectl, which refuses a
whole kuberc over one and would then fail every command.

## Relationship to Postman

kubectlman borrows the interaction model that Postman made familiar: a request builder beside a
response pane, collections in a sidebar, environments you switch between, and a history of what you
ran. The point of the resemblance is that people already know how to drive it.

No Postman code, assets or trademarks are used, and nothing here talks to Postman's services.
**Postman is a trademark of Postman, Inc. This project is not affiliated with, endorsed by, or
sponsored by Postman, Inc.** Kubernetes and kubectl are trademarks of The Linux Foundation.

## Development

```
npm test          # engine, CLI and app
npm run typecheck
npm run build     # emits packages/*/dist — what ships
npm run smoke     # starts the BUILT service and checks it serves its own page
npm start         # the engine from its TypeScript sources, for editing it
```

`npm start` and `npm run serve` are not the same path. `npm start` runs `src/main.ts` behind
`--experimental-transform-types` and a resolve hook, so editing the engine and restarting is the
whole cycle. `npm run serve` runs `dist/main.js` on plain Node with no flags, which is what the
desktop app launches and what any package will contain. `npm run smoke` is the only thing that
checks the second one, because the tests import the TypeScript and would pass either way.

- `packages/engine`: the service, the gate, the proxy chain, and the UI it serves.
- `packages/cli`: the CLI.
- `packages/app`: the Electron window — service discovery, the navigation lockdown and the fuses.
- [docs/design.md](docs/design.md): the full design, including the milestones not yet built.
- [docs/status.md](docs/status.md): what has and has not been verified.
- [docs/security.md](docs/security.md): the threat model and the gate.

Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through
[SECURITY.md](SECURITY.md), not the issue tracker.

## License

Apache-2.0. See [LICENSE](LICENSE).

Free for any use, commercial included. What the license asks in return is
attribution: section 4(d) requires that [NOTICE](NOTICE) is reproduced in anything you
redistribute, so the credit travels with the code into a product or a fork. You also keep the
copyright headers and state what you changed. There is no copyleft, no field-of-use restriction and
no fee.
