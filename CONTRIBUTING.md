# Contributing

This is for people working on the code. If you only want to use kubectlman, the [README](README.md) is
all you need.

## Getting it running

You need Node 22.12 or newer, a `kubectl` and a kubeconfig.

```sh
npm install
npm start          # the engine from its TypeScript sources; prints a URL to open
npm test           # everything, including the page in a real browser
npm run typecheck
npm run build      # makes packages/*/dist, which is what ships
npm run smoke      # starts the built engine and checks that it serves its own page
npm run app        # the desktop app
npm run package    # installers for your own system
```

`npm start` runs the sources and `npm run serve` runs the build. The tests only import the sources, so
run `npm run smoke` if you touched anything that affects the build.

Tests that want a real cluster use whatever your kubeconfig points at, read-only, and skip if there's
nothing there. The page tests use the Chrome on your machine and skip without it, except in CI. They
don't run on Windows, because their scripted `kubectl` can't start there. GitHub's Mac is slow, so it only
runs a few of them: `vitest.config.ts` says which. If you have a Mac, run them all before you push.

`npm run app:fuses` gives the development build the same Electron fuses a packaged one has.
`npm run package:inspect` shows what ended up in a package.

## How it fits together

```
                  ┌─ the page, in your browser or the desktop window
  engine ─────────┤
  (Node, local)   └─ the CLI ── an assistant, which starts `kubectlman mcp`
```

- `packages/engine` is a local web service, and the page it serves. It reads the kubeconfig, finds
  kubectl, decides whether a command may run, runs it, redacts the output and keeps the history.
- `packages/cli` and `packages/app` are clients. They never see a credential.
- `packages/engine/src/mcp.ts` is what `kubectlman mcp` serves. It's a client too: everything it does
  goes through the routes the page uses. The approvals are its own part, because the page isn't there to
  ask.

`scripts/build-cli.mjs` turns the CLI into one file with Node inside, and that file goes into the
installers. From source, **Preferences > Assistant** names the CLI in `packages/cli/dist`, so run
`npm run build` before you connect an assistant to it.

`service.ts` decides who gets in, and `src/routes` has what it answers, a file per subject.

A command goes through `resolveRun` in `resolve.ts`, which fills in the variables, freezes the words
and picks the target and the kubectl. `prepareExec` in `run.ts` then classifies it, checks the
approval and opens the proxy that records the API calls. `POST /v1/run` waits for a command to finish.
`POST /v1/stream` passes the output on as it arrives, for commands like `logs -f` and `port-forward`, and
for shells, which run in a pseudo-terminal (`pty.ts`). `prepareExec` refuses a command that wants a
terminal unless its caller says it has one, so the CLI can't end up waiting for keys. Both routes use
those same two functions. Keep it that way, or a check will end up in only one of them.

When the kubeconfig names a program to sign in with, that goes first (`signin.ts`): over the same proxy,
but outside the time limit of the command, because somebody may have to type a code. Anything that
talks to a cluster gets what it needs for that from `sessionRequest` in `discovery.ts`. What the program
says goes to the page over `GET /v1/events`.

Everything that runs a command does it through `log.run` or `log.begin` (`log.ts`), also when it's the app
that wants to know something. That's how the page's Log gets to see it. In the page, `announce` and `jot`
in `page/log.js` are for what there is to say about something that's over. Don't put that in a box next to
the thing itself. A question you have to answer does stay where it is, and so does the reason why a list is
empty.

A table is the text kubectl printed, cut into columns by `page/table.js`. With `-w` it's `page/watch.js` that
keeps it up to date, from what `--output-watch-events` says happened to each row. What a table doesn't say
comes from the object itself, over `src/routes/rows.ts`. `why.ts` has the words for something that isn't
ready. To teach it another type, add a function to `BY_KIND`. `behind.ts` finds the pods and ports for the
menu of a row, and `CAN` in `page/rowmenu.js` says which types get which items. `KINDS` in `page/kinds.js` says
which types are on a map, and which view opens for them.

A map is worked out in `src/map` from plain objects, so it's the same for a namespace and for the manifests of
a collection. `world.ts` finds what runs and who a Service leads to, `mentions.ts` which Service a setting
names, `reach.ts` what the network policies let through and `placement.ts` which nodes can take a pod. `map.ts`
makes things and lines of all that, each with a sentence. The page draws them, a file per view:
`page/maptraffic.js`, `mapparts.js`, `mapplacement.js` and `mapaccess.js`. `maplayout.js` finds the places.
An assistant can't see a drawing, so `lookup.ts` makes text of the same map for the tool `read_map`.
The value of a setting can have a password in it and never leaves the engine, not even in a sentence. Where
Kubernetes doesn't say something, the map says that nobody knows.

A line with a pipe or a redirect becomes a `Pipeline` (`pipeline.ts`): programs with their own words, and
the files at the ends. Both routes take it along next to the first kubectl's words. `weigh` asks the gate
about every kubectl in it, and `FILTERS` has the programs that run without a question. `startPipeline`
starts them and looks like one child to the rest of the code.

A Helm command is such a line with one program in it, so it's approved, kept and stopped like the others.
`helm.ts` decides what each command may do.

The commands and flags of kubectl and Helm are in `src/generated`, read from their own help. If there's a
newer one when you release, make its table again and point `command.ts` or `helm.ts` at it. Then decide
about every flag that's new. kubectl 1.37 got `--proxy-url`, which sends everything to an address you
name, and it ran without a question until we looked.

```sh
KUBECTL=/path/to/kubectl npm run flags:generate --workspace @kubectlman/engine
HELM=/path/to/helm npm run flags:generate --workspace @kubectlman/engine
```

The page is plain JavaScript with no build step. Its code is in `packages/engine/public/page`, a file per
subject, and starts in `boot.js`. `index.html` fetches the files with the token, because a browser can't
send that along with an import. Write your imports the way the others are written, or it won't find them.
`npm run typecheck` tells you if you forgot one.

## Rules for a change

**Write the test first and watch it fail.** Then take your fix out again and check that the test goes
red. We've shipped tests that passed whether or not the code worked.

**Test what people see.** Anything visible gets a test in `packages/engine/test/page`, which drives the
real page. Start from `launch()` in `harness.ts`.

**When in doubt, the gate asks or refuses.** Turning an "ask" into an "allow" needs a reason why the
command is safe. "kubectl would reject it anyway" doesn't count, because the next kubectl might not.

**Credentials stay where kubectl keeps them.** Don't store one, log one or put one in a response. If
you add a new path for output, make sure it goes through redaction.

**A program only goes into `FILTERS` if it can do nothing but print.** Read its manual for every way to
write a file or start something: `sort -o`, `sed w` and awk's `system()` all can. If only some of its
flags can, list the ones that can't.

**Variables are filled in before the command is classified, never after.** Otherwise a `{{variable}}`
could turn into a verb or a flag.

**Collections never contain output.** People commit and share those files. Runs live in `runs/`, in a
different directory.

**The page stores nothing in the browser and never puts output in as HTML.** Settings go in
`prefs.json` through the engine. A test checks both. What a shell prints is drawn by xterm.js. A browser
also keeps answers by itself, so each one says `no-store`. If you write one with `reply.raw`, add that
header yourself.

**Docs change in the same commit as the behaviour.** [AGENTS.md](AGENTS.md) says which file is for
what. Don't add new ones. It also has what's still open: take a line out when you've finished it, and add
what you leave behind. If you learned something the hard way, put it in the commit message.

## Things that will trip you up

**Node's `fetch` gives up on an answer after five minutes.** kubectl can wait longer than that, so the
CLI uses `node:http`.

**On a Mac, any running copy of the app counts as the app.** Start its program without a window and
opening the app does nothing until that copy ends. That's why an assistant starts the CLI instead. It also
means that a packaged app you start for a test quits at once while your own is open. Give it a home of its
own: `HOME` and `CFFIXED_USER_HOME` set to a new folder with `Downloads` in it, `KUBECTLMAN_DATA` to another,
and `--use-mock-keychain`.

**A page test can be green here and red on GitHub's slow machines.** Before a release, run them on a copy
where the engine waits a random time before it takes a request (up to 250 ms) and before it answers (up to
400 ms). When one fails, find out whether the test looked too early or the page used an old answer. Both
have happened. Time a calculation with `work()` from `test/work.ts`, because a stopwatch also counts what
else the machine is doing.

**What isn't in git is always there on your computer, and never on GitHub.** The editor and the terminal
are such files, and so is everything you built. After you change what the tests need, or how `ci.yml` runs
them, run them the same way in a fresh clone.

**`--request-timeout` limits the whole response.** It isn't the time to the first byte. A `logs -f`
with `--request-timeout=4s` stops after four seconds, so streams run with `0` and the engine ends them
itself.

**Windows paths can be "absolute" without a drive letter.** `path.win32.isAbsolute('\\project')` is
true. Use `namesOneFile` and `isUsableCwd` from `paths.ts`, and pass the platform in so that both cases
run on your machine.

**Windows checkouts have CRLF.** Searching a source file for `\n  }\n` finds nothing there, and
`slice(0, -1)` then hands you nearly the whole file. Use `functionNamed` in `service.test.ts` to cut out
a function.

**Command output comes in two forms.** The copy in the receipt is redacted and has parts removed. Read
from it by mistake and you lose data without an error: resource discovery once lost `secrets` and
`tokenreviews` that way, with all tests green.

**Redact whole lines, never chunks.** A chunk can end in the middle of a token, or of a private key.
`createStreamRedactor` holds on to partial lines and remembers when it's inside a key.

**A `304` in the recorded API calls has no body.** kubectl has a cache, so you can't rebuild what it
knows from the calls alone.

**Node joins repeated `Warning` headers with `", "`,** and real PodSecurity warnings contain that text
themselves. Read `rawHeaders`.

**`pipe` doesn't end the destination when the source dies.** If you pipe a response somewhere, handle
the abort yourself, or a follow hangs until its hour is up.

**Give Helm time to stop.** Kill it halfway through an upgrade and the release stays in `pending-upgrade`,
which blocks the next one. After a SIGTERM it marks the release as failed first, so it gets ten seconds.

**Helm takes a folder called `charts/web` before the repository `charts`.** Without a folder of its own,
a command runs next to the Helm program, where there are none.

**`fastify.close()` waits forever for a request that a browser abandoned.** That's why
`forceCloseConnections` is on, and why long responses are ended in `preClose`. `onClose` is too late.

**In the sidebar, `state.expanded` says a row is open and `state.open` holds what's in it.** Change one
without the other and the row says "Reading…" until you reload.

**`node-pty` needs some care.** On a Mac, version 1.1.0 starts programs through a `spawn-helper` that it
publishes without the executable bit, so `pty.ts` and `afterpack.cjs` set it. On Windows, its `kill()`
forks the running program to list processes, which in the packaged app starts a second kubectlman. End
the process by its pid instead. `closeConsole` in `pty.ts` does the rest, for Windows' own terminal and for
`winpty`, which `node-pty` uses before build 18309. The tests on Windows try both.

## Commits and releases

Say what the change does in the subject, and why in the body if the diff doesn't make it obvious.

To release, say what's new at the top of the README, in one to five points without links. The release
starts with that list, and the app shows it when it finds the new version. Set the new version above that
list, in the root `package.json`, the three packages and the lockfile. Merge to `main`, wait until
the tests passed there, and push an annotated `v*` tag. Without that wait the release runs them all again.
The tag's message goes under the list. Only a tag publishes. Starting the Release workflow by hand builds
the installers without releasing them.
