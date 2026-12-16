# Installing a build, and what the build has been through

Until 0.1.0 the only way to run kubectlman was to clone it. There are now installers. This page is
what they are, what your operating system will do when you open one, and which of them has ever
been launched by anybody.

Downloads: **[the latest release](https://github.com/basraayman/kubectlman/releases/latest)**.
Read the next section first. On macOS and Windows, the first thing you see may not be the app.

## Why your OS will warn you

**Nothing in this release is signed or notarized.** That is a decision, not an oversight: signing
needs an Apple Developer enrolment, and Windows signing needs FIPS-140-2-L2 hardware keys that
rebuild SmartScreen reputation on every release anyway. The owner's position is that unsigned is
fine for a first release and worth revisiting if the project gets used. The design's *Delivery*
section says the same thing, and names the procurement lead time as the reason it starts early.

The price is paid here. An unsigned build does not look "unsigned" to a user; it looks broken. So:

### macOS

macOS will not vouch for this app, and depending on your version it does one of two things.

- It refuses to open it, usually with **"kubectlman is damaged and can't be opened. You should
  move it to the Trash."** The app is not damaged. That sentence is what Gatekeeper says about any
  app it cannot check, and the download being intact makes no difference to it.
- Or it opens the app from a hidden read-only copy of itself in a temporary directory (macOS
  calls this App Translocation) and tells you nothing. The app works; it just is not running from
  where you put it, and that changes every time you launch it.

**One command avoids both.** After dragging kubectlman to Applications, run:

```sh
xattr -dr com.apple.quarantine /Applications/kubectlman.app
```

That removes the "downloaded from the internet" mark, which is the only thing Gatekeeper is
reacting to. Then open the app normally. You can also try **System Settings → Privacy & Security**,
where an *Open Anyway* button sometimes appears under a recent refusal, but it does not appear for
every refusal, and the command above always works.

What was actually measured, on macOS 27.3 with Gatekeeper assessments enabled, against the
published `kubectlman-0.1.0-mac-arm64.dmg` downloaded from the release page, checksum-verified,
given the quarantine flag a browser download puts there, mounted and dragged to `/Applications`:

- `spctl --assess --type exec` rejects it. Gatekeeper will not approve this app.
- A Finder double-click opens it anyway, App Translocated, with no dialog of any kind.
- `open /Applications/kubectlman.app` from a terminal is refused outright: nothing launches and
  nothing is said.
- After `xattr -dr com.apple.quarantine`, both routes open it from `/Applications` itself.

**The "is damaged" dialog is the documented behaviour on earlier macOS versions and was not
reproduced here**, which is why both outcomes are described rather than one. If your macOS is older
than this one, expect the dialog; the same command is the same answer.

### Windows

SmartScreen shows **"Windows protected your PC"** with one button, *Don't run*. The one you want is
behind the small **More info** link above it, which reveals **Run anyway**. The publisher will be
listed as unknown, because there is no publisher. Nothing signed this.

The installer is per-user. It needs no administrator rights and raises no UAC prompt.

**Nobody has ever run this.** See *What has been launched* below.

### Linux

Nothing blocks you. An AppImage needs the executable bit, which a browser download does not set:

```sh
chmod +x kubectlman-0.1.0-linux-x86_64.AppImage
./kubectlman-0.1.0-linux-x86_64.AppImage
```

The `.deb` and `.rpm` install through your package manager and put kubectlman in your applications
menu.

## What to download

Every artifact is about 100–130 MB, which is Electron. The app's own code and the editor it
embeds are 7 MiB of that — 3 MiB of kubectlman and 3.9 MB of Monaco, which adds about one
megabyte to what you download, because minified JavaScript compresses well.

| platform | file | notes |
|---|---|---|
| macOS, Apple Silicon | `kubectlman-0.1.0-mac-arm64.dmg` | M1 and later |
| macOS, Intel | `kubectlman-0.1.0-mac-x64.dmg` | |
| macOS, either | `…-mac-<arch>.zip` | same app, if you would rather not mount a disk image |
| Windows x64 | `kubectlman-0.1.0-win-x64.exe` | per-user installer |
| Windows x64 | `kubectlman-0.1.0-win-x64.zip` | portable; unzip and run `kubectlman.exe` |
| Linux x64 | `kubectlman-0.1.0-linux-x86_64.AppImage` | |
| Linux x64 | `kubectlman-0.1.0-linux-amd64.deb` | Debian, Ubuntu |
| Linux x64 | `kubectlman-0.1.0-linux-x86_64.rpm` | Fedora, RHEL, openSUSE |

`uname -m` tells you which Mac you have: `arm64` for Apple Silicon, `x86_64` for Intel.

**macOS ships as two separate builds rather than one universal binary.** A universal build carries
both architectures in every download, so everyone pays twice the bytes for the half they cannot
run, and the `@electron/universal` merge step becomes a failure mode that cannot be exercised on
both architectures from one machine. Two files and a line telling you which is yours is the
cheaper trade. Pick wrong and the app will refuse to open rather than misbehave.

`SHA256SUMS.txt` is attached to each release. It is served from the same origin as the artifacts,
so it catches a corrupted download and not a compromised origin, the same thing
[docs/status.md](status.md) says about a kubectl checked against a checksum from its own release
page. Verify with `shasum -a 256 -c SHA256SUMS.txt` or `sha256sum -c SHA256SUMS.txt`.

**There is no auto-update.** macOS auto-update does not work without signing at all, so this is not
a feature that was skipped; it is one that signing gates. Watch the releases page.

## What has been launched

This matters more than usual for a first release, so it is stated plainly rather than implied.

**macOS: installed and run, from the published release.** The arm64 `.dmg` was downloaded from the
release page, checked against `SHA256SUMS.txt`, given the quarantine flag a browser download
carries, mounted, dragged to `/Applications`, and opened from there. The window opened at 1280x820,
found the local docker-desktop cluster, resolved `kubectl v1.36.1` at `/Users/…/.docker/bin/kubectl`
with *PATH from login-shell*, and ran `kubectl get pods -n kube-system` at exit 0 in 48 ms, with
three Kubernetes API calls and a receipt carrying the spliced argv, the target and the binary's
provenance. `kubectl get nodes` behaved the same way on the identical build made locally. A copy
run from a directory with no repository anywhere near it served its own page and held no file open
under the source tree. The *PATH from login-shell* part is worth its own sentence: a GUI launch
does not inherit
your shell's PATH, so without that the app would have found no kubectl at all on the machine of
anyone whose kubectl is not in `/usr/bin`.

**Windows and Linux: built, checked, and never launched.** No window has ever been opened on either
platform: not in this release, not in CI, not by hand.

That sentence was written before it was true, which is worth recording rather than quietly fixing.
When it first appeared here the Windows and Linux legs had not produced anything: the first release
run failed on a missing deb maintainer and the second on a fuse assertion of ours that was wrong.
Run 49776876208 is the one that built all three. The Windows portable zip and the deb's payload
were then downloaded to a Mac, unpacked, and read file by file, and their fuse wires read back out;
the rpm carries the same tree. The AppImage was confirmed to be a well-formed type 2 AppImage and
its squashfs was not unpacked, there being no `unsquashfs` to hand; it is built from the same
directory the deb and rpm are. The NSIS installer was not opened either, for the same kind of
reason, and it packs the directory the portable zip is a zip of.

What *is* checked, on every build, by `scripts/check-artifact.mjs` failing the job:

- both `dist` trees are in the archive, as the siblings the app's engine lookup requires;
- the engine's page is at `dist/public/`, and the source tree's `public/` is not in the archive at
  all, so the app cannot serve a page it did not ship with;
- `fastify` and `yaml` are present, so the engine can start;
- there is no TypeScript, no source map, no test or example directory, no `.git`, and none of the
  build-only dependencies;
- the fuses on the packed binary are the ones that were meant to be set.

That is a statement about the contents of a file. It is not a statement that the app runs. Treat
the Windows and Linux builds as untested, because they are, and see
[docs/status.md](status.md), which also records that the Windows test leg runs no kubectl child at
all, so nothing has ever executed a command there either.

## The fuses in a packaged build

[Electron fuses](https://www.electronjs.org/docs/latest/tutorial/fuses) are bytes in the binary,
not settings the app reads, so they can only be applied to something already built. Packaging is
the first time that exists for Windows and Linux. `scripts/afterpack.cjs` applies
`packages/app/src/fuses.ts`, the same module `npm run app:fuses` applies to a development binary,
so the two cannot disagree, plus two that only make sense once there is an archive:

| fuse | packaged build | why |
|---|---|---|
| `RunAsNode` | DISABLE | a signed app that is also a Node interpreter lends its identity to anything on the machine |
| `EnableNodeOptionsEnvironmentVariable` | DISABLE | `NODE_OPTIONS=--require ./x.js` is the same borrowing |
| `EnableNodeCliInspectArguments` | DISABLE | `--inspect` attaches a debugger to the process holding the launch token |
| `GrantFileProtocolExtraPrivileges` | DISABLE | nothing here loads over `file://`: the splash is a `data:` URL and the UI is HTTP |
| `OnlyLoadAppFromAsar` | **ENABLE** | new here; there is now an archive to insist on |
| `EnableEmbeddedAsarIntegrityValidation` | **ENABLE** on macOS and Windows | new here, and see below |

Nothing is in `asarUnpack`, deliberately: an unpacked file sits outside the archive and is not
covered by the integrity check, so keeping the engine inside is what makes that fuse mean anything.

**Asar integrity is not touched on Linux.** Electron implements it on macOS (hashes in
`Info.plist`) and Windows (hashes in the executable's resources) and not on Linux, and
electron-builder writes the hashes for exactly those two. Enabling it there would point a fuse at
data nobody wrote, on the one platform whose artifacts nobody can launch. So **the Linux builds
carry one fewer fuse than the other two**, and that is the reason.

"Not touched" is not the same as INHERIT, which is worth a line because getting it wrong failed a
build: a stock Electron binary ships that fuse already DISABLE, so on Linux it stays DISABLE and
the only thing worth asserting is that nobody turned it on.

`npm run package:inspect` reads the fuses back out of a built artifact, which is the only way to
know they took.

## What is not in the installers

**The CLI.** `kubectlman run`, `kubectlman plugins grant` and the rest still need a clone and
`npm run build`. A Node program inside an asar cannot be run by the `node` on your PATH (asar is
an Electron filesystem shim), so shipping it means a second copy outside the archive and a PATH
entry to go with it. Neither exists yet. The README documents the CLI; the installers do not
contain it.

**A kubectl.** The app runs the one on your PATH and cannot download one for you; the code to do
that exists and nothing calls it. See [docs/status.md](status.md).

## Where your data goes, and uninstalling

The installers do not decide this. The engine does, and it is the same directory whether you run
a build or a clone:

| platform | location |
|---|---|
| macOS | `~/Library/Application Support/kubectlman` |
| Linux | `$XDG_DATA_HOME/kubectlman`, else `~/.local/share/kubectlman` |
| Windows | `%LOCALAPPDATA%\kubectlman` |

It holds the launch token, the credential-plugin grants and the newest 500 run receipts. **No
uninstaller removes it**, on any platform, on purpose: it is your cluster's data and a package
manager should not be the thing that decides to delete it. Remove the directory yourself when you
want it gone.

Electron's own cache goes somewhere else, `kubectlman-app` rather than `kubectlman`, so that a browser
cache never lands in a directory holding a credential grant. That is a one-line decision in
`packages/app/src/main.ts` and it is load-bearing.

## Building the artifacts yourself

```sh
npm ci
npm run package              # the platform you are on
npm run package -- --linux   # or --mac, --win
npm run package:inspect      # what ended up inside, and the fuses that took
```

Output lands in `release/`. Cross-building macOS from anything but macOS does not work, because the
ad-hoc signature arm64 macOS requires of every binary comes from `codesign`.

`.github/workflows/release.yml` does the same three builds on a tag. Running it by hand from the
Actions tab builds and uploads the artifacts without making a release, which is how a change to it
is tested before a tag exists.
