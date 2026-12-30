# kubectlman

A Postman-style workbench for `kubectl`, and for Helm. Pick a cluster, build a command, hit Send, and
work with what comes back. It runs on your own machine.

## New in 0.12.0

- **Compare:** see a namespace next to the same one on another cluster, or next to another namespace, with a row
  for each setting that differs.
- **Copy the differences** as text, for a ticket or a message.

Everything else is under [Releases](https://github.com/basraayman/kubectlman/releases).

## Index

- **Get going:** [Install](#user-content-open%2dinstall) · [Your first command](#user-content-open%2dyour-first-command) · [Clusters and signing in](#user-content-open%2dclusters-and-signing-in)
- **Look around:** [What needs attention](#user-content-open%2dwhat-needs-attention) · [Compare](#user-content-open%2dcompare) · [The map](#user-content-open%2dthe-map) · [Logs, shells and ports](#user-content-open%2dlogs-shells-and-ports) · [History and the Log](#user-content-open%2dhistory-and-the-log)
- **Change things:** [Manifests](#user-content-open%2dmanifests) · [Helm](#user-content-open%2dhelm) · [What asks first](#user-content-open%2dwhat-asks-first) · [Pipes and files](#user-content-open%2dpipes-and-files)
- **Save and repeat:** [Collections](#user-content-open%2dcollections) · [Environments and values](#user-content-open%2denvironments-and-values) · [Tests](#user-content-open%2dtests)
- **Connect:** [Your assistant](#user-content-open%2dyour-assistant) · [The command line](#user-content-open%2dthe-command-line)
- **Good to know:** [Your data](#user-content-open%2dyour-data) · [What doesn't work](#user-content-open%2dwhat-doesnt-work) · [Run it from source](#user-content-open%2drun-it-from-source)

[![A table of pods that says which one is stuck and why, with the menu of another one open](docs/images/workbench.png)](https://raw.githubusercontent.com/basraayman/kubectlman/main/docs/images/workbench.png)

<details id="open-install">
<summary><h3>Install</h3></summary>
<a name="open%2dinstall"></a>

Grab the file for your system from [Releases](https://github.com/basraayman/kubectlman/releases):
macOS (Apple Silicon or Intel), Windows, or Linux (AppImage, deb, rpm). You need a kubeconfig. If you
don't have `kubectl` yet, the app can download it for you under Preferences.

The builds aren't signed, so your system will complain the first time.

On a Mac it says the app "is damaged". It isn't. Drag it to Applications and run this once:

```sh
xattr -dr com.apple.quarantine /Applications/kubectlman.app
```

On Windows, SmartScreen steps in. Click **More info**, then **Run anyway**.

**Preferences > About** looks for a newer version, tells you what's new in it and downloads the installer.
If you turn that on, it looks every time the app starts.

This is early software. So far it's been tested by hand on a Mac, with docker-desktop and a cluster on
GKE. Most of it has also been tried on Windows Server 2016. On Ubuntu 24.04 that's a list of pods, a shell
and the map. If something breaks for you, please
[open an issue](https://github.com/basraayman/kubectlman/issues).

[Back to the index](#index)

</details>

<details id="open-your-first-command">
<summary><h3>Your first command</h3></summary>
<a name="open%2dyour-first-command"></a>

1. Pick a cluster on the left. It starts on your current context.
2. Type `get pods -A`, or fill in the fields above the command line. Either one updates the other.
3. Hit Enter.

Click any name in the result for what you can do with it: read its logs, open a shell in it, forward its
ports, see its pods, find it on [the map](#user-content-open%2dthe-map), scale it, restart it, edit it or delete it.

With more than one container, **Logs** and **Shell** ask which one you mean.

If something isn't ready, the line under it says whether it's **starting** or **stuck**, and on what: an
image that isn't there, a node that's still being added, a ConfigMap somebody forgot.

Click a heading to sort by it, and again for the other way round. Above the table you see when it was read, and whether you've changed
something on that cluster since. The round arrow reads it again. **Watch** keeps it up to date until you hit Stop.

In the desktop app, ⌘T opens a tab, ⌘W closes it and ⌘S saves it (Ctrl on Windows and Linux). A command
keeps running while you work in another tab.

[Back to the index](#index)

</details>

<details id="open-clusters-and-signing-in">
<summary><h3>Clusters and signing in</h3></summary>
<a name="open%2dclusters-and-signing-in"></a>

The app starts with the clusters in your own kubeconfig. Is yours a separate file, like one you downloaded?
Add it under **Preferences > Clusters**. Every file you add is used for its own clusters only. When its
token runs out the app tells you, and you put the new file in place of the old one.

On EKS, GKE or AKS, the app first asks if it may run the sign-in program from your kubeconfig, such as
`aws` or `gke-gcloud-auth-plugin`. Allow it once and you're set. If that program wants a code from you
or sends you to your browser, you see that in the app and answer it there. That works on GKE. Nobody has
tried it on EKS or AKS yet, so reports are very welcome.

[Back to the index](#index)

</details>

<details id="open-what-needs-attention">
<summary><h3>What needs attention</h3></summary>
<a name="open%2dwhat-needs-attention"></a>

Choose **What needs attention** in the `...` menu of a namespace, or of a cluster for all its namespaces.
You get two lists, with a reason for each line and the buttons that help:

- **Now:** what is stuck, starting or broken, like an image that isn't there, a Service that finds no pods or a
  network policy that's in the way.
- **Could go wrong:** what works today and may not tomorrow. One copy of something others need, no readiness
  probe, no memory limit, or a setting that was deleted while the pods still have it. What nothing uses is
  at the end.

It only reads. **Edit**, **Scale…** and **Delete…** ask first or wait for you to press Send, like they do
everywhere else. In the namespaces that start with `kube-` you only see what's wrong now.

[Back to the index](#index)

</details>

<details id="open-compare">
<summary><h3>Compare</h3></summary>
<a name="open%2dcompare"></a>

"It works on staging." Choose **Compare** in the `...` menu of a namespace to see it next to the same one on
another cluster, or next to another namespace. You get a row for each setting that differs, like the image, the
copies, a limit or a variable, and you see what only one of them has. Everything that's the same is in one line
at the bottom.

What a cluster fills in by itself doesn't count as a difference, and neither does another order. **Swap** turns
the two around, and **Copy** gives you what you see as text, for a ticket.

Secrets aren't compared, because the app doesn't read them. Where a value can have a password in it, such as
everything in a ConfigMap, you see that the two differ and not what they are.

[Back to the index](#index)

</details>

<details id="open-the-map">
<summary><h3>The map</h3></summary>
<a name="open%2dthe-map"></a>

Run something like `get pods` and press **Map**, or choose **Show as a map** in the menu of a namespace or
a collection:

[![Which way a request goes through a shop, who calls whom, and the two places where it stops](docs/images/map.png)](https://raw.githubusercontent.com/basraayman/kubectlman/main/docs/images/map.png)

- **Traffic:** how a request gets in, who calls whom, and where it stops.
- **Parts:** the settings, Secrets and disks everything is made with, and what several of them share.
- **Placement:** what runs on which node, and why a pod has to wait. A collection doesn't have this one.
- **Access:** who may talk to whom, going by your network policies.

If you filter a table first, only the rows that are left stay lit. Click something to put it in the middle
of what it's connected to, or use **Highlight** to pick what stays lit. **Export** makes an SVG or a PNG
of it, or text that GitHub and GitLab draw in a README.

The map goes by what's set up, like a setting that names a Service. It doesn't measure traffic, so a call
that's only in a program's own code isn't on it.

[Back to the index](#index)

</details>

<details id="open-logs-shells-and-ports">
<summary><h3>Logs, shells and ports</h3></summary>
<a name="open%2dlogs-shells-and-ports"></a>

**Logs** in the menu of a Deployment gives you the logs of all its pods in one list, in order of time, with a
colour for each pod. You can look at one pod, or only at the warnings and errors. If you type
`logs deploy/web`, kubectl picks one pod, and a button above the log gets you the rest. This needs kubectl 1.31 or
newer.

A line in JSON reads as a sentence, and the arrow in front of it opens the other fields. **As printed** shows the
log the way kubectl wrote it, and that's also what **Copy** gives you.

`logs -f`, `get -w` and `port-forward` run until you hit Stop, for an hour at most. A forwarded port gets
a button that opens it in your browser. `kubectl exec -it web-1 -- sh` opens a terminal in the tab.

[Back to the index](#index)

</details>

<details id="open-history-and-the-log">
<summary><h3>History and the Log</h3></summary>
<a name="open%2dhistory-and-the-log"></a>

**History** has your last 500 runs, each with the exact command, its output and the API calls kubectl made.
You can search it by command or cluster. Live output and shells aren't kept.

⌘J (Ctrl+J) opens **Problems** and the **Log** at the bottom of the window. Problems has what's wrong with
your manifest, and a click takes you to the line. The Log has every command that ran and why something
didn't work, also for your assistant. Pick **Everything** to see what the app asked by itself. **Copy** gives
you the text for an issue. Read it first, because it names your clusters and objects.

[Back to the index](#index)

</details>

<details id="open-manifests">
<summary><h3>Manifests</h3></summary>
<a name="open%2dmanifests"></a>

[![Objects of a namespace ticked to be copied, and a manifest with the fields that fit at the cursor and the mistakes in it](docs/images/editor.png)](https://raw.githubusercontent.com/basraayman/kubectlman/main/docs/images/editor.png)

Write them with completion and checks that come from your cluster, CRDs included. Do a dry run against the
cluster, then apply. `kubectl edit`, or **Edit** on a row of a result, opens the live object here and
saves it back to the cluster. It takes one object at a time.

Suggestions come while you type. Press Ctrl+Space to see what can go at the cursor before you've typed
anything. On a Mac ⌘I and ⌥Esc do the same, for when macOS uses Ctrl+Space to switch keyboards. You can
choose other keys under **Preferences > Editor**.

**Browse** shows what's on a cluster and copies objects into a collection, as manifests you can apply again,
in folders by namespace and type. **Select all** takes what's in the namespace, except what the cluster
makes itself, such as the pods of a Deployment. **Enhance** suggests fixes to a manifest and shows you each
change before you take it.

[Back to the index](#index)

</details>

<details id="open-helm">
<summary><h3>Helm</h3></summary>
<a name="open%2dhelm"></a>

Type `helm list -A`, or click **Helm releases** under Browse. Click a release for its values and history, or
to upgrade it, roll it back or uninstall it. Before you say yes, **Show what changes** lists the objects it
would touch.

The first time, the app offers to download Helm 4 for you. It doesn't use a Helm you already have, but it
does know the chart repositories you added there. Helm plugins don't run, so no `s3://` charts and no
`helm secrets`. Helm hasn't been tried on Linux.

[Back to the index](#index)

</details>

<details id="open-what-asks-first">
<summary><h3>What asks first</h3></summary>
<a name="open%2dwhat-asks-first"></a>

Anything that changes your cluster or reads a Secret asks first and shows you the exact command.
Options that would quietly point kubectl at another cluster or user, like `--server`, `--token` or
`--as`, are refused. A flag that's newer than the app, so one it doesn't know, asks first too.

[![The question before a Helm upgrade, with the exact command and the lines it would change](docs/images/question.png)](https://raw.githubusercontent.com/basraayman/kubectlman/main/docs/images/question.png)

[Back to the index](#index)

</details>

<details id="open-pipes-and-files">
<summary><h3>Pipes and files</h3></summary>
<a name="open%2dpipes-and-files"></a>

The command line knows both: `get pods -A | grep web`, `get cm app -o yaml > ~/app.yaml` or
`apply -f - < ~/app.yaml`. `grep`, `jq`, `sort` and the like run right away. Any other program asks
first, and so does writing a file. There's no shell behind it, so `&&`, `$(...)` and `*.yaml` don't
work. The programs are the ones on your computer. Windows doesn't come with `grep` or `jq`, but it does have
`findstr`, which runs right away too. Put quotes around a path with a space in it.

[Back to the index](#index)

</details>

<details id="open-collections">
<summary><h3>Collections</h3></summary>
<a name="open%2dcollections"></a>

Save commands and manifests, and export them for somebody else. ⌘K (Ctrl+K) searches all of them, by name,
by type or by anything a manifest says.

To share them with your team, choose a folder in a git repository under **Preferences > Storage &
history**. From then on the app reads and saves them there, with a YAML file for each collection. Pulling,
committing and pushing is up to you. Read a file before you share it: a manifest you copied from a cluster
still has all its settings in it. Comments you add to a file by hand are gone once you save it from the
app.

[Back to the index](#index)

</details>

<details id="open-environments-and-values">
<summary><h3>Environments and values</h3></summary>
<a name="open%2denvironments-and-values"></a>

Put `{{namespace}}` in a command and switch its value per environment. Environments stay on your own machine,
so everyone on the team makes their own. They're plain text, so don't put passwords or tokens in there.

You can also take a value from a result. Click a name in a table, or right-click a value (in plain text,
select it first), and choose **Set as variable**. Your next command can use it as `{{pod}}`, until you
close the window.

[Back to the index](#index)

</details>

<details id="open-tests">
<summary><h3>Tests</h3></summary>
<a name="open%2dtests"></a>

[![A collection that ran as a set of checks: five passed, and one failed with the reason](docs/images/checks.png)](https://raw.githubusercontent.com/basraayman/kubectlman/main/docs/images/checks.png)

Say what a command should return, like `.status.readyReplicas` is 3, and every run tells you if it did.
**Run all its commands** in a collection's menu checks the whole lot. A test with **set as** keeps a value
each time its command runs, so in a collection one command can look up the pod for the next.

[Back to the index](#index)

</details>

<details id="open-your-assistant">
<summary><h3>Your assistant</h3></summary>
<a name="open%2dyour-assistant"></a>

Claude Code, or anything else that speaks MCP, can use your clusters and collections through the app.
Copy the line from **Preferences > Assistant**, run it once in a terminal, and leave the app open. The
assistant works out the rest. It can use [the map](#user-content-open%2dthe-map) too, so it can look up what else uses a
Service or a Secret before it proposes a change.

It can read whatever you can, except Secrets, and what it reads goes to the company that runs the
assistant. If it wants to change a cluster, read a file on your computer or know which account you use,
you get to see the exact command and say yes or no.

[Back to the index](#index)

</details>

<details id="open-the-command-line">
<summary><h3>The command line</h3></summary>
<a name="open%2dthe-command-line"></a>

The app comes with a CLI, which needs the app to be open. On a Mac, put this in your `~/.zshrc`. On
Windows and Linux, look in `resources/bin` where the app is installed. An AppImage isn't installed
anywhere, so on Linux take the deb or the rpm for this.

```sh
alias kubectlman=/Applications/kubectlman.app/Contents/Resources/bin/kubectlman
```

`kubectlman run -- kubectl get pods -A` runs a command, and `kubectlman test "Cluster checks"` runs a
collection and exits with 1 if something fails. Scripts don't know your aliases, so use the whole path there.

[Back to the index](#index)

</details>

<details id="open-your-data">
<summary><h3>Your data</h3></summary>
<a name="open%2dyour-data"></a>

The app keeps everything in one folder on your machine:

- macOS: `~/Library/Application Support/kubectlman`
- Linux: `~/.local/share/kubectlman`, or under `$XDG_DATA_HOME` if you set it
- Windows: `%LOCALAPPDATA%\kubectlman`

Set `KUBECTLMAN_DATA` to an absolute path to put it somewhere else. In it are `collections/`,
`environments/` and `runs/`, which is your history, without Secrets and whatever else the
app recognised as a credential. That can miss one, so don't share that folder.

The app doesn't phone home. Besides your clusters, it contacts `dl.k8s.io` for the list of kubectl
versions when you open Preferences and for a kubectl you download, `get.helm.sh` when you download Helm,
and GitHub when you check for a new version. It only does that last one by itself if you turned on the
check at the start. Helm fetches charts from wherever they are.

[Back to the index](#index)

</details>

<details id="open-what-doesnt-work">
<summary><h3>What doesn't work</h3></summary>
<a name="open%2dwhat-doesnt-work"></a>

Proxy settings such as `HTTPS_PROXY` aren't used yet. On a company network that can keep the app away from
a cluster, a chart or its own downloads. A cluster does work if your kubeconfig has a `proxy-url` for it.

`kubectl cp` doesn't work on Windows: kubectl reads the `C:` of a path as the name of a pod.

[Back to the index](#index)

</details>

<details id="open-run-it-from-source">
<summary><h3>Run it from source</h3></summary>
<a name="open%2drun-it-from-source"></a>

You need Node 22.12 or newer. On Linux, shells also need `python3`, `make` and a C++ compiler when you
install.

```sh
git clone https://github.com/basraayman/kubectlman && cd kubectlman
npm install
npm run app                      # the desktop app
npm run build && npm run serve   # or in your browser
```

[CONTRIBUTING.md](CONTRIBUTING.md) is for working on the code. [SECURITY.md](SECURITY.md) explains how
your credentials are handled and how to report a problem.

[Back to the index](#index)

</details>

## License

Apache-2.0. Postman is a trademark of Postman, Inc. This project isn't affiliated with, endorsed by or
sponsored by them, and uses none of their code. Kubernetes and kubectl are trademarks of The Linux
Foundation.
