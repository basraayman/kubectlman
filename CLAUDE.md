# Working on kubectlman

## Four markdown files, plus the two legal ones. Do not add another.

```
README.md         what is new, how to install it, how to get going, what does not work
SECURITY.md       how to report a vulnerability, and the model it rests on
LICENSE  NOTICE   legal
CONTRIBUTING.md   how to build and test it, and the traps that cost days
CLAUDE.md         this file
```

`docs/` holds images and nothing else.

There is no `docs/design.md`, no status page, no engineering notes, no plans directory, no specs
directory, no decision records. There were, and they went stale faster than anyone updated them,
which is worse than having nothing: a reader trusts a stale document. If you are about to create a
file to hold something you worked out, you are creating the next stale document. Put it where it
belongs instead:

| what you have | where it goes |
|---|---|
| behaviour a user would notice | README.md |
| a security property or boundary | SECURITY.md |
| something the next builder needs to know | CONTRIBUTING.md |
| why you made this change, what you measured, what surprised you | the commit message |
| a design for work not started yet | the conversation, or an issue |

The commit message is the default answer. It stays attached to the diff that taught you the thing
and cannot drift, because the diff does not move.

## Who each file is for

**README.md and SECURITY.md are for people using the software.** They do not care how the engine is
laid out, which milestone something belongs to, or what the test suite does. They care what it does,
what it will not do, what breaks, and where their data goes.

**CONTRIBUTING.md and this file are for building it.** Architecture, traps, commands, conventions.

Writing build detail into the README is the most common way this goes wrong. The other one is
length. The README is the least somebody needs to get going, in the words you would use to explain it to
a colleague. It starts with what is new in this version, then an index, then one closed section for each
subject. No tables of what was and was not tested: say in a sentence what is untested, where it matters
to the reader.

What is new is one to five points: the biggest things, in words for somebody who uses the app. The
release and the app show that same list, so leave out whatever a user would not notice.

## When you change behaviour

**Update the docs in the same commit.** A doc describing last week's behaviour is worse than no doc.

**Remove what no longer applies.** Do not annotate it as outdated or leave a note saying it changed.
Delete it. Git history keeps the old version.

**Never claim something works unless you ran it.** This has gone wrong here before: a doc said
signature verification happened, and it did not. If you have not watched it work, say what you
actually did and what you did not.

**Keep it short and concrete.** Exact numbers, real commands, real paths. If a sentence would
survive unchanged in another project's README, it is filler.

**Run the no-ai-slop skill over anything you touch in these five files** before committing.
