// Native path for a fresh deterministic report. Sessions with a judgment cache
// or human overrides use the packaged compatibility CLI, which validates them.
use crate::{git, report, trace};
use icu_segmenter::SentenceSegmenter;
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs,
    io::{Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

fn saved(file: &Path) -> Result<String, String> {
    let mut input = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(file)
        .map_err(|e| e.to_string())?;
    if !input.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err(format!("expected regular file: {}", file.display()));
    }
    let mut s = String::new();
    input.read_to_string(&mut s).map_err(|e| e.to_string())?;
    Ok(s)
}
fn write_atomic(file: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut tmp = tempfile::NamedTempFile::new_in(file.parent().ok_or("invalid state path")?)
        .map_err(|e| e.to_string())?;
    tmp.write_all(bytes)
        .and_then(|_| tmp.flush())
        .map_err(|e| e.to_string())?;
    tmp.persist(file).map_err(|e| e.to_string())?;
    Ok(())
}
fn cmd_text(root: &Path, args: &[&str]) -> Result<String, String> {
    String::from_utf8(git::command(root, args, None)?)
        .map(|s| s.trim_end_matches(['\n', '\r']).to_owned())
        .map_err(|e| e.to_string())
}
pub fn direct(args: &[OsString]) -> Result<Option<u8>, String> {
    if args.first().and_then(|s| s.to_str()) != Some("run") {
        return Ok(None);
    }
    let mut no_judge = false;
    let mut policy = "none";
    let mut json_out = false;
    let mut transcript = None;
    let mut selected_session = None;
    let mut repo = PathBuf::from(".");
    let mut it = args[1..].iter();
    while let Some(arg) = it.next() {
        match arg.to_str() {
            Some("--no-judge") => no_judge = true,
            Some("--fail-on") => match it.next().and_then(|s| s.to_str()) {
                Some(p @ ("none" | "findings" | "incomplete")) => policy = p,
                _ => return Ok(None),
            },
            Some("--json") => json_out = true,
            Some("--transcript") => {
                let Some(file) = it.next() else {
                    return Ok(None);
                };
                if file.to_string_lossy().starts_with('-') {
                    return Ok(None);
                }
                transcript = Some(PathBuf::from(file));
            }
            Some("--session") => {
                let Some(id) = it.next().and_then(|s| s.to_str()) else {
                    return Ok(None);
                };
                if id.starts_with('-') {
                    return Ok(None);
                }
                selected_session = Some(id);
            }
            Some("--repo") => {
                let Some(dir) = it.next() else {
                    return Ok(None);
                };
                repo = dir.into()
            }
            _ => return Ok(None),
        }
    }
    if !no_judge || (selected_session.is_some() && transcript.is_some()) {
        return Ok(None);
    }
    let root = PathBuf::from(cmd_text(&repo, &["rev-parse", "--show-toplevel"])?);
    if transcript.is_none() {
        let state = root.join(".ledger");
        if !fs::symlink_metadata(&state).is_ok_and(|m| m.is_dir()) {
            return Ok(None);
        }
        for entry in fs::read_dir(&state).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if !entry.file_type().map_err(|e| e.to_string())?.is_dir() {
                continue;
            }
            let file = entry.path().join("base.json");
            if !file.try_exists().map_err(|e| e.to_string())? {
                if entry
                    .path()
                    .join("report.json")
                    .try_exists()
                    .map_err(|e| e.to_string())?
                {
                    return Ok(None);
                }
                continue;
            }
            let b: Value = serde_json::from_str(&saved(&file)?).map_err(|e| e.to_string())?;
            let t = PathBuf::from(
                b["transcript"]
                    .as_str()
                    .ok_or("invalid saved transcript path")?,
            );
            if selected_session.is_some_and(|id| {
                t.file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| s.strip_suffix(".jsonl").unwrap_or(s))
                    != Some(id)
            }) {
                continue;
            }
            if transcript.is_some() {
                return Ok(None);
            }
            transcript = Some(t);
        }
    }
    let Some(t) = transcript else {
        return Ok(None);
    };
    if t.file_name()
        .is_some_and(|f| f.to_string_lossy().starts_with("rollout-"))
    {
        return Ok(None);
    }
    let t = trace::clean_path(std::path::absolute(t).map_err(|e| e.to_string())?);
    let tr = t.to_str().ok_or("transcript path must be UTF-8")?;
    let dir = root.join(".ledger").join(&report::sha(tr.as_bytes())[..24]);
    for d in [root.join(".ledger"), dir.clone()] {
        match fs::symlink_metadata(&d) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err("Ledger state needs a real directory".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        }
    }
    for name in ["accepted.json", "verdict.json"] {
        match fs::symlink_metadata(dir.join(name)) {
            Ok(_) => return Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    let base_file = dir.join("base.json");
    if !base_file.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let baseline: Value = serde_json::from_str(&saved(&base_file)?).map_err(|e| e.to_string())?;
    if baseline["transcript"] != tr {
        return Ok(None);
    }
    let base = cmd_text(
        &root,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!(
                "{}^{{tree}}",
                baseline["tree"].as_str().ok_or("invalid baseline")?
            ),
        ],
    )?;
    if !git::command(&root, &["ls-files", "-z", "--", ".ledger"], None)?.is_empty() {
        return Err("The .ledger state path contains tracked files".into());
    }
    let exclude = PathBuf::from(cmd_text(
        &root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "info/exclude",
        ],
    )?);
    if !exclude.try_exists().map_err(|e| e.to_string())?
        || !saved(&exclude)?.lines().any(|line| line == "/.ledger/")
    {
        return Ok(None);
    }
    let mut session = trace::read_session(&t, &root)?;
    let captures = dir.join("prompts.jsonl");
    if captures.try_exists().map_err(|e| e.to_string())? {
        let prompts = session["requests"]
            .as_array_mut()
            .ok_or("invalid request ledger")?;
        for line in saved(&captures)?.lines().filter(|l| !l.trim().is_empty()) {
            let p: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
            let pid = p["pid"].as_str().ok_or("invalid captured prompt id")?;
            let value = json!([
                pid,
                p["text"].as_str().ok_or("invalid captured prompt text")?
            ]);
            if let Some(old) = prompts.iter_mut().find(|r| r[0] == pid) {
                *old = value
            } else {
                prompts.push(value)
            }
        }
    }
    let segmenter = SentenceSegmenter::new(Default::default());
    let mut requests = Vec::new();
    for pair in session["requests"]
        .as_array()
        .ok_or("invalid request ledger")?
    {
        for line in pair[1].as_str().ok_or("invalid prompt")?.lines() {
            let mut prev = 0;
            for end in segmenter.segment_str(line) {
                let sentence = line[prev..end].trim();
                prev = end;
                if !sentence.is_empty() {
                    requests.push(
                        json!({"id":format!("R{}",requests.len()+1),"pid":pair[0],"text":sentence}),
                    );
                }
            }
        }
    }
    let mut rows = trace::attribute_rows(git::read_diff(&root, &base)?, &session);
    report::classify(&root, &mut rows)?;
    let mut evidence: Vec<_> = session["commands"]
        .as_array()
        .ok_or("invalid shell records")?
        .iter()
        .map(|c| json!({"id":c["id"],"text":c["command"]}))
        .collect();
    let constraints = report::constraints(&root, &base, &requests, &rows, &mut evidence)?;
    let mut r = json!({"base":base,"parent":baseline["head"],"transcript":tr,"rows":rows,"requests":requests,"constraints":constraints,"evidence":evidence});
    if let Some(n) = session["malformed"].as_u64().filter(|n| *n > 0) {
        r["skippedTranscriptRows"] = n.into();
        r["warning"] = format!("Skipped malformed transcript rows: {n}").into()
    }
    let md = report::markdown(&r);
    let body = serde_json::to_vec(&r).map_err(|e| e.to_string())?;
    write_atomic(&dir.join("ledger.md"), md.as_bytes())?;
    write_atomic(&dir.join("report.json"), &body)?;
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(if json_out { &body } else { md.as_bytes() })
        .and_then(|_| stdout.write_all(b"\n"))
        .map_err(|e| e.to_string())?;
    if let Some(reason) = report::gate_failure(&r, policy) {
        eprintln!("{reason}");
        return Ok(Some(2));
    }
    Ok(Some(0))
}
