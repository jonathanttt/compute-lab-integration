use serde_json::Value;
use std::{env, process::Command};

#[test]
fn invalid_model_fails_before_starting_a_server() {
    let output = Command::new(env!("CARGO_BIN_EXE_compute-lab"))
        .args(["cpu", "--server", "missing", "--model", "Cargo.toml"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("GGUF"));
}

// Opt in with local artifacts only. No test downloads binaries or model files.
#[test]
#[ignore = "requires LAB_SERVER and LAB_GGUF pointing to local llama.cpp and Qwen"]
fn native_cpu() {
    let server = env::var_os("LAB_SERVER").expect("set LAB_SERVER");
    let model = env::var_os("LAB_GGUF").expect("set LAB_GGUF");
    let output = Command::new(env!("CARGO_BIN_EXE_compute-lab"))
        .args(["cpu", "--server"])
        .arg(&server)
        .arg("--model")
        .arg(&model)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(!text.contains("127.0.0.1"));
    let result: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(result["released"], true);
    assert_eq!(result["hosts"], 1);
    assert_eq!(result["backend"], "cpu");
    assert_eq!(result["completion"]["finish"], "stop");
    let answer = result["completion"]["text"].as_str().unwrap();
    assert!(!answer.trim().is_empty());
    let workers = result["workers"].as_array().unwrap();
    assert_eq!(workers.len(), 2);
    for worker in workers {
        assert_eq!(worker["healthMs"].as_array().unwrap().len(), 8);
        assert!(worker["misses"].as_u64().unwrap() <= 1);
        assert!(worker["calibrationTokens"].as_u64().unwrap() >= 2);
    }
    let selected = if workers[0]["estimatedMs"].as_f64().unwrap()
        <= workers[1]["estimatedMs"].as_f64().unwrap()
    {
        "A"
    } else {
        "B"
    };
    assert_eq!(result["selected"], selected);
    eprintln!("CPU {selected} returned {answer}");
}
