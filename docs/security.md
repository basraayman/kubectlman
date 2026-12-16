# Security model

## What this does and does not defend against

kubectlman runs kubectl on your machine, as you, with your credentials. A program already running as
your user can read your kubeconfig and run kubectl itself. **Nothing here can change that, and this
document does not pretend to.**

What it defends is narrower and worth stating exactly:

- Your credentials are not copied, stored or re-transmitted. They stay in the kubeconfig and in
  kubectl's own credential helpers.
- No credential reaches the browser, the CLI, run history, or a future MCP client.
- A command that would change the cluster does not run because you mistyped it or because something
  else asked the service to run it.
- What a command actually did is recorded, so you can check afterwards.

## Credentials

The engine parses your kubeconfig to build a list of targets: context, namespace, server. **It never
materialises the `users` block outside the engine** and never reads `kubectl config view`, which does
not redact `exec` arguments or environment.

A target is derived without connecting. Importing a kubeconfig contacts nothing.

## The loopback service

- Binds `127.0.0.1` only.
- Requires a per-launch 256-bit bearer token, written to a `0600` file in the data directory. On
  Windows, file modes cannot enforce this and the protection is the folder's per-user ACL.
- Validates the `Host` header on every request, so a DNS-rebinding attempt from a page you visit
  cannot reach it.
- Validates `Origin`.
- Serves the UI under a Content-Security-Policy that stops anything it displays from fetching or
  framing another origin.

The token is delivered in the URL fragment, which browsers do not send to servers and which does not
appear in server logs.

## The gate

Every command follows the same path, in this order: **interpolate variables, classify, freeze the
argv, execute exactly that array.** Nothing is re-resolved after approval, and `execFile` is always
called with an absolute path and an argv array, never through a shell.

A `{{variable}}` may never expand into a position where kubectl would read a verb or a flag name.

The flag denylist is absolute, for every caller: `--server`, `--kubeconfig`, `--token`,
`--insecure-skip-tls-verify`, `--username`, `--password`, `--client-certificate`, `--client-key`,
`--as`, `--as-group`, `--as-uid`, `--as-user-extra`, `--tls-server-name`, `--profile`,
`--profile-output`, `--kuberc`, `--certificate-authority`, `--user`, `--cluster`.

The child gets a minimal explicit environment and an app-managed `--kuberc`. It never inherits
`KUBECONFIG`, `KUBERC`, `KUBECTL_*`, or proxy and TLS variables. The managed kuberc is spliced after
the dispatched command name, because kubectl resolves a kuberc alias *before* reading flags placed
earlier, which would otherwise let an alias dispatch without the app's policy.

An approval is an HMAC over the exact frozen words, keyed by the launch token. It cannot be moved to
another command and does not survive a restart. The service never issues one; anyone who can read
the token file can compute one, which is why that file is `0600`.

## The capture proxy

To record API calls, each run starts a two-layer chain:

```
kubectl --server=http://127.0.0.1:<B>/<secret>   ->   layer B (ours)   ->   layer A (kubectl proxy)   ->   your cluster
                                                      records calls         attaches credentials
```

**Layer B** requires a 32-byte per-session secret, carried in the kubeconfig's server path, and
checks the `Host` header. A failure is a 403 that is neither forwarded nor recorded, and says
nothing about which check failed. The secret rides the path rather than a token in the user entry
because client-go sends no `Authorization` header over plain `http://` at all; that was measured at
`-v=9`, not assumed. It is stripped before forwarding, where credential headers are stripped.

**Layer A has no authentication of its own**, and `kubectl proxy` has no mechanism to give it any.
Any local process that finds the port can reach it and will be talking to your cluster as you.
What bounds this rather than closing it: it binds loopback, accepts one host pattern, takes an
OS-assigned port that is never written down, lives only for the length of one run, and refuses
`exec` and `attach` by kubectl's own default. The honest answers are a unix socket or removing layer
A, which is the design's open transport question.

The gate refuses the `proxy` verb for exactly the reason this section exists.

## Redaction

Output is redacted at capture, before anything is written or returned: Secret `data` and
`stringData`, `.dockerconfigjson`, `Impersonate-*` headers, `Cookie`, credential-shaped flag values,
and literals taken from the kubeconfig's own exec configuration.

Where a document cannot be scanned safely, the whole stream is withheld with a reason
(`secret-context`, `oversize`, `unscannable`) rather than partially scrubbed. `--raw` in the CLI
prints the child's own bytes instead, which is your screen and your credentials.

Run history lives in the OS data directory, never in a collection directory, at mode `0700` with
its own `.gitignore`.

## Reporting

See [SECURITY.md](../SECURITY.md). Please do not open a public issue for a vulnerability.
