mod audit;
mod git;
mod report;
mod trace;

use serde_json::{json, Value};
use std::{
    env,
    io::{self, Write},
    path::Path,
};

fn run() -> Result<u8, String> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.first().and_then(|v| v.to_str()) != Some("core") {
        if let Some(code) = audit::direct(&args)? {
            return Ok(code);
        }
        let cli = env::current_exe()
            .and_then(std::fs::canonicalize)
            .map_err(|e| e.to_string())?
            .with_file_name("ledger.mjs");
        if !cli.is_file() {
            return Err(
                "This command requires the companion ledger.mjs from the native preview package"
                    .into(),
            );
        }
        use std::os::unix::process::CommandExt;
        let err = std::process::Command::new("node")
            .arg(cli)
            .args(args)
            .exec();
        return Err(err.to_string());
    }
    if args.len() != 4 || args[0] != "core" {
        return Err("usage: hunkledger-native core ROOT TRANSCRIPT BASE_TREE".into());
    }
    let root = Path::new(&args[1]);
    let session = trace::read_session(Path::new(&args[2]), root)?;
    let base = args[3].to_str().ok_or("invalid git revision")?;
    let rows = trace::attribute_rows(git::read_diff(root, base)?, &session);
    let evidence: Vec<Value> = session["commands"]
        .as_array()
        .ok_or("invalid command records")?
        .iter()
        .map(|c| json!({"id":c["id"],"text":c["command"]}))
        .collect();
    let result = json!({"rows":rows,"requests":session["requests"],"evidence":evidence,"malformed":session["malformed"]});
    let mut out = io::BufWriter::new(io::stdout().lock());
    serde_json::to_writer(&mut out, &result).map_err(|e| e.to_string())?;
    out.write_all(b"\n")
        .and_then(|_| out.flush())
        .map_err(|e| e.to_string())?;
    Ok(0)
}
fn main() -> std::process::ExitCode {
    match run() {
        Ok(code) => code.into(),
        Err(error) => {
            eprintln!("hunkledger-native: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
