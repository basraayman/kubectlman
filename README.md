# kubectlman

A Postman-style workbench for `kubectl`. Pick a cluster, build a command, hit Send, and work with
what comes back. It runs on your own machine.

![A table of pods, with the menu for one of them open](docs/images/workbench.png)

## Install

Grab the file for your system from [Releases](https://github.com/basraayman/kubectlman/releases):
macOS (Apple Silicon or Intel), Windows, or Linux (AppImage, deb, rpm). You need a kubeconfig. If you
don't have `kubectl` yet, the app can download it for you under Preferences.

The builds aren't signed, so your system will complain the first time.

On a Mac it says the app "is damaged". It isn't. Drag it to Applications and run this once:

```sh
xattr -dr com.apple.quarantine /Applications/kubectlman.app
```

On Windows, SmartScreen steps in. Click **More info**, then **Run anyway**.

This is early software. So far it's been tested by hand on a Mac with docker-desktop, and the Windows
and Linux builds haven't been. If something breaks for you, please
[open an issue](https://github.com/basraayman/kubectlman/issues).

## Your first command

1. Pick a cluster on the left. It starts on your current context.
2. Type `get pods -A`, or fill in the fields above the command line. Either one updates the other.
3. Hit Enter.

Click any name in the result to describe it, read its logs, open a shell in it, see its YAML, edit it or
delete it.

On EKS, GKE or AKS, the app first asks if it may run the sign-in program from your kubeconfig, such as
`aws` or `gke-gcloud-auth-plugin`. Allow it once and you're set. That has only been tested with a fake
sign-in program so far, so reports from real accounts are very welcome.

## What else it does

- **Tabs:** in the desktop app, ⌘T opens one, ⌘W closes it and ⌘S saves it (Ctrl on Windows and
  Linux). A command keeps running while you work in another tab.
- **Collections:** save commands and manifests, and export them for somebody else. Each collection is a
  YAML file, so you can keep them in git.
- **Tests:** say what a command's result should be, like `.status.readyReplicas` is 3, and see after
  each run what passed. **Run all its commands** in a collection's menu checks the whole lot.
- **Environments:** put `{{namespace}}` in a command and switch its value per environment.
- **Editor:** write manifests with completion and checks that come from your cluster, CRDs included. Do
  a dry run against the cluster, then apply.
- **Browse:** see what's on a cluster and copy objects into a collection as manifests you can apply
  again. Enhance suggests fixes to a manifest and shows you each change before you take it.
- **Live output:** `logs -f`, `get -w` and `port-forward` run until you hit Stop, for an hour at most.
- **Shells:** `kubectl exec -it web-1 -- sh` opens a terminal in the tab.
- **History:** your last 500 runs, each with the exact command, its output and the API calls kubectl
  made. Live output and shells aren't kept.

## What it won't do

Anything that changes your cluster or reads a Secret asks first and shows you the exact command.
Options that would quietly point kubectl at another cluster or user, like `--server`, `--token` or
`--as`, are refused.

`kubectl cp` and `kubectl edit` don't work yet. There's no shell behind the command line, so pipes and
redirects don't work either. An MCP endpoint is next on the list.

## Your data

Everything stays on your machine, in one folder:

- macOS: `~/Library/Application Support/kubectlman`
- Linux: `~/.local/share/kubectlman`, or under `$XDG_DATA_HOME` if you set it
- Windows: `%LOCALAPPDATA%\kubectlman`

Set `KUBECTLMAN_DATA` to an absolute path to put it somewhere else.

`collections/` is made to be shared, but read a file before you send it. A manifest you copied from a
cluster still has all its settings in it, including the ones you never looked at. If you add comments
to a file by hand, saving it from the app drops them. `environments/` is plain text, so don't put
passwords or tokens in there. `runs/` is your history, without Secrets or anything that looked like a
credential.

The app doesn't phone home. Besides your clusters, it contacts `dl.k8s.io` for the list of kubectl
versions when you open Preferences, and GitHub when you press the button that checks for a new version.

## Running from source, and the CLI

With Node 22 or newer:

```sh
git clone https://github.com/basraayman/kubectlman && cd kubectlman
npm install
npm run app                      # the desktop app
npm run build && npm run serve   # or in your browser
```

On Linux, have `python3`, `make` and a C++ compiler around when you install. Without them you get
everything except shells.

The CLI isn't in the installers yet. It talks to the app, so leave that running:

```sh
node packages/cli/dist/index.js run -- kubectl get pods -A
node packages/cli/dist/index.js test "Cluster checks"   # run a collection, exit 1 if something fails
node packages/cli/dist/index.js --help
```

[CONTRIBUTING.md](CONTRIBUTING.md) is for working on the code. [SECURITY.md](SECURITY.md) explains how
your credentials are handled and how to report a problem.

## License

Apache-2.0. Postman is a trademark of Postman, Inc. This project isn't affiliated with, endorsed by or
sponsored by them, and uses none of their code. Kubernetes and kubectl are trademarks of The Linux
Foundation.
