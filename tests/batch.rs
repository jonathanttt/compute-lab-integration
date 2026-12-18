use serde_json::{json, Value};
use std::{env, process::Command};

const BIN: &str = env!("CARGO_BIN_EXE_compute-lab");

#[test]
fn batch_only_accepts_the_fixed_workload() {
    for extra in [
        &["--prompt-file", "private.txt"][..],
        &["--prompt", "arbitrary"],
        &["--server", "duplicate"],
        &["--model", "duplicate"],
        &["--out"],
    ] {
        let result = Command::new(BIN)
            .args(["batch", "--server", "missing", "--model", "missing"])
            .args(extra)
            .output()
            .unwrap();
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
        // Fail in argument parsing, before touching the server or inputs.
        assert!(String::from_utf8_lossy(&result.stderr).contains("compute-lab batch"));
    }
}

fn number(v: &Value) -> f64 {
    v.as_f64().unwrap()
}

fn close(actual: &Value, expected: f64) {
    assert!(
        (number(actual) - expected).abs() < 1e-6,
        "{actual} vs {expected}"
    );
}

fn answer(v: &Value, kind: usize, budget: u64) {
    assert_eq!(v["finish"], "stop");
    assert!((1..=budget).contains(&v["tokens"].as_u64().unwrap()));
    assert!(number(&v["wallMs"]) > 0.0);
    let text = v["text"].as_str().unwrap();
    if kind == 0 {
        assert!(["小安", "週五", "網路測試報告"]
            .iter()
            .all(|s| text.contains(s)));
    } else {
        let values = text.split(',').map(|n| n.trim().parse::<usize>().unwrap());
        assert!(values.eq(1..=10 * kind));
    }
}

fn check_pairs(r: &Value) -> f64 {
    let summary = &r["comparison"];
    let trials = r["trials"].as_array().unwrap();
    let pairs = summary["pairs"].as_array().unwrap();
    assert_eq!((trials.len(), pairs.len()), (6, 6));
    let mut wrong = 0;
    let mut comparable = 0;
    let mut regret = 0.0;
    let mut wall = 0.0;
    for (i, (trial, pair)) in trials.iter().zip(pairs).enumerate() {
        let kind = i % 3;
        let budget = r["workloads"][kind]["budget"].as_u64().unwrap();
        assert_eq!(trial["jobId"], kind);
        assert_eq!(trial["id"], i);
        assert_eq!(pair["id"], i);
        assert_eq!(trial["order"], json!([i % 2, 1 - i % 2]));
        let replies = trial["answers"].as_array().unwrap();
        assert_eq!(replies.len(), 2);
        for (lane, reply) in replies.iter().enumerate() {
            answer(reply, kind, budget);
            assert_eq!(pair["actualMs"][lane], reply["wallMs"]);
            assert_eq!(pair["tokens"][lane], reply["tokens"]);
            wall += number(&reply["wallMs"]);
        }
        let same = replies[0]["text"] == replies[1]["text"];
        let valid = same && replies[0]["tokens"] == replies[1]["tokens"];
        assert_eq!(pair["sameText"], same);
        assert_eq!(pair["comparable"], valid);
        let cost = &pair["predictedMs"];
        let chosen = usize::from(number(&cost[1]) < number(&cost[0]));
        assert_eq!(pair["predictedWinner"], ["A", "B"][chosen]);
        if valid {
            comparable += 1;
            let actual = &pair["actualMs"];
            let (a, b) = (number(&actual[0]), number(&actual[1]));
            assert_eq!(
                pair["actualWinner"],
                if a < b {
                    "A"
                } else if b < a {
                    "B"
                } else {
                    "tie"
                }
            );
            let delta = (number(&actual[chosen]) - number(&actual[1 - chosen])).max(0.0);
            close(&pair["regretMs"], delta);
            regret += delta;
            wrong += i32::from(delta > 0.0);
        } else {
            assert!(pair["regretMs"].is_null() && pair["actualWinner"].is_null());
        }
    }
    assert_eq!(summary["wrong"], wrong);
    assert_eq!(summary["comparable"], comparable);
    assert_eq!(summary["excluded"], 6 - comparable);
    close(&summary["totalRegretMs"], regret);
    if comparable > 0 {
        close(
            &summary["wrongRate"],
            f64::from(wrong) / f64::from(comparable),
        );
    } else {
        assert!(summary["wrongRate"].is_null());
    }
    wall
}

fn check_burst(r: &Value) {
    let burst = &r["burst"];
    let jobs = burst["jobs"].as_array().unwrap();
    assert_eq!(jobs.len(), 6);
    let mut history: Vec<_> = burst["historyMs"]
        .as_array()
        .unwrap()
        .iter()
        .map(number)
        .collect();
    history.sort_unstable_by(f64::total_cmp);
    assert_eq!(history.len(), 5);
    let foreground = history[2];
    let guard = foreground - history[0];
    close(&burst["foregroundAtMs"], foreground);
    close(&burst["guardMs"], guard);
    let mut previous = 0.0;
    let mut released = [0.0; 2];
    let mut in_flight = false;
    for (i, job) in jobs.iter().enumerate() {
        let kind = [0usize, 0, 1, 0, 2, 0][i];
        assert_eq!(job["id"], i);
        assert_eq!(job["jobId"], kind);
        answer(
            &job["answer"],
            kind,
            r["workloads"][kind]["budget"].as_u64().unwrap(),
        );
        let at = number(&job["atMs"]);
        let done = number(&job["completedMs"]);
        let elapsed = number(&job["elapsedMs"]);
        let queue = number(&job["queueMs"]);
        assert!(at >= previous && queue >= 0.0);
        assert!(queue + number(&job["answer"]["wallMs"]) <= elapsed + 1e-6);
        assert!(at + elapsed <= done + 1e-6 && done <= number(&burst["elapsedMs"]));
        previous = at;
        let decision = &job["decision"];
        let selected = decision["selected"].as_u64().unwrap() as usize;
        assert!(done >= released[selected], "out-of-order FIFO completion");
        released[selected] = done;
        let routes = decision["routes"].as_array().unwrap();
        assert_eq!(routes.len(), 2);
        assert!(routes[selected]["blocker"].is_null());
        for (lane, route) in routes.iter().enumerate() {
            let pending = jobs[..i]
                .iter()
                .filter(|p| p["decision"]["selected"] == lane && number(&p["completedMs"]) > at)
                .count();
            assert_eq!(route["pending"], pending);
            in_flight |= pending > 0;
            let wait = number(&route["queueMs"]);
            let service = number(&route["serviceMs"]);
            assert!(wait >= 0.0 && service > 0.0);
            if pending == 0 {
                close(&route["queueMs"], 0.0);
            }
            close(&route["finishMs"], at + wait + service);
            if route["blocker"].is_null() {
                assert!(number(&route["finishMs"]) >= number(&routes[selected]["finishMs"]));
            }
        }
        let b = &routes[1];
        if i >= 4 {
            assert!(at + 1e-6 >= foreground);
            assert_eq!(selected, 0);
        }
        if at >= foreground {
            assert_eq!(b["blocker"], "FOREGROUND");
        } else if number(&b["finishMs"]) + guard > foreground + 1e-6 {
            assert!(matches!(b["blocker"].as_str(), Some("DRAIN" | "OVERRUN")));
            assert_eq!(selected, 0);
        }
    }
    assert!(in_flight, "burst did not exercise reservations");
}

fn check_report(r: &Value) {
    assert_eq!(r["schema"], "compute-lab.batch.v1");
    assert_eq!(r["mode"], "cpu-loopback");
    assert_eq!(r["released"], true);
    let hash = r["modelSha256"].as_str().unwrap();
    assert!(hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(r["workloads"].as_array().unwrap().len(), 3);
    let profiles = r["profiles"].as_array().unwrap();
    assert_eq!(profiles.len(), 2);
    let mut sequential_ms = 0.0;
    for (i, profile) in profiles.iter().enumerate() {
        assert_eq!(profile["threads"], [2, 6][i]);
        assert_eq!(profile["healthMs"].as_array().unwrap().len(), 8);
        sequential_ms += number(&profile["loadMs"]) + number(&profile["calibrationMs"]);
    }
    sequential_ms += check_pairs(r);
    check_burst(r);
    assert!(number(&r["totalMs"]) >= sequential_ms + number(&r["burst"]["elapsedMs"]));
}

#[test]
fn published_batch_trace() {
    let sample = include_str!("../batch-sample.mjs");
    let raw = sample
        .split_once("export const batchSample = ")
        .unwrap()
        .1
        .trim()
        .strip_suffix(';')
        .unwrap();
    check_report(&serde_json::from_str(raw).unwrap());
}

#[test]
#[ignore = "requires LAB_SERVER and LAB_GGUF pointing to local llama.cpp and Qwen"]
fn native_batch() {
    let output = Command::new(BIN)
        .args(["batch", "--server"])
        .arg(env::var_os("LAB_SERVER").expect("set LAB_SERVER"))
        .arg("--model")
        .arg(env::var_os("LAB_GGUF").expect("set LAB_GGUF"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(!text.contains("127.0.0.1"));
    check_report(&serde_json::from_str(&text).unwrap());
}
