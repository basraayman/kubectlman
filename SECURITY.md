# Security policy

## Reporting a vulnerability

Please report privately through GitHub's private vulnerability reporting: open the **Security** tab
of this repository and choose **Report a vulnerability**. That opens a channel only the maintainers
can see.

Do not open a public issue for a vulnerability.

Include what you did, what happened, and what you expected. A failing command or a short script is
worth more than a description.

This is a small project with no paid staff and no response-time commitment. You will get an
acknowledgement, and a fix or an explanation of why something is working as designed.

## What is in scope

kubectlman runs kubectl on your machine with your credentials. A program already running as your
user can read your kubeconfig and run kubectl directly, so that is not a vulnerability in this
project. The boundary is what this software adds: a loopback port, a stored grant, a recorded
receipt, and a decision about whether a command runs.

The design that boundary rests on:

- **Credentials stay where kubectl keeps them.** Nothing here stores one, copies one into a
  response, or writes one to disk. The engine owns everything that touches them; the browser and
  the Electron renderer are clients that receive targets, receipts and a command's output. The page
  can show that output as kubectl wrote it. What is stored is the redacted copy, or for output that
  streams, none.
- **The loopback service is authenticated.** A 256-bit bearer token per launch in a `0600` file,
  `Host` and `Origin` both validated, bound to `127.0.0.1` only.
- **The gate fails closed.** argv is interpolated, classified, frozen and then executed as that
  exact array, never re-resolved after approval. A `{{variable}}` is a value and can be nothing
  else. One landing in the command name, the verb, the word kubectl dispatches on or a flag name is
  refused before anything is substituted. A value that would become a flag, or split into two words,
  is refused as well. So a collection or an environment file, including one you were sent, cannot
  change which command runs or which flags it carries. Flags that would redirect the connection or the
  identity are denied outright for every caller, `--server`, `--kubeconfig`, `--token`, `--as` and
  `--insecure-skip-tls-verify` among them. A flag the named command does not define has no arity,
  and the gate asks rather than guesses.
- **Output is redacted at capture**, not at display: Secret `data` and `stringData`,
  `.dockerconfigjson`, `Impersonate-*` and `Cookie` headers.
- **The renderer has no Node access.** No `require`, no `process`, no injected global, navigation
  off the origin blocked, and every web permission denied except `crypto.subtle`.

In scope:

- A credential reaching anywhere it should not: the browser, the CLI, run history, a trace, a log
  line, an error message.
- A command executing without the classification it should have received, or an approval being
  reusable for a command other than the one it was issued for.
- Reaching the capture proxy's layer B without the session secret, or the loopback service without
  the bearer token.
- Output containing Secret material that redaction should have withheld.
- The flag denylist being bypassed, so a command redirects the connection or the identity.
- A value in a collection or environment file reaching a verb or a flag name, or otherwise changing
  the argv beyond the single argument it was written into.

Already known and documented, so not worth a report:

- Layer A of the capture proxy has no authentication of its own. It listens on loopback for the
  lifetime of one run and never holds the session secret: layer B, the capture listener, requires
  it, and the secret is never forwarded to layer A. It ends when the engine does, except when the
  engine itself is killed with `SIGKILL`: then a proxy that was open at that moment stays until you
  end it.
- Anyone who can read the `0600` token file can compute a valid approval.
- Sigstore verification of downloaded kubectl binaries is unavailable upstream; installs are
  checksum-verified only, against a checksum served from the same origin as the binary.
- `kubectl exec` reaches the cluster only as a gated one-shot: the gate confirms it, and an
  interactive `-i`/`-t` form is refused. `kubectl attach` still does not reach the cluster:
  `kubectl proxy`'s default reject list refuses that subresource before the apiserver sees it.
- `kubectl port-forward` runs as a stream, and its listening socket is kubectl's own, bound to
  loopback only: the gate refuses `--address` in any spelling before the confirm. The forward ends
  with the stream: Stop, a closed page, a stopped engine, the command ending by itself, or the
  one-hour ceiling, whichever is first.
- Environment files hold variable values as plain text at mode `0600`. There is no secret store
  here and no encryption at rest: a token pasted into a variable is a token on your disk. The
  files are kept out of the collection directory so that sharing a collection does not carry them.
  That is the only protection they get.

## Supported versions

Only `main` and the newest release. v0.1.0 is a pre-release and nothing in it is signed.
