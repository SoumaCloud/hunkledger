# ledger — build spec

> Double-entry bookkeeping for your coding agent: every line it changed traces to something you said, and everything you said traces to a line.

Status: local release 0.2.0, 2026-12-08. Research notes and the full opportunity report are in
`~/research_notes/Novel Claude Code skill opportunities/` and `~/reports/Novel Claude Code skill opportunities.md`.

---

## 1. The problem, with evidence

The agent finishes and says "Done". The diff touches 9 files. You asked for one bug fix and one constraint ("don't touch the public API"). Nothing tells you which changed lines you actually asked for, and whether your constraint held.

**Measured demand**
- Field study of **20,574 real coding-agent sessions across 1,639 repos** (arXiv 2605.29442, May 2026) classified 16,118 misalignment episodes:
  - developer constraint violation **38.33%**
  - misread intent **26.95%**
  - inaccurate self-reporting **22.58%**
  - self-initiated overreach **10.20%**
  - Only 9.33% showed a visible resolution, and **91.49%** of those needed explicit developer pushback.
  - The authors call for interfaces that help developers "calibrate trust in agent claims". https://arxiv.org/html/2605.29442v1
- Scope-creep issues on the Claude Code tracker:
  - #97117, "Opus 5.5: Severe scope creep and task focus regression" (14 comments): https://github.com/anthropics/claude-code/issues/97117
  - #107980, "scope creep leads to contradictory changes over long sessions"
  - #111270, "drifts outside project scope, makes unrequested changes"
  - #103836, "exceeds scope, breaks written rules, and misreports its own actions"
  - #113525, "Over-engineered code … scope creep"
  - #84758, "making unrequested changes"
- The adjacent request for a batch review UI for agent changes, #33932, has **232 👍**. https://github.com/anthropics/claude-code/issues/33932
- An HN commenter: "AI is great at reviewing code. It is not great at reviewing intention." https://news.ycombinator.com/item?id=50065311

**Where the evidence is weak.**
- No Reddit, X or Discord data was collected.
- Scope creep may be partly specific to one model version: #97117 frames it as a regression.

## 2. Competitors

| Project | What the project provides | Evidence for this comparison |
|---|---|---|
| Overscope | Local, deterministic file-level scope judgments for Claude Code and Codex, checks on the agent’s closing claims, a severity gate and a desktop diff viewer. | Documentation review. The v0.1.1 release page was accessible, but its executable was unavailable in the benchmark environment. [Repository](https://github.com/sandeepwastaken/overscope) · [Release](https://github.com/sandeepwastaken/overscope/releases/tag/v0.1.1) |
| Scope Guard | Claude Code hooks capture the current prompt and edited paths. A Stop agent examines a diff and considers both explicit requests and obviously required supporting changes. | Ran the 0.0.1 prompt capture and edit tracking scripts and the documented Git diff command. The Haiku Stop judgment has no measured result here. [Repository](https://github.com/atoolz/scope-guard) · [Hook definitions](https://github.com/atoolz/scope-guard/blob/master/hooks/hooks.json) |
| Agent Guardrails | A task brief declares intended files, allowed paths, required commands and evidence. The pre-merge check also reports risk and a review verdict. | Documentation review. Relevant when a team wants an explicit scope contract before implementation. [Repository](https://github.com/logi-cmd/agent-guardrails) |
| Hunkproof | Matches diff hunks to editing sessions and reports whether a test, lint or build ran after the last edit. | Documentation review. It supplies evidence about verification timing. [Repository](https://github.com/JulienAu/hunkproof) |
| Git AI and Prov | Git AI associates lines with an agent, model and prompt across commits. Prov uses Git notes for prompt provenance. | Documentation review. Both overlap with Hunkledger’s origin tracking. [Git AI](https://github.com/git-ai-project/git-ai) · [Prov](https://github.com/mattfogel/prov) |
| Entire | Commit-linked session checkpoints preserve agent history. The hosted Trails workflow can run configurable evaluations on pushes. | Documentation review. Relevant to teams seeking organization-wide session history and evaluation workflows. [Repository](https://github.com/entireio/cli) |

Hunkledger combines a session-start Git baseline, prompt evidence per hunk, optional semantic review, root rule checks and a local branch for preserving judged unrequested work. The measured comparison covers change inventory and capture visibility. Cross-product scope precision, recall and end-to-end latency remain open. [Benchmark results](../ledger-market-bench.json)

## 3. The mechanism

Two ledgers that must balance:

```
REQUEST LEDGER (what you said)             DIFF LEDGER (what changed)
R1 "fix timezone bug in date parsing"  ←→  H1 src/dates.ts:88-96      TRACED → R1
R2 "don't touch the public API"        ←→  H2 src/dates.test.ts:+12    TRACED → R1 (test for fix)
                                           H3 package-lock.json        MECHANICAL
                                           H4 api/index.ts:42 rename   UNTRACED
CONSTRAINTS
C1 (R2) no public API change   → VIOLATED  (evidence: H4 renames exported formatDate)
C2 (CLAUDE.md) "never add deps" → KEPT     (evidence: package.json unchanged)

Books: 4 hunks · 2 traced · 1 mechanical · 1 UNTRACED · 2 constraints · 1 VIOLATED   ✗ unbalanced
```

### Pipeline: deterministic first, LLM last and narrow

1. **Base.** On `SessionStart`, record `git rev-parse HEAD` and a `git stash create` snapshot (captures a dirty tree) under `.ledger/<session>/base`.
2. **Request ledger.** On `UserPromptSubmit`, append the prompt verbatim with its `promptId`. Split it into sentences with stable IDs (R1, R2, …).
3. **Diff ledger.** Run `git diff -U0 <base>` and add untracked files (`git ls-files --others --exclude-standard`). Each hunk becomes a row.
4. **Provenance, deterministic, no LLM.** Map each hunk to the prompt that caused it:
   - Parse the session transcript JSONL, path given by the hook input's `transcript_path`.
   - Edit and Write tool results carry `toolUseResult.structuredPatch` (`oldStart`, `oldLines`, `newStart`, `newLines`, `lines`) and the tool-result entry has a `promptId`. Join on `promptId` to the user prompt.
   - Verified on local Claude Code v2.1.x transcripts on 2026-12-06. The format is **undocumented**, so isolate it in one parser module with fixture tests.
   - Hunks whose file changed but have **no Edit/Write record** are **OFF-BOOK**: changed via Bash (`sed`, codegen, formatters) or by the human. Bash commands from the log are attached as candidate causes. Existing tools admit this blind spot; ledger surfaces it instead of hiding it.
   - Optional: if git-ai notes exist, read them as a second provenance source.
5. **Mechanical classifier, deterministic.** Lockfiles, JSON hunks with identical tokens after whitespace removal, simple TypeScript type-only imports, generated files (`linguist-generated`, `*.gen.*`, `dist/`) become MECHANICAL. They never reach the LLM.
6. **Constraint extraction.**
   - From the request ledger: negations and limits ("don't", "only", "no new", "keep", "must not").
   - From standing rules: `MUST`/`NEVER`/`don't` lines and explicit `Only edit` file boundaries in CLAUDE.md and AGENTS.md (rule-file sources marked).
   - Compare an unconditional single-file prohibition or an exclusive instruction such as “Only edit src/parser.js” against both paths in each Git change. Prompt-local exclusivity in multi-prompt sessions, wildcards and conditional rules need review. Each verified result cites Git evidence.
7. **Judgement, the only LLM step.**
   - A fresh-context reconciler receives **only** the request sentences, the constraints, and the non-mechanical hunks with their provenance prompt. It gets no session reasoning, so the agent doesn't grade its own excuses.
   - It returns strict JSON:
     - per hunk: `TRACED{req_id, why}` or `UNTRACED{why}`
     - per constraint: `KEPT|VIOLATED|UNVERIFIABLE{evidence_ref}`
   - Evidence refs must point at hunk IDs or tool-log entries. Refs that don't resolve are rejected. JSON is schema-validated; if invalid, retry once, then drop to deterministic-only output.
8. **Render.** One balance line, a terminal table, `.ledger/<session>/ledger.md`, and an optional single static HTML file.

### Actions (the part that makes it a tool, not a report)

- `ledger revert H4` builds the reverse patch for that one hunk and runs `git apply -R`. It refuses if the hunk no longer applies cleanly.
- `ledger split` moves **all UNTRACED hunks onto a side branch** `ledger/untraced-<timestamp>` (a commit on top of base holding only those hunks) and removes them from the working tree. The branch preserves the selected edits for independent review. A split requires a current audit and a clean index.
- `ledger accept H4 "reason"` records an override, shown as TRACED-BY-HUMAN.
- `ledger note` writes the ledger to `refs/notes/ledger` on HEAD and prints a collapsible Markdown block for the PR description.

### Retroactive stats (the shareable number, works on install day)

`npx <pkg> stats` scans existing `~/.claude/projects/*/*.jsonl` for the current repo:
- **Deterministic tier, free:** % of agent-edited lines in files the request never mentioned and that were never Read before editing, plus the OFF-BOOK share.
- **`--judge` tier:** samples N sessions through the reconciler and prints an estimate with the sample size.

Output example: `Across 47 sessions: 18% of agent-changed lines traced to nothing you asked. 6% changed off-book.`

This mirrors hunkproof's `stats`. Viral research found a number at the top of the README is the strongest launch pattern (caveman's "63 vs 20 tokens"). Never claim more precision than the tier supports.

## 4. Product scope and tradeoffs

1. **Origin and scope.** Attribution matches a surviving Git hunk to recorded edit evidence. A separate judgment links each reviewed hunk to a request sentence or marks it UNTRACED. A requested sentence without a judged link remains visible.
2. **Review evidence.** The model receives requests, non-mechanical hunks, constraints and supporting evidence. Ledger validates returned IDs and preserves verified Git findings. Without a verdict, semantic scope can remain UNJUDGED.
3. **OFF-BOOK changes.** A baseline-to-current diff can surface shell edits, human edits and unsupported tool results. OFF-BOOK means the tool evidence could not explain the entire hunk. Shell commands in the report are possible causes.
4. **Recoverable edits.** A confirmed split preserves all judged UNTRACED hunks on a local branch. Revert operates on one selected hunk. Integration tests check the bytes on both sides of a split.
5. **Standing rules.** Candidate instructions come from requests and the root CLAUDE.md and AGENTS.md. Unconditional literal path rules can cite Git evidence. Other constraints can remain UNVERIFIABLE.
6. **Historical reports.** Stats can use existing Claude Code logs to count changed lines and prior file reads. OFF-BOOK share requires a saved Git comparison.
7. **Accuracy evidence.** The README reports precision and recall on 30 authored synthetic sessions. It identifies the evaluation method and the missing production and cross-product measurements.
8. **Agent and CI support.** Claude Code hooks capture the session baseline. A CLI adapter reads supported Codex rollout records. The GitHub Action compares a PR’s committed changes with the PR body and root rules.

## 5. Architecture

Node ≥ 20, **zero runtime dependencies**. This gives the `npx` install path; Claude Code and Codex users already have Node.

Sources under `bin/`, `hooks/` and `src/` are TypeScript (`*.mts`, strict). `npm run compile` emits the `*.mjs` shown below next to them; those are committed so the plugin and the Action run without a build step.

```
ledger/
  .claude-plugin/plugin.json        # Claude Code plugin manifest
  hooks/hooks.json                  # SessionStart, UserPromptSubmit, Stop
  skills/ledger/SKILL.md            # when to run, reading the table, actions, strict mode
  agents/reconciler.md              # fresh-context judge prompt + JSON schema
  bin/ledger.mjs                    # CLI entry: run | revert | split | accept | note | stats
  src/
    transcript/claude.mjs           # ONLY place that knows the Claude JSONL format
    transcript/codex.mjs            # v1.1: ~/.codex/sessions rollout files
    git.mjs                         # base, diff -U0 parse, reverse patch, split branch, notes
    hunks.mjs                       # hunk model + mechanical classifier
    provenance.mjs                  # hunk ↔ structuredPatch ↔ promptId join, OFF-BOOK
    constraints.mjs                 # regex pre-pass over prompts + CLAUDE.md/AGENTS.md
    judge.mjs                       # builds the reconciler packet, validates JSON, falls back
    render.mjs                      # terminal table, md, html
  test/                             # node:test; fixtures/ = recorded transcripts + tiny git repos
  eval/                             # labelled sessions + scorer → precision/recall in README
```

**Where the LLM judgement runs:**
- **Inside Claude Code:** the Stop hook (command type) computes the deterministic ledger. If non-mechanical, unjudged hunks exist, it prints a one-line summary. In **strict mode** it instead returns `{"decision":"block","reason":"Run /ledger …"}` so Claude spawns the reconciler subagent. The hook must check `stop_hook_active` and block **at most once** per stop.
- **Standalone CLI (CI, Codex, humans):** shell out to `claude -p` or `codex exec` if present. Otherwise run deterministic-only and say so.

**State:** `.ledger/` in the repo, added to `.git/info/exclude` automatically, never to `.gitignore` (no tracked file is modified).

**Safety:**
- `revert` and `split` refuse on a dirty index, show the patch, and need `--yes` outside an interactive prompt.
- Never force-push, never rewrite history.
- Prompts may contain secrets, so `note` and `--post` redact anything matching common token patterns and ask before writing.

**Verify before coding:**
- Current hook input fields and plugin manifest schema against https://code.claude.com/docs (hooks, plugins).
- Codex's hook support and session file location for v1.1.

### M0 implementation notes (verified 2026-12-06)

- The [hook reference](https://code.claude.com/docs/en/hooks) names the hook fields `prompt_id` and `transcript_path`. Local transcript records use `promptId`. A successful Write/create can contain an empty `structuredPatch` and the complete new `content`. Use the latter to recover the created lines.
- A recorded side agent can have its own prompt IDs. Use the parent result's `agentId` to link its tool calls back to the human prompt. Keep unresolved prompt IDs visible.
- A plain stash snapshot omits pre-existing untracked files. M0 captures the starting tree through a temporary Git index, including non-ignored untracked files, and saves its tree ID and HEAD. This preserves the real index and lets the comparison exclude pre-session dirt.
- Before automatic hooks arrive in M1, `ledger start --transcript PATH` captures that baseline and `ledger run --no-judge --transcript PATH` audits it. An explicit `--base REV` supports retrospective runs.

### Local build and verification

The local package, usage instructions, measured results and replay commands are in README.md. The Claude Code plugin manifest registers the skill under `/ledger:ledger`. With the plugin loaded, its hooks capture the baseline and prompts automatically. Codex rollout audits accept `--transcript`; the direct-patch adapter and the pull-request Action are covered by local entry-point tests.

`run --fail-on` and the Action input `fail-on` share an opt-in CI policy. The default `none` reports only. `findings` returns exit code 2 for an UNTRACED hunk or VIOLATED constraint. `incomplete` also returns 2 for an UNJUDGED hunk, an UNVERIFIABLE constraint, an empty request ledger or a malformed transcript row skipped during the audit. OFF-BOOK alone never trips the gate. A completed audit emits its report before the gate sets the exit code. Input and execution errors use code 1.

The historical line metric counts recorded additions and removals in files absent from the causing prompt and unread before editing. OFF-BOOK share requires a saved Git comparison. Standalone retrospective transcripts cannot measure changes made entirely outside the tool log. For split, the branch parent is the starting commit. If a selected path contained pre-session changes, the operation refuses before altering the worktree.

## 6. Milestones

| M | Scope | Done when | Estimate |
|---|---|---|---|
| **M0** | Transcript parser + git diff parser + provenance join, with fixtures | `ledger run --no-judge` prints hunks with their causing prompt and OFF-BOOK rows on 3 recorded sessions | 1 day |
| **M1 (MVP)** | Mechanical classifier, judge (hunk → request only), terminal + md render, Stop hook summary, SKILL.md | The demo in §8 works end to end in Claude Code | +1 day (48 h total) |
| **M2** | Constraints (prompt + CLAUDE.md), `revert`, `split`, `accept`, strict mode | Every action has a test on a temp git repo | +2–3 days |
| **M3** | `stats` (deterministic + `--judge`), `note`, HTML, 30-session labelled eval with numbers in README | README opens with a measured number | +2 days |
| **M4** | Codex adapter, GitHub Action (PR description = request ledger) | Same fixtures pass through the Codex parser | v1.1 |

## 7. Tests the build must include

- Parser fixtures: Edit, Write, MultiEdit/replace_all, a user-modified edit (`userModified: true`), compaction mid-session, subagent (sidechain) edits, two prompts editing the same hunk (attribute to the last).
- Git: rename, binary file, new untracked file, file deleted, dirty tree at session start, CRLF.
- `revert` and `split` round-trip: after `split`, working tree ∪ side branch == original diff (assert byte-equal).
- Judge: malformed JSON → one retry → deterministic fallback; unresolvable evidence ref → rejected.
- Hook: `stop_hook_active=true` never blocks again (no loop).

## 8. Launch

**15-second demo (record with VHS so it can be regenerated):**
1. Prompt: *"fix the timezone bug in date parsing, don't touch the public API"*. Claude: "Done ✓".
2. Stop hook prints `ledger: 4 hunks · 1 UNTRACED · 1 constraint VIOLATED  → /ledger`.
3. `/ledger` shows the table with a red row: `api/index.ts:42 renamed formatDate→fmtDate  UNTRACED` / `"don't touch the public API" → VIOLATED`.
4. `ledger split`: the rename moves to `ledger/untraced-…`. The balance line turns green.

**One-liner:** "Double-entry bookkeeping for your agent: every line it changed traces to something you said, and everything you said traces to a line."

**README order:**
1. The stats number from your own sessions.
2. The GIF.
3. Two install lines: `claude plugin install …` and `npx skills add …`.
4. The table.
5. Precision/recall.
6. The honest "what it can't see" section.

**Channels, in order:** r/ClaudeAI and r/ClaudeCode, then X with the GIF, then Show HN titled with the number, then a comment on #97117 (short, only if it genuinely helps the thread).

**Naming:**
- `ledger` on npm is taken, and the name collides with Ledger (the hardware-wallet company), which hurts search.
- Keep `/ledger` as the command and use a free package name. `hunkledger` and `tally-diff` were free on npm on 2026-12-06; recheck before publishing.

## 9. Why it might fail

- **Noisy judgement.** Borderline hunks (a helper extracted to support the fix) get flagged UNTRACED, and users learn to ignore red rows. Mitigations: treat supporting code as TRACED with `why`; publish precision; make `accept` one keystroke.
- **The pain shrinks.** If scope creep is mainly a single-model regression, the next model may reduce it. `stats` measures this honestly either way.
- **Absorption.** Anthropic adds a scope pass to `/code-review`, which already checks CLAUDE.md rules, or Entire Trails ships a scope eval. The moat is `split` + OFF-BOOK + published accuracy + speed.
- **Format drift.** The transcript format is undocumented and can change in any release. It is isolated in one module and covered by fixtures; pin tested versions in the README.
- **Long sessions.** Fifty prompts make sentence mapping noisy. v1 scopes the ledger to "since last commit" by default.
