# Contributing

## Running it

Node 22 or newer, a `kubectl` on your PATH, and a kubeconfig.

```
npm install
npm test          # 1092 tests, engine, CLI and app
npm run typecheck
npm start         # prints a loopback URL with a launch token
```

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

Say what is not verified. The README and [docs/status.md](docs/status.md) are written to tell a
reader what will break before they find out themselves, and a change that quietly drops a caveat is
a regression. If you fix something `docs/status.md` lists as broken, update that page in the same
commit.

`docs/status.md` is the verdict and stays short. The mechanics go in
[docs/engineering-notes.md](docs/engineering-notes.md): what you measured, what surprised you, and
what would cost the next person a day. See [CLAUDE.md](CLAUDE.md) for which docs must be kept
current and which must not be touched.

Write for someone who has to use the thing. Concrete beats comprehensive: a command they can run,
the actual output, the real file path.

## Commits

Describe the change in the subject, in the imperative. Explain why in the body when the diff does
not make it obvious. The repository's history is meant to be readable later by someone who was not
here.
