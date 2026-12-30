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

**Logs of all pods together**, on `feat/logs`. The owner chose it and has seen a drawing of it. It works, and all
tests pass here. On a real cluster it showed two pods in one list. A log of 20,000 lines from four pods is on
screen in 0.8 seconds, against 0.3 for plain text. The README has its part, but the list at the top doesn't yet.

How it fits together:
- `everyPod` in `packages/engine/src/command.ts` says what turns the log of one pod into that of all of them:
  `--all-pods --timestamps --tail=1000`. The page gets that as `shape.more`. It needs kubectl 1.31 or newer.
- `packages/engine/public/page/loglines.js` puts the lines in order and draws them. kubectl prints one pod after
  the other, so the order comes from the times.
- `paintOnePod` in `packages/engine/public/page/result.js` is the line "This is only web-1, one of 3 pods", with
  its button. **Logs** in the menu of a Deployment asks for all of them at once
  (`packages/engine/public/page/rowmenu.js`).

Next, in this order:
1. Write the tests that are missing. I took these out of the code one by one, and everything stayed green. They
   belong with the page tests, in `logstogether.test.ts` on that branch:
   - Level 60 is fatal. An error that's in the message already isn't said twice. A program's own time counts when
     kubectl gives none, also in seconds. The day is there when it isn't today.
   - A line without other fields has no arrow. The pickers are gone when there's nothing to pick, and for output
     that isn't a log. **As printed** shows every line, also with a pod picked.
   - Containers of one pod have their own colours, and those go to the pods once there's a second pod.
   - What you picked is still picked after you send the same command again.
   - Plain lines before the first one with a time or JSON get the same columns.
   - A line that says an earlier time than the one before it from the same container stays below it. A line
     without a time comes last.
   - Followed: a line of a stack trace that arrives in two pieces, a piece that stops right after the time while
     the next one starts with a tab, and the count while a filter is on.
   - The button for all pods opens a new tab when this one still runs, or when somebody typed something else. The
     line above it isn't there in a new tab, and it does come when kubectl says it after the first output.
   - `text.replace(/\n$/, '')` in `draw` made no difference. Take it out if you can't see one either.
2. Try on a real cluster what only the tests have seen: following all pods, more than six pods, and what the app
   says when kubectl is older than 1.31.
3. Do the slow round from CONTRIBUTING.md, then `npm run build` and `npm run smoke`.
4. The last commit there says `[skip ci]`, so push a newer one without it, or GitHub tests nothing. Ask the owner for the number and for the push, the merge
   and the release in one question. With the merge, delete this entry and the line about `logs deploy/web` below.

### Found in the review of 0.10.1

Seen in the packaged app by a reviewer. See it happen yourself before you fix it. The page's files are in
`packages/engine/public/page/`.

Bugs:
- Tabs don't come back after a restart or a reload, like they do in Postman. What is kept of them may not have
  a password in it: not the values typed for variables, and not a manifest that was never saved.

Use and looks, what's most in the way first:
- `logs deploy/web` shows one of its pods, and only a line under "errors" says so.
- The output stays hidden after you said yes to the command, even `secret/two created`.
- In the sidebar a long context name still wraps over several lines, and folded clusters are open again after
  a restart. The picker says "default" while your command is about another namespace.
- Browse has a "Select all" for each of some 45 types. "Ingest" isn't a word people know. The editor has two
  Saves, and both **Send** and **Apply to the cluster**.
- **New** makes a collection without asking for its name. The command line isn't in a fixed-width font. Some
  targets are small: the fold arrow, the grip, the `...` and the x of a tab.

Tabs that get lost count more now that a map, **What needs attention** and **Compare** are tabs too.

### The feature after that

**CPU and memory beside each pod.** The owner chose it and has seen a drawing of it: two more columns after AGE in
the table of `get pods`, each with a bar and the numbers beside it, like `45m of 250m` and `105 of 256 MiB`. The bar
is green, yellow from about 80% of the limit, and red when it's nearly all used. Without a limit the bar is empty
and it says `96 MiB, no limit`. It needs the metrics server in the cluster. Without one the table stays as it is,
and says why.

What the review of the code says to know first:
- `readTypes` gives nothing for a type whose JSON is over 8 MB, only a note. With thousands of pods the map has
  none, and neither have **What needs attention** and **Compare**. This would have the same. Ask only for the
  fields you need.
- Amounts are read and written in `packages/engine/src/map/nodes.ts` and
  `packages/engine/src/map/fit.ts`. Move that out.

### GitHub builds

Release 0.10.3 took nine minutes. 0.10.2 took 19, ten of them waiting for a Mac runner. The tests take
three minutes on each of the four Linux machines and on the Mac. More Linux machines won't help, because the Mac
takes as long. What's left in a page test is work and not waiting: starting the engine, and nine starts of the
made-up `kubectl`, each a whole Node program.

For 0.12.0 the Mac's tests never got a machine. GitHub cancelled them, and that made all of `main` red. Look at which
job it was before you search for a mistake: `gh run rerun <number> --failed` runs only that one again.

Making the Mac's installers takes six minutes, the longest step now. Still possible, one or two minutes: a lower
compression for the Mac's zip, and none when uploading to the workflow (`compression-level: 0`), because the
installers are compressed already.

### Waiting for the owner

- May the app show what `-o jsonpath` and `-o custom-columns` print for built-in types other than Secret? It's
  hidden now ("bare values" in `packages/engine/src/trace.ts`), and showing it loosens a security rule.

### Never tried

- EKS and AKS. Signing in was tried on GKE, but the map wasn't.
- The installer on Windows, and anything on a Windows newer than Server 2016. The portable 0.10.3 was tried
  there with a kind cluster on Linux. A shell takes another way on a newer Windows, which so far only the tests
  on GitHub have been through.
- Logs, the Editor, Helm and the update on Linux. On Ubuntu 24.04.4, with 0.10.2 and a kind cluster with
  Kubernetes 1.37, the app listed pods, opened a shell and drew the map, and the command line tool listed pods.

### Missing

- The installers aren't signed. The owner accepted that for the start.
- `HTTPS_PROXY` and the like are ignored. A `proxy-url` in the kubeconfig works.
- `kubectl cp` on Windows.

### Small things that were noticed

- A log you follow is never cut off: at 300,000 lines the page takes 1.2 GB.
- Opened from the Finder, the app waits for the login shell before it shows anything, so a slow `.zshrc`
  makes it start that much later (`packages/engine/src/main.ts`).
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
