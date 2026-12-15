> **Superseded** by the [kubectlman design](2026-12-15-kubectlman-design.md) of 2026-12-15. The project pivoted from a read-only cluster browser to a Postman-style request workbench, and the stack changed with it. Kept for history.

# Kubernetes desktop client: v0.1 design

## Goal

Build an Apache-2.0 desktop application for macOS, Linux, and Windows that covers common interactive `kubectl` workflows. Kube Workbench is the working name. A user with a working kubeconfig should be able to inspect a cluster, troubleshoot a workload, apply a manifest, and reach a pod locally without installing `kubectl`. Existing scripts and CLI workflows are outside the scope.

## Workflows

- **Connect:** Use the standard kubeconfig loading rules, honoring `KUBECONFIG` and falling back to the default config path. Start with the kubeconfig's current context and its default namespace. Allow changing either selection without editing kubeconfig. Show the selected context and namespace persistently.
- **Browse:** List namespaces and common resources: pods, deployments, stateful sets, daemon sets, jobs, cron jobs, and services. Show resource status, current YAML, and related events. Support refresh and distinguish empty lists from permission, connectivity, and authentication errors. A user who cannot list namespaces can still enter a known namespace.
- **Logs:** On a pod, select a container, load a bounded set of recent lines, and optionally follow new logs. Stop the stream when the selection changes or the view closes. Report disconnects and allow a fresh stream.
- **Apply:** Paste YAML or open a local manifest. Preview the target context and the effective namespace for each document, then run server-side dry run. The user confirms the successfully validated input before the real apply. Use server-side apply with a dedicated field manager and no forced ownership takeover. Honor explicitly declared namespaces; use the selected namespace for namespaced objects without one. Report the result of each document; a multi-document apply is not atomic.
- **Port-forward:** Forward a user-selected TCP port on a specific pod to a loopback port. Show active sessions and their local addresses, allow stopping individual sessions, and close them on exit. Report startup failures and disconnections.

The application does not implement `kubectl` flags, shell output, or exit-code compatibility. Interactive shells, Helm, metrics dashboards, hosted services, and auto-updates are out of scope.

## Architecture

- **Go and `client-go`:** Use `clientcmd` for context handling, typed clients for common resources and logs, discovery and the dynamic client for manifest operations, and Kubernetes' port-forward support for tunnels. Authentication stays local and uses kubeconfig-provided mechanisms; a configured exec credential helper must be available to the app. No credentials are sent to the frontend.
- **Wails and React with TypeScript:** Package the UI with the app and expose a small set of typed Go methods and stream events. The frontend passes an explicit context and namespace with each operation. Backend stream and tunnel sessions have unique IDs so stale data cannot update a newly selected view.
- **Operations:** Use API deadlines for ordinary requests and cancellable contexts for streams. Keep manifest parsing and request construction separate from the desktop bridge. Preserve actionable Kubernetes error messages, including RBAC denials and apply conflicts. Do not retry writes automatically after an ambiguous failure.
- **Packaging:** Build desktop artifacts on the three operating systems. Start with macOS arm64, Linux x64, and Windows x64, and document platform prerequisites such as Linux WebKitGTK and Windows WebView2. Code signing and notarization are separate from the first development builds.

## Delivery and verification

1. Establish a native vertical slice: load contexts, select a context and namespace, list pods, and show recent and streaming container logs. Verify this against the local `docker-desktop` context, which already responds to `/readyz`. Begin with read-only checks on existing resources.
2. Expand browsing and inspection, then add dry-run/apply and port-forwarding. Use an isolated, disposable test namespace for the mutating workflow and remove the test resources afterward.
3. Use Go unit tests and HTTP-backed fixtures for kubeconfig selection, request scoping, errors, and cancellation; test frontend state changes, including discarding stale responses. Exercise live logs, dry-run, apply, and port-forwarding against disposable workloads. Run native build jobs for macOS, Linux, and Windows and report which builds and runtime paths have actually been verified.
