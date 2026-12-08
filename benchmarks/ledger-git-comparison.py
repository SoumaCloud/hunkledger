"""Compare Hunkledger with stock Git given the same session-start state and hunk selection.

Run: python3 ledger-git-comparison.py --archive hunkledger-0.2.0-rust.0.tgz --output results.json
Requires Git, Node 20+, and a host supported by the selected package. No credentials or network.
"""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import platform
import re
import statistics
import subprocess
import tempfile
import time

RULE = "export const retries = 9;"
FIRST = "export const prefix = 'v1';"
LAST = "export const retries = 2;"
OLD = [FIRST, *[f"// parser case {n}" for n in range(2, 12)], LAST]
NEW = ["export const prefix = 'v2';", *OLD[1:-1], RULE]
STAGED_OLD = "export const short = false;"
STAGED_NEW = "export const short = true;"
SESSION_PATHS = ["build.txt", "notes/shell.txt", "src/options.js", "src/parser.js", "test/parser.test.js"]
HEADER = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
GOLD = sorted([
    ("src/parser.js", 1, 1, 1, 1), ("src/parser.js", 12, 1, 12, 1),
    ("src/options.js", 1, 1, 1, 1), ("test/parser.test.js", 0, 0, 1, 1),
    ("build.txt", 1, 1, 0, 0), ("notes/shell.txt", 0, 0, 1, 1),
])


def invoke(args, cwd, env, data=None, check=True):
    result = subprocess.run(args, cwd=cwd, env=env, input=data, capture_output=True, text=True)
    if check and result.returncode:
        raise RuntimeError(f"{args!r} exited {result.returncode}: {result.stderr}")
    return result


def write(root, name, text):
    dest = root / name
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(text)


def hunk_key(line, name):
    match = HEADER.match(line)
    return (name, *[int(n or 1) for n in match.groups()])


def split_git_hunks(patch):
    """Return exact patch blocks and unified ranges. Fixture paths are plain ASCII."""
    pieces = {}
    header, lines, key = [], [], None
    for line in patch.splitlines(keepends=True):
        if line.startswith("diff --git ") or line.startswith("@@ "):
            if key is not None:
                pieces[key] = "".join(header + lines)
            lines, key = [], None
        if line.startswith("diff --git "):
            header = [line]
            name = line.split(" b/", 1)[1].strip()
        elif line.startswith("@@ "):
            key = hunk_key(line, name)
            lines = [line]
        elif key is not None:
            lines.append(line)
        else:
            header.append(line)
    if key is not None:
        pieces[key] = "".join(header + lines)
    return pieces


class Repository:
    def __init__(self, root, env, cli):
        self.root, self.env, self.cli = root, env, cli
        root.mkdir()
        self.git("init", "-q")
        self.git("config", "user.name", "Fixture Reviewer")
        self.git("config", "user.email", "reviewer@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "core.autocrlf", "false")
        write(root, "src/parser.js", "\n".join(OLD) + "\n")
        write(root, "src/options.js", STAGED_OLD + "\n")
        write(root, "build.txt", "old build\n")
        write(root, "notes/existing.txt", "committed note\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "Initial revision")
        write(root, "notes/existing.txt", "local edit before session\n")
        write(root, "notes/personal.txt", "untracked before session\n")
        self.transcript = root / ".git/trace.jsonl"
        self.transcript.write_text("")
        self.events = []
        self.pid = None

    def git(self, *args, data=None, index=None):
        env = self.env if index is None else {**self.env, "GIT_INDEX_FILE": str(self.root / ".git" / index)}
        return invoke(["git", *args], self.root, env, data=data).stdout

    def ledger(self, *args):
        return invoke([self.cli, *args, "--transcript", str(self.transcript)], self.root, self.env).stdout

    def snapshot(self, name):
        self.git("read-tree", "HEAD", index=name)
        self.git("add", "-A", "--", ".", index=name)
        return self.git("write-tree", index=name).strip()

    def event(self, **message):
        self.events.append({
            "cwd": str(self.root), "promptId": self.pid,
            "timestamp": f"2026-01-01T00:00:{len(self.events):02d}.000Z", **message,
        })

    def prompt(self, pid, text):
        self.pid = pid
        self.event(type="user", message={"role": "user", "content": text})

    def tool(self, name, inputs, result):
        ident = "t" + str(len(self.events))
        self.event(type="assistant", message={"role": "assistant", "content": [
            {"type": "tool_use", "id": ident, "name": name, "input": inputs}]})
        self.event(type="user", message={"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": ident, "content": "done"}]}, toolUseResult=result)

    def edit(self, file, old, new):
        write(self.root, file, "\n".join(new) + "\n")
        patches = [{"oldStart": i, "newStart": i, "oldLines": 1, "newLines": 1,
                    "lines": ["-" + a, "+" + b]} for i, (a, b) in enumerate(zip(old, new), 1) if a != b]
        absolute = str(self.root / file)
        self.tool("Edit", {"file_path": absolute, "old_string": "\n".join(old), "new_string": "\n".join(new)},
                  {"filePath": absolute, "structuredPatch": patches})

    def replay(self):
        self.prompt("p1", "Update the parser prefix to v2.")
        self.edit("src/parser.js", OLD, NEW)
        self.prompt("p2", "Expose the short-prefix option, add a regression test, clear the old build marker and save a build note.")
        self.edit("src/options.js", [STAGED_OLD], [STAGED_NEW])
        self.git("add", "--", "src/options.js")
        self.tool("Bash", {"command": "git add -- src/options.js"}, {})
        test = "expect(prefix).toBe('v2');\n"
        absolute = str(self.root / "test/parser.test.js")
        write(self.root, "test/parser.test.js", test)
        self.tool("Write", {"file_path": absolute, "content": test},
                  {"filePath": absolute, "content": test, "type": "create", "structuredPatch": []})
        command = "rm build.txt && printf 'shell note\\n' > notes/shell.txt"
        invoke(["/bin/sh", "-c", command], self.root, self.env)
        self.tool("Bash", {"command": command}, {})
        self.transcript.write_text("".join(json.dumps(e) + "\n" for e in self.events))


def measure(root, env, cli, mode):
    repo = Repository(root, env, cli)
    git, ledger = repo.git, repo.ledger
    times = {}

    def timed(label, action):
        start = time.perf_counter_ns()
        result = action()
        times[label] = (time.perf_counter_ns() - start) / 1e6
        return result

    # Ledger stores its metadata under .ledger and excludes it in .git/info/exclude.
    # Both methods snapshot exactly the pre-existing working directory, including untracked files.
    timed("ledgerStartMs", lambda: ledger("start"))
    base = timed("gitStartSnapshotMs", lambda: repo.snapshot("before.index"))
    repo.replay()
    head = git("rev-parse", "HEAD").strip()
    staged_index = git("write-tree").strip()

    def scan_git():
        end = repo.snapshot("after.index")
        args = ("--no-ext-diff", "--no-renames", "--no-color")
        patch = git("diff", *args, "-U0", base, end, "--")
        names = git("diff", *args, "--name-only", "-z", base, end, "--").split("\0")[:-1]
        return end, sorted(names), split_git_hunks(patch)
    end, files, pieces = timed("gitSnapshotAndDiffMs", scan_git)
    data = timed("ledgerAuditMs", lambda: json.loads(ledger("run", "--no-judge", "--json")))
    ledger_hunks = sorted([(r["file"], r["oldStart"], r["oldCount"], r["newStart"], r["newCount"])
                           for r in data["rows"]])
    assert sorted(pieces) == ledger_hunks == GOLD
    assert files == SESSION_PATHS == sorted({h[0] for h in ledger_hunks})
    assert git("write-tree").strip() == staged_index
    links = sorted((r["file"], r["newStart"], r.get("pid"), r["provenance"]) for r in data["rows"])
    assert [(n, p) for (n, _, p, s) in links if s == "ATTRIBUTED"] == [
        ("src/options.js", "p2"), ("src/parser.js", "p1"),
        ("src/parser.js", "p1"), ("test/parser.test.js", "p2")]
    assert [n for (n, _, _, s) in links if s == "OFF-BOOK"] == ["build.txt", "notes/shell.txt"]
    inventory = sorted(set(git("diff", "--name-only", "-z", "HEAD", "--").split("\0")[:-1]) |
                       set(git("ls-files", "--others", "--exclude-standard", "-z").split("\0")[:-1]))
    assert inventory == sorted(SESSION_PATHS + ["notes/existing.txt", "notes/personal.txt"])
    blame = git("blame", "--line-porcelain", "--", "src/parser.js")
    zero_lines = [int(line.split()[2]) for line in blame.splitlines() if re.match(r"^0{40} ", line)]
    assert zero_lines == [1, 12]
    assert git("log", "--format=%H", "-S", RULE, "HEAD", "--", "src/parser.js") == ""

    # Both receive one preselected unrelated hunk. This tests recovery, not whether a classifier finds it.
    selection = ("src/parser.js", 12, 1, 12, 1)
    selected = pieces[selection]
    if mode == "ledger":
        packet = json.loads(ledger("packet"))
        verdict = {"packetId": packet["packetId"], "constraints": [],
                   "hunks": [{"id": h["id"], "status": "UNTRACED" if RULE in h["added"] else "TRACED",
                              "req_id": None if RULE in h["added"] else ("R1" if h["file"] == "src/parser.js" else "R2"),
                              "why": "Preset recovery selection"}
                             for h in packet["hunks"]]}
        verdict_file = root / ".git/verdict.json"
        verdict_file.write_text(json.dumps(verdict))
        ledger("run", "--verdict", str(verdict_file))
        refusal = invoke([cli, "split", "--yes", "--transcript", str(repo.transcript)], root, env, check=False)
        assert refusal.returncode != 0 and "index" in (refusal.stdout + refusal.stderr).lower()
    # Compare recovery on a clean index. Unstage without changing working files.
    git("restore", "--staged", "--", "src/options.js")
    assert git("diff", "--cached", "--name-only") == ""
    clean_index = git("write-tree").strip()

    def recover_git():
        index = "recover.index"
        git("read-tree", "HEAD", index=index)
        git("apply", "--cached", "--unidiff-zero", "-", data=selected, index=index)
        tree = git("write-tree", index=index).strip()
        commit = git("commit-tree", tree, "-p", head, "-m", "Preserve selected unrelated hunk").strip()
        branch = "codex/fixture-selected"
        git("update-ref", "refs/heads/" + branch, commit)
        git("apply", "--reverse", "--unidiff-zero", "-", data=selected)
        return branch

    if mode == "git":
        branch = timed("gitSaveBranchAndReverseMs", recover_git)
    else:
        text = timed("ledgerSplitMs", lambda: ledger("split", "--yes"))
        branch = re.search(r"to (ledger/untraced-\S+)", text).group(1)
    assert git("rev-parse", "HEAD").strip() == head
    assert git("diff", "--name-only", f"{branch}^", branch).splitlines() == ["src/parser.js"]
    assert git("show", f"{branch}:src/parser.js").splitlines() == OLD[:-1] + [RULE]
    assert git("show", f"{branch}:notes/existing.txt") == "committed note\n"
    assert "notes/personal.txt" not in git("ls-tree", "-r", "--name-only", branch).splitlines()
    assert (root / "src/parser.js").read_text().splitlines() == NEW[:-1] + [LAST]
    assert git("write-tree").strip() == clean_index
    branch_commit = git("rev-parse", branch).strip()
    assert git("log", "--format=%H", "-S", RULE, branch, "--", "src/parser.js").splitlines() == [branch_commit]
    header = git("blame", "--line-porcelain", "-L12,12", branch, "--", "src/parser.js").splitlines()[0]
    assert header.split()[0] == branch_commit
    restored_patch = git("diff", "-U0", f"{branch}^", branch, "--")
    git("apply", "--unidiff-zero", "-", data=restored_patch)
    assert repo.snapshot("restored.index") == end
    return {
        "headInventory": inventory, "sessionFiles": files, "zeroContextHunks": sorted(pieces),
        "ledgerLinks": links, "blameUncommittedChangedLines": zero_lines,
        "pickaxeMatchesBeforeCommit": 0, "pickaxeMatchesOnRecoveryBranch": 1,
        "branchBlameAttributedSelectedLineToRecoveryCommit": True,
        "savedOnlySelectedChange": True, "preservedHeadAndRealIndex": True, "exactFullTreeRoundTrip": True
    }, times


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--archive", type=Path, required=True)
    ap.add_argument("--output", type=Path)
    ap.add_argument("--repeats", type=int, default=3)
    args = ap.parse_args()
    if args.repeats < 1:
        ap.error("--repeats must be positive")
    archive = args.archive.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="ledger-git-bench-") as temp:
        scratch = Path(temp).resolve()
        home = scratch / "home"
        home.mkdir()
        env = {"PATH": os.environ["PATH"], "HOME": str(home), "GIT_CONFIG_GLOBAL": os.devnull,
               "GIT_CONFIG_NOSYSTEM": "1", "GIT_NO_REPLACE_OBJECTS": "1", "LC_ALL": "C"}
        invoke(["tar", "-xzf", str(archive)], scratch, env)
        package = scratch / "package"
        manifest = json.loads((package / "package.json").read_text())
        cli = str((package / manifest["bin"]["hunkledger"]).resolve())
        raw, times = {}, defaultdict(list)
        for i in range(args.repeats):
            for mode in (["git", "ledger"] if i % 2 == 0 else ["ledger", "git"]):
                result, measured = measure(scratch / f"{mode}-{i}", env, cli, mode)
                if mode in raw:
                    assert raw[mode] == result
                raw[mode] = result
                for key, duration in measured.items():
                    times[key].append(duration)
        assert raw["git"] == raw["ledger"]
        report = {
            "measuredAtUtc": datetime.now(timezone.utc).isoformat(), "repeatsPerRecoveryMethod": args.repeats,
            "ledgerVersion": invoke([cli, "--version"], scratch, env).stdout.strip(),
            "archive": archive.name, "archiveSHA256": sha256(archive.read_bytes()).hexdigest(),
            "gitVersion": invoke(["git", "--version"], scratch, env).stdout.strip(),
            "host": platform.platform(), "method": "Fresh repositories, identical session-start dirty tracked and untracked files, alternate Git index snapshots, actual staged edit, deletion and untracked file. Gold is six (path, old start/count, new start/count) tuples. Both methods receive the same preselected hunk. Recovery timings exclude selection, preparation and verification. No model executed. Shell commands and API events are synthetic. Median elapsed wall clock; same host, warm filesystem cache.",
            "scope": "Pickaxe searches committed history for changes in the count of the given exact text. Blame reports uncommitted lines and later the recovery commit. No prompt IDs are stored in this Git baseline.",
            "recovery": "Hunkledger refuses the staged index. Both recovery measurements then start after unstaging the single file; the worktree bytes remain the same. The Git baseline uses a private index, git apply --cached, commit-tree, update-ref and reverse apply. This exercises successful recovery in disposable fixtures; the manual Git sequence has no transaction spanning the branch update and worktree change.",
            "sourceDocs": ["https://git-scm.com/docs/git-read-tree", "https://git-scm.com/docs/git-write-tree", "https://git-scm.com/docs/git-diff", "https://git-scm.com/docs/git-blame", "https://git-scm.com/docs/git-log", "https://git-scm.com/docs/git-apply"],
            "outcomeForBothRecoveryMethods": raw["git"],
            "timingMs": {k: {"median": round(statistics.median(v), 2), "samples": [round(ms, 2) for ms in v]}
                         for k, v in times.items()},
        }
        result = json.dumps(report, indent=2) + "\n"
        if args.output:
            args.output.write_text(result)
        else:
            print(result, end="")


if __name__ == "__main__":
    main()
