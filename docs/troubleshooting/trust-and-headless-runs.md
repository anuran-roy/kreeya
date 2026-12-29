# Trust and headless runs

These entries cover work Kreeya refuses until you grant trust or approval. The trust model is in [Trusting a repository and running a confined shell command](../getting-started.md#trusting-a-repository-and-running-a-confined-shell-command).

## Untrusted workspace

**Symptom.** Shell commands and edits fail with `[untrusted-workspace] Run /trust to enable shell execution and file edits in this repository.`

**Cause.** New repositories start untrusted, and untrusted sessions can only read. A session started with `--branch <name>` on a branch other than the one checked out also starts untrusted, even in a trusted repository.

**Fix.** Run `/trust`. In a headless run, pass `--trust`, which trusts the repository for that run without saving anything.

## [policy:no-approval-channel]

**Symptom.** A headless `--prompt` run fails a shell command with `[policy:no-approval-channel] Shell command requires approval, but no interactive approval channel is attached (headless run).`

**Cause.** The exec policy returned `ask`, and no TUI is attached to answer.

**Fix.** Pick one:

- Pre-approve the command prefix in the repository's `.kreeya/allowlist.json` and commit it. Kreeya honours the file only in a trusted repository.
- Pass `--yes-in-sandbox`, which skips approval prompts. `nono` confinement and `hardDeny` rules still apply.
- Use `classifierMode: "enforce"`, so commands the classifier scores low-risk run without asking.

`/push` and `/approve` always need a person and stay unavailable headless.
