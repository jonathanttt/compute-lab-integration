use compute_lab::{backend::Worker, scheduler};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

const TASK: &str = "請用一行繁體中文簡短回答：誰必須在什麼時間前提交什麼報告？會議紀錄：週三討論測試進度，小安需要在週五前提交網路測試報告。";
const WARMUP: &str = "請依序列出從 1 到 30 的整數，用逗號分隔。";
const BUDGET: u32 = 64;
const PROFILES: [(&str, usize); 2] = [("A", 2), ("B", 6)];
const HELP: &str = "compute-lab batch --server PATH --model PATH [--out NEW.json]\ncompute-lab cpu --server PATH --model PATH [--out NEW.json] [--prompt-file INPUT.txt]\ncompute-lab plan < request.json";

fn main() -> ExitCode {
    match run(std::env::args_os().skip(1).collect()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            eprintln!("compute-lab: {reason}");
            ExitCode::FAILURE
        }
    }
}

#[derive(Deserialize)]
struct PlanRequest {
    job: scheduler::Job,
    workers: Vec<scheduler::Worker>,
}

fn run(args: Vec<OsString>) -> Result<(), String> {
    let mut out = None;
    let result = match args.first().and_then(|a| a.to_str()) {
        Some("plan") if args.len() == 1 => {
            let raw = read_limit(io::stdin().lock(), 1_048_576)?;
            let request: PlanRequest =
                serde_json::from_str(&raw).map_err(|_| "Invalid plan input")?;
            let plan = scheduler::plan(&request.job, &request.workers)?;
            json!(plan)
        }
        Some(mode @ ("cpu" | "batch")) => {
            let mut server = None;
            let mut model = None;
            let mut input = None;
            for pair in args[1..].chunks(2) {
                let [flag, path] = pair else {
                    return Err(HELP.into());
                };
                let slot = match flag.to_str() {
                    Some("--server") => &mut server,
                    Some("--model") => &mut model,
                    Some("--out") => &mut out,
                    Some("--prompt-file") if mode == "cpu" => &mut input,
                    _ => return Err(HELP.into()),
                };
                if path.is_empty() || slot.replace(PathBuf::from(path)).is_some() {
                    return Err(HELP.into());
                }
            }
            if out.as_ref().is_some_and(|p| p.exists()) {
                return Err("Output exists. Choose a new file".into());
            }
            let prompt = match input {
                Some(path) => {
                    read_limit(File::open(path).map_err(|_| "Cannot read prompt")?, 1536)?
                }
                None => TASK.to_owned(),
            };
            validate_text(&prompt)?;
            let server = server.as_deref().ok_or(HELP)?;
            let model = model.as_deref().ok_or(HELP)?;
            if mode == "batch" {
                let start = Instant::now();
                let hash = fingerprint(model)?;
                compute_lab::batch::experiment(server, model, hash, start)?
            } else {
                cpu(server, model, &prompt)?
            }
        }
        Some("--help" | "-h") => {
            println!("{HELP}");
            return Ok(());
        }
        _ => return Err(HELP.into()),
    };
    let mut bytes = serde_json::to_vec_pretty(&result).map_err(|_| "Cannot encode report")?;
    bytes.push(b'\n');
    if let Some(path) = out {
        File::create_new(path)
            .and_then(|mut f| f.write_all(&bytes))
            .map_err(|_| "Cannot write a new report")?;
    }
    io::stdout()
        .lock()
        .write_all(&bytes)
        .map_err(|_| "Cannot write stdout".into())
}

fn read_limit(reader: impl Read, limit: u64) -> Result<String, String> {
    let mut s = String::new();
    reader
        .take(limit + 1)
        .read_to_string(&mut s)
        .map_err(|_| "Expected UTF-8 text")?;
    if s.len() as u64 > limit {
        return Err("Input too large".into());
    }
    Ok(s.trim_start_matches('\u{feff}').to_string())
}

fn validate_text(s: &str) -> Result<(), String> {
    if s.trim().is_empty() || s.chars().any(|c| matches!(c,'\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
        return Err("Empty text or unsupported control characters".into());
    }
    Ok(())
}

fn fingerprint(model: &Path) -> Result<String, String> {
    let mut file = File::open(model).map_err(|_| "Cannot open model")?;
    let mut magic = [0; 4];
    if file.read_exact(&mut magic).is_err() || &magic != b"GGUF" {
        return Err("Expected a GGUF model".into());
    }
    let mut sha = Sha256::new();
    sha.update(magic);
    io::copy(&mut file, &mut sha).map_err(|_| "Cannot hash model")?;
    Ok(format!("{:x}", sha.finalize()))
}

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

fn cpu(server: &Path, model: &Path, prompt: &str) -> Result<Value, String> {
    let start = Instant::now();
    eprintln!("[1/8] Received task, limit {BUDGET} tokens. Hashing GGUF.");
    let hash = fingerprint(model)?;
    let mut workers = Vec::new();
    let mut loads = Vec::new();
    for (id, threads) in PROFILES {
        eprintln!("[2/8] Loading {id} on CPU with {threads} threads.");
        let t = Instant::now();
        workers.push(Worker::spawn(server, model, threads)?);
        loads.push(ms(t));
    }
    eprintln!("[3/8] Collecting 8 HTTP round trips per worker on loopback.");
    let mut probes = [[None; 8]; 2];
    for round in 0..8 {
        for (worker, samples) in workers.iter().zip(&mut probes) {
            samples[round] = worker.health_ms().ok();
        }
    }
    // Calibrate sequentially to avoid benchmarking two competing decode loops.
    // Both candidates must pass. A missing comparison aborts this experiment.
    let mut reports = Vec::new();
    let mut scores = Vec::new();
    for (i, (id, threads)) in PROFILES.into_iter().enumerate() {
        let warm = workers[i].chat(WARMUP, 16)?;
        let score = scheduler::assess(
            &probes[i],
            warm.wall_ms,
            warm.decode_ms,
            warm.tokens,
            BUDGET,
        )?;
        eprintln!("[4/8] {id} calibrated with {} tokens. Estimate {:.1} ms incl. {:.3} ms HTTP tail margin.",warm.tokens,score.estimated_ms,score.jitter_ms);
        scores.push(score);
        reports.push(json!({
            "id":id, "threads":threads, "loadMs":loads[i], "healthMs":probes[i],
            "p95Ms":score.p95_ms,"jitterMs":score.jitter_ms,"misses":score.misses,
            "calibrationTokens":warm.tokens,"calibrationMs":warm.wall_ms,
            "decodeMs":warm.decode_ms,"estimatedMs":score.estimated_ms
        }));
    }
    let winner = scheduler::choose(&scores)?;
    let selected = PROFILES[winner].0;
    eprintln!("[5/8] Selected {selected} by lowest warm estimate.");
    eprintln!("[6/8] Sending the task once to {selected}.");
    let c = workers[winner].chat(prompt, BUDGET)?;
    if c.finish != "stop" {
        return Err("Generation reached the token limit. No complete answer".into());
    }
    validate_text(&c.text)?;
    eprintln!(
        "[7/8] Checked worker, response and stop reason. {} tokens in {:.1} ms.",
        c.tokens, c.wall_ms
    );
    for worker in &mut workers {
        worker.shutdown()?;
    }
    drop(workers);
    let total = ms(start);
    eprintln!("[8/8] Both workers stopped. Total {total:.1} ms.");
    Ok(json!({
        "schema":"compute-lab.rust.cpu.v1","mode":"llama.cpp-loopback","backend":"cpu","hosts":1,
        "prompt":prompt,"modelSha256":hash,"budget":BUDGET,"workers":reports,"selected":selected,
        "completion":{"text":c.text,"tokens":c.tokens,"wallMs":c.wall_ms,"promptMs":c.prompt_ms,
                      "decodeMs":c.decode_ms,"finish":c.finish},
        "released":true,"totalMs":total
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_invalid_text_and_overflow() {
        for s in [" ", "\x1b[31m", "abc\u{202e}xyz"] {
            assert!(validate_text(s).is_err());
        }
        assert!(validate_text("週三\n開會").is_ok());
        assert_eq!(read_limit(b"\xef\xbb\xbfok".as_slice(), 5).unwrap(), "ok");
        assert!(read_limit(b"too long".as_slice(), 5).is_err());
    }
    #[test]
    fn flags_are_unambiguous() {
        for raw in [
            "cpu --server a --server b",
            "cpu --model a --invalid b",
            "cpu --out",
            "plan --extra",
        ] {
            let args = raw.split_whitespace().map(OsString::from).collect();
            assert_eq!(run(args).unwrap_err(), HELP);
        }
    }
}
