---
name: ledger
description: Reconcile a Git diff with the user's requests and standing rules. Use for scope reviews, unrequested changes, and ledger split, revert or accept requests.
---

In the Claude Code plugin, run `node "${CLAUDE_PLUGIN_ROOT}/bin/ledger.mjs" packet --session "${CLAUDE_SESSION_ID}"` in the repository. Give the JSON packet alone to `ledger:reconciler` in a fresh context. Use Write to save its answer outside the worktree, then run the same executable with `run --session "${CLAUDE_SESSION_ID}" --verdict FILE`. On validation failure, refresh the packet and retry once. If it still fails, show the deterministic report with `run --no-judge`.

In a skills-only installation use the installed `hunkledger` executable. Check `hunkledger --version`. Run `hunkledger run --no-judge` for local attribution or `hunkledger run` for scope judgment through the configured model CLI. Select the session explicitly when needed. If the session has no saved baseline, supply its transcript and a known starting revision with `--transcript FILE --base REV`. If the starting revision is unknown, ask for it. For a new session, `hunkledger start --transcript FILE` captures the baseline before editing.

Show untraced hunks and violated constraints first, with request and evidence IDs. OFF-BOOK means a complete edit record is missing. A shell call is only a possible cause. State which constraints remain unverifiable.

For a requested mutation, `split` moves **all** judged UNTRACED hunks to a local branch. `revert Hn` reverses a single hunk. `accept Hn "reason"` records an override. Show the affected patch and use `--yes` only for changes the user has approved. Audit again after a worktree change.
