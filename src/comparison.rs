//! Paired validation on warm loopback workers. Keep network simulation and
//! queue time out of both arrays. The caller alternates execution order but
//! always stores A at index 0 and B at index 1.
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pair {
    pub id: usize,
    pub predicted_ms: [f64; 2],
    pub actual_ms: [f64; 2],
    pub tokens: [u32; 2],
    pub same_text: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    #[serde(flatten)]
    pub pair: Pair,
    pub comparable: bool,
    pub predicted_winner: &'static str,
    pub actual_winner: Option<&'static str>,
    pub regret_ms: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub pairs: Vec<Outcome>,
    pub comparable: usize,
    pub excluded: usize,
    pub wrong: usize,
    pub wrong_rate: Option<f64>,
    pub min_regret_ms: Option<f64>,
    pub total_regret_ms: f64,
    pub mean_regret_ms: Option<f64>,
    pub extra_setup_ms: f64,
    pub mean_savings_ms: Option<f64>,
    pub break_even_requests: Option<u64>,
}

/// First request count where one extra setup for B is strictly recovered.
/// Assumes the same workload mix repeated serially, A already warm, and no
/// overlap between setup and work. This is a projection, not a measured run.
fn first_win(setup: f64, savings: f64) -> Result<Option<u64>, String> {
    if savings <= 0.0 {
        return Ok(None);
    }
    let n = (setup / savings).floor() + 1.0;
    // The report must round-trip through a browser as an exact integer.
    if n > 9_007_199_254_740_991.0 {
        return Err("Break-even count exceeds the report's integer range".into());
    }
    Ok(Some(n as u64))
}

pub fn compare(rows: &[Pair], extra_setup_ms: f64) -> Result<Summary, String> {
    if rows.is_empty() || !extra_setup_ms.is_finite() || extra_setup_ms < 0.0 {
        return Err("Expected paired measurements and a nonnegative setup cost".into());
    }
    let mut ids = HashSet::new();
    let mut pairs = Vec::with_capacity(rows.len());
    let (mut comparable, mut wrong) = (0, 0);
    let (mut total_regret_ms, mut total_savings_ms) = (0.0, 0.0);
    let mut minimum = f64::INFINITY;
    for &pair in rows {
        if !ids.insert(pair.id)
            || pair.tokens.contains(&0)
            || pair
                .predicted_ms
                .iter()
                .chain(&pair.actual_ms)
                .any(|&t| !t.is_finite() || t <= 0.0)
        {
            return Err("Expected unique pair IDs, positive timings and token counts".into());
        }
        // Deterministic tie-break matches the live scheduler's A-first order.
        let choose_a = pair.predicted_ms[0] <= pair.predicted_ms[1];
        let equivalent = pair.same_text && pair.tokens[0] == pair.tokens[1];
        let (actual_winner, regret_ms) = if equivalent {
            let [a, b] = pair.actual_ms;
            let winner = if a < b {
                "A"
            } else if b < a {
                "B"
            } else {
                "tie"
            };
            let selected = if choose_a { a } else { b };
            let regret = selected - a.min(b);
            comparable += 1;
            wrong += usize::from(regret > 0.0);
            total_regret_ms += regret;
            minimum = minimum.min(regret);
            total_savings_ms += a - b;
            (Some(winner), Some(regret))
        } else {
            // A different or shorter response cannot earn a speed win.
            (None, None)
        };
        pairs.push(Outcome {
            pair,
            comparable: equivalent,
            predicted_winner: if choose_a { "A" } else { "B" },
            actual_winner,
            regret_ms,
        });
    }
    if !total_regret_ms.is_finite() || !total_savings_ms.is_finite() {
        return Err("Paired timing sum overflow".into());
    }
    let mean = |sum: f64| (comparable > 0).then(|| sum / comparable as f64);
    let mean_savings_ms = mean(total_savings_ms);
    Ok(Summary {
        pairs,
        comparable,
        excluded: rows.len() - comparable,
        wrong,
        wrong_rate: mean(wrong as f64),
        min_regret_ms: (comparable > 0).then_some(minimum),
        total_regret_ms,
        mean_regret_ms: mean(total_regret_ms),
        extra_setup_ms,
        mean_savings_ms,
        break_even_requests: first_win(extra_setup_ms, mean_savings_ms.unwrap_or_default())?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(id: usize, actual_ms: [f64; 2]) -> Pair {
        Pair {
            id,
            predicted_ms: [150.0, 100.0],
            actual_ms,
            tokens: [14; 2],
            same_text: true,
        }
    }

    #[test]
    fn scores_predicted_choice_against_measured_minimum() {
        let result = compare(&[pair(1, [40.0, 60.0]), pair(2, [160.0, 60.0])], 80.0).unwrap();
        assert_eq!(result.pairs[0].predicted_winner, "B");
        assert_eq!(result.pairs[0].actual_winner, Some("A"));
        assert_eq!(result.pairs[0].regret_ms, Some(20.0));
        assert_eq!(result.wrong_rate, Some(0.5));
        assert_eq!(result.mean_regret_ms, Some(10.0));
        assert_eq!(result.mean_savings_ms, Some(40.0));
        // Two requests only cover setup. Three make B faster.
        assert_eq!(result.break_even_requests, Some(3));
    }

    #[test]
    fn distinguishes_prediction_ties_from_observation_ties() {
        let mut row = pair(8, [60.0, 40.0]);
        row.predicted_ms = [30.0; 2];
        let result = compare(&[row, pair(9, [50.0; 2])], 0.0).unwrap();
        assert_eq!(result.pairs[0].predicted_winner, "A");
        assert_eq!(result.pairs[1].actual_winner, Some("tie"));
        assert_eq!(result.wrong, 1);
        assert_eq!(result.break_even_requests, Some(1));
        assert_eq!(
            compare(&[pair(2, [10.0, 12.0])], 0.0)
                .unwrap()
                .break_even_requests,
            None
        );
    }

    #[test]
    fn excludes_mismatched_answers_from_every_metric() {
        let mut left = pair(1, [300.0, 1.0]);
        left.same_text = false;
        let mut right = pair(2, [1.0, 300.0]);
        right.tokens[0] = 2;
        let result = compare(&[left, right], 5.0).unwrap();
        assert_eq!(result.excluded, 2);
        let json = serde_json::to_value(result).unwrap();
        assert_eq!(json["pairs"][0]["sameText"], false);
        assert!(json["pairs"][0]["actualWinner"].is_null());
        assert!(json["pairs"][1]["regretMs"].is_null());
        for field in [
            "meanSavingsMs",
            "meanRegretMs",
            "wrongRate",
            "minRegretMs",
            "breakEvenRequests",
        ] {
            assert!(json.get(field).unwrap().is_null());
        }
        let partial = compare(&[left, pair(3, [15.0, 5.0])], 21.0).unwrap();
        assert_eq!(partial.comparable, 1);
        assert_eq!(partial.mean_savings_ms, Some(10.0));
        assert_eq!(partial.break_even_requests, Some(3));
    }

    #[test]
    fn rejects_invalid_data() {
        let row = pair(1, [5.0, 2.0]);
        assert!(compare(&[], 0.0).is_err());
        assert!(compare(&[row, row], 0.0).is_err());
        assert!(compare(&[row], -1.0).is_err());
        assert!(compare(&[row], f64::MAX).is_err());
        assert!(compare(&[pair(2, [f64::NAN, 1.0])], 0.0).is_err());
        assert!(compare(
            &[Pair {
                tokens: [0, 0],
                ..row
            }],
            0.0
        )
        .is_err());
    }
}
