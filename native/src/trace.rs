//! Decoder for Claude's undocumented JSONL log and conservative line-level provenance.
//! Session requests use ordered pairs so JS's Map insertion order survives a JSON boundary.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}

pub(crate) fn clean_path(path: PathBuf) -> PathBuf {
    let mut result = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                result.pop();
            }
            Component::CurDir => (),
            _ => result.push(c.as_os_str()),
        }
    }
    result
}

fn human_text(row: &Value) -> Option<String> {
    if text(row, "type") != "user"
        || ["isSidechain", "isMeta", "isCompactSummary", "toolUseResult"]
            .iter()
            .any(|key| truthy(&row[key]))
        || text(row, "promptSource") == "system"
        || (truthy(&row["origin"]) && text(&row["origin"], "kind") != "human")
    {
        return None;
    }
    let content = &row["message"]["content"];
    if let Some(s) = content.as_str() {
        return Some(s.to_owned());
    }
    let blocks = content.as_array()?;
    if blocks.iter().any(|b| text(b, "type") == "tool_result") {
        return None;
    }
    Some(
        blocks
            .iter()
            .filter(|b| text(b, "type") == "text")
            .map(|b| text(b, "text"))
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

fn is_inspection(command: &str) -> bool {
    if command.contains([';', '&', '|', '<', '>', '\n', '`']) || command.contains("$(") {
        return false;
    }
    let command = command.trim_start();
    let Some(split) = command.find(char::is_whitespace) else {
        return false;
    };
    let program = &command[..split];
    let mut rest = command[split..].trim_start();
    if program == "node" {
        let path;
        if let Some(quote) = rest.chars().next().filter(|q| *q == '"' || *q == '\'') {
            let tail = &rest[1..];
            let Some(end) = tail.find(quote) else {
                return false;
            };
            path = &tail[..end];
            rest = &tail[end + 1..];
            if !rest.starts_with(char::is_whitespace) {
                return false;
            }
        } else {
            let Some(end) = rest.find(char::is_whitespace) else {
                return false;
            };
            path = &rest[..end];
            rest = &rest[end..];
        }
        if !path.ends_with("/bin/ledger.mjs") {
            return false;
        }
    } else if program != "ledger" && program != "hunkledger" {
        return false;
    }
    matches!(
        rest.split_whitespace().next(),
        Some("packet" | "run" | "stats")
    )
}

fn change_groups(patch: &Value) -> Vec<Value> {
    let mut groups: Vec<Value> = Vec::new();
    let (Some(mut old), Some(mut now), Some(lines)) = (
        patch["oldStart"].as_i64(),
        patch["newStart"].as_i64(),
        patch["lines"].as_array(),
    ) else {
        return groups;
    };
    let mut new_group = true;
    for item in lines {
        let Some(line) = item.as_str() else {
            continue;
        };
        if line.starts_with(' ') {
            old += 1;
            now += 1;
            new_group = true;
            continue;
        }
        let dest = match line.as_bytes().first() {
            Some(b'+') => "added",
            Some(b'-') => "removed",
            _ => continue,
        };
        if new_group {
            groups.push(json!({"old":old.max(1),"now":now.max(1),"added":[],"removed":[]}));
            new_group = false;
        }
        groups.last_mut().unwrap()[dest]
            .as_array_mut()
            .unwrap()
            .push(Value::from(&line[1..]));
        if dest == "added" {
            now += 1;
        } else {
            old += 1;
        }
    }
    groups
}

#[derive(Default)]
struct Log {
    requests: Vec<(String, String)>,
    request_ids: HashSet<String>,
    edits: Vec<Value>,
    commands: Vec<Value>,
    reads: Vec<Value>,
    projects: Vec<String>,
    versions: Vec<String>,
    uuid_prompts: HashMap<String, String>,
    agent_prompts: HashMap<String, String>,
    order: usize,
    malformed: usize,
}

impl Log {
    fn load(&mut self, filename: &Path, root: &Path, side: Option<&str>) -> Result<(), String> {
        let mut calls: HashMap<String, (String, Value, Option<String>)> = HashMap::new();
        let mut parent_pid = side.and_then(|id| self.agent_prompts.get(id)).cloned();
        let input = File::open(filename).map_err(|e| format!("{}: {e}", filename.display()))?;
        let mut reader = BufReader::new(input);
        let mut bytes = Vec::new();
        loop {
            bytes.clear();
            if reader
                .read_until(b'\n', &mut bytes)
                .map_err(|e| e.to_string())?
                == 0
            {
                break;
            }
            let line = String::from_utf8_lossy(&bytes);
            if line.trim().is_empty() {
                continue;
            }
            let Ok(row) = serde_json::from_str::<Value>(&line) else {
                self.malformed += 1;
                continue;
            };
            if !row.is_object() {
                self.malformed += 1;
                continue;
            }
            let version = text(&row, "version");
            if !version.is_empty() && !self.versions.iter().any(|v| v == version) {
                self.versions.push(version.to_owned());
            }
            let cwd = clean_path(root.join(text(&row, "cwd")));
            if side.is_none() && !text(&row, "cwd").is_empty() {
                let dir = cwd.to_string_lossy();
                if !self.projects.iter().any(|p| p == &dir) {
                    self.projects.push(dir.into_owned());
                }
            }
            if side.is_some() && parent_pid.is_none() {
                parent_pid = self.uuid_prompts.get(text(&row, "parentLastUuid")).cloned();
            }
            let pid = parent_pid
                .as_deref()
                .or_else(|| row["promptId"].as_str().filter(|s| !s.is_empty()));
            if let Some(pid) = pid {
                if let Some(uuid) = row["uuid"].as_str() {
                    self.uuid_prompts.insert(uuid.to_owned(), pid.to_owned());
                }
                if side.is_none() && !self.request_ids.contains(pid) {
                    if let Some(prompt) = human_text(&row).filter(|s| !s.is_empty()) {
                        self.request_ids.insert(pid.to_owned());
                        self.requests.push((pid.to_owned(), prompt));
                    }
                }
            }
            let order = self.order;
            self.order += 1;
            for b in list(&row["message"]["content"]) {
                if text(b, "type") == "tool_use" {
                    calls.insert(
                        text(b, "id").to_owned(),
                        (
                            text(b, "name").to_owned(),
                            b["input"].clone(),
                            pid.map(str::to_owned),
                        ),
                    );
                }
                if text(b, "type") != "tool_result" || truthy(&b["is_error"]) {
                    continue;
                }
                let Some((name, input, call_pid)) = calls.get(text(b, "tool_use_id")) else {
                    continue;
                };
                let mut event = json!({"order":order,"time":text(&row,"timestamp"),"side":side.is_some() || truthy(&row["isSidechain"])});
                let result = &row["toolUseResult"];
                if let Some(pid) = pid.or(call_pid.as_deref()) {
                    event["pid"] = Value::from(pid);
                    if let Some(id) = result["agentId"].as_str() {
                        self.agent_prompts.insert(id.to_owned(), pid.to_owned());
                    }
                }
                if name == "Bash" {
                    if let Some(cmd) = input["command"].as_str() {
                        if !is_inspection(cmd) {
                            event["command"] = Value::from(cmd);
                            self.commands.push(event);
                        }
                        continue;
                    }
                }
                let Some(file) = result["filePath"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| input["file_path"].as_str())
                else {
                    continue;
                };
                let abs = clean_path(cwd.join(file));
                let Ok(rel) = abs.strip_prefix(root) else {
                    continue;
                };
                event["file"] = Value::from(rel.to_string_lossy().into_owned());
                if name == "Read" {
                    self.reads.push(event);
                    continue;
                }
                if !matches!(name.as_str(), "Edit" | "Write" | "MultiEdit") || result.is_null() {
                    continue;
                }
                let mut groups: Vec<_> = list(&result["structuredPatch"])
                    .iter()
                    .flat_map(change_groups)
                    .collect();
                if groups.is_empty() && result["type"] == "create" {
                    if let Some(content) = result["content"].as_str() {
                        let mut lines: Vec<_> = content.split('\n').collect();
                        if lines.last() == Some(&"") {
                            lines.pop();
                        }
                        groups.push(json!({"old":1,"now":1,"added":lines,"removed":[]}));
                    }
                }
                if !groups.is_empty() {
                    event["groups"] = Value::Array(groups);
                    event["modified"] = Value::Bool(truthy(&result["userModified"]));
                    self.edits.push(event);
                }
            }
        }
        Ok(())
    }
}

fn event_order(a: &Value, b: &Value) -> std::cmp::Ordering {
    text(a, "time")
        .cmp(text(b, "time"))
        .then(a["order"].as_u64().cmp(&b["order"].as_u64()))
}

pub fn read_session(filename: &Path, root: &Path) -> Result<Value, String> {
    let root = clean_path(std::path::absolute(root).map_err(|e| e.to_string())?);
    let mut log = Log::default();
    log.load(filename, &root, None)?;
    let dir = filename.with_extension("").join("subagents");
    if dir.exists() {
        let mut names = fs::read_dir(&dir)
            .map_err(|e| e.to_string())?
            .map(|e| e.map(|v| v.file_name()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        names.sort();
        for filename in names {
            let name = filename.to_string_lossy();
            if let Some(id) = name
                .strip_prefix("agent-")
                .and_then(|s| s.strip_suffix(".jsonl"))
                .filter(|s| !s.is_empty())
            {
                log.load(&dir.join(&filename), &root, Some(id))?;
            }
        }
    }
    log.edits.sort_by(event_order);
    log.reads.sort_by(event_order);
    log.commands.sort_by(event_order);
    for (i, command) in log.commands.iter_mut().enumerate() {
        command["id"] = Value::from(format!("B{}", i + 1));
    }
    Ok(
        json!({"requests":log.requests,"edits":log.edits,"commands":log.commands,"reads":log.reads,"projects":log.projects,"versions":log.versions,"malformed":log.malformed}),
    )
}

fn origin<'a>(
    mut pos: i64,
    line: &Value,
    edits: &[&'a Value],
    deletion: bool,
) -> Option<&'a Value> {
    for &edit in edits.iter().rev() {
        let mut delta = 0;
        for g in list(&edit["groups"]) {
            let now = g["now"].as_i64()?;
            if pos < now {
                break;
            }
            let (added, removed) = (list(&g["added"]), list(&g["removed"]));
            if deletion && pos == now && removed.contains(line) {
                return Some(edit);
            }
            if !deletion && pos < now + added.len() as i64 {
                return if added.get((pos - now) as usize) == Some(line) {
                    Some(edit)
                } else {
                    None
                };
            }
            delta += removed.len() as i64 - added.len() as i64;
        }
        pos += delta;
    }
    None
}

fn reconstructs_before(hunk: &Value, edits: &[&Value]) -> bool {
    let Some(mut start) = hunk["newStart"].as_i64() else {
        return false;
    };
    let mut lines = list(&hunk["added"]).to_vec();
    if lines.is_empty() {
        start += 1;
    }
    for &edit in edits.iter().rev() {
        for g in list(&edit["groups"]).iter().rev() {
            let now = g["now"].as_i64().unwrap();
            let (added, removed) = (list(&g["added"]), list(&g["removed"]));
            let end = now + added.len() as i64;
            if end < start || (end == start && !added.is_empty()) {
                start += removed.len() as i64 - added.len() as i64;
                continue;
            }
            let offset = now - start;
            if offset > lines.len() as i64 || (offset == lines.len() as i64 && !added.is_empty()) {
                continue;
            }
            if offset < 0 || offset + added.len() as i64 > lines.len() as i64 {
                return false;
            }
            let range = offset as usize..offset as usize + added.len();
            if &lines[range.clone()] != added {
                return false;
            }
            lines.splice(range, removed.iter().cloned());
        }
    }
    lines == list(&hunk["removed"])
}

#[cfg(test)]
fn attribute(hunk: &Value, session: &Value) -> Value {
    let edits: Vec<_> = list(&session["edits"])
        .iter()
        .filter(|e| e["file"] == hunk["file"])
        .collect();
    attribute_file(hunk, session, &edits)
}
pub fn attribute_rows(hunks: Vec<Value>, session: &Value) -> Vec<Value> {
    let mut by_file: HashMap<&str, Vec<&Value>> = HashMap::new();
    for edit in list(&session["edits"]) {
        by_file.entry(text(edit, "file")).or_default().push(edit);
    }
    hunks
        .iter()
        .map(|h| {
            attribute_file(
                h,
                session,
                by_file
                    .get(text(h, "file"))
                    .map(Vec::as_slice)
                    .unwrap_or(&[]),
            )
        })
        .collect()
}
fn attribute_file(hunk: &Value, session: &Value, edits: &[&Value]) -> Value {
    let added = list(&hunk["added"]);
    let removed = list(&hunk["removed"]);
    let start = hunk["newStart"].as_i64().unwrap_or(0);
    let matches: Vec<_> = if hunk["kind"] != "text" {
        Vec::new()
    } else if added.is_empty() {
        removed
            .iter()
            .map(|line| origin(start + 1, line, &edits, true))
            .collect()
    } else {
        added
            .iter()
            .enumerate()
            .map(|(i, line)| origin(start + i as i64, line, &edits, false))
            .collect()
    };
    let last = matches
        .iter()
        .flatten()
        .copied()
        .max_by(|a, b| event_order(a, b));
    let complete = !matches.is_empty()
        && matches.iter().all(Option::is_some)
        && reconstructs_before(hunk, &edits);
    let status = if !complete {
        "OFF-BOOK"
    } else if list(&session["requests"])
        .iter()
        .any(|p| p[0] == last.unwrap()["pid"])
    {
        "ATTRIBUTED"
    } else {
        "UNKNOWN-PROMPT"
    };
    let mut out = hunk.clone();
    out["provenance"] = Value::from(status);
    if let Some(pid) = last.and_then(|e| e.get("pid")) {
        out["pid"] = pid.clone();
    }
    out["partial"] = Value::Bool(last.is_some() && !complete);
    out["side"] = Value::Bool(matches.iter().flatten().any(|e| truthy(&e["side"])));
    out["modified"] = Value::Bool(matches.iter().flatten().any(|e| truthy(&e["modified"])));
    out["candidates"] = Value::Array(if status == "OFF-BOOK" {
        list(&session["commands"])
            .iter()
            .map(|cmd| cmd["id"].clone())
            .collect()
    } else {
        Vec::new()
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn attributes_only_matches_that_rebuild_original() {
        let session = json!({"requests":[["p","Add x"]],"edits":[{"file":"a","pid":"p","time":"t","order":2,"modified":true,"side":true,
            "groups":[{"now":1,"added":["X"],"removed":[]}]}],"commands":[{"id":"B1"}]});
        let mut h = json!({"kind":"text","newStart":1,"file":"a","added":["X"],"removed":[]});
        let row = attribute(&h, &session);
        assert_eq!(row["provenance"], "ATTRIBUTED");
        assert_eq!(row["pid"], "p");
        assert_eq!(row["modified"], true);
        assert_eq!(row["side"], true);
        h["removed"] = json!(["deleted by shell"]);
        let row = attribute(&h, &session);
        assert_eq!(row["provenance"], "OFF-BOOK");
        assert_eq!(row["partial"], true);
        assert_eq!(row["candidates"], json!(["B1"]));
    }
    #[test]
    fn repeated_edit_maps_to_last_prompt() {
        let edits = json!([{"file":"a","pid":"p","time":"1","groups":[{"now":1,"added":["B"],"removed":["A"]}]},
                        {"file":"a","pid":"q","time":"2","groups":[{"now":1,"added":["C"],"removed":["B"]}]}]);
        let session = json!({"requests":[["p","first"],["q","second"]],"edits":edits});
        let row = attribute(
            &json!({"kind":"text","newStart":1,"file":"a","added":["C"],"removed":["A"]}),
            &session,
        );
        assert_eq!(row["provenance"], "ATTRIBUTED");
        assert_eq!(row["pid"], "q");
    }
}
