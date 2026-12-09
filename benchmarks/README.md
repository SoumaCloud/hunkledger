# Hunkledger feature review

Hunkledger helps decide which edits belong in a coding-agent change. Start a session baseline, audit the diff, inspect a hunk and its originating request, then use `split` to preserve unrequested work on a separate local branch. A change can have a known authoring prompt and still be outside the request.

## What we verified

| Capability | Evidence and limits |
|---|---|
| Origin and scope | Claude Code Edit/Write fixtures mapped surviving patches to prompt IDs. An unmatched shell change beside an attributed edit remained OFF-BOOK. A separate judge can mark a known-origin change UNTRACED. With `--no-judge`, an ordinary hunk can stay UNJUDGED. [Attribution tests](../test/m0.test.mjs) · [Verdict validation](../test/m1.test.mjs) |
| Recovery | An offline installation of the Rust preview ran the packaged demo in a disposable Git repo. With a fixed verdict, split moved the export rename to a local branch and left the requested parser and test edits in the worktree. Source tests also checked both sides byte-for-byte, refused a stale report or dirty index, and exercised human acceptance and single-hunk revert. [Demo](../demo/run.mjs) · [Recovery tests](../test/m2.test.mjs) |
| Agents and CI | Claude hooks capture the base and prompts. Codex fixtures covered direct patch calls through the CLI. The PR Action reads the body as the request and compares committed trees. Locally replayed Action and CLI tests verified reporting and opt-in exit policies. A PR without a session transcript lacks edit-origin evidence. [Codex and PR tests](../test/m4.test.mjs) · [Gate tests](../test/gate.test.mjs) |
| Evidence and privacy | Request sentences, hunk IDs and evidence IDs connect a verdict to its inputs. Root CLAUDE.md and AGENTS.md rules are read at baseline and audit time. Deterministic audits stay local. Saved reports and Git objects can contain source or prompts. Enabling the model judge passes a packet containing code, requests and evidence to the configured model CLI. Git note previews and Action summaries redact recognized credential patterns. [Evidence packet](../src/judge.mjs) · [Report tests](../test/m3.test.mjs) |

## Comparison on the same Git changes

Two controlled scenarios used the same five session-changed paths and one pre-session file. Each scenario was replayed five times with fresh repositories and synthetic transcripts. The results file identifies the exact Hunkledger archive and the executed Scope Guard hook checksums. [Benchmark results](ledger-market-bench.json) · [Replay harness](ledger-market-bench.mjs)

| Observed behavior | One prompt | Two prompts |
|---|---:|---:|
| Hunkledger paths in baseline-to-current diff | 5 of 5 | 5 of 5 |
| Hunkledger tool-attributed / OFF-BOOK hunks | 4 / 2 | 4 / 2 |
| Scope Guard paths retained by its edit hooks at Stop | 3 of 5 | 2 of 5 |
| Paths emitted by Scope Guard’s documented Git diff command | 1 of 5 | 0 of 5 |
| Git changed-path inventory from HEAD, including untracked files | 6 | 6 |

Here Hunkledger’s session-start snapshot excluded the pre-existing edit. Scope Guard’s prompt hook reset its tracked path list on the second prompt. One remaining edit was staged and the other file was untracked. Neither appeared in the default unstaged Git diff. The benchmark measured capture visibility. A Haiku Stop verdict, cross-product judgment accuracy and end-to-end model latency remain unmeasured. [Scope Guard](https://github.com/atoolz/scope-guard) · [Results](ledger-market-bench.json)

## Direct comparison with Scope Creep Detector 1.0.0

On eight single-file tasks, Hunkledger caught all four violations and cleared the four compliant changes. Scope Creep Detector caught two violations and cleared the four compliant changes. On two open-ended tasks, Scope Creep Detector correctly flagged the unrelated edit and cleared the requested one. Hunkledger's model-free review left both unresolved. Median runtime on the single-file tasks was 106 ms for Hunkledger and 34 ms for Scope Creep Detector (rerun 2026-12-10; accuracy unchanged). The benchmark used fresh processes and identical edits. Hunkledger also saved an audit report. [Raw results](ledger-third-product-bench.json) · [Reproduction script](ledger-third-product-bench.py)

With matching session-start snapshots, stock Git and Ledger found all five changed files and all six hunks. Both preserved the selected change on a branch in all three recovery trials per tool. Git's scripted recovery took a median of 49 ms and Ledger's split took 212 ms. The selection was supplied in advance. [Git comparison](ledger-git-comparison.json)

## Where other products fit

| Product | Documented advantage or tradeoff |
|---|---|
| Overscope | Its local heuristics classify files and check the assistant’s closing claims, including unsupported test claims. It also offers severity-based CI gating and a desktop diff viewer. Hunkledger offers model-assisted scope review per hunk and a confirmed branch split. The release page was reachable, but executable source or a wheel could not be retrieved in this environment. [Overscope](https://github.com/sandeepwastaken/overscope) · [v0.1.1 release](https://github.com/sandeepwastaken/overscope/releases/tag/v0.1.1) |
| Agent Guardrails | Teams can declare allowed paths, required validation and evidence before work begins, then check the diff against that contract. Hunkledger can begin with the conversation and root rules. [Agent Guardrails](https://github.com/logi-cmd/agent-guardrails) |
| Hunkproof | Associates diff hunks with tests, lint and builds run after the last edit. This answers a separate question a reviewer may care about even when a hunk is in scope. [Hunkproof](https://github.com/JulienAu/hunkproof) |
| Git AI and Entire | Git AI preserves line-level prompt attribution across commits. Entire links sessions to commits and offers configurable evaluation workflows. These are relevant when history must span agents and repositories. [Git AI](https://github.com/git-ai-project/git-ai) · [Entire](https://github.com/entireio/cli) |

## Open evidence gaps

- On 30 authored synthetic sessions, the stored model verdicts classified 24 unrequested and 40 requested hunks correctly. Rescoring reproduced 100% precision and recall. Production accuracy, constraint accuracy and a blind head-to-head judgment benchmark remain unmeasured. [Labels](../eval/cases.json) · [Recorded verdicts](../eval/verdicts.json)
- An OFF-BOOK hunk can come from a shell command, a human edit, an opaque tool wrapper or incomplete records. A shell invocation alone cannot establish authorship. Historical Claude stats need a saved Git comparison to report the OFF-BOOK share. [Usage and evidence limits](../README.md)
- The PR Action was exercised locally with synthetic events. Behavior on a hosted runner and portability of the native path to other CPU/OS combinations require separate measurements. [Action tests](../test/m4.test.mjs) · [Rust measurements](ledger-rust-benchmark.json)
