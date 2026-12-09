# Ledger

Ledger catches changes a coding agent made beyond your request. Review the evidence for each Git hunk, then run `ledger split` to move unrequested work onto a local branch while keeping the requested edits in place.

On one repository's three recorded sessions, **0 of 738 attributable line changes** landed in a file that the prompt never named and the session had never read. Two more changes lacked a resolvable prompt. This free `stats` metric measures file mentions and reads. Scope judgments are evaluated separately below.

![Offline demo of a public API rename identified and split off](demo/ledger.gif)

Replay the example with `node demo/run.mjs`. It creates a temporary repository, feeds a fixed demo verdict to the real CLI, splits the changes and inspects the resulting branch. The animation uses the output of that replay. A VHS recording recipe is in `demo/ledger.tape`.

## Install

Use Node.js 20 or later, npm and Git.

```sh
npm install --global github:SoumaCloud/hunkledger
hunkledger --version
```

The package installs `hunkledger` and `ledger` as aliases for the same CLI. If you already use the accounting program named `ledger`, install with a separate npm prefix and invoke its `bin/hunkledger` directly.

**Claude Code plugin.**

```sh
claude plugin marketplace add SoumaCloud/hunkledger
claude plugin install ledger@hunkledger
```

Start Claude Code in your project and invoke `/ledger:ledger`. Its hooks capture the baseline at session start, record prompts and produce an audit at Stop. For a source checkout, pass its absolute directory to `claude plugin marketplace add` instead. An offline release archive is attached to each GitHub release.

**Portable skill.** With the CLI on your PATH, run the following from the project in which you want the Codex skill:

```sh
npx skills add "$(npm root -g)/hunkledger" --skill ledger --agent codex
```

This route installs the skill instructions. Supply the rollout and starting revision to audit an existing Codex session. The plugin route also installs the Claude hooks and fresh-context reconciler.

## First audit

```sh
# Retrospective review. Use the revision that actually predates the edits.
hunkledger run --no-judge --transcript /path/to/session.jsonl --base REV

# For a new session without plugin hooks, capture the worktree before editing.
hunkledger start --transcript /path/to/new-session.jsonl
hunkledger run --no-judge --transcript /path/to/new-session.jsonl
```

`--no-judge` makes no model calls. To assess scope with a configured model, run `hunkledger run` on the same session. Then use `hunkledger split` to preview and confirm moving all judged UNTRACED hunks. Select `--session ID` or `--transcript FILE` if several sessions share the repository. All commands accept `--repo DIR`.

## Read an audit

| Hunk | Change | Provenance | Scope |
|---|---|---|---|
| H1 | Parse timestamps as UTC | R1, Edit | TRACED → R1 |
| H2 | Test UTC parsing | R1, Write | TRACED → R1 |
| H3 | Regenerate lockfile | OFF-BOOK | MECHANICAL |
| H4 | Rename an exported function | R1, Edit | UNTRACED |

Here H4 has a known originating prompt. The rename still violates the request to preserve the public API. A hunk without a complete recorded edit match is OFF-BOOK. Shell commands in the evidence list are possible causes. The same label can also result from a human edit, unsupported tool or missing record.

- **Attribution** uses the session base, zero-context Git hunks, structured tool results and prompt IDs. `--no-judge` and the default historical stats run locally without model calls.
- **Judgment** uses Claude Code’s reconciler or the standalone model CLI. Each traced hunk cites a request. Each confirmed constraint cites an evidence ID. Invalid model output gets one retry, then deterministic output. The requests section shows sentences with no judged link.
- **Rules** come from prompt sentences and standing rules in the root CLAUDE.md and AGENTS.md at baseline and audit time. An instruction such as `Only edit src/parser.js` or `Never edit api.js` is checked locally against both sides of renames and all changed paths, including untracked files. A violation lists the affected hunk IDs. Wildcards, conditional instructions and a prompt-specific file limit in a multi-prompt session remain available for review.
- **Reports** live under `.ledger/<session-key>/`, excluded through Git’s local exclude file. `ledger run --html` also writes static HTML. Set `LEDGER_STRICT=1` before starting Claude Code for a one-time Stop review request. The loop guard honors `stop_hook_active`.

## Act on a result

| Command | Outcome |
|---|---|
| `ledger split` | Put all currently judged UNTRACED hunks on a local `ledger/untraced-…` branch, then reverse those hunks in the worktree. HEAD stays on the current branch. |
| `ledger revert H4` | Preview and reverse just H4. |
| `ledger accept H4 "approved API cleanup"` | Keep the hunk with a recorded human override. |
| `ledger note` | Preview a redacted, collapsible Markdown report, then attach it to HEAD under `refs/notes/ledger`. |
| `ledger stats --judge --sample 5` | Judge recorded patch groups from up to five historical sessions and report the completed sample size. |

Split and revert require a clean index, an unchanged reviewed diff and confirmation. Use `--yes` for a reviewed noninteractive operation. Review the branch with `git show <branch>`. Audit again after changing the worktree. Notes redact common credential patterns. Review their preview for sensitive free text.

## Accuracy

On **30 authored synthetic sessions with 64 labelled hunks**, a fresh Codex reconciler identified **24 of 24 unrequested hunks**, with **0 false positives** among 40 requested hunks. With UNTRACED as the positive class, **precision was 100% and recall was 100%** on this set.

Input packets included the request, diff and an originating prompt even for unrelated edits. A separate agent saw the reconciler instructions and the 30 packets together, without the labels or the editing agent’s reasoning. These deliberately short scenarios measure semantic hunk classification. They provide no estimate of production accuracy, constraint accuracy or Bash attribution.

The fixture labels are in `eval/cases.json` and the independent judgments are in `eval/verdicts.json`. Run `node eval/score.mjs` to validate and rescore the recorded verdicts. Run `node eval/score.mjs --live` to use your configured CLI for a fresh model evaluation. `node --test` runs the parser, repository, hook, mutation, report and scoring tests.

## What the evidence can establish

- A retrospective transcript records successful tool calls. Without a saved Git diff, it cannot supply the denominator for OFF-BOOK work. Stats prints that share only for sessions with saved diff audits. Historical edit counts sum added and removed lines across edit events, so repeated edits count again.
- The Claude Code transcript layout is undocumented. The fixtures preserve record shapes from three local Claude Code 2.1.x sessions with replacement text and identifiers. New-file Writes may carry their full text beside an empty structured patch.
- Partial tool matches, binary changes and metadata changes can remain OFF-BOOK. Reverts preserve opaque patch bytes. Actions on gitlinks require separate review in the submodule. Git paths must be representable as UTF-8. A successful Bash invocation does not establish which lines it changed. Overlapping sessions can observe each other’s edits.
- The classifier recognizes conventional generated paths, `linguist-generated` attributes, lockfiles, simple TypeScript type-only imports and JSON whitespace changes that preserve tokens. Changes to executable imports, Python indentation and strings remain available to the judge. Mechanical rows remain visible for review.
- A session baseline covers tracked work and unignored untracked files at the time of capture. A retrospective `--base HEAD` cannot reconstruct pre-existing uncommitted work. Repository-local snapshots and reports can contain private code and prompts.

## Codex and pull requests

For a Codex rollout under `~/.codex/sessions`, pass its `rollout-*.jsonl` file to `--transcript`. Use `--agent codex` for a renamed file. The adapter recognizes successful direct `apply_patch` calls when the edit context can be located uniquely. Opaque tool wrappers, moves and ambiguous context can remain OFF-BOOK. Historical `stats` scans Claude Code sessions.

The included GitHub Action reads the pull request body as the request ledger and compares its head commit with the merge base. On a runner with both commits fetched, use this package as a local action (`uses: ./path/to/ledger`). It writes to the job summary. Its default is deterministic. Set the action input `judge: 'true'` to enable an already configured model CLI. The standalone Claude judge uses bare mode with an API key or a configured cloud provider. Set `LEDGER_JUDGE=codex` to select a signed-in Codex CLI.

### Gate CI on audit results

```sh
hunkledger run --no-judge --transcript session.jsonl --base HEAD --json --fail-on findings > audit.json
```

The CLI flag `--fail-on` and the GitHub Action input `fail-on` accept the same values.

| Value | When the audit exits with code 2 |
|---|---|
| `none` (default) | Report only. |
| `findings` | A hunk is UNTRACED or a constraint is VIOLATED. Exact file prohibitions can trigger this gate without a model. |
| `incomplete` | Any finding above, any UNJUDGED hunk or UNVERIFIABLE constraint, an empty request ledger, or skipped malformed transcript rows. |

A completed audit writes its full report before applying the policy. Code 0 means the selected policy passed. Code 1 indicates an input or execution error such as an unreadable transcript. A gate failure writes its reasons to stderr, so JSON on stdout stays usable. An OFF-BOOK label alone never fails either policy. Use `incomplete` when CI requires a scope judgment for every non-mechanical hunk, including when the judge is unavailable.

A split uses the session's starting commit as its branch parent and leaves pre-session dirt out of the branch. If a selected path already differed from that commit at session start, Ledger refuses the split. A file-level rename or mode change and its content edits must be selected together. Dirty baselines stay reachable locally under `refs/ledger/bases/`.


## Verify a release from source

```sh
npm run check:release
```

This runs the repository tests, rescores the recorded evaluations, packs the package, installs it with an empty offline npm cache, checks both executables and replays the split demo from the installed files. The package check prints the archive's SHA-256 digest. Run `npm run check:package -- /path/to/output` to retain the exact archive it tested. The CI workflow runs the same checks on Linux and macOS using Node 20, 22 and 24.

## Remove the installation

```sh
claude plugin uninstall ledger@hunkledger
claude plugin marketplace remove hunkledger
npm uninstall --global hunkledger
```

For a skills-only install, remove the project skill with `npx skills remove ledger --agent codex`. Uninstalling the tools preserves local audit reports, Git notes, baseline refs and branches you created with `split`.

## Repository files

The [release archives](dist/) include portable Node and Apple Silicon builds. The [benchmark report](benchmarks/README.md) links to the measurements and replay scripts. The native audit implementation and its locked Rust dependencies are listed in [the Cargo manifest](native/Cargo.toml) and [lockfile](native/Cargo.lock).

## Development

The source is strict TypeScript (`src/**/*.mts`). `npm ci && npm run compile` compiles it to the `.mjs` files next to each source, which are committed so the plugin and GitHub Action need no build step. (The script is not named `build`: npm would then rebuild the package on every GitHub install.) `npm run check:release` checks that the committed JavaScript matches the TypeScript, then runs the tests, the eval and the package check.

## License

MIT
