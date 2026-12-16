# kubectlman

A local-first workbench for `kubectl`, in the spirit of Postman: you type a real kubectl command,
it runs against a target you pick, and what comes back is a **receipt** — the exact command that
ran, the target, the binary and where it came from, the PATH it was found on, the exit code and
duration, and every Kubernetes API call the command made (verb, path, status, milliseconds).

It is a Node service on loopback with a browser UI served from it, and a small CLI that talks to
the same service. This is milestone 1: a service, a UI and a CLI. Collections, saved requests,
streaming and PTY sessions, MCP and an Electron shell are designed but do not exist yet. Read
"What is and is not verified" before deciding whether to trust it.

Nothing is sent anywhere. The service binds `127.0.0.1` only, checks a bearer token, the `Host`
header and the `Origin` header on every request, and makes no outbound connection of its own. The
only network traffic is kubectl talking to your cluster, through a loopback proxy the service
starts for each run so it can record the calls. The page it serves has a Content-Security-Policy
that stops anything it displays from fetching or framing another origin.

## What is and is not verified

Read this part first.

- **CI has never run, on any platform.** `.github/workflows/ci.yml` defines a macOS, Ubuntu and
  Windows matrix, but this branch has no remote and no upstream, so it has never been pushed and
  no workflow has executed. There is no green build to point at.
- **Only macOS has been exercised**, with Node 22, kubectl v1.36.1 and a local docker-desktop
  cluster. Linux and Windows are untested. The code is written to be portable (paths, data
  directories and modes are chosen per platform), but "written to be portable" is a claim, not a
  result.
- **The known Windows test failure is fixed, but still unverified there.**
  `packages/engine/test/proxy.test.ts` used to write `#!/bin/sh` stand-ins for kubectl with no
  platform guard, while every other test file guarded its own; it now guards them like the rest.
  That removes the one failure we knew about. It does not make the Windows leg green, because no
  leg has ever run.
- **Exec credential plugins do not work.** `packages/engine/src/main.ts` builds the managed kuberc
  with an empty allowlist (`managedKuberc(dir, [])`), which means deny-all, and the grants system
  only covers krew plugins, so there is currently no path by which a credential helper can run.
  A kubeconfig user that uses `exec` (`aws eks get-token`, `gke-gcloud-auth-plugin`, `kubelogin`,
  and so on) **will fail at the proxy on every run**. EKS and GKE contexts are in this group.
  Clusters that authenticate with a client certificate or a static token in the kubeconfig work;
  that is what the docker-desktop cluster uses. If your work cluster is on a cloud provider, this
  will look broken, and it is not your setup.
- **`kubectl exec` does not reach the cluster, even non-interactively.** The capture proxy's lower
  half is `kubectl proxy`, which refuses the pod `exec` and `attach` subresources by default. The
  app used to switch that refusal off ahead of a later milestone's streaming support, which meant
  anything that found the port could exec into a pod as you; the override is gone. So the gate
  will ask you to confirm `kubectl exec web-1 -- ls` and the proxy will then refuse it. Use your
  terminal for exec until streaming lands properly.
- **The capture proxy's lower half has no authentication of its own.** The listener your kubectl
  talks to requires a per-session secret and checks the `Host` header; the `kubectl proxy` behind
  it cannot require anything, because it has no mechanism to. It binds loopback on an
  OS-assigned port and exists only for the length of one run, which bounds the exposure rather
  than removing it. See the comment at `startProxySession` for what is and is not closed.
- **The design's open question is still open.** The transport design rests on a proxy chain
  retiring the cost of repeated credential-helper invocations (about 94 per schema load, measured
  on a stub). It has not been measured against a real EKS or GKE context, and with the item above
  it cannot be yet.
- **The service cannot download a kubectl for you.** The download-and-verify code exists
  (`packages/engine/src/download.ts`) but nothing in the running service calls it, so the only
  kubectl the service will ever use is one already on your machine. If you want a specific
  version, install it yourself.
- **Binary provenance is weaker than it sounds.** Sigstore signature verification is blocked
  upstream, so a kubectl this app installed is checked against a checksum served from the same
  origin, which catches corruption, not a compromised origin. A kubectl found on your PATH is used
  as it is and the receipt says it was never verified. A kubectl sitting in the app's own cache
  directory with no install record beside it is reported as unverifiable: it will run, but it is
  never preferred over the one on your PATH.
- The automated tests (`npm test`) cover the engine and the CLI. They are not a substitute for the
  platform runs above.

## Requirements

Node 22 or newer, and a `kubectl` on your PATH. A kubeconfig at `~/.kube/config`, or `KUBECONFIG`.

```
npm install
```

## Start the service

```
npm start
```

This prints one URL, with a launch token in the fragment:

```
  open   http://127.0.0.1:60133/#token=...
```

Open it in a browser. The token is in the fragment so it is never sent to a server or written to a
log. Each launch issues a new token, writes it to a `0600` file in the data directory, and writes
the port it chose to a `port` file beside it. Set `KUBECTLMAN_PORT` to pick a port yourself.

**About `npm start`.** The engine is untranspiled TypeScript. There is no build step, so
`npm start` runs Node directly with two experimental flags, `--experimental-transform-types` and
`--disable-warning=ExperimentalWarning`, plus a small resolve hook (`packages/engine/loader.mjs`)
that maps the sources' `./x.js` imports onto `./x.ts`. This is deliberate for now and it is
fragile: it depends on behaviour Node still labels experimental, so a Node version bump could
change or break it. It is tested on Node 22 only.

## The CLI

The CLI talks to the running service over loopback. It reads the token from the token file, never
from the command line (a token in `argv` is visible to every process on the machine in `ps`).

```
npm run -w @kubectlman/cli build
alias kubectlman='node packages/cli/dist/index.js'

kubectlman targets
kubectlman run -- kubectl get pods -n kube-system
kubectlman run --explain -- kubectl get pods -n kube-system
kubectlman runs --limit 10
kubectlman show <id>
```

- `targets` lists the contexts in your kubeconfig, as the service sees them. With more than one
  you must say which: `--target <id>`.
- `run -- <command>` runs one kubectl command. Everything after `--` is the command.
  `--explain` adds the resolved PATH, where it came from, and the binary's provenance.
  `--timeout <ms>` asks for a shorter limit than the service's own 30 second ceiling.
- `runs` and `show` read run history from the service.
- If it cannot find the service it looks for the token and port files in the data directory; give
  `--port` or `KUBECTLMAN_PORT` to override the port.

Streams are kept apart so pipelines work: kubectl's stdout goes to the CLI's stdout and its stderr
to stderr, while the receipt and every message from the CLI itself go to stderr.

### Withheld output

Output is redacted before it is stored or returned. When a stream is not kept at all, the CLI does
not print nothing; it says so, in the engine's words and with the reason (`secret-context`,
`oversize` or `unscannable`), on stderr. `--raw` prints the child's own bytes instead of the
retained ones. That is your own screen, and your own credentials, but think before you pipe it
somewhere.

### Confirmation

When the gate wants a confirmation the service answers with the frozen argv. The CLI prints
**that**, not the text you typed, because the approval is bound to those exact words, then asks you
to type `yes` on the terminal. There is no default answer.

- With no terminal (a pipe, a script, CI) it refuses and exits 78. Nothing is run.
- `--yes` approves without asking. It still prints the frozen command it is approving. It is opt-in
  and per invocation; there is no config setting that turns it on.

### Exit codes

| code | meaning |
|---|---|
| 0 and up | the command ran; this is its own exit code |
| 128 + n | the command was killed by signal n |
| 124 | the command hit its time limit |
| 64 | usage error |
| 69 | the service is not reachable (not running, no token or port file, bad token) |
| 70 | the service answered something unexpected |
| 77 | the service refused the command; nothing ran |
| 78 | a confirmation was needed and was not given (declined, or no terminal); nothing ran |

kubectl uses 1 for most failures, so these stay clear of it. They can still collide with a
child's own code in principle (a command could itself exit 64).

## What the gate does

Every command is parsed into a frozen argv after variables are resolved, then classified before
anything executes. The gate **fails closed**: a command it cannot understand is refused or asked
about, never waved through.

- **Runs without asking:** reads such as `get`, `describe`, `logs`, `top`, `events`, `explain`,
  `version`, `api-resources`, and `wait`.
- **Needs confirmation (409):** anything that changes cluster state (`apply`, `delete`, `create`,
  `patch`, `scale`, `rollout`, `drain`, `label` ...), `exec`/`attach`/`debug`/`port-forward`
  without a terminal-hungry flag, anything that reads Secrets (`get secrets`, a `--raw` path under
  `/secrets`), and any verb the gate has not classified. A command that reads from a file, or
  has a flag it cannot place, is asked about because what it touches cannot be known.
- **Refused (403):** `config`, `kuberc`, `plugin` and `proxy` (they would take apart the app's own
  protections or open a second listener), `edit` and interactive `-i`/`-t` forms (no terminal),
  `alpha` (a staging area holding something different in every kubectl release), a relative file
  path, and flags that would redirect the connection or the identity (`--kubeconfig`, `--server`,
  `--token` and similar). The app supplies the target and credentials.

An approval is an HMAC over the exact frozen argv, keyed by the launch token. It cannot move to a
different command and does not survive a restart. The service never hands one out; whoever can read
the token file can compute it, which is why that file is `0600`.

**A file path must say which file.** `kubectl apply -f ./deploy.yaml` is read by a child of the
service, whose working directory is wherever `npm start` ran — not yours. The CLI sends its own
`cwd` with every run and the service makes the path absolute before the gate sees it, so the
confirmation dialog names a file you can identify and the approval is bound to that exact path. A
caller with no working directory — the browser has none — is refused with a reason rather than
handed a different file of the same name. `-`, a URL and an already-absolute path are untouched,
and `kubectl logs -f web-1` is not a file read, which is why the resolution is done with the
generated table rather than by matching the flag's spelling.

**The gate reads argv the way kubectl does, from a generated table.** kubectl defines flags per
command, not globally — `-f` is `--filename` on `apply` and `--follow` on `logs`, `-p` is
`--patch` on `patch` and `--previous` on `logs` — so a flat list of flag names cannot say what a
word means. `packages/engine/src/generated/kubectl-<version>.ts` holds `(command, flag) -> arity`
for every command and subcommand, generated from the binary's own `--help`, and the command list
the gate classifies comes from the same place — from `kubectl __complete ""`, which is the only
listing that includes `help` and `options` (`kubectl --help` gives 43 commands where completion
gives 45), plus a probe for the commands cobra hides from every listing, of which `alpha` is one. Regenerate it with
`npm run flags:generate -w @kubectlman/engine`; `kubectlhelp.test.ts` regenerates and diffs it
against whatever kubectl is on `PATH`, failing on a drift within one version and skipping on a
different one. A flag the named command does not define has no arity, and the gate asks rather
than guesses.

Output of a command that reads Secrets is not retained in history, only a marker saying why.

## Where things are stored

Everything lives in one per-user data directory:

| platform | location |
|---|---|
| macOS | `~/Library/Application Support/kubectlman` |
| Linux | `$XDG_DATA_HOME/kubectlman`, else `~/.local/share/kubectlman` |
| Windows | `%LOCALAPPDATA%\kubectlman` |

- `token` and `port`: the current launch (the token is `0600`; on Windows file modes cannot enforce
  that, so the protection is the folder's per-user ACL).
- `runs/`: run history, the newest 500 receipts as JSON, mode `0700`. It holds commands, targets,
  PATH and environment, and API-call traces, with credential-looking values removed and Secret
  output withheld, but it is still your cluster's data. It is excluded from git by its own
  `.gitignore`.
- `kuberc`, `binaries/`: the app's managed kuberc and any kubectl it has downloaded.

## Layout

- `packages/engine`: the service, the gate, the proxy chain and the UI it serves.
- `packages/cli`: the CLI.
- `docs/superpowers/specs/2026-12-15-kubectlman-design.md`: the design and its later milestones.

```
npm test          # engine and CLI tests
npm run typecheck
```

## License

Apache-2.0. See `LICENSE`.
