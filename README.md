# Kube Workbench

A desktop Kubernetes client for everyday interactive workflows. It uses your kubeconfig and calls the Kubernetes API directly; you do not need `kubectl` installed. The current development build is read-only: switch contexts and namespaces, browse pods, and read or follow container logs.

## Try it with Docker Desktop

1. Start Kubernetes in Docker Desktop and open Kube Workbench.
2. Select `docker-desktop`. The app starts in that context's default namespace, which may be empty.
3. Enter `kube-system` and select **Go**. Choose a CoreDNS pod and select **Recent logs** or **Follow logs**.

The app loads kubeconfig using the standard `KUBECONFIG` precedence or default path. It does not update kubeconfig. If your context uses an external credential helper, make sure the app can find that executable in its environment; launching from a terminal can help when a launcher supplies a different `PATH`. If namespace listing is forbidden, enter a namespace you can access.

For legacy `auth-provider: oidc` entries, refreshed tokens are kept in memory only. If your provider rotates refresh tokens, prefer an exec credential helper that manages its own persistent cache.

## Build from source

Install Go 1.26 or newer, Node.js 22, and the Wails CLI:

```sh
go install github.com/wailsapp/wails/v2/cmd/wails@v2.17.2
```

Put `$(go env GOPATH)/bin` (or its Windows equivalent) on your `PATH`. macOS needs Xcode Command Line Tools; Windows needs the Microsoft Edge WebView2 Runtime. On Ubuntu 24.04, install `pkg-config`, `libgtk-3-dev`, and `libwebkit2gtk-4.1-dev`.

Run `wails dev` for development or `wails build` for an app in `build/bin/`. On Ubuntu 24.04 and other systems using WebKitGTK 4.1, add `-tags webkit2_41` to both commands. The resulting development builds are not signed for public distribution. The CI workflow targets macOS arm64, Linux x64 and Windows x64.

## Tests

```sh
npm --prefix frontend ci
npm --prefix frontend test
npm --prefix frontend run build
go test ./...
```

For WebKitGTK 4.1, use `go test -tags webkit2_41 ./...`. To smoke-test a live Docker Desktop cluster from macOS or Linux, run:

```sh
KUBE_WORKBENCH_SMOKE_CONTEXT=docker-desktop go test -v ./internal/cluster -run TestLiveSmoke
```

The smoke test needs a ready CoreDNS pod in `kube-system` and permission to list namespaces and pods and read pod logs. It changes no resources.

See the [v0.1 design](docs/superpowers/specs/2026-12-15-kubernetes-desktop-design.md) for the next flows: workload and service inspection, manifest dry-run and apply, and pod port-forwarding.

Licensed under [Apache-2.0](LICENSE).
