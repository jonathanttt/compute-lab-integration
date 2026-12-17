//! Whole-request placement. Probes and calibration are supplied by the caller.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

fn quantity(value: f64, name: &str, positive: bool) -> Result<(), String> {
    if value.is_finite() && value >= 0.0 && (!positive || value > 0.0) {
        Ok(())
    } else {
        Err(format!("Invalid {name}"))
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Assessment {
    pub p95_ms: f64,
    pub jitter_ms: f64,
    pub misses: usize,
    pub estimated_ms: f64,
}

/// One warm completion and a short window of HTTP /health round trips.
/// A failed request is None. A miss is not a measurement of packet loss.
pub fn assess(
    samples: &[Option<f64>],
    wall_ms: f64,
    decode_ms: f64,
    tokens: u32,
    budget: u32,
) -> Result<Assessment, String> {
    if tokens < 2 || budget < tokens {
        return Err("Need at least 2 calibration tokens and a budget covering them".into());
    }
    quantity(wall_ms, "wall_ms", true)?;
    quantity(decode_ms, "decode_ms", true)?;

    let mut good: Vec<_> = samples.iter().flatten().copied().collect();
    let misses = samples.len() - good.len();
    if good.len() < 2 || misses > 1 {
        return Err(format!(
            "Unreliable health probes ({} successful, {misses} missed)",
            good.len()
        ));
    }
    for &ms in &good {
        quantity(ms, "health RTT", false)?;
    }
    good.sort_unstable_by(f64::total_cmp);
    // Nearest-rank percentiles as in #1. ceil(0.95*n) = n - floor(n/20).
    let p95_ms = good[good.len() - good.len() / 20 - 1];
    let p50_ms = good[(good.len() - 1) / 2];
    let jitter_ms = p95_ms - p50_ms;

    // Wall time already includes HTTP, prefill, and the calibration tokens.
    // The first token comes from prefill. Extend decode only, adding the
    // observed HTTP tail spread as a conservative margin, never another RTT.
    let per_token_ms = decode_ms / f64::from(tokens - 1);
    let estimated_ms = wall_ms + f64::from(budget - tokens) * per_token_ms + jitter_ms;
    quantity(estimated_ms, "estimated_ms", true)?;
    Ok(Assessment {
        p95_ms,
        jitter_ms,
        misses,
        estimated_ms,
    })
}

/// Index into the caller's eligible candidates. Preserve input order on a tie.
pub fn choose(candidates: &[Assessment]) -> Result<usize, String> {
    let mut best = None;
    let mut cost = f64::INFINITY;
    for (i, candidate) in candidates.iter().enumerate() {
        quantity(candidate.estimated_ms, "estimated_ms", true)?;
        if candidate.estimated_ms < cost {
            best = Some(i);
            cost = candidate.estimated_ms;
        }
    }
    best.ok_or_else(|| "No eligible worker".into())
}

// Direct counterpart of vendor/network-aware-placement/placement.mjs.
// These inputs are supplied estimates. CPU loopback has no VRAM/bandwidth model.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Job {
    #[serde(rename = "requestMB")]
    pub request_mb: f64,
    #[serde(rename = "responseMB")]
    pub response_mb: f64,
    #[serde(rename = "requiredGiB")]
    pub required_gib: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Worker {
    pub id: String,
    #[serde(default)]
    pub trusted: bool,
    #[serde(rename = "capacityGiB")]
    pub capacity_gib: f64,
    pub rtt_ms: f64,
    pub up_mbps: f64,
    pub down_mbps: f64,
    pub queue_ms: f64,
    pub cold_ms: f64,
    pub compute_ms: f64,
}

#[derive(Debug, Serialize)]
pub struct Parts {
    pub rtt: f64,
    pub upload: f64,
    pub queue: f64,
    pub cold: f64,
    pub compute: f64,
    pub download: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub id: String,
    pub blockers: Vec<&'static str>,
    pub parts: Option<Parts>,
    pub total_ms: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct Choices {
    pub nearest: Option<String>,
    pub fastest: Option<String>,
    pub aware: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Plan {
    pub routes: Vec<Route>,
    pub choices: Choices,
}

fn estimate(job: &Job, worker: &Worker) -> Result<Route, String> {
    quantity(worker.capacity_gib, "capacityGiB", false)?;
    quantity(worker.rtt_ms, "rttMs", false)?;
    quantity(worker.queue_ms, "queueMs", false)?;
    quantity(worker.cold_ms, "coldMs", false)?;
    quantity(worker.compute_ms, "computeMs", false)?;
    quantity(worker.up_mbps, "upMbps", true)?;
    quantity(worker.down_mbps, "downMbps", true)?;
    let mut route = Route {
        id: worker.id.clone(),
        blockers: vec![],
        parts: None,
        total_ms: None,
    };
    if !worker.trusted {
        route.blockers.push("untrusted");
    }
    if worker.capacity_gib < job.required_gib {
        route.blockers.push("vram");
    }
    if route.blockers.is_empty() {
        // Decimal MB / Mbps, converted to milliseconds. GiB is only a fit gate.
        let p = Parts {
            rtt: worker.rtt_ms,
            upload: job.request_mb * 8000.0 / worker.up_mbps,
            queue: worker.queue_ms,
            cold: worker.cold_ms,
            compute: worker.compute_ms,
            download: job.response_mb * 8000.0 / worker.down_mbps,
        };
        let total = p.rtt + p.upload + p.queue + p.cold + p.compute + p.download;
        quantity(total, "totalMs", false)?;
        route.total_ms = Some(total);
        route.parts = Some(p);
    }
    Ok(route)
}

pub fn plan(job: &Job, workers: &[Worker]) -> Result<Plan, String> {
    quantity(job.request_mb, "requestMB", false)?;
    quantity(job.response_mb, "responseMB", false)?;
    quantity(job.required_gib, "requiredGiB", true)?;
    let mut ids = HashSet::new();
    let mut routes = Vec::with_capacity(workers.len());
    for w in workers {
        if w.id.trim().is_empty() || !ids.insert(&w.id) {
            return Err("Worker IDs must be unique nonempty strings".into());
        }
        routes.push(estimate(job, w)?);
    }
    let pick = |score: fn(&Parts, f64) -> f64| {
        let mut best = None;
        let mut cost = f64::INFINITY;
        for r in &routes {
            if let (Some(p), Some(total)) = (&r.parts, r.total_ms) {
                let value = score(p, total);
                if value < cost {
                    cost = value;
                    best = Some(r.id.clone());
                }
            }
        }
        best
    };
    let choices = Choices {
        nearest: pick(|p, _| p.rtt),
        fastest: pick(|p, _| p.compute),
        aware: pick(|_, total| total),
    };
    Ok(Plan { routes, choices })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Matches the example() fixture in the network-aware-placement repository.
    fn example() -> (Job, Vec<Worker>) {
        let job = serde_json::from_value(json!({
            "requestMB": 2, "responseMB": 0.5, "requiredGiB": 10
        }))
        .unwrap();
        let workers = serde_json::from_value(json!([
            {"id": "near", "trusted": true, "capacityGiB": 12, "rttMs": 2,
             "upMbps": 1000, "downMbps": 1000, "queueMs": 180, "coldMs": 0, "computeMs": 60},
            {"id": "far", "trusted": true, "capacityGiB": 16, "rttMs": 24,
             "upMbps": 200, "downMbps": 400, "queueMs": 0, "coldMs": 0, "computeMs": 24}
        ]))
        .unwrap();
        (job, workers)
    }

    #[test]
    fn placement_matches_mvp5_components_and_choices() {
        let (job, mut workers) = example();
        let p = plan(&job, &workers).unwrap();
        assert_eq!(p.routes[0].total_ms, Some(262.0));
        assert_eq!(
            json!(p.routes[1]),
            json!({
                "id": "far", "blockers": [], "totalMs": 138.0,
                "parts": {"rtt": 24.0, "upload": 80.0, "queue": 0.0, "cold": 0.0,
                          "compute": 24.0, "download": 10.0}
            })
        );
        assert_eq!(
            json!(p.choices),
            json!({"nearest": "near", "fastest": "far", "aware": "far"})
        );
        workers[0].queue_ms = 56.0;
        assert_eq!(
            plan(&job, &workers).unwrap().choices.aware.as_deref(),
            Some("near")
        );
        workers[0].queue_ms += 1.0;
        assert_eq!(
            plan(&job, &workers).unwrap().choices.aware.as_deref(),
            Some("far")
        );
        workers[1].cold_ms = 300.0;
        assert_eq!(
            plan(&job, &workers).unwrap().choices.aware.as_deref(),
            Some("near")
        );
    }

    #[test]
    fn trust_and_memory_gate_all_policies_before_ranking() {
        let (mut job, mut workers) = example();
        workers[1].trusted = false;
        workers[1].capacity_gib = 9.0;
        job.required_gib = 12.0;
        let p = plan(&job, &workers).unwrap();
        assert_eq!(p.routes[1].blockers, ["untrusted", "vram"]);
        assert!(p.routes[1].parts.is_none() && p.routes[1].total_ms.is_none());
        assert_eq!(
            json!(p.choices),
            json!({"nearest": "near", "fastest": "near", "aware": "near"})
        );
        job.required_gib = 13.0;
        assert_eq!(
            json!(plan(&job, &workers).unwrap().choices),
            json!({"nearest": null, "fastest": null, "aware": null})
        );
    }

    #[test]
    fn invalid_input_and_transfer_overflow_are_rejected() {
        let (mut job, mut workers) = example();
        assert!(plan(&job, &[workers[0].clone(), workers[0].clone()]).is_err());
        workers[1].up_mbps = 0.0;
        assert!(plan(&job, &workers).is_err());
        workers[1].up_mbps = 1.0;
        workers[1].queue_ms = -1.0;
        assert!(plan(&job, &workers).is_err());
        job.request_mb = f64::MAX;
        assert!(plan(&job, &workers[..1]).is_err());
        job.request_mb = f64::NAN;
        assert!(plan(&job, &workers[..1]).is_err());
    }

    #[test]
    fn warm_estimate_extends_decode_only_and_preserves_ties() {
        let stable = [Some(2.0), Some(2.0), Some(2.0)];
        let a = assess(&stable, 100.0, 70.0, 8, 24).unwrap();
        assert_eq!(a.estimated_ms, 260.0);
        assert_eq!(
            assess(&stable, 100.0, 70.0, 8, 8).unwrap().estimated_ms,
            100.0
        );
        assert_eq!(choose(&[a, a]).unwrap(), 0);
        let spiky = [Some(52.0), Some(2.0), None, Some(2.0)];
        let b = assess(&spiky, 90.0, 70.0, 8, 24).unwrap();
        assert_eq!(b.misses, 1);
        assert_eq!(b.p95_ms, 52.0);
        assert_eq!(b.jitter_ms, 50.0);
        assert_eq!(b.estimated_ms, 300.0);
        assert_eq!(choose(&[b, a]).unwrap(), 1);
    }

    #[test]
    fn p95_is_nearest_rank_on_successes_only() {
        let mut samples: Vec<_> = (1..=20).rev().map(|n| Some(f64::from(n))).collect();
        samples.push(None);
        let a = assess(&samples, 80.0, 70.0, 8, 8).unwrap();
        assert_eq!((a.p95_ms, a.jitter_ms), (19.0, 9.0));
    }

    #[test]
    fn missing_or_invalid_telemetry_cannot_win() {
        let ok = [Some(1.0), Some(2.0)];
        for unreliable in [
            &[None, None][..],
            &[Some(0.1)],
            &[Some(0.1), None, None, Some(0.2)],
            &[Some(-1.0), Some(0.2)],
            &[Some(f64::NAN), Some(0.2)],
        ] {
            assert!(assess(unreliable, 100.0, 70.0, 8, 24).is_err());
        }
        assert!(assess(&ok, 100.0, 70.0, 1, 24).is_err());
        assert!(assess(&ok, 100.0, 70.0, 8, 7).is_err());
        assert!(assess(&ok, 100.0, 0.0, 8, 24).is_err());
        assert!(assess(&ok, 100.0, f64::MAX, 8, 24).is_err());
        assert!(choose(&[]).is_err());
    }
}
