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
project. [docs/security.md](docs/security.md) states the boundary precisely.

In scope:

- A credential reaching anywhere it should not: the browser, the CLI, run history, a trace, a log
  line, an error message.
- A command executing without the classification it should have received, or an approval being
  reusable for a command other than the one it was issued for.
- Reaching the capture proxy's layer B without the session secret, or the loopback service without
  the bearer token.
- Output containing Secret material that redaction should have withheld.
- The flag denylist being bypassed, so a command redirects the connection or the identity.

Already known and documented, so not worth a report:

- Layer A of the capture proxy has no authentication of its own. See
  [docs/security.md](docs/security.md#the-capture-proxy).
- Anyone who can read the `0600` token file can compute a valid approval.
- Sigstore verification of downloaded kubectl binaries is unavailable upstream; installs are
  checksum-verified only. See [docs/status.md](docs/status.md).

## Supported versions

Only `main`. There are no releases yet.
