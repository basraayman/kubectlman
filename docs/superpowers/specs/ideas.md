# Ideas not yet designed

Parked here so they are not lost. Nothing below is built, and nothing below
has a design doc yet.

## Reverse proxy to a container, as an alternative to port-forward

Raised 16 December 2026 by the owner, from a screenshot of a working setup.

`kubectl port-forward` is a tunnel the workbench would have to own: it is a
long-lived process, it dies when the pod moves, and the port it holds is
per-run state the receipt model has no place for. A reverse proxy in front of
the container is a different shape. The workbench would expose one stable
local address, and the hop to the pod would be re-established underneath it
when the pod is replaced, rather than the user re-running a command.

What it does not solve: the proxy still needs a route to the pod, which is
still `port-forward` or an in-cluster ingress. It moves where the fragility
lives rather than removing it.

What to settle before designing it:
- Does it proxy to a pod, a service, or both? A service survives a pod
  replacement for free and is the obvious first case.
- It is a listening socket the user did not type a command for. The gate
  governs commands, not sockets, so a second authority would have to exist,
  which the design has so far refused. That is the hard part.
- `kubectl proxy` already exists and is already wired up for the API server
  (see `proxy.ts`). Whether this is that code with a different upstream, or a
  separate thing, is the first question.

Milestone 4 (streaming and interactive) is where `exec`, `attach` and
`port-forward` land. This belongs next to that work, not before it.
