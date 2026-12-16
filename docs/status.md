# What has and has not been verified

Written at the milestone 1 merge. If you are deciding whether to trust this with a cluster you care
about, read the whole page.

## Platforms

**CI has never run, on any platform.** `.github/workflows/ci.yml` defines a macOS, Ubuntu and
Windows matrix on Node 22. The repository had no remote while this was built, so no workflow has
ever executed. There is no green build to point at.

**Only macOS has been exercised**, by hand, with Node 22, kubectl v1.36.1 and a local
docker-desktop cluster. The code chooses paths, data directories and file modes per platform, but
that is a claim about the source, not a result.

One Windows failure was found by reading and fixed: `packages/engine/test/proxy.test.ts` wrote
`#!/bin/sh` stand-ins for kubectl with no platform guard, while every other test file guarded its
own. It guards them now. That removes the failure we knew about; it does not make the Windows leg
green, because no leg has run.

## Authentication to clusters

**Exec credential plugins work once you grant them, and have never been run against a real cloud
cluster.** Both halves matter.

A kubeconfig user with an `exec` block names a binary kubectl runs to mint a credential. The managed
kuberc is `credentialPluginPolicy: DenyAll` on a fresh install, so nothing runs until you say so:

```
kubectlman plugins                  # what is needed, what it resolves to, what granting means
kubectlman plugins grant aws
```

The kuberc is written per run with only the plugin that run's target needs, so a run against
docker-desktop carries `DenyAll` even while `aws` is granted for an EKS context.

**What was measured**, against kubectl v1.36.1 with a stand-in plugin that prints a valid
`ExecCredential` and logs each invocation:

- A run fails before the grant with kubectl's own `policy set to "DenyAll"`, and the plugin is not
  executed. After the grant the same run succeeds, exit 0, with four recorded wire calls.
- The credential the plugin minted reached a local API server and appeared in **none** of the
  receipt, the recorded calls, the run history, or the history files on disk.
- Revoking restores the refusal and the plugin stops running.
- The allowlist matches `command` only: an entry with deliberately wrong `args` still ran the
  plugin. kubectl resolves the kubeconfig's command and the allowlist entry each through PATH and
  compares exactly; the same basename elsewhere does not match, symlinks are not followed, and there
  is no prefix or glob matching.
- A non-normalised or empty allowlist entry is not a bad grant but a **global** failure: kubectl
  refuses the whole kuberc and exits 1 on every invocation carrying it, `kubectl version --client`
  included. The grant store refuses to write one and drops one a hand-edited file carries.

**What was not measured, and cannot be from here: a real EKS, GKE or AKS context.** There is no
cloud cluster to test against. The stand-in is a shell script on loopback; it does not do STS, OIDC,
token caching, a device-code prompt, or a 2-second cold start. Treat the first run against a real
cloud cluster as untested, because it is.

Clusters that authenticate with a client certificate or a static token in the kubeconfig need no
grant at all. docker-desktop, kind and minikube are in that group.

Three related findings worth knowing:

- Revoking a grant leaves the `kuberc-<hash>` file that allowlist was written to sitting in the
  data directory. It is inert — the path a run uses is derived from the current grants every time,
  and the gate refuses `--kuberc` for every caller, so nothing can reach it — but it is a file
  describing a permission you have withdrawn, and nothing deletes it yet.

- An **interactive** helper (`interactiveMode: Always`) is run with no terminal, so a helper that
  needs to prompt fails rather than asking. The report and the consent text both say so.
- npm's injected `node_modules/.bin` entries are now stripped from the resolved PATH. `npm start`
  prepends one per directory up to the filesystem root; all but the first do not exist and are
  writable by any process running as you. While plugins were deny-all this was inert; it is not any
  more.

## Commands that do not reach the cluster

**`kubectl exec` and `kubectl attach`**, even non-interactively. The capture proxy's lower half is
`kubectl proxy`, which refuses the pod `exec` and `attach` subresources by default. The app used to
switch that refusal off ahead of a later milestone, which meant anything that found the port could
exec into a pod as you. The override is gone, so the gate will ask you to confirm
`kubectl exec web-1 -- ls` and the proxy will then refuse it. Use your terminal.

`port-forward` is deliberately still reachable through the proxy; the gate asks before it runs.

## The kubectl binary it runs

**The service cannot download one for you.** The download-and-verify code exists in
`packages/engine/src/download.ts`, but nothing in the running service calls it. The only kubectl it
will ever use is one already on your machine.

**Provenance is weaker than the word suggests.** Sigstore signature verification is blocked
upstream, so a kubectl this app installed is checked against a checksum served from the same origin.
That catches corruption, not a compromised origin. A kubectl found on your PATH is used as-is and
the receipt says it was never verified. A kubectl sitting in the app's cache with no install record
beside it is reported as unverifiable: it will run, but it is never preferred over your PATH.

The receipt always says which of these applies. Read it rather than assuming.

## The flag table

The gate reads argv the way kubectl does, from a table generated from the binary's own `--help`.
kubectl defines flags per command, not globally: `-f` is `--filename` on `apply` and `--follow` on
`logs`; `-p` is `--patch` on `patch` and `--previous` on `logs`. A flat list of flag names cannot
say what a word means.

`packages/engine/src/generated/kubectl-<version>.ts` holds `(command, flag) -> arity` for every
command and subcommand. The command list comes from `kubectl __complete ""`, the only listing that
includes `help` and `options` (`kubectl --help` gives 43 commands where completion gives 45), plus a
probe for commands cobra hides from both, of which `alpha` is the only one found.

Regenerate with `npm run flags:generate -w @kubectlman/engine`. A test regenerates and diffs it
against whatever kubectl is on PATH, failing on drift within a version and skipping on a different
one. **Skipping is the weak point**: on a machine with a different kubectl, the only thing checking
the table is three literal assertions, and CI has never run, so "kubectl v1.36.1 is on PATH" is a
developer-laptop property rather than a guarantee.

A flag the named command does not define has no arity, and the gate asks rather than guesses.

## The open question the design rests on

The transport design assumes a proxy chain retires the cost of repeated credential-helper
invocations, about 94 per schema load, measured against a stub. **It has still never been measured
against a real EKS or GKE context, and remains open.**

Deny-all is no longer the reason. A granted plugin now runs, so the measurement has become possible
in principle — but it needs a real cloud cluster, whose helper does network work a shell script does
not, and there is none to hand. Measuring it against the stand-in would answer a question nobody
asked: the stand-in returns in microseconds, so any proxy chain "wins" against it by construction.

What can be said now, which could not be said before: each run still starts a fresh `kubectl proxy`
and stops it in `finally`, so every run pays one credential-helper round and roughly 300 ms of
startup. For a real helper that figure is a floor, not an estimate. The design names this as the
assumption the whole transport rests on, so treat it as unsettled.

## Tests

`npm test` runs 831 tests across 17 files covering the engine and the CLI, including live runs
against a real kubectl and a real cluster where one is present, skipping cleanly where not. They are
not a substitute for the platform runs above.
