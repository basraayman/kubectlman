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

This is milestone 1 of a longer design: a service, a browser UI and a CLI. Collections, saved
requests, streaming, `exec`, an MCP endpoint and a packaged desktop app are designed but not built.

Three things will bite you, so they go here rather than in a footnote:

1. **Cloud clusters do not work yet.** A kubeconfig that authenticates with `exec` (EKS, GKE, AKS,
   anything using `aws eks get-token` or `gke-gcloud-auth-plugin`) fails on every run. Client
   certificates and static tokens work, which is what docker-desktop, kind and minikube use.
2. **CI has never run.** No remote existed while this was built, so the macOS, Linux and Windows
   workflow has never executed. Only macOS has been exercised, by hand.
3. **`kubectl exec` does not reach the cluster**, even non-interactively. Use your terminal.

[docs/status.md](docs/status.md) has the full list, including what "verified" means for the kubectl
binary it runs.

## Install

Node 22 or newer, a `kubectl` on your PATH, and a kubeconfig.

```
git clone https://github.com/basraayman/kubectlman
cd kubectlman
npm install
npm start
```

`npm start` prints one URL with a launch token in the fragment:

```
  open   http://127.0.0.1:60133/#token=...
```

Open it. The token stays in the fragment, so it is never sent to a server or written to a log. Each
launch issues a new one into a `0600` file.

There is no published package yet and no installer. `npm start` runs Node on untranspiled
TypeScript with two experimental flags and a resolve hook, which works on Node 22 and is expected to
break on a version bump.

## The CLI

```
npm run -w @kubectlman/cli build
alias kubectlman='node packages/cli/dist/index.js'

kubectlman targets
kubectlman run -- kubectl get pods -n kube-system
kubectlman runs --limit 10
kubectlman show <id>
```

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

## Relationship to Postman

kubectlman borrows the interaction model that Postman made familiar: a request builder beside a
response pane, collections in a sidebar, environments you switch between, and a history of what you
ran. The point of the resemblance is that people already know how to drive it.

No Postman code, assets or trademarks are used, and nothing here talks to Postman's services.
**Postman is a trademark of Postman, Inc. This project is not affiliated with, endorsed by, or
sponsored by Postman, Inc.** Kubernetes and kubectl are trademarks of The Linux Foundation.

## Development

```
npm test          # engine and CLI
npm run typecheck
```

- `packages/engine`: the service, the gate, the proxy chain, and the UI it serves.
- `packages/cli`: the CLI.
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
