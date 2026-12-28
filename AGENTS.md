# Working on kubectlman

Start here, whichever model or tool you are. This file says what the project is, how its owner wants it
done, and what's still open. You should be able to go on with the work after reading only this.

## Keep this file up to date

You may be cut off at any moment, and the next one may be another model that can't see your conversation,
your notes or your scratch files. So this is part of the work, not something for afterwards:

- **Before you start on something,** put it under [Being worked on](#being-worked-on): what, on which
  branch, and the next step.
- **After every step that somebody else would need to know about,** change that entry. Do it before a long
  run, not after it.
- **When something is finished, delete its line,** in the same commit. Don't tick it off or write that
  it's done. Git has the history. Only what's still open belongs under [Open](#open).
- **When you find something you won't fix now,** add it, with the file and how to see it happen.
- **When the owner decides something,** put the decision here in one sentence.
- **Before you stop,** read [Open](#open) once more from top to bottom and check that it's true.

If this file and the code disagree, the code is right. Fix the file. This repository is public: no names,
addresses, clusters or paths of the owner's computer, and no security hole that isn't fixed yet. Report
that to the owner instead.

## What it is

kubectlman is to `kubectl` and Helm what Postman is to HTTP. You build a command in a form or type it, run
it, and read the answer as a table, a log or YAML. You save commands in collections, fill in values from
environments, and test the answers. It draws maps of how the things in a namespace belong together, and it
lets an AI assistant look at a cluster while you approve every change.

It's a desktop app for macOS, Windows and Linux (Electron), with a command line tool. Everything is
TypeScript, except the page, which is plain JavaScript without a build step. The licence is Apache-2.0.

`package.json` has the version, and the top of `README.md` what's new in it. Releases are on GitHub, unsigned
and marked as pre-release.

| to find out | read |
|---|---|
| what it does for a user | README.md |
| how the code fits together, commands, traps, how to release | CONTRIBUTING.md |
| what must never happen | SECURITY.md, and "Rules for a change" in CONTRIBUTING.md |
| why something is the way it is | `git log`, the commit messages say it |

## How the owner wants it

**The product**
- It looks and works like Postman, on purpose. Copy how Postman does something before you invent a way.
- Lean, extendable, by proper standards and easy to maintain for people. When those clash with a small
  download, the download may grow. Speed on the user's computer may not suffer.
- Don't squeeze more buttons into a small space. Use a menu or Preferences.
- A new screen or a changed look starts with pictures of it, inside the real window of the app. Build it
  after the owner has said yes to those.
- Texts are short and plain, the way you'd explain it to a colleague.

**The work**
- Push, merge into `main` and publish only when the owner says so, each time again. Ask for all of it in
  one question. The owner picks the version number, and a small update gets a small step.
- One exception: a commit that only changes this file may go straight to `main` and to GitHub. Put
  `[skip ci]` in its message, so that it starts no build. Never tag such a commit, because the release
  wouldn't be built either.
- Few runs on GitHub. Test here, push once at the end. Mac runners are scarce there.
- Work on a branch, and delete it here and on GitHub when it's merged. Only `main` and the version tags stay.
- On an ARM Mac, build and test the ARM app.
- Say what you ran and what you didn't. Never claim that something works unless you watched it work.

## Documents

There are five, plus LICENSE and NOTICE. Don't add another. `docs/` has images and nothing else.

- **README.md and SECURITY.md are for people who use the app.** They care what it does, what breaks and
  where their data goes. The README starts with what's new, then an index, then a closed section for each
  subject. What's new is one to five points, only the biggest things, in words for a user. The release and
  the app show that same list.
- **CONTRIBUTING.md and this file are for building it.** CLAUDE.md only sends Claude to this file.

No plans, designs, status pages or notes in files of their own: they went stale here and people trusted
them. What you worked out goes in the commit message. A design goes in the conversation, or in a few lines
under [Open](#open).

Change the documents in the same commit as the behaviour, and delete what no longer applies. If a sentence
would also fit in another project's README, leave it out.

## Open

### Being worked on

**What the reviews of 0.10.1 found, before the new features.** On the branch `fix/review`, not pushed. One
finding isn't in this file yet, because it's about safety: ask the owner. It goes first. After that the list
below, from the top. A review of the code and the GitHub builds is still running. Next step: fix the first
one, with tests.

### Found in the review of 0.10.1

Seen in the packaged app by a reviewer. See it happen yourself before you fix it. The page's files are in
`packages/engine/public/page/`.

Bugs:
- A new environment says "Reading..." until you fold and unfold it, so you can't add a variable
  (`environments.js`, the new row is expanded but its file is never opened).
- Variables you typed in an environment vanish when you then rename it or press refresh. They live in
  `draft` in `environments.js`, and don't count as unsaved work.
- Reload (Cmd+R, `packages/app/src/menu.ts`), closing the window and quitting throw away all tabs and stop
  shells and port forwards without asking. `beforeunload` in `manifest.js` only looks at unsaved text. Tabs
  should also come back after a restart, like in Postman.
- A result never says when it was read. Delete a pod from its menu, go back, and the table still has it as
  Running (`paintHead` in `result.js`). It needs a time, a mark when it's out of date, and a way to refresh.
- A cluster that refuses the connection gives "Error from server (InternalError)" and raw log lines. One that
  never answers says that values are hidden because of "the program that signs you in", also when there's no
  such program: `packages/engine/src/trace.ts` gives everything it takes out that same label.
- A Traffic map saved as Markdown leaves out Services, ports and how many pods are ready (`flowOf` in
  `maptext.js`).
- Wrong words: the question for `get --raw /api/v1/namespaces/x/...` names the namespace "default". Without a
  cluster it says "name one of the 0 targets". Applying text that isn't YAML asks as if it could work.
  Preferences says "saved" when it opens. The README says history has nothing that looks like a credential,
  and SECURITY.md says rightly that it can.

Use and looks, what's most in the way first:
- Enter does nothing in the resource, name, namespace and variable boxes, though the README says "Hit Enter".
- **Logs** of a pod that waits for an init container gives an error, and you can't choose a container in the
  menu (`rowmenu.js`). `logs deploy/web` shows one of its pods, and only a line under "errors" says so.
- Every click in a row's menu opens another tab, also for the same command twice (`place` in `rowmenu.js`).
- The first row of a table starts at 45% of the height, and at 960x600 with the Log open there's no row.
- A name you can click is nearly the red of an error, in light and in dark. On the map, "on its way" is as red
  as "broken". Red should only mean that something is wrong.
- The output stays hidden after you said yes to the command, even `secret/two created`.
- The Log is mostly the app's own commands, four after each of yours.
- In the sidebar a cluster can't be folded though it has a triangle, a long context name wraps over seven
  lines, and the picker says "default" while your command is about another namespace.
- Browse has a "Select all" for each of some 45 types. "Ingest" isn't a word people know. The editor has two
  Saves, and both **Send** and **Apply to the cluster**.
- **New** makes a collection without asking for its name. The command line isn't in a fixed-width font. Some
  targets are small: the fold arrow, the grip, the `...` and the x of a tab.

These get in the way of the four features most: the time on a result, red that only means wrong, choosing a
container, the Log, and where a page like "what needs attention" lives when tabs multiply and get lost.

### Four features, in this order

The owner chose these and has seen drawings of them.

1. **What needs attention.** A tab for a namespace or a whole cluster, opened from its `...` menu. Two
   lists: **Now** (stuck or starting) and **Could go wrong** (one copy that others need, no readiness
   probe, no memory limit, a ConfigMap nothing uses). Each row has the state, the name and type, one
   sentence with the reason, a second line with since when and who needs it, and the few buttons that
   help: **Show on the map**, **Logs**, **Edit**, **Scale...**. On top: a filter, **Read again**, **Map** and
   **Copy**. `packages/engine/src/why.ts` already has the reasons and `packages/engine/src/map` who needs
   what. Say "nothing uses it" only when the map can know that.
2. **Compare.** The same namespace on two clusters next to each other, a row for each setting that differs
   (image, replicas, limits, environment), what exists on one side only, and one line with what's the
   same. On top: a filter, **Only what differs**, **Swap**, **Map** and **Copy**. A Secret only gets its name.
   Still to decide: a setting can have a password in it, and a map never shows its value for that reason.
3. **Logs of all pods together.** `logs --all-pods` in one list, in order of time, with a colour for each
   pod, a filter on level and on pod, and JSON lines shown as a sentence that opens to its fields.
   `packages/engine/public/page/loglines.js` draws the lines now. Followed logs are shown as they are and
   never kept.
4. **CPU and memory beside each pod,** as a bar against its limit in the table of `get pods`, and in words
   when there's no limit. It needs the metrics server in the cluster. Without one the table stays as it
   is, and says why.

### GitHub builds take too long

Nearly all of it is `npm test`. For 0.10.1 the Mac job took 33 minutes, 26 of them tests, and `main` had just
run the same tests on the same commit. The page tests in `packages/engine/test/page` take most of the time,
because each drives a real browser. Fewer minutes on the Mac count most. It may not cost reliability:
several runs failed because a test looked too early on a slow machine.

### Waiting for the owner

- May the app show what `-o jsonpath` and `-o custom-columns` print for built-in types other than Secret? It's
  hidden now ("bare values" in `packages/engine/src/trace.ts`), and showing it loosens a security rule.

### Never tried

- EKS and AKS. Signing in was tried on GKE, but the map wasn't.
- The window on Windows and on Linux. GitHub builds and tests there, but nobody has opened it.

### Missing

- The installers aren't signed. The owner accepted that for the start.
- `HTTPS_PROXY` and the like are ignored. A `proxy-url` in the kubeconfig works.
- `kubectl cp` on Windows.

### Small things that were noticed

- With two tabs open, their titles are shortened although there's room.
- Only one folder of collections at a time. A folder without any says "0 collections", and doesn't mention
  that it doesn't look in subfolders. Files ending in `.yml` aren't read.
- Two people who change the same saved command: the last one to save wins, without a warning.
- A saved command has no field for a description.
- `kubectlman test` has no output for a CI system, such as JUnit.
- Typing `{{` doesn't suggest the variables you have.
- Reading a namespace into a collection keeps the annotations that the cluster added.
- On GKE Autopilot, `describe pod` always says that values are hidden.
- To check: whether a right click in a text field of the desktop window offers Cut, Copy and Paste.
