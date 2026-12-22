# Contributing

This file is for people building kubectlman. If you only want to use it, the
[README](README.md) is the whole story and you do not need anything here.

## How it is put together

One long-lived local service, with several front ends onto it.

```
                     ┌─ browser UI (served over loopback)
  engine service ────┼─ CLI
  (Node, loopback)   ├─ Electron window
                     └─ MCP endpoint        (not built)
```

The engine owns everything that touches credentials: kubeconfig parsing, kubectl discovery, the
gate, the proxy chain, redaction, and run history. Front ends are clients. They receive targets,
receipts and redacted output, never credentials. The engine is testable without a webview, which is
most of why it is a separate package.

- `packages/engine`: the service, the gate, the proxy chain, and the UI it serves.
- `packages/cli`: the CLI.
- `packages/app`: the Electron window, service discovery, the navigation lockdown and the fuses.

Built so far: running a gated command and recording it truthfully, the cluster panel,
credential-plugin grants, per-target kubectl selection, capability discovery, the manifest editor
(schema-backed completion, hover and validation, a server dry run, ingest from the cluster, and
enhance), the workspace (collections and environments as files, with run history linked to a saved
request by id), following a log, forwarding a port, and a one-shot `exec`. Not built: `attach`,
assertions, the MCP endpoint, extensions.

## Two transports, one path to kubectl

`POST /v1/run` is execFile-and-wait. `POST /v1/stream` is the same command with its output pumped
out as it arrives, for the two shapes whose output does not all exist at once: the flag-driven one
(`logs --follow`) and the verb-driven one (`port-forward`, where the verb is the stream and no
flag asks for it).

They share two functions. Two copies would be two orderings to keep in step, and a step that went
missing from one of them would fail nowhere.

- **`resolveRun` in `service.ts`** does what both routes do before they diverge: validate the body,
  merge the named environment under the request's own variables, interpolate, freeze, make relative
  paths absolute, resolve the target and the kubectl. `interpolate` runs before `freeze` because
  that is what stops a `{{variable}}` becoming a verb.
- **`prepareExec` in `run.ts`** does the rest: classify, approve, re-verify the binary, open the
  proxy session, and splice the app's own flags into the words the gate read. A `RefusedError` out
  of the streaming route means exactly what it means out of `runCommand`, because it comes from the
  same call.

The one difference is the deadline flag. `--request-timeout` bounds the whole streamed response,
not the time to first byte: measured on v1.36.1 against docker-desktop, `logs -f
--request-timeout=4s` follows for four seconds and then stops with `net/http: request canceled`.
So a stream gets `--request-timeout=0` and is bounded by this process instead, five ways, each with
its own reason on the receipt: the child exiting, an explicit stop, the response socket closing, the
service shutting down, and an hour-long ceiling. `POST /v1/stream` refuses anything `streamsOutput`
does not recognise, because `--request-timeout=0` on a `get pods` would be a kubectl with nothing
bounding it.

One of the five was not there until a stream needed it. Layer B piped the cluster's response to
the child and `pipe` ends the destination on `end` and on nothing else, so an upstream that started
a response and then stopped having anything behind it left the child holding an open response for as
long as it cared to wait. For a run that was a lost socket under a deadline flag. For a follow with
`--request-timeout=0` it was measured: SIGKILL layer A under one and the kubectl sat there until the
hour was up. `proxy.ts` now destroys the client response when the upstream response aborts, which
reaches the child as `unexpected EOF`, exit 1, 21 ms later. Destroyed rather than ended on purpose:
ending writes the terminating chunk and says the body finished, and it had not.

**A receipt for a stream holds no output.** `stdout` and `stderr` carry a marker,
`redaction.<stream>.withheld` is `streamed`, and `stream` carries the reason it ended plus byte and
line counts. The output was
never collected, so there is nothing to put there: a 40 MB follow would otherwise be a 40 MB file in
`runs/`.

The workspace lives in `workspace.ts` and the two directories are `collectionsDir()` and
`environmentsDir()` in `paths.ts`. Which environment is selected is a durable per-user choice, so
it lives in `prefs.json` beside the per-target kubectl rather than in a store of its own, and a
`Target` stays derived from the kubeconfig on every request. Three rules it keeps, each of which has a mutation test behind
it:

- **A collection never holds a receipt, and `runs/` is never in the collection directory.** A
  receipt carries cluster output; a collection is made to be committed. A run names the collection
  it came from, and nothing points the other way.
- **A write is a temp file and a rename, and a create is `O_EXCL`.** The create path is the one
  that needed a seam to test: with real ids two creates never collide, so `createCollection` takes
  an optional nonce and nothing in the product passes it. `createDocAt`, which import uses, takes
  no nonce: the id comes from outside, so `wx` is the whole defence and a collision is a refusal
  naming the id rather than an overwrite.
- **A stored variable value is a value and nothing else.** `POST /v1/run` merges an environment in
  before `interpolate`, which is where the refusals live. Nothing downstream of the gate reads a
  file. An imported collection changes nothing here: import writes TEXT into a file, and running
  that text goes through `POST /v1/run` like anything typed in the bar.
- **Export hands over bytes; import hands back a rendering.**
  `readCollectionBytes` returns the file as it stands, because the file is the artefact a person
  commits and diffs, and an export that rewrote it would not match their repository.
  `importCollection` writes `renderCollection(parseCollection(...))`, because it is the one path
  that takes a document nobody here wrote and rule 2 of `workspace.ts` says no field this module
  did not ask for ever reaches the directory. It reports `rewritten` when the two differ, so
  normalising somebody's file is never silent.
- **A move is described; a save is not.** `writeCollection` MUST refuse a stale `rev`: it is handed
  a whole document and cannot tell which part the caller meant, so applying it would throw the
  other writer's edit away. `moveItem` is handed an item id and an anchoring item id, so it is
  applied to whatever is on disk at the moment of the write and never refuses; it reports
  `reapplied` instead. An anchor expressed as an INDEX would lose that, which is why `before` is
  an id.

Two splits in the page bite anyone who touches the rail.

**`state.expanded` says a row is OPEN; `state.open` holds what is drawn inside it.** Changing the
first without filling the second leaves a row reading "Reading…" until the page is reloaded. That
shipped once, for an ingested collection, and was still there behind both refresh buttons when
this listing was paged. Anything that changes a collection file re-reads it with
`openCollectionFile(id, true)`; anything that empties the cache re-reads the open rows afterwards.
`service.test.ts` asserts both against the page source.

**The rail reads a WINDOW of the directory.** A collection created, imported or ingested while any
page but the first is on screen is not on that page, so `showCollection(id)` asks the listing for
the page holding it (`?around=`). Finding it costs nothing: the ids come from the one `readdir`
the listing already does.

One page-side rule goes with them. The command bar's namespace field can hold `{{ns}}`, which is
not a namespace, and two routes take a namespace as a question about the cluster rather than as
part of a command. `namespaceToAsk()` in `app.js` reads a single variable there through the active
environment and sends nothing when the result is still not a DNS label. That is for a question and
never for a command: what a run substitutes is `interpolate`'s business and the page does not touch
it. Loading a saved request made this visible, since before it nobody typed a variable into that
field by hand.

## Running it

Node 22 or newer, a `kubectl` on your PATH, and a kubeconfig.

```
npm install
npm test          # engine, CLI, app, and the page in a real browser
npm run typecheck
npm run build     # emits packages/*/dist, which is what ships
npm run smoke     # starts the BUILT service and checks it serves its own page
npm start         # the engine from its TypeScript sources, for editing it
npm run package   # build the installers locally
```

`npm start` and `npm run serve` take different paths. `npm start` runs `src/main.ts` behind
`--experimental-transform-types` and a resolve hook, so editing the engine and restarting is the
whole cycle. `npm run serve` runs `dist/main.js` on plain Node with no flags, which is what the
desktop app launches and what every package contains. `npm run smoke` is the only check on that
second path, because the tests import the TypeScript and would pass either way.

`npm run app` runs the development Electron binary out of `node_modules`, which has none of the
fuses a packaged build gets. Flip them once per `npm install`:

```sh
npm run app:fuses
npm run app:fuses -- --check     # read them back, change nothing
npm run package:inspect          # what ended up in a build, and its fuses
```

`packages/engine/test/page` starts the engine with a scripted `kubectl` and drives the page in the
Chrome already on your machine. `launch()` in `harness.ts` is the way in. Put a test there for
anything somebody would see: the tests that read the page's source passed while Send was outside the
window and the delete dialog named the wrong namespace. Without Chrome they skip on your machine and
fail in CI. They do not run on Windows, where the scripted `kubectl` cannot start.

Tests that need a real kubectl or a real cluster skip cleanly when there is none, so a bare checkout
still runs green. If you have a cluster, they will use it for read-only commands.

## What the code expects of a change

**Write the test first, and make sure it fails for the right reason.** Then make it pass.

**Revert your fix and count the failures.** A test that passes whether or not the behaviour holds is
worse than no test, because it reports safety that is not there. This project shipped four of them
and caught them exactly this way.

**The gate fails closed.** If a command cannot be understood, it is refused or queried, never waved
through. A change that turns an "ask" into an "allow" needs to say why the thing it allows is safe,
not merely that the previous behaviour was annoying.

**The gate does not rest its answer on another program's error text.** If kubectl would reject
something anyway, that is not a reason for the gate to permit it. Future kubectl versions are not
bound by today's validation.

**Credentials stay where kubectl keeps them.** Nothing in this repository should store a credential,
copy one into a response, or write one to disk. If you are adding a path that output travels along,
check that redaction runs on it.

## Docs

Say what is not verified. The README's table is written to tell a reader what will break before
they find out themselves, and a change that quietly drops a caveat is a regression. If you fix
something it lists as broken, update it in the same commit.

**Do not add a documentation file.** The whole doc set is five files and it stays that way. See
[CLAUDE.md](CLAUDE.md). Things worth knowing go in the commit message, where they stay attached to
the change that taught you them.

Write for someone who has to use the thing. Concrete beats comprehensive: a command they can run,
the actual output, the real file path.

## Eight traps that have already cost days here

Each of these produced a confident wrong answer first. They are in this file rather than a document
of their own because the next person to hit them will be reading this one.

**Windows does not mean by "absolute" what you think.** `path.win32.isAbsolute('\\project')` is
true, and `path.win32.resolve('\\project', 'deploy.yaml')` returns a path that still has no drive
letter, so kubectl reads it against its own current drive. Three separate bugs of this shape shipped
here. Use `namesOneFile` and `isUsableCwd` in `paths.ts` rather than writing a fourth variant, and
give every predicate of this kind an explicit `platform` parameter so both branches run from one
machine. The obvious test passes on macOS and Linux whichever predicate you use, and the Windows CI
leg skips the suite that would catch it.

**Command output exists in two forms and one of them is reduced.** Redaction's document reducers run
on everything except documentation verbs, so reading the retained receipt copy where you wanted the
display copy silently drops data. Swapping them in one discovery read turned a 67-type resource list
into 65 types, and all 86 route tests still passed. The two that vanished were `secrets` and
`tokenreviews`. It bites ingest differently. A real ConfigMap keeps its `data`, because the reducer
that strips `data` only fires for an object carrying no `kind`, but the PEM scrub replaces a
certificate inside it with `[redacted]` and the document still parses. An ingested manifest read
from the retained copy would look complete and carry `[redacted]` where the certificate was.

**A warm HTTP cache answers `304` with an empty body.** The capture proxy's wire log looks like the
authoritative record of what kubectl fetched and is a trap for exactly this reason: anything built on
reading discovery out of it works on the machine it was written on and returns nothing afterwards.

**Node joins duplicate `Warning` headers with `", "`,** and a real PodSecurity message contains
`", "` inside its own quoted text, so a parser reading `headers.warning` sees three warnings where
the server sent two, two of them cut mid-sentence. Read `rawHeaders`.

**Redacting a stream per read redacts nothing.** A read boundary falls wherever the kernel put it,
and half a token matches nothing, so `redactText` applied per chunk reports that scanning happened
and does not scan. `createStreamRedactor` scans complete LINES and holds the rest. That is still not
enough on its own: a PEM body line can be uppercase and digits only, `isOpaque` requires all three
character classes so that ordinary words survive, and a key whose `-----BEGIN` was in one read and
whose `-----END` is in another has no read holding both. So the redactor carries one bit of state
across reads, which is whether it is inside a key. Reverting that bit leaves two tests red; reverting
the line framing leaves five.

**`fastify.close()` does not close this service by default.** Measured on fastify 5.12.9: one
request the client abandoned in flight and `close()` never returns. An ordinary slow route is
enough, with no streaming anywhere, and a browser reload abandons whatever the page had in flight.
`main.ts` turns SIGTERM into `close()` and Electron's `before-quit` SIGTERMs the engine, so closing
the window could leave the engine running and holding cluster access. `forceCloseConnections: true`
is in `createService` for that reason, and long-lived responses are ended first by the `preClose`
hook (NOT `onClose`, which runs after the wait that hangs).

**A Windows checkout has CRLF, and `slice(0, indexOf(...))` takes `-1` without complaining.** The
page has no build step, so its behaviour is asserted by reading the bytes the service serves and
cutting one function out of them. Looking for `\n  }\n` in a CRLF file finds nothing, `indexOf`
answers `-1`, and the slice hands back the whole rest of the file instead of the function. A
`toContain` assertion still passes, which is why the idiom survived; the first assertion that a
function does NOT contain something was green on macOS and red on windows-2025, with 82,608
characters where 2,027 were meant. Cut a function with `functionNamed` in `service.test.ts`, which
counts braces and so cares about neither the line endings nor the indentation. A negative assertion
over a silently over-wide slice says nothing at all.

**`pipe` does not end the destination when the source dies.** Layer B's `ures.pipe(res)` had been
right for every short request, and it is still not wrong for those: a response that dies mid-body
leaves one socket open until the client gives up, and a run has a deadline. Under `logs -f --request-timeout=0` nothing gives up. Whenever you pipe a response
somewhere, the question to ask is what ends the destination when the source does not reach `end`,
and `pipe` is not it.

## Commits

Describe the change in the subject, in the imperative. Explain why in the body when the diff does
not make it obvious. The repository's history is meant to be readable later by someone who was not
here.

**The commit message is where design reasoning goes.** Not a new file in a docs directory. A commit
message stays attached to the change that taught you the thing and cannot drift out of date,
because it describes a diff that does not move.
