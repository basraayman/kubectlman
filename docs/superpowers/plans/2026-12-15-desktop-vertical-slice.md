# Desktop vertical slice Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a native desktop app that connects using kubeconfig, shows namespaces and pods, and can display recent and following container logs.

**Architecture:** A Go package owns Kubernetes operations; a Wails bridge owns the application lifecycle and cancellable log sessions; a React UI owns selection and rendering. Context and namespace accompany every operation.

**Tech Stack:** Go 1.26, Kubernetes `client-go` v0.36.1, Wails v2.17.2, React, TypeScript, Vite, Vitest.

## Global Constraints

- [Approved v0.1 design](../specs/2026-12-15-kubernetes-desktop-design.md) is authoritative. This implements its delivery step 1; resource expansion, manifest apply, and port-forwarding are separate milestones.
- Local kubeconfig and configured credential helpers only; no credential transfer to the renderer or separate `kubectl` dependency.
- Each cluster request includes an explicit context and namespace (where applicable). Do not write kubeconfig or mutate Kubernetes resources in this milestone.
- Target macOS arm64, Linux x64 and Windows x64. Report native builds separately from any platform not exercised.

## Task 1: Kubernetes operations

Files: `go.mod`, `go.sum`, `.gitignore`, `internal/cluster/service_test.go`, `internal/cluster/service.go`, `internal/cluster/smoke_test.go`.

- [x] Add HTTP fixture tests with constructors from `clientcmd/api`. Check current context and default namespace, unknown context rejection, `GET /api/v1/namespaces`, `GET /api/v1/namespaces/team/pods`, and `/pods/example/log` with `container`, `tailLines=200`, `follow=true`; make `go test ./internal/cluster` fail before implementing the service.
- [x] Implement `New(*clientcmd.ClientConfigLoadingRules) *Service`, `Contexts() (ContextList, error)`, `Namespaces(context.Context, string) ([]string, error)`, `Pods(context.Context, string, string) ([]Pod, error)`, and `OpenLogs(context.Context, Scope, string, bool) (io.ReadCloser, error)` where `Scope` names context, namespace, and pod. Reuse scoped kubeconfig loading; bound list requests and preserve API errors.
- [x] Run `go test ./internal/cluster`. Add opt-in `TestLiveSmoke` using `KUBE_WORKBENCH_SMOKE_CONTEXT`; check pod logs from an existing CoreDNS pod in `kube-system`, no changes to the cluster.

## Task 2: Desktop lifecycle and UI

Files: `main.go`, `app.go`, `app_test.go`, `wails.json`, `frontend/package.json`, `frontend/package-lock.json`, `frontend/index.html`, `frontend/tsconfig.json`, `frontend/vite.config.ts`, `frontend/src/{main.tsx,App.tsx,App.test.tsx,bridge.ts,style.css}`.

- [x] Write `App.test.tsx` with an injected bridge; test context and namespace selection, empty and denied states, starting/stopping logs, and stale request or stream data. Run `npm test` and verify it fails before implementing the app component.
- [x] Implement `App` to invoke the bridge with the current context, namespace, pod and container; show request errors and an explicit empty state. Subscribe to `kube:log` before starting logs; bound the log display and drop events whose ID does not match the active selection.
- [x] Test the Go lifecycle with an injectable log opener and event sink: cancel by ID, duplicate ID rejection, error and terminal events. Implement `StartLogs(id, contextName, namespace, pod, container string, follow bool) error`, `StopLogs(id string)`, and context cancellation on shutdown. Connect the bridge to Wails; embed the Vite output in the native binary.
- [x] Run `npm test`, `npm run build`, and `go test ./...`.

## Task 3: Native builds and handoff

Files: `README.md`, `LICENSE`, `.github/workflows/ci.yml`.

- [x] Document requirements, the platform status, `wails dev`, `wails build`, tests, smoke test, and how to switch the local cluster's namespace to `kube-system`. Add the Apache-2.0 license.
- [x] Add CI for native builds and tests on macOS, Linux, and Windows. Install GTK/WebKit on Linux and use the Linux tag matching the installed WebKit version. Save native build artifacts.
- [x] Build locally and run `KUBE_WORKBENCH_SMOKE_CONTEXT=docker-desktop go test -v ./internal/cluster -run TestLiveSmoke`. Run `git diff --check`; inspect IDE diagnostics and report only verified platform/runtime results.

## Review focus

Check kubeconfig precedence and error handling; namespace RBAC with manually entered names; stale data on context changes; stream cancellation on selection and shutdown; bounded memory; correct `client-go` log arguments; and platform assumptions in CI.
