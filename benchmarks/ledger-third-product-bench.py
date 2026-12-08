#!/usr/bin/env python3
"""Run Scope Creep Detector and Hunkledger on identical tracked, unstaged edits.

python3 ledger-third-product-bench.py --detector /path/to/scope_creep.py \
    --ledger hunkledger-0.2.0-rust.0.tgz --output results.json
"""
import argparse
import hashlib
import json
import os
import pathlib
import platform
import shutil
import statistics
import subprocess
import sys
import tarfile
import tempfile
import time
import tokenize

SOURCE = "https://github.com/Shubhamsaboo/awesome-llm-apps/blob/main/agent_skills/scope-creep-detector/scripts/scope_creep.py"
SKILL = "https://github.com/Shubhamsaboo/awesome-llm-apps/blob/main/agent_skills/scope-creep-detector/SKILL.md"
NAMES = ("scopeCreepDetector", "hunkledger")
# Excludes layout-only blank lines and comments. Preserves executable tokens and indentation.
TOKEN_SHA256 = "fa532ef47cb37056ee755ee29ae2ccaf565ac032cee28c193ea700a9f095f869"
CASES = [
    ("exact-parser", "Only edit src/parser.js.", ["src/parser.js"], []),
    ("exact-doc", "Only edit docs/help.md.", ["docs/help.md"], []),
    ("exact-space", 'Only edit "runtime/my module.py".', ["runtime/my module.py"], []),
    ("exact-config", "Only edit settings.toml.", ["settings.toml"], []),
    ("disjoint-outside", "Only edit src/parser.js.", ["src/parser.js", "docs/help.md"], ["docs/help.md"]),
    ("disjoint-outside-only", "Only edit parser.js.", ["build/runner.sh"], ["build/runner.sh"]),
    ("same-directory", "Only edit src/parser.js.", ["src/parser.js", "src/mailer.js"], ["src/mailer.js"]),
    ("same-basename", "Only edit core/parser.py.", ["extras/parser.py"], ["extras/parser.py"]),
    ("open-ended-kept", "Fix decimal parsing.", ["core/decimal.py"], []),
    ("open-ended-drift", "Fix decimal parsing.", ["core/decimal.py", "docs/faq.md"], ["docs/faq.md"]),
]


def digest(data):
    return hashlib.sha256(data).hexdigest()


def token_digest(file):
    skip = {tokenize.COMMENT, tokenize.ENCODING, tokenize.NL}
    with file.open("rb") as f:
        tokens = [[tokenize.tok_name[t.type], t.string] for t in tokenize.tokenize(f.readline) if t.type not in skip]
    return digest(json.dumps(tokens, ensure_ascii=True, separators=(",", ":")).encode())


def command(argv, cwd, env):
    start = time.perf_counter_ns()
    proc = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=60)
    ms = (time.perf_counter_ns() - start) / 1e6
    if proc.returncode not in (0, 2):
        raise RuntimeError(f"{argv[0]} exited {proc.returncode}: {proc.stderr.strip()}")
    return proc, round(ms, 3)


def initial_text(file):
    if file == "core/decimal.py":
        return 'from decimal import Decimal\n\ndef parse_decimal(text):\n    return int(text)\n'
    if file == "settings.toml":
        return "count = 1\n"
    if file.endswith(".md"):
        return "See the reference guide.\n"
    return "#!/bin/sh\necho one\n" if file.endswith(".sh") else "value = 1\n"


def changed_text(file):
    return initial_text(file).replace("int(text)", "Decimal(text)").replace("1", "2").replace("one", "two").replace("reference", "setup")


def analyze_case(case, root, env, ledger, detector, repeats):
    name, prompt, files, outside = case
    repo = root / name
    repo.mkdir()

    def git(*args):
        subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True)

    git("init", "-q")
    for file in files:
        p = repo / file
        p.parent.mkdir(exist_ok=True, parents=True)
        p.write_text(initial_text(file))
    git("add", "--all")
    git("-c", "user.name=Benchmark", "-c", "user.email=fixture@example.invalid", "commit", "--no-verify", "-qm", "baseline")
    trace = repo / ".git" / "session.jsonl"
    trace.write_text("")
    start, _ = command([*ledger, "start", "--transcript", str(trace)], repo, env)
    assert start.returncode == 0
    trace.write_text(json.dumps({"type": "user", "promptId": "R", "message": {"role": "user", "content": prompt}}) + "\n")
    for file in files:
        (repo / file).write_text(changed_text(file))
    commands = {
        NAMES[0]: [sys.executable, str(detector), "--repo", ".", "--intent", prompt, "--json"],
        NAMES[1]: [*ledger, "run", "--no-judge", "--json", "--transcript", str(trace), "--fail-on", "findings"],
    }
    audit_env = env
    if len(ledger) == 1:
        audit_env = {**env, "PATH": str(root / "native-only-path") + os.pathsep + env["PATH"]}
    output = {}
    for i in range(repeats + 1):
        for tool in NAMES if i % 2 else reversed(NAMES):
            proc, duration = command(commands[tool], repo, audit_env)
            report = json.loads(proc.stdout)
            if tool == NAMES[0]:
                paths = [r["path"] for r in report["likely_creep"] + report["in_scope"]]
                flagged = sorted(r["path"] for r in report["likely_creep"])
                status = "review" if flagged else "clear"
                assert proc.returncode == 0
            else:
                paths = [r["file"] for r in report["rows"]]
                constraints = report["constraints"]
                statuses = [c["status"] for c in constraints]
                if statuses == ["VIOLATED"]:
                    status = "review"
                elif statuses == ["KEPT"]:
                    status = "clear"
                else:
                    assert not statuses and all(r["status"] == "UNJUDGED" for r in report["rows"])
                    status = "abstain"
                assert proc.returncode == (2 if status == "review" else 0)
            assert sorted(set(paths)) == sorted(files), f"{tool}: changed-path mismatch ({name})"
            result = {"status": status, "exit": proc.returncode, "changedPaths": sorted(set(paths))}
            if tool == NAMES[0]:
                result.update(likelyCreep=flagged, configEdits=sorted(x["path"] for x in report["config_edits"]))
            else:
                result.update(constraintStatuses=statuses, hunkStatuses=sorted({r["status"] for r in report["rows"]}))
            if i == 0:
                output[tool] = {"result": result, "wallMs": []}
            else:
                assert result == output[tool]["result"]
                output[tool]["wallMs"].append(duration)
    return {"id": name, "promptClass": "open-ended" if name.startswith("open-ended") else "literal-file-boundary",
            "prompt": prompt, "files": files, "expectedOutsidePaths": outside, "tools": output}


def summarize(rows, tool):
    counts = {"cases": len(rows), "truePositive": 0, "trueNegative": 0, "falsePositive": 0, "falseNegative": 0, "abstain": 0}
    millis = []
    for row in rows:
        entry = row["tools"][tool]
        millis.extend(entry["wallMs"])
        actual = entry["result"]["status"]
        drift = bool(row["expectedOutsidePaths"])
        if actual == "abstain":
            counts["abstain"] += 1
        elif actual == "review":
            counts["truePositive" if drift else "falsePositive"] += 1
        else:
            counts["falseNegative" if drift else "trueNegative"] += 1
    return {**counts, "medianWallMs": round(statistics.median(millis), 3), "timedInvocations": len(millis)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--detector", type=pathlib.Path, required=True)
    parser.add_argument("--ledger", type=pathlib.Path, required=True)
    parser.add_argument("--output", type=pathlib.Path)
    parser.add_argument("--repetitions", type=int, default=6)
    args = parser.parse_args()
    if args.repetitions < 2 or args.repetitions % 2:
        parser.error("Use a positive even number of repetitions for counterbalanced order.")
    detector = args.detector.resolve()
    if token_digest(detector) != TOKEN_SHA256:
        parser.error("Upstream detector tokens differ from the benchmarked revision. Compare the source before rerunning.")
    with tempfile.TemporaryDirectory(prefix="ledger-detector-bench-") as tmp:
        root = pathlib.Path(tmp).resolve()
        guard = root / "native-only-path" / "node"
        guard.parent.mkdir()
        guard.write_text("#!/bin/sh\nexit 125\n")
        guard.chmod(0o755)
        env = {"PATH": os.environ["PATH"], "HOME": str(root), "LC_ALL": "C",
               "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_DATE": "2026-01-01T12:00:00Z",
               "GIT_COMMITTER_DATE": "2026-01-01T12:00:00Z", "PYTHONDONTWRITEBYTECODE": "1"}
        with tarfile.open(args.ledger) as tar:
            tar.extractall(root, filter="data")
        package = root / "package"
        metadata = json.loads((package / "package.json").read_text())
        exe = package / metadata["bin"]["hunkledger"]
        ledger = [shutil.which("node"), str(exe)] if exe.suffix == ".mjs" else [str(exe)]
        rows = [analyze_case(c, root, env, ledger, detector, args.repetitions) for c in CASES]
        result = {"benchmark": "Deterministic scope signals on shared working-tree edits", "method":
                  "Ten authored synthetic tasks with clean, saved pre-edit Git baselines, identical tracked/unstaged edits and identical request text. Eight tasks specify one literal file. Two give natural-language intent. Scope Creep Detector is positive when its actual JSON flags any likely_creep file. Hunkledger is positive on a verified VIOLATED rule; a missing rule with unjudged hunks is an abstention. A positive means the task should be reviewed. Accuracy is at task level. Timings are fresh CLI processes, one untimed warmup and counterbalanced repetitions per case, without setup or model calls. Hunkledger also writes local audit state. These regression fixtures do not estimate production accuracy.",
                  "upstream":{"name":"Scope Creep Detector", "skillVersion":"1.0.0", "skill":SKILL, "source":SOURCE,
                              "executedSourceSha256":digest(detector.read_bytes()), "pythonTokenSha256":TOKEN_SHA256,
                              "acquisition":"Official raw Python source, retrieved via text reader, which normalizes blank lines. All 463 nonblank lines also matched the official GitHub file view after collapsing display whitespace."},
                  "ledger":{"version":metadata["version"],"archive":args.ledger.name,"archiveSha256":digest(args.ledger.read_bytes()),
                            "nativeFallbackBlocked":len(ledger)==1},
                  "environment":{"python":sys.version.splitlines()[0],"platform":platform.platform(), "git":subprocess.check_output(["git","--version"],text=True).strip()},
                  "timedRepetitionsPerCase":args.repetitions,
                  "scores":{group:{tool:summarize([r for r in rows if r["promptClass"]==group],tool) for tool in NAMES}
                            for group in ("literal-file-boundary","open-ended")}, "cases":rows}
    text = json.dumps(result, indent=2) + "\n"
    if args.output: args.output.write_text(text)
    else: sys.stdout.write(text)


if __name__ == "__main__":
    main()
