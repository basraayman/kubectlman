# Security

## Reporting a problem

Please don't open a public issue. Go to the **Security** tab of this repository and choose **Report a
vulnerability**, so that only the maintainers can see it.

Tell us what you did, what happened and what you expected. A command or a short script that shows it
helps most. This is a small project without paid staff, so we can't promise how fast we'll answer, but
you will get an answer.

Fixes go into `main` and the newest release. Older releases don't get them.

## How it protects you

kubectlman runs kubectl on your machine with your credentials. A program that already runs as you can
read your kubeconfig without our help, so that isn't something we can defend against. What we do guard
is everything the app adds:

- **Your credentials stay where kubectl keeps them.** The app doesn't store them, and the page never
  gets them. Of a kubeconfig you add it remembers the path, and it signs in with that file to the
  clusters in it and no others. The page does show you a command's output, which can contain a Secret if
  you asked for one.
- **Only you can talk to the local service.** It listens on `127.0.0.1` and wants a random 256-bit
  token that changes at every launch. The token is in a file only your user can read. Requests with a
  wrong `Host` or `Origin` are refused.
- **What you approve is what runs.** The command is split into words, checked and frozen before you see
  the question. Your approval is only good for those exact words, on the cluster and address in the
  question, with the manifest you sent along. If any of that changes in between, you're asked again.
- **A pipe is not a shell.** The app starts each program itself and passes the output on. Every kubectl
  in the line is checked like any other. Only programs that can do nothing but print, such as `grep`,
  run without a question. Any other one asks, and so does writing a file.
- **Nothing can quietly switch cluster or user.** `--server`, `--proxy-url`, `--kubeconfig`, `--token`,
  `--as`, `--insecure-skip-tls-verify` and similar flags are always refused, however they're spelled. A
  newer kubectl can have flags this app hasn't heard of. A command with one of those asks first.
- **A harmless-looking command can't run something else.** `kubectl kustomize` asks as soon as a flag
  lets it start a program or write a file. A command that fetches a file from a web address asks too,
  because the address alone can carry information out.
- **Helm gets no way around this.** Its own flags for another cluster, user, login or settings folder are
  refused, and so are plugins and post-renderers. It asks before it changes a release, writes a file,
  goes to an address you typed, or prints a release's values or manifests, because those can have
  passwords in them. **Show what changes** leaves out what's in a Secret.
- **Files from other people can't change what a command does.** A variable's value stays one single
  value, also when it comes from an earlier result. It's refused if it would become a verb or a flag, or
  split into two words. What the app hides, such as a Secret, can't be put in a variable.
- **Sign-in programs only run if you allowed them.** Each run may use only the one its cluster needs. You
  see what it says and can answer it. A link it gives opens in your browser when you click it. What it
  says and what you type are never written to disk, and an assistant doesn't get them.
- **History is cleaned before it's written.** Secret contents, registry logins and authorization
  headers are left out. So are the values you type after `set env`, `--env` or Helm's `--set`, and a
  `patch -p` that looks like it holds a password. If such a value looks like a password, it's also taken
  out of the output and the API calls of that run. Live output, such as `logs -f`, isn't kept at all, and
  neither is anything you type or see in a shell.
- **The Log at the bottom of the window is only in memory.** It's cleaned like the history and it's gone when
  you quit. It never has the output of a command, only what went wrong: what the command itself said about
  it (stderr), or your sign-in program.
- **A map leaves out what's secret.** It doesn't read Secrets, it only has the names of the ones something
  uses. A setting can hold a password too, so of its value you only see which Service it points at. What a
  program said when it crashed is cleaned like the history. The names of your objects, hosts and nodes are
  in it, so look at a drawing before you put it in public. An assistant gets the same map, in words.
- **An assistant can't change a cluster on its own.** You see the command first, with the cluster it's
  for, and your approval is good for that one command. If the assistant's program can't ask you, the
  command is refused. After three times no, it can't ask again for ten minutes. It also has to ask
  before it reads a file on your computer or looks up which account you use. It can't read Secrets or the
  values of a Helm release, use pipes or open a shell.
- **The desktop window has no special powers.** Its page can't reach Node or your files, can't leave the
  app's own address and can't open other windows.
- **Your browser doesn't keep a copy.** If you run the app in a browser instead of its own window, every
  answer tells that browser not to save it.

If you find a way around any of these, we want to know.

## What we already know

- The builds aren't signed.
- A kubectl or Helm that the app downloads is checked against a checksum from the same server. That catches
  a broken download, but not a hacked server. The same goes for a newer version of the app itself, from
  GitHub. That file also doesn't carry the mark a browser puts on a download, which is what macOS and
  Windows go by when they warn you.
- A program you say yes to in a pipe, like `xargs` or `sh`, runs as you and can do anything you can.
  The app doesn't see what it does. If it starts kubectl, that goes to the cluster you picked.
- Cleaning the history, and what an assistant gets, works on what looks like a credential. A short
  password in the middle of a log line can slip through. If a program in a pipe reads a file of its own,
  none of the output is kept.
- Only Secrets count as secret. A password in another object, such as the `env` of a Deployment, stays in
  the history when you get that object, and an assistant can read it. The same goes for one that a Helm
  chart puts there.
- A Helm chart can make anything in your cluster that you can. When you press **Show what changes**, Helm
  already fetches the chart, also from an address you typed.
- A command that names a file reads it when it runs. If the file changes while the question is open, the
  changed one is used.
- A kubeconfig decides which server your commands go to, and it can name a file on your disk to send
  there as a token. Only add one from somebody you trust.
- Environment files are plain text. A token you put in one is a token on your disk.
- If you share a folder of collections, anyone who can push to it can change a saved command, and you get
  that with your next `git pull`. Nothing in a collection runs by itself, and a saved command gets the
  same questions as one you type. One that only reads runs as soon as you hit Send, so look at it first.
- Anyone who can read the token file can use the service, and approve commands, as you. That includes an
  assistant that you let run programs in a terminal.
- The question about a change is shown by the assistant's own program. If you set that program up to
  answer for you, we can't tell.
- An assistant can read everything else you can read in a cluster, and what it reads goes to the company
  that runs it.
- On Windows, `kubectl proxy` has a local port open without a password for as long as a command or a
  shell runs. On macOS and Linux it uses a socket that only you can open.
- If the engine is killed with `SIGKILL` while a command runs, that proxy stays until you end it.
- `kubectl port-forward` opens its own local port, on loopback only. It closes when the forward ends.
