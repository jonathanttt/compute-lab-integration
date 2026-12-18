//! Local batch benchmark. Simulated foreground availability is an input to
//! admission only. No simulated latency is added to CPU measurements.
use crate::{
    backend::Completion,
    comparison::{compare, Pair},
    policy::{Board, Offer},
    pool::{Outcome, Pool, Profile},
    scheduler::assess,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{path::Path, time::Instant};

#[derive(Serialize)]
struct Task {
    id: usize,
    kind: &'static str,
    prompt: &'static str,
    budget: u32,
}

const TASKS:[Task;3]=[
    Task{id:0,kind:"short",prompt:"請用一行繁體中文簡短回答：誰必須在什麼時間前提交什麼報告？會議紀錄：週三討論測試進度，小安需要在週五前提交網路測試報告。",budget:24},
    Task{id:1,kind:"medium",prompt:"請依序列出從 1 到 10 的整數，每個數字以一個英文逗號加空格分隔。只輸出這些數字和分隔符號。",budget:48},
    Task{id:2,kind:"long",prompt:"列出從 1 到 20 的整數，用英文逗號加空格分隔。只輸出這些數字和分隔符號，不要解釋。",budget:96},
];

fn elapsed(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

fn answer(c: &Completion) -> Value {
    json!({"wallMs":c.wall_ms,"tokens":c.tokens,"text":c.text,"finish":c.finish})
}

// These checks are specific to the three public benchmark fixtures. Two
// servers can produce the same incomplete sequence even with finish=stop.
fn validate_fixture(id: usize, text: &str, finish: &str) -> Result<(), String> {
    let complete = match id {
        0 => ["小安", "週五", "網路測試報告"]
            .iter()
            .all(|term| text.contains(term)),
        1 | 2 => text
            .trim()
            .split(',')
            .map(|s| s.trim().parse::<usize>().ok())
            .eq((1..=id * 10).map(Some)),
        _ => false,
    };
    if finish != "stop" || !complete {
        return Err(format!(
            "Benchmark answer {} did not pass its fixture check",
            id + 1
        ));
    }
    Ok(())
}

fn estimate(profiles: &[Profile; 2], task: &Task) -> Result<[f64; 2], String> {
    let one = |p: &Profile| {
        assess(
            &p.health_ms,
            p.calibration_ms,
            p.decode_ms,
            p.calibration_tokens,
            task.budget,
        )
        .map(|r| r.estimated_ms)
    };
    Ok([one(&profiles[0])?, one(&profiles[1])?])
}

// Keep the same prompt and cap on both workers. Do not overlap the timed
// requests, and reverse their order on the second run of each question.
fn paired(pool: &Pool) -> Result<(Vec<Value>, Vec<Pair>), String> {
    let mut trials = Vec::new();
    let mut pairs = Vec::new();
    for id in 0..6 {
        let task = &TASKS[id % 3];
        let predicted_ms = estimate(&pool.profiles, task)?;
        let order = if id % 2 == 0 { [0, 1] } else { [1, 0] };
        let mut results = Vec::with_capacity(2);
        eprintln!(
            "[A/B] Trial {} / 6, {} ({} first)",
            id + 1,
            task.kind,
            ["A", "B"][order[0]]
        );
        for worker in order {
            let key = 100 + id * 2 + worker;
            pool.submit(worker, key, task.prompt, task.budget)?;
            let r = pool.recv()?;
            if (r.worker, r.id) != (worker, key) {
                return Err("Unexpected pair response".into());
            }
            let reply = r.result?;
            validate_fixture(task.id, &reply.text, &reply.finish)?;
            results.push(reply);
        }
        let a = &results[order[0]];
        let b = &results[order[1]];
        pairs.push(Pair {
            id,
            predicted_ms,
            actual_ms: [a.wall_ms, b.wall_ms],
            tokens: [a.tokens, b.tokens],
            same_text: a.text == b.text && a.finish == b.finish,
        });
        trials.push(json!({"id":id,"jobId":task.id,"order":order,"answers":[answer(a),answer(b)]}));
    }
    Ok((trials, pairs))
}

fn forecast(history: [f64; 5]) -> (f64, f64) {
    let mut sorted = history;
    sorted.sort_unstable_by(f64::total_cmp);
    (sorted[2], sorted[2] - sorted[0])
}

fn finish(
    board: &mut Board,
    jobs: &mut [Value],
    start: Instant,
    result: Outcome,
) -> Result<(), String> {
    let now = elapsed(start);
    let job = jobs.get_mut(result.id).ok_or("Unknown FIFO reply")?;
    if job["decision"]["selected"] != result.worker || job.get("answer").is_some() {
        return Err("Unexpected FIFO reply".into());
    }
    let reply = result.result?;
    validate_fixture(
        job["jobId"].as_u64().ok_or("Missing fixture")? as usize,
        &reply.text,
        &reply.finish,
    )?;
    board.finish(result.worker, result.id, now)?;
    job["queueMs"] = json!(result.queue_ms);
    job["elapsedMs"] = json!(result.elapsed_ms);
    job["completedMs"] = json!(now);
    job["answer"] = answer(&reply);
    Ok(())
}

fn burst(pool: &Pool) -> Result<Value, String> {
    // Synthetic availability in units of a short B request. A slow PC and
    // fast PC can exercise the same admission scenario. No OS data is read.
    let short_b = estimate(&pool.profiles, &TASKS[0])?[1];
    let history = [1.75, 1.45, 1.65, 1.85, 1.55].map(|x| x * short_b);
    let (foreground, guard) = forecast(history);
    let mut board = Board::default();
    let mut jobs = Vec::new();
    let start = Instant::now();
    // A first wave, a new arrival on first completion and two further
    // arrivals after the projected foreground return. Never move active work.
    for (id, kind) in [0, 0, 1, 0, 2, 0].into_iter().enumerate() {
        if id == 3 {
            finish(&mut board, &mut jobs, start, pool.recv()?)?;
        }
        if id == 4 {
            let left = foreground - elapsed(start);
            if left > 0.0 {
                std::thread::sleep(std::time::Duration::from_secs_f64(left / 1000.0));
            }
        }
        let task = &TASKS[kind];
        let costs = estimate(&pool.profiles, task)?;
        loop {
            while let Some(r) = pool.try_recv()? {
                finish(&mut board, &mut jobs, start, r)?;
            }
            let at = elapsed(start);
            let offers = std::array::from_fn(|i| Offer {
                compute_ms: costs[i],
                network_ms: 0.0,
                available: true,
                foreground_at_ms: if i == 1 { Some(foreground) } else { None },
                guard_ms: if i == 1 { guard } else { 0.0 },
            });
            let decision = board.reserve(id, at, offers)?;
            if let Some(worker) = decision.selected {
                pool.submit(worker, id, task.prompt, task.budget)?;
                jobs.push(json!({"id":id,"jobId":task.id,"atMs":at,"decision":decision}));
                eprintln!(
                    "[FIFO] #{} -> {} (B: {})",
                    id + 1,
                    ["A", "B"][worker],
                    decision.routes[1].blocker.unwrap_or("available")
                );
                break;
            }
            // If A is overdue it still owns its slot until the real callback.
            finish(&mut board, &mut jobs, start, pool.recv()?)?;
        }
    }
    while jobs.iter().any(|j| j.get("answer").is_none()) {
        finish(&mut board, &mut jobs, start, pool.recv()?)?;
    }
    Ok(
        json!({"historyMs":history,"foregroundAtMs":foreground,"guardMs":guard,"elapsedMs":elapsed(start),"jobs":jobs}),
    )
}

pub fn experiment(
    server: &Path,
    model: &Path,
    hash: String,
    start: Instant,
) -> Result<Value, String> {
    eprintln!("[Pool] Starting CPU lanes A (2 threads) and B (6 threads)");
    let mut pool = Pool::start(server, model)?;
    let (trials, pairs) = paired(&pool)?;
    let b = &pool.profiles[1];
    let comparison = compare(&pairs, b.load_ms + b.calibration_ms)?;
    let trace = burst(&pool)?;
    pool.shutdown()?;
    eprintln!("[Done] Both CPU workers stopped");
    Ok(
        json!({"schema":"compute-lab.batch.v1","mode":"cpu-loopback","modelSha256":hash,
        "profiles":pool.profiles,"workloads":TASKS,"trials":trials,"comparison":comparison,
        "burst":trace,"released":true,"totalMs":elapsed(start)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn uses_median_and_conservative_slack() {
        assert_eq!(forecast([15., 10., 13., 14., 500.]), (14., 4.));
    }

    #[test]
    fn matching_but_partial_answers_cannot_win() {
        assert!(validate_fixture(2, "1, 2, 3", "stop").is_err());
        assert!(validate_fixture(0, "小安週五提交報告", "stop").is_err());
        assert!(validate_fixture(1, "1,2,3,4,5,6,7,8,9,10", "length").is_err());
        assert!(validate_fixture(1, "1,2,3,4,5,6,7,8,9,10", "stop").is_ok());
    }
}
