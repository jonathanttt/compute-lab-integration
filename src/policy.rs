//! Online admission for two prewarmed FIFO workers. All timestamps use the
//! caller's monotonic clock. A simulated foreground schedule protects *new*
//! dispatches. Existing reservations drain in place, without preemption.
use serde::Serialize;
use std::collections::VecDeque;

#[derive(Debug, Clone, Copy)]
pub struct Offer {
    pub compute_ms: f64,
    /// Added cost occupying this worker's FIFO slot, excluding its queue.
    pub network_ms: f64,
    /// Expected return to foreground work on the same clock as `reserve`.
    pub foreground_at_ms: Option<f64>,
    pub guard_ms: f64,
    /// Caller-provided hard gate, e.g. power, connectivity or permission.
    pub available: bool,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub queue_ms: f64,
    pub service_ms: f64,
    pub finish_ms: f64,
    pub blocker: Option<&'static str>,
    /// Running and waiting jobs before this decision.
    pub pending: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    /// Worker index, or None if neither accepts this request.
    pub selected: Option<usize>,
    pub routes: [Route; 2],
}

#[derive(Debug)]
struct Reservation {
    id: usize,
    submitted_ms: f64,
    service_ms: f64,
}

#[derive(Debug, Default)]
struct Lane {
    jobs: VecDeque<Reservation>,
    released_ms: f64,
}

fn valid(ms: f64) -> bool {
    ms.is_finite() && ms >= 0.0
}

fn advance(start: f64, duration: f64) -> Result<f64, String> {
    let end = start + duration;
    if !valid(end) || (duration > 0.0 && end <= start) {
        return Err("Timing outside numeric range".into());
    }
    Ok(end)
}

impl Lane {
    fn route(&self, now_ms: f64, offer: Offer) -> Result<Route, String> {
        if !valid(offer.compute_ms)
            || (offer.available && offer.compute_ms == 0.0)
            || !valid(offer.network_ms)
            || !valid(offer.guard_ms)
            || offer.foreground_at_ms.is_some_and(|t| !valid(t))
        {
            return Err("Invalid worker offer".into());
        }

        // Rebase on the previous job's observed release. A delayed completion
        // notice cannot make its successor start before that job was submitted.
        let mut ready = self.released_ms;
        let mut overdue = false;
        for (index, job) in self.jobs.iter().enumerate() {
            ready = advance(ready.max(job.submitted_ms), job.service_ms)?;
            if index == 0 && ready <= now_ms {
                // Never free a reservation on a timer. Remaining time is
                // unknown, so the displayed wait is only a lower bound.
                overdue = true;
                ready = now_ms;
            }
        }
        let start = ready.max(now_ms);
        let service_ms = advance(offer.compute_ms, offer.network_ms)?;
        let finish_ms = advance(start, service_ms)?;
        let blocker = if !offer.available {
            Some("UNAVAILABLE")
        } else if offer.foreground_at_ms.is_some_and(|t| now_ms >= t) {
            Some("FOREGROUND")
        } else if overdue {
            Some("OVERRUN")
        } else if let Some(at) = offer.foreground_at_ms {
            (advance(finish_ms, offer.guard_ms)? > at).then_some("DRAIN")
        } else {
            None
        };
        Ok(Route {
            queue_ms: start - now_ms,
            service_ms,
            finish_ms,
            blocker,
            pending: self.jobs.len(),
        })
    }
}

#[derive(Debug, Default)]
pub struct Board {
    lanes: [Lane; 2],
    observed_ms: f64,
}

impl Board {
    /// Compare and commit in one operation. Equal costs prefer A. A blocked
    /// request acquires no slot and may be retried after a completion.
    pub fn reserve(
        &mut self,
        job: usize,
        now_ms: f64,
        offers: [Offer; 2],
    ) -> Result<Decision, String> {
        if !valid(now_ms) || now_ms < self.observed_ms {
            return Err("Invalid or non-monotonic decision time".into());
        }
        if self
            .lanes
            .iter()
            .any(|lane| lane.jobs.iter().any(|r| r.id == job))
        {
            return Err("Job already reserved".into());
        }
        let routes = [
            self.lanes[0].route(now_ms, offers[0])?,
            self.lanes[1].route(now_ms, offers[1])?,
        ];
        let selected = (0..2)
            .filter(|&i| routes[i].blocker.is_none())
            .min_by(|&i, &j| routes[i].finish_ms.total_cmp(&routes[j].finish_ms));
        self.observed_ms = now_ms;
        if let Some(worker) = selected {
            self.lanes[worker].jobs.push_back(Reservation {
                id: job,
                submitted_ms: now_ms,
                service_ms: routes[worker].service_ms,
            });
        }
        Ok(Decision { selected, routes })
    }

    /// Release the FIFO head on success or failure. Each worker's notices
    /// must arrive in order. Across workers they may arrive asynchronously.
    pub fn finish(&mut self, worker: usize, job: usize, finished_ms: f64) -> Result<(), String> {
        let lane = self.lanes.get_mut(worker).ok_or("Unknown worker")?;
        let head = lane.jobs.front().ok_or("No outstanding reservation")?;
        if head.id != job {
            return Err("Completion does not match the FIFO head".into());
        }
        if !valid(finished_ms) || finished_ms < lane.released_ms.max(head.submitted_ms) {
            return Err("Invalid completion time".into());
        }
        lane.jobs.pop_front();
        lane.released_ms = finished_ms;
        self.observed_ms = self.observed_ms.max(finished_ms);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(compute_ms: f64) -> Offer {
        Offer {
            compute_ms,
            network_ms: 0.0,
            foreground_at_ms: None,
            guard_ms: 0.0,
            available: true,
        }
    }

    #[test]
    fn a_burst_reserves_the_current_job_and_the_queue_immediately() {
        let mut b = Board::default();
        let pair = [
            offer(50.0),
            Offer {
                network_ms: 5.0,
                ..offer(30.0)
            },
        ];
        let one = b.reserve(1, 0.0, pair).unwrap();
        assert_eq!(one.selected, Some(1));
        assert_eq!(one.routes[1].service_ms, 35.0);
        let two = b.reserve(2, 0.0, pair).unwrap();
        assert_eq!(two.selected, Some(0));
        assert_eq!(two.routes[1].finish_ms, 70.0);
        let three = b.reserve(3, 5.0, pair).unwrap();
        assert_eq!(three.selected, Some(1));
        assert_eq!(three.routes[1].queue_ms, 30.0);
        let four = b.reserve(4, 5.0, pair).unwrap();
        assert_eq!(four.routes[1].pending, 2);
        assert_eq!(four.routes[1].queue_ms, 65.0);
        assert_eq!(four.selected, Some(0));
    }

    #[test]
    fn late_notifications_rebase_waiting_work_on_actual_completion() {
        let mut b = Board::default();
        let pair = [offer(100.0), offer(10.0)];
        b.reserve(1, 0.0, pair).unwrap();
        b.reserve(2, 5.0, pair).unwrap();
        // The first job ended before #2 was submitted.
        b.finish(1, 1, 2.0).unwrap();
        let third = b.reserve(3, 6.0, pair).unwrap();
        assert_eq!(third.routes[1].queue_ms, 9.0);
        // A late completion shifts #3 later than originally forecast.
        b.finish(1, 2, 18.0).unwrap();
        let fourth = b.reserve(4, 20.0, pair).unwrap();
        assert_eq!(fourth.routes[1].queue_ms, 8.0);
    }

    #[test]
    fn predicted_foreground_hands_off_new_work_and_drains_old_work() {
        let mut b = Board::default();
        let short_loan = Offer {
            foreground_at_ms: Some(70.0),
            guard_ms: 10.0,
            ..offer(30.0)
        };
        let pair = [offer(150.0), short_loan];
        assert_eq!(b.reserve(1, 0.0, pair).unwrap().selected, Some(1));
        // Exact budget fit including the guard is safe to schedule.
        assert_eq!(b.reserve(2, 0.0, pair).unwrap().selected, Some(1));
        let third = b.reserve(3, 0.0, pair).unwrap();
        assert_eq!(third.selected, Some(0));
        assert_eq!(third.routes[1].blocker, Some("DRAIN"));
        b.finish(1, 1, 25.0).unwrap();
        b.finish(1, 2, 55.0).unwrap();
        let fourth = b.reserve(4, 55.0, pair).unwrap();
        assert_eq!(fourth.routes[1].pending, 0);
        assert_eq!(fourth.routes[1].blocker, Some("DRAIN"));
        let fifth = b.reserve(5, 70.0, pair).unwrap();
        assert_eq!(fifth.routes[1].blocker, Some("FOREGROUND"));
    }

    #[test]
    fn two_unavailable_workers_do_not_create_phantom_reservations() {
        let mut b = Board::default();
        let offline = Offer {
            available: false,
            ..offer(0.0)
        };
        let first = b.reserve(1, 0.0, [offline; 2]).unwrap();
        assert_eq!(first.selected, None);
        assert!(first
            .routes
            .iter()
            .all(|r| r.blocker == Some("UNAVAILABLE")));
        let retry = b.reserve(1, 1.0, [offer(15.0); 2]).unwrap();
        assert_eq!(retry.selected, Some(0));
        let report = serde_json::to_value(retry).unwrap();
        assert_eq!(report["routes"][0]["finishMs"], 16.0);
        assert_eq!(report["routes"][0]["pending"], 0);
    }

    #[test]
    fn overrun_blocks_dispatch_until_acknowledged() {
        let mut b = Board::default();
        let pair = [offer(10.0); 2];
        b.reserve(1, 0.0, pair).unwrap();
        b.reserve(2, 0.0, pair).unwrap();
        let blocked = b.reserve(3, 12.0, pair).unwrap();
        assert_eq!(blocked.selected, None);
        assert!(blocked.routes.iter().all(|r| r.blocker == Some("OVERRUN")));
        b.finish(1, 2, 14.0).unwrap();
        assert_eq!(b.reserve(3, 14.0, pair).unwrap().selected, Some(1));
        b.finish(0, 1, 13.0).unwrap();
    }

    #[test]
    fn invalid_telemetry_and_wrong_callbacks_leave_the_board_intact() {
        let mut b = Board::default();
        let pair = [offer(5.0), offer(20.0)];
        for bad in [-1.0, f64::NAN, f64::INFINITY] {
            assert!(b.reserve(1, bad, pair).is_err());
            assert!(b.reserve(1, 0.0, [offer(5.0), offer(bad)]).is_err());
        }
        let overflow = Offer {
            network_ms: f64::MAX,
            ..offer(f64::MAX)
        };
        assert!(b.reserve(1, 0.0, [overflow; 2]).is_err());
        b.reserve(1, 1.0, pair).unwrap();
        assert!(b.reserve(2, 0.0, pair).is_err());
        assert!(b.reserve(1, 1.0, pair).is_err());
        b.reserve(2, 1.0, pair).unwrap();
        assert!(b.finish(2, 1, 4.0).is_err());
        assert!(b.finish(0, 2, 4.0).is_err());
        assert!(b.finish(0, 1, 0.0).is_err());
        b.finish(0, 1, 4.0).unwrap();
        assert!(b.finish(0, 1, 5.0).is_err());
        b.finish(0, 2, 8.0).unwrap();
    }
}
