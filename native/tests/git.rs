#[path = "../src/git.rs"]
mod git;

use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

fn cmd(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}
fn node(root: &Path, op: &str, base: &str) -> String {
    let module = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src/git.mjs");
    let module = if module.exists() {
        module
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../rust-candidate/src/git.mjs")
    };
    let program="import {pathToFileURL} from 'node:url'; const api=await import(pathToFileURL(process.argv[1])); const value=api[process.argv[2]](process.argv[3],...(process.argv[2]==='snapshot'?[]:[process.argv[4]])); console.log(JSON.stringify(value));";
    let out = Command::new("node")
        .args(["--input-type=module", "-e", program])
        .arg(module)
        .arg(op)
        .arg(root)
        .arg(base)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn agrees_with_released_snapshot_and_diff() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path();
    cmd(root, &["init", "-q"]);
    cmd(root, &["config", "core.autocrlf", "false"]);
    for (file, text) in [
        ("a", "old\ncommon\nold two\n"),
        ("move", "unique\n"),
        ("delete", "removed\n"),
        ("legacy", "original"),
        ("change-type", "text"),
        (".gitignore", "ignored\n"),
    ] {
        fs::write(root.join(file), text).unwrap();
    }
    cmd(root, &["add", "."]);
    cmd(
        root,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "base",
        ],
    );
    fs::write(root.join("a"), "staged\ncommon\nold two\n").unwrap();
    cmd(root, &["add", "a"]);
    fs::write(root.join("a"), "a new line\ncommon\nnew two\n").unwrap();
    fs::rename(root.join("move"), root.join("renamed name")).unwrap();
    fs::remove_file(root.join("delete")).unwrap();
    fs::write(root.join("binary"), [0, 255, 0]).unwrap();
    fs::write(root.join("legacy"), [120, 254, 10]).unwrap();
    fs::write(root.join("ignored"), "ignored").unwrap();
    fs::write(root.join("日本語\nfile"), "crlf\r\nend").unwrap();
    fs::create_dir(root.join(".ledger")).unwrap();
    fs::write(root.join(".ledger/report"), "private").unwrap();
    #[cfg(unix)]
    {
        fs::remove_file(root.join("change-type")).unwrap();
        std::os::unix::fs::symlink("a", root.join("change-type")).unwrap();
    }
    let index = fs::read(root.join(".git/index")).unwrap();
    let tree = git::snapshot(root).unwrap();
    let js: String = serde_json::from_str(&node(root, "snapshot", "")).unwrap();
    assert_eq!(tree, js);
    let expected: Value = serde_json::from_str(&node(root, "readDiff", "HEAD")).unwrap();
    let actual = git::read_diff(root, "HEAD").unwrap();
    assert_eq!(Value::Array(actual), expected);
    assert_eq!(index, fs::read(root.join(".git/index")).unwrap());
    assert_eq!(git::read_diff(root, &tree).unwrap().len(), 0);
}
