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

**Exec credential plugins do not work.** `main.ts` builds the managed kuberc with an empty
allowlist, which kubectl reads as deny-all, and grants currently cover krew plugins only. A
kubeconfig user with an `exec` block fails at the proxy on every run. That includes EKS, GKE, AKS,
and anything using `aws eks get-token`, `gke-gcloud-auth-plugin` or `kubelogin`.

Clusters that authenticate with a client certificate or a static token in the kubeconfig work.
docker-desktop, kind and minikube are in that group.

If your work cluster is on a cloud provider, this will look broken. It is not your setup.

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
invocations, about 94 per schema load, measured against a stub. **It has never been measured against
a real EKS or GKE context**, and while exec plugins are deny-all it cannot be. The design names this
as the assumption the whole transport rests on, so treat it as unsettled.

## Tests

`npm test` runs 714 tests across 16 files covering the engine and the CLI, including live runs
against a real kubectl and a real cluster where one is present, skipping cleanly where not. They are
not a substitute for the platform runs above.
