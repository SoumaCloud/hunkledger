use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
    str,
};
use tempfile::Builder;

type GitResult<T> = Result<T, String>;
type GitEnv = Vec<(&'static str, OsString)>;

fn invoke(root: &Path, args: &[&str], env: &GitEnv, input: Option<&[u8]>) -> GitResult<Vec<u8>> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(root)
        .args(args)
        .envs(env.iter().map(|(k, v)| (*k, v)))
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let input_result = if let Some(data) = input {
        child.stdin.take().unwrap().write_all(data)
    } else {
        Ok(())
    };
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_owned());
    }
    input_result.map_err(|e| e.to_string())?;
    Ok(out.stdout)
}

fn git_string(root: &Path, args: &[&str], env: &GitEnv) -> GitResult<String> {
    String::from_utf8(invoke(root, args, env, None)?)
        .map(|s| s.trim_end_matches(['\r', '\n']).to_owned())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
pub fn snapshot(root: &Path) -> GitResult<String> {
    snapshot_with(root, &Vec::new())
}

fn snapshot_with(root: &Path, inherited: &GitEnv) -> GitResult<String> {
    let dir = Builder::new()
        .prefix("ledger-index-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let index = dir.path().join("index");
    let original = git_string(
        root,
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        &Vec::new(),
    )?;
    let mut env = inherited.clone();
    env.push(("GIT_INDEX_FILE", index.clone().into_os_string()));
    if Path::new(&original).exists() {
        fs::copy(original, &index).map_err(|e| e.to_string())?;
        // A copied index has new timestamps. Drop its cached stat data before
        // reading the working tree, as the released implementation does.
        let staged = git_string(root, &["write-tree"], &env)?;
        fs::remove_file(&index).map_err(|e| e.to_string())?;
        invoke(root, &["read-tree", &staged], &env, None)?;
    }
    let paths = invoke(
        root,
        &["ls-files", "-coz", "--exclude-standard"],
        &env,
        None,
    )?;
    let mut selected = Vec::with_capacity(paths.len());
    for file in paths.split(|&b| b == 0) {
        if !file.is_empty() && file != b".ledger" && !file.starts_with(b".ledger/") {
            selected.extend_from_slice(file);
            selected.push(0);
        }
    }
    if !selected.is_empty() {
        let mut literal = env.clone();
        literal.push(("GIT_LITERAL_PATHSPECS", "1".into()));
        invoke(
            root,
            &[
                "-c",
                "core.splitIndex=false",
                "add",
                "-A",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ],
            &literal,
            Some(&selected),
        )?;
    }
    git_string(root, &["write-tree"], &env)
}

pub fn read_diff(root: &Path, base: &str) -> GitResult<Vec<Value>> {
    let tree = git_string(
        root,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{base}^{{tree}}"),
        ],
        &Vec::new(),
    )?;
    let dir = Builder::new()
        .prefix("ledger-objects-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let source = git_string(
        root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ],
        &Vec::new(),
    )?;
    let mut alternates = OsString::from(serde_json::to_string(&source).map_err(|e| e.to_string())?);
    if let Some(other) =
        std::env::var_os("GIT_ALTERNATE_OBJECT_DIRECTORIES").filter(|v| !v.is_empty())
    {
        alternates.push(if cfg!(windows) { ";" } else { ":" });
        alternates.push(other);
    }
    let env = vec![
        ("GIT_OBJECT_DIRECTORY", dir.path().as_os_str().to_owned()),
        ("GIT_ALTERNATE_OBJECT_DIRECTORIES", alternates),
    ];
    let current = snapshot_with(root, &env)?;
    let diff = invoke(
        root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-relative",
            "--output-indicator-new=+",
            "--output-indicator-old=-",
            "--output-indicator-context= ",
            "--ignore-submodules=none",
            "--submodule=short",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--raw",
            "-z",
            "--binary",
            "--full-index",
            "--patch",
            "-U0",
            "--inter-hunk-context=0",
            "--find-renames",
            &tree,
            &current,
            "--",
            ".",
            ":(top,exclude).ledger/**",
        ],
        &env,
        None,
    )?;
    parse_diff(&diff)
}

fn line_starts(data: &[u8], prefix: &[u8]) -> Vec<usize> {
    let mut at = 0;
    let mut offsets = Vec::new();
    for line in data.split_inclusive(|&b| b == b'\n') {
        if line.starts_with(prefix) {
            offsets.push(at);
        }
        at += line.len();
    }
    offsets
}

fn hunk_range(s: &str, prefix: char) -> GitResult<(usize, usize)> {
    let s = s.strip_prefix(prefix).ok_or("Invalid Git range")?;
    let (start, count) = s.split_once(',').unwrap_or((s, "1"));
    Ok((
        start.parse().map_err(|_| "Invalid range start")?,
        count.parse().map_err(|_| "Invalid line count")?,
    ))
}

pub fn parse_diff(diff: &[u8]) -> GitResult<Vec<Value>> {
    if diff.is_empty() {
        return Ok(Vec::new());
    }
    let boundary = diff
        .windows(2)
        .position(|b| b == [0, 0])
        .ok_or("Incomplete Git diff")?;
    let mut records = str::from_utf8(&diff[..boundary])
        .map_err(|_| "Ledger requires UTF-8 filenames")?
        .split('\0');
    let payload = &diff[boundary + 2..];
    let mut files = line_starts(payload, b"diff --git ");
    files.push(payload.len());
    let mut at = 0;
    let mut rows = Vec::new();
    while let Some(header) = records.next() {
        let fields: Vec<_> = header.trim_start_matches(':').split(' ').collect();
        if fields.len() != 5 {
            return Err("Invalid raw Git record".into());
        }
        let (old_mode, new_mode, status) = (fields[0], fields[1], fields[4]);
        let old = records.next().ok_or("Missing Git path")?;
        let renamed = status.starts_with(['R', 'C']);
        let file = if renamed {
            records.next().ok_or("Missing destination path")?
        } else {
            old
        };
        let end = at + if status == "T" { 2 } else { 1 };
        if end >= files.len() {
            return Err("Incomplete Git patch".into());
        }
        let bytes = &payload[files[at]..files[end]];
        at = end;
        let gitlink = old_mode == "160000" || new_mode == "160000";
        let text = str::from_utf8(bytes);
        if gitlink || status == "T" || text.is_err() {
            let kind = if gitlink {
                "submodule"
            } else if status == "T" {
                "type-change"
            } else {
                "binary"
            };
            rows.push(
                json!({"file":file,"oldFile":old,"gitStatus":status,"kind":kind,
                "patchEncoding":"base64","patch":STANDARD.encode(bytes)}),
            );
            continue;
        }
        let patch = text.unwrap();
        let mut offsets = line_starts(bytes, b"@@ -");
        let has_hunks = !offsets.is_empty();
        if has_hunks {
            let header = &patch[..offsets[0]];
            offsets.push(bytes.len());
            for pair in offsets.windows(2) {
                let body = &patch[pair[0]..pair[1]];
                let mut lines = body.split('\n');
                let mut meta = lines.next().unwrap().split_whitespace();
                if meta.next() != Some("@@") {
                    return Err("Invalid patch header".into());
                }
                let (old_start, old_count) = hunk_range(meta.next().ok_or("No old range")?, '-')?;
                let (new_start, new_count) = hunk_range(meta.next().ok_or("No new range")?, '+')?;
                if meta.next() != Some("@@") {
                    return Err("Invalid patch range".into());
                }
                let mut removed = Vec::new();
                let mut added = Vec::new();
                for line in lines {
                    if let Some(value) = line.strip_prefix('-') {
                        removed.push(value);
                    }
                    if let Some(value) = line.strip_prefix('+') {
                        added.push(value);
                    }
                }
                rows.push(
                    json!({"file":file,"oldFile":old,"gitStatus":status,"kind":"text",
                    "patch":format!("{header}{body}"),"oldStart":old_start,"oldCount":old_count,
                    "newStart":new_start,"newCount":new_count,"added":added,"removed":removed}),
                );
            }
        }
        if !has_hunks || renamed || patch.lines().any(|line| line.starts_with("old mode ")) {
            let kind = if patch
                .lines()
                .any(|s| s.starts_with("Binary files ") || s == "GIT binary patch")
            {
                "binary"
            } else if renamed {
                "rename"
            } else {
                "metadata"
            };
            rows.push(
                json!({"file":file,"oldFile":old,"gitStatus":status,"kind":kind,"patch":patch}),
            );
        }
    }
    if at + 1 != files.len() {
        return Err("Git patch and filename counts disagree".into());
    }
    for (i, row) in rows.iter_mut().enumerate() {
        row["id"] = json!(format!("H{}", i + 1));
    }
    Ok(rows)
}

pub fn command(root: &Path, args: &[&str], input: Option<&[u8]>) -> GitResult<Vec<u8>> {
    invoke(root, args, &Vec::new(), input)
}
