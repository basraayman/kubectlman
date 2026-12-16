# Engineering notes

Things measured while building kubectlman that cost real time to find and would cost it again.
Mechanics, not status: for what has and has not been verified, read
[status.md](status.md).

## Three Windows path bugs, and the test that did not catch the third

All three were about what "absolute" means on Windows. The first two corrected the *value*:
`isRelativeFilePath` now asks `namesOneFile` in `paths.ts` about `-f deploy.yaml`.

The third was the *base* that value resolves against. The caller's `cwd` was still checked with
`path.isAbsolute`. Measured: `path.win32.isAbsolute('\project')` is true, and
`path.win32.resolve('\project', 'deploy.yaml')` gives `\project\deploy.yaml`, still with no drive,
so kubectl reads it against its own current drive. The same wrong-file outcome, one level up. Now
`isUsableCwd(cwd, platform)` in `service.ts`.

The test is the part worth keeping. Posting a bad `cwd` to `POST /v1/run` passes on macOS and Linux
whichever predicate is used, because POSIX's `isAbsolute` rejects a backslash string anyway, and the
Windows leg skips that suite. The test was written, the fix was mutated away, and it still passed on
all three legs. Every predicate of this kind now takes an explicit `platform`, so both branches run
from one machine, and the `skipIf(win32)` tests that stood in for Windows coverage were replaced.



## The flag table

The gate reads argv the way kubectl does, from a table generated from the binary's own `--help`.
kubectl defines flags per command, not globally: `-f` is `--filename` on `apply` and `--follow` on
`logs`; `-p` is `--patch` on `patch` and `--previous` on `logs`. A flat list of flag names cannot
say what a word means.

`packages/engine/src/generated/kubectl-<version>.ts` holds `(command, flag) -> arity` for every
command and subcommand. The command list comes from `kubectl __complete ""`, the only listing that
includes `help` and `options` (`kubectl --help` gives 43 commands where completion gives 45), plus a
probe for commands cobra hides from both, of which `alpha` is the only one found.

Regenerate with `npm run flags:generate -w @kubectlman/engine`. A test regenerates and diffs the
table against whatever kubectl is on PATH, failing on drift within a version and skipping on a
different one. **Skipping is the weak point.** On a machine with a different kubectl the only thing
checking the table is three literal assertions, and no CI leg installs kubectl, so "kubectl v1.36.1
is on PATH" is a developer-laptop property rather than a pipeline guarantee.

A flag the named command does not define has no arity, and the gate asks rather than guesses.



## Warning headers: two traps


- Node joins duplicate `Warning` headers with `", "`, and a real PodSecurity message contains `", "`
  inside its own quoted text, so a parser reading `headers.warning` sees three warnings where the
  server sent two, two of them cut mid-sentence. The listener reads `rawHeaders`.
- The redactor's free-text structure scrubber fires on `drop=["ALL"]`, which that same message
  contains verbatim. kubectl's own stderr is still truncated there, and that is the right behaviour
  for `kubectl logs`, but the captured header is not truncated, because header values skip the
  document reducers. For a warning, the wire capture is the better record of the two.



## Capability discovery: three confident wrong answers


- **`kubectl api-resources` does not carry subresources.** 0 of 67 names carry a slash, in `-o wide`
  and `-o json` alike. They come from `/openapi/v3/<group-version>` instead, which is inside the one
  `--raw` prefix the gate already allows. The derivation was checked against the server's
  authoritative aggregated discovery document across every group-version on the cluster: 68 types,
  zero mismatches.
- **Reading discovery out of the capture proxy's wire log works exactly once.** kubectl's discovery
  client does negotiate the aggregated document over plain loopback HTTP, bodies and all, but on a
  warm HTTP cache the server answers `304 Not Modified` with an empty body, so the recorded call has
  nothing in it. Built on that, the feature would have worked on the machine it was written on and
  silently returned nothing afterwards.
- **An unreachable aggregated API is silent.** With an APIService whose backing Service does not
  exist, `api-resources` omitted the group, exited 0 and wrote nothing to stderr. The only signal is
  that `get --raw /apis` still advertises it, which is why that read is in the pass.

## What the Electron window was verified to do

Verified on macOS 27.3 with Electron 45.7.0:

- The window opens at 1280x820, titled kubectlman, showing a dark "Starting the service…" splash
  within 120 ms rather than a white rectangle. When the engine cannot start at all, because its
  `dist/` moved away, the window says so in 397 ms with the child's own error, rather than sitting
  on the splash for the 45-second start timeout.
- With no service running, it started one as a `utilityProcess` and the window loaded the workbench
  with the real docker-desktop target and the real kubectl line. Pressing Send ran
  `kubectl get pods -n kube-system` and the pod list came back, exit 0 in 45 ms, with the receipt
  showing the spliced argv, the target, the binary and three wire calls.
- With a service already running from `npm run serve`, the app attached to it on the same port,
  started no engine of its own, and left it running after it quit. Quitting an app that *did* start
  one stopped it. A second `npm start -w @kubectlman/app` exited without starting a second engine.
- The renderer has no `require`, no `process`, no `module` and no injected global. Four
  renderer-initiated navigations off the origin were blocked and `window.open` returned null.
- Every web permission the origin can ask for is denied: Notification, geolocation, clipboard-read
  and getUserMedia all refused, while `crypto.subtle`, which the page needs to compute an approval,
  still works. `http://127.0.0.1` is a secure context to Chromium, so this was askable.
- The macOS menu reads "Quit kubectlman", and Copy, Paste, Select All and Reload are present.
  Reload was pressed: the page re-read the fragment, re-authenticated and came back.
- The launch token appeared in no process's argv and in no log.

**What has not been verified about the window:**

- **It has never been opened on Windows or Linux.** No CI leg opens a window and nobody has run
  `npm run app` on either. Everything above is a macOS result.
- **The fuses have only been flipped on a macOS binary.** The one measurement behind them is
  macOS-only too: with `RunAsNode` enabled,
  `ELECTRON_RUN_AS_NODE=1 Electron -e 'console.log(process.version)'` printed `v24.23.0`; disabled,
  it ran nothing.
- **The preferences window has only been driven in a browser, never in the Electron window.**
  Everything in it was exercised against the real service in Chromium, including install, remove,
  pin, skew, all three themes and both palettes measured from computed styles rather than read off a
  screenshot. The desktop shell loads the same page from the same origin, but nobody has opened the
  dialog there. The Preferences menu item in particular is untested: it is deliberately not a
  privileged channel, since it only focuses the web contents and the page's own keydown handles
  `⌘,`, so the thing to check is that the chord reaches the page rather than being swallowed by the
  menu.
- **There is no automated test of the window.** Electron cannot be driven by the vitest run the
  engine uses, so `packages/app`'s 27 tests cover the discovery policy and the fuse configuration
  and stop at the Electron boundary. Everything on the Electron side of that line was verified by
  running it and reading the result, once, by hand. A regression there would be silent.
- **Signing.** Notarization, `OnlyLoadAppFromAsar`, asar integrity and auto-update all depend on a
  signed bundle, and none of them exists.

