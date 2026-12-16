# Working on kubectlman

## Docs are part of the change, not a follow-up

Change behaviour, update the docs that describe it, in the same commit. A doc
that describes last week's behaviour is worse than no doc, because someone
will trust it.

**Remove what no longer applies.** Do not annotate it as outdated, do not
leave it with a note saying it changed. Delete it. The git history keeps the
old version if anyone needs it.

**Keep it short and concrete.** Fewer words, exact numbers, real commands. If
a sentence would survive unchanged in another project's README, it is filler
here. Write for someone who wants to use the thing, not for someone
evaluating whether it sounds impressive.

**Never claim something works unless you ran it.** This has gone wrong here
before: a doc said signature verification happened, and it did not. If you
have not watched it work, say what you actually did and what you did not. "I
have not run this against a real EKS cluster" belongs in the docs when it is
true.

**Run the no-ai-slop skill over any doc you touch before committing it.** The
README and everything in `docs/` is public and is read by humans.

### Which docs must be current, and which must not change

Living docs describe how things are now, and every one of them must be true
at `main`:

`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/design.md`,
`docs/security.md`, `docs/status.md`, `docs/packaging.md`,
`docs/engineering-notes.md`

Historical records describe a moment that has passed. **Do not update them to
match the present.** That falsifies the record.

`docs/releases/*`, `docs/superpowers/**`

A release note saying "866 tests pass" is correct forever, even though the
suite is larger now. Fix a living doc that says 866; leave the release note
alone.
