# Design

The full design document, including the reasoning and the milestones not yet built, is
[`superpowers/specs/2026-12-15-kubectlman-design.md`](superpowers/specs/2026-12-15-kubectlman-design.md).
An adversarial review of it is
[`superpowers/specs/2026-12-15-design-review-findings.md`](superpowers/specs/2026-12-15-design-review-findings.md),
and [`superpowers/2026-12-16-milestone-1-decision-record.md`](superpowers/2026-12-16-milestone-1-decision-record.md)
records what the commits do not say: the measurements the design rests on, and the decisions made
while building it.

This page is the short version.

## Shape

One long-lived local service, with several front ends onto it.

```
                     ┌─ browser UI (served over loopback)
  engine service ────┼─ CLI
  (Node, loopback)   ├─ Electron window
                     └─ MCP endpoint        (not built)
```

The engine owns everything that touches credentials: kubeconfig parsing, kubectl discovery, the
gate, the proxy chain, redaction, and run history. Front ends are clients. They receive targets,
receipts and redacted output, never credentials.

The engine is testable without a webview, which is most of why it exists as a separate package.

## Why a service rather than an app that embeds it

The GUI, the CLI and the MCP endpoint become clients of one running thing, so there is a single
writer for collections and one process to supervise. The MCP server exists whether or not a window
is open.

The cost, stated honestly: binding loopback makes authentication mandatory from day one rather than
optional, and the browser front end has no native menu bar, tray or OS file dialogs. That is why
there is also an Electron shell, as a second front end rather than a host.

## Milestones

1. **Service, transport, receipt.** Done. The service, kubectl discovery, the proxy chain, running a
   command, capturing real wire traffic, and the CLI.
2. Collections, targets, history as files on disk.
3. The command bar: structured row driven by `__complete`, raw row authoritative, two-way bound.
4. Streaming and interactive: `logs -f`, PTY `exec`, `port-forward`.
5. Schema pipeline and editor, with server dry-run validation and `kubectl diff`. In progress.
6. Path-aware completion against live cluster values. In progress, with milestone 5.
7. Enhance: AST-only transforms with a reviewable diff.
8. Assertions and a runner.
9. MCP: authenticated endpoint with in-band discovery.
10. Extensions.
11. **Electron shell and packaging.** Done, out of order, so that there was something to download.
    Installers for all three platforms, none of them signed. Released as v0.1.0.

Two things shipped that the list does not name, because they were asked for while it was being
built: downloading and pinning a kubectl per target, and deriving a target's capabilities from what
the cluster serves and RBAC permits.

The order front-loads the riskiest and most valuable part. Milestone 1 proves that a command can be
run, gated and recorded truthfully; everything after it is built on that.

## Deliberately out of scope

**Flatpak and Snap.** A development tool that executes host binaries with host credentials is what
Flathub's requirements exclude, and Snap strict confinement cannot call the host's kubectl at all.
The browser front end is the answer on those platforms.

**A stdio MCP shim built on `ELECTRON_RUN_AS_NODE`.** That fuse is the one Electron's own guidance
says to disable.
