use crate::git::command;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path};

pub fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn list<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v[k].as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn join(a: &[Value], sep: &str) -> String {
    a.iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(sep)
}

pub fn classify(root: &Path, rows: &mut [Value]) -> Result<(), String> {
    let paths: Vec<_> = rows.iter().filter_map(|r| r["file"].as_str()).collect();
    let attrs = if paths.is_empty() {
        String::new()
    } else {
        String::from_utf8(command(
            root,
            &["check-attr", "-z", "--stdin", "linguist-generated"],
            Some((paths.join("\0") + "\0").as_bytes()),
        )?)
        .map_err(|e| e.to_string())?
    };
    let fields: Vec<_> = attrs.split('\0').collect();
    let generated: HashSet<_> = fields
        .chunks_exact(3)
        .filter(|f| matches!(f[2], "set" | "true"))
        .map(|f| f[0])
        .collect();
    let tokens = Regex::new(r#""(?:\\.|[^"\\])*"|[^\s"{}\[\],:]+|[^\s]"#).unwrap();
    let import=Regex::new(r#"^\s*import\s+type\s+(?:[A-Za-z0-9_$]+|\{[A-Za-z0-9_$, \t]+\})\s+from\s+(?:'[^'"]+'|"[^'"]+");?\s*$"#).unwrap();
    for h in rows {
        let file = s(h, "file");
        let mechanical = if matches!(
            file.rsplit('/').next().unwrap_or(""),
            "package-lock.json"
                | "pnpm-lock.yaml"
                | "yarn.lock"
                | "Cargo.lock"
                | "poetry.lock"
                | "composer.lock"
                | "Gemfile.lock"
                | "bun.lock"
                | "bun.lockb"
        ) {
            Some("lockfile")
        } else if generated.contains(file)
            || file.contains(".gen.")
            || file
                .split('/')
                .collect::<Vec<_>>()
                .split_last()
                .is_some_and(|(_, dirs)| dirs.contains(&"dist"))
        {
            Some("generated")
        } else if h["kind"] == "text" && file.ends_with(".json") {
            let added = join(list(h, "added"), "\n");
            let removed = join(list(h, "removed"), "\n");
            let eq = tokens
                .find_iter(&added)
                .map(|m| m.as_str())
                .eq(tokens.find_iter(&removed).map(|m| m.as_str()));
            eq.then_some("whitespace")
        } else if h["kind"] == "text"
            && [".ts", ".tsx", ".cts", ".ctsx", ".mts", ".mtsx"]
                .iter()
                .any(|ext| file.ends_with(ext))
        {
            let lines = list(h, "added").iter().chain(list(h, "removed"));
            (lines.clone().next().is_some()
                && lines
                    .into_iter()
                    .all(|l| import.is_match(l.as_str().unwrap_or(""))))
            .then_some("imports")
        } else {
            None
        };
        if let Some(reason) = mechanical {
            h["mechanical"] = reason.into();
        }
        h["status"] = if mechanical.is_some() {
            "MECHANICAL"
        } else {
            "UNJUDGED"
        }
        .into();
        h["fingerprint"] =
            sha(
                &serde_json::to_vec(&json!([h["file"], h["oldFile"], h["kind"], h["patch"]]))
                    .unwrap(),
            )
            .into();
    }
    Ok(())
}

pub fn constraints(
    root: &Path,
    base: &str,
    requests: &[Value],
    rows: &[Value],
    evidence: &mut Vec<Value>,
) -> Result<Vec<Value>, String> {
    let limits=Regex::new(r"(?i)\b(?:don['’]t|do not|never|must(?: not)?|only|keep|no (?:new|additional|changes?)|without|avoid)\b").unwrap();
    let standing = Regex::new(r"(?i)\b(?:must|never|don['’]t|do not)\b").unwrap();
    let literal_rule=Regex::new(r#"(?i)^\s*(?:[-*]\s+)?(don['’]t|do not|never|must not|only)\s+(?:touch|edit|change|modify)\s+(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([A-Za-z0-9_./-]+\.[A-Za-z0-9_-]+))[.!]?\s*$"#).unwrap();
    let literal_path = Regex::new(r"^[\p{L}\p{M}\p{N}_. /-]+$").unwrap();
    let extension = Regex::new(r"\.[A-Za-z0-9_-]+$").unwrap();
    let only_standing =
        Regex::new(r"(?i)^\s*(?:[-*]\s+)?only\s+(?:touch|edit|change|modify)\b").unwrap();
    let multiple_prompts = requests
        .iter()
        .map(|q| s(q, "pid"))
        .collect::<HashSet<_>>()
        .len()
        > 1;
    let mut rules: Vec<(String, String)> = requests
        .iter()
        .filter(|r| limits.is_match(s(r, "text")))
        .map(|r| (s(r, "id").into(), s(r, "text").into()))
        .collect();
    for file in ["CLAUDE.md", "AGENTS.md"] {
        let old = command(root, &["show", &format!("{base}:{file}")], None).unwrap_or_default();
        let mut live = String::new();
        match std::fs::symlink_metadata(root.join(file)) {
            Ok(m) if m.is_file() => {
                live = String::from_utf8_lossy(
                    &std::fs::read(root.join(file)).map_err(|e| e.to_string())?,
                )
                .into_owned()
            }
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
        for line in String::from_utf8_lossy(&old).lines().chain(live.lines()) {
            if standing.is_match(line) || only_standing.is_match(line) {
                rules.push((file.into(), line.trim().into()));
            }
        }
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut verified = 0;
    for (source, text) in rules {
        if !seen.insert((source.clone(), text.clone())) {
            continue;
        }
        let mut rule = json!({"id":format!("C{}",out.len()+1),"source":source,"text":text,"status":"UNVERIFIABLE","why":"Evidence needs review","evidence_ref":[]});
        if let Some(caps) = literal_rule.captures(&text) {
            let only = caps[1].eq_ignore_ascii_case("only");
            let file = caps.iter().skip(2).flatten().next().unwrap().as_str();
            let normalized = file
                .split('/')
                .filter(|p| !p.is_empty() && *p != ".")
                .collect::<Vec<_>>()
                .join("/");
            let has_turn_boundary = only && multiple_prompts && source.starts_with('R');
            let prefix = format!("{normalized}/");
            let changed_descendant = rows.iter().any(|h| {
                ["file", "oldFile"]
                    .iter()
                    .any(|k| s(h, k).starts_with(&prefix))
            });
            if !has_turn_boundary
                && !changed_descendant
                && !file.starts_with('/')
                && !file.ends_with('/')
                && !file.ends_with("/.")
                && !file.split('/').any(|part| part == "..")
                && literal_path.is_match(file)
                && extension.is_match(&normalized)
            {
                let hits = rows
                    .iter()
                    .filter(|h| {
                        ["file", "oldFile"]
                            .iter()
                            .filter_map(|k| h[*k].as_str())
                            .any(|p| {
                                if only {
                                    p != normalized
                                } else {
                                    p == normalized
                                }
                            })
                    })
                    .map(|h| s(h, "id"))
                    .collect::<Vec<_>>();
                verified += 1;
                let id = format!("T{verified}");
                let title = if only {
                    "Git changes outside"
                } else {
                    "Git comparison for"
                };
                let detail = if hits.is_empty() {
                    if only {
                        "none".to_owned()
                    } else {
                        "unchanged".to_owned()
                    }
                } else {
                    hits.join(", ")
                };
                let why = format!("{title} {}: {detail}", json!(normalized));
                evidence.push(json!({"id":id,"text":why}));
                rule["status"] = if hits.is_empty() { "KEPT" } else { "VIOLATED" }.into();
                rule["why"] = why.into();
                rule["evidence_ref"] = json!([id]);
            }
        }
        out.push(rule);
    }
    Ok(out)
}
pub fn gate_failure(report: &Value, policy: &str) -> Option<String> {
    if policy == "none" {
        return None;
    }
    let mut reasons = Vec::new();
    let mut count = |key, status| {
        let n = list(report, key)
            .iter()
            .filter(|r| s(r, "status") == status)
            .count();
        if n > 0 {
            reasons.push(format!("{n} {status}"));
        }
    };
    count("rows", "UNTRACED");
    count("constraints", "VIOLATED");
    if policy == "incomplete" {
        count("rows", "UNJUDGED");
        count("constraints", "UNVERIFIABLE");
        if list(report, "requests").is_empty() {
            reasons.push("no request sentences".to_owned());
        }
        if let Some(n) = report["skippedTranscriptRows"].as_u64().filter(|n| *n > 0) {
            reasons.push(format!("malformed transcript rows skipped: {n}"));
        }
    }
    if reasons.is_empty() {
        return None;
    }
    Some(format!(
        "ledger: --fail-on {policy} triggered ({})",
        reasons.join(", ")
    ))
}

fn cell(s: &str) -> String {
    let mut o = String::new();
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '|' => o.push_str("&#124;"),
            '\\' => o.push_str("&#92;"),
            '`' => o.push_str("&#96;"),
            c if c <= '\x1f' || c == '\x7f' => o.push(' '),
            c => o.push(c),
        }
    }
    o
}
pub fn markdown(r: &Value) -> String {
    let rows = list(r, "rows");
    let req = list(r, "requests");
    let rules = list(r, "constraints");
    let mut counts: Vec<(&str, usize)> = Vec::new();
    for h in rows {
        let st = s(h, "status");
        if let Some(item) = counts.iter_mut().find(|(k, _)| *k == st) {
            item.1 += 1
        } else {
            counts.push((st, 1))
        }
    }
    let mut balance = vec![format!(
        "{} hunk{}",
        rows.len(),
        if rows.len() == 1 { "" } else { "s" }
    )];
    for (k, n) in counts {
        balance.push(format!("{n} {k}"))
    }
    let off = rows
        .iter()
        .filter(|h| h["provenance"] == "OFF-BOOK")
        .count();
    if off > 0 {
        balance.push(format!("{off} OFF-BOOK"))
    }
    for k in ["KEPT", "VIOLATED", "UNVERIFIABLE"] {
        let n = rules.iter().filter(|c| c["status"] == k).count();
        if n > 0 {
            balance.push(format!(
                "{n} constraint{} {k}",
                if n == 1 { "" } else { "s" }
            ))
        }
    }
    let mut lines = vec![
        "# Ledger".into(),
        "".into(),
        balance.join(" · "),
        "".into(),
        "| Hunk | Location | Provenance | Scope | Evidence |".into(),
        "|---|---|---|---|---|".into(),
    ];
    for h in rows {
        let prompt = req
            .iter()
            .filter(|q| q["pid"] == h["pid"])
            .map(|q| s(q, "id"))
            .collect::<Vec<_>>()
            .join(", ");
        let pos = h["newStart"]
            .as_u64()
            .map(|n| n.to_string())
            .unwrap_or_else(|| s(h, "kind").to_owned());
        let mut info = Vec::new();
        if let Some(m) = h["mechanical"].as_str() {
            info.push(m.to_owned());
        }
        if h["modified"] == true {
            info.push("user-modified edit".into())
        }
        if h["partial"] == true {
            info.push("partial tool match".into())
        }
        if !list(h, "candidates").is_empty() {
            info.push(format!(
                "possible shell calls {}",
                join(list(h, "candidates"), ", ")
            ))
        }
        let cells = [
            s(h, "id").into(),
            format!("{}:{pos}", s(h, "file")),
            format!("{} {prompt}", s(h, "provenance")),
            s(h, "status").into(),
            info.join(" · "),
        ];
        lines.push(format!(
            "| {} |",
            cells
                .iter()
                .map(|v| cell(v))
                .collect::<Vec<_>>()
                .join(" | ")
        ));
    }
    if !req.is_empty() {
        lines.extend(["".into(), "## Requests".into(), "".into()]);
    }
    for q in req {
        let links = rules
            .iter()
            .filter(|c| c["source"] == q["id"])
            .map(|c| s(c, "id"))
            .collect::<Vec<_>>();
        lines.push(format!(
            "- {} {} → {}",
            s(q, "id"),
            cell(s(q, "text")),
            if links.is_empty() {
                "no judged link".into()
            } else {
                links.join(", ")
            }
        ));
    }
    if !rules.is_empty() {
        lines.extend(["".into(), "## Constraints".into(), "".into()]);
    }
    for c in rules {
        let fields = ["id", "source", "text", "status", "why"].map(|k| cell(s(c, k)));
        let mut cols = fields.to_vec();
        cols.extend(
            list(c, "evidence_ref")
                .iter()
                .filter_map(Value::as_str)
                .map(cell),
        );
        lines.push(format!("- {}", cols.join(" · ")));
    }
    if !list(r, "evidence").is_empty() {
        lines.extend(["".into(), "## Evidence".into(), "".into()]);
    }
    for e in list(r, "evidence") {
        lines.push(format!("- {} {}", s(e, "id"), cell(s(e, "text"))));
    }
    if let Some(w) = r["warning"].as_str() {
        lines.push("".into());
        lines.push(cell(w))
    }
    lines.join("\n") + "\n"
}
