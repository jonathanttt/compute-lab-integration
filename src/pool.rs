//! Two persistent, independent FIFO lanes for the duration of one experiment.
//! All timings here are local wall times. Simulated links belong to the caller.
use crate::backend::{Completion, Worker};
use crate::scheduler;
use serde::Serialize;
use std::cell::RefCell;
use std::collections::HashSet;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, Sender, TryRecvError},
    Arc,
};
use std::thread::{self, JoinHandle};
use std::time::Instant;

const THREADS: [usize; 2] = [2, 6];
const CALIBRATION: &str = "請依序列出從 1 到 30 的整數，用逗號分隔。";
const CALIBRATION_LIMIT: u32 = 16;
// Includes the running request and completed responses still awaiting pickup.
const MAX_PENDING_PER_WORKER: usize = 64;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub threads: usize,
    pub load_ms: f64,
    pub health_ms: [Option<f64>; 8],
    pub calibration_ms: f64,
    pub calibration_tokens: u32,
    pub decode_ms: f64,
    pub jitter_ms: f64,
}

pub struct Outcome {
    pub worker: usize,
    pub id: usize,
    /// From admission to the point the worker starts handling this request.
    pub queue_ms: f64,
    /// From admission through response validation, including queue time.
    pub elapsed_ms: f64,
    pub result: Result<Completion, String>,
}

struct Request {
    id: usize,
    prompt: String,
    budget: u32,
    admitted: Instant,
}

pub struct Pool {
    pub profiles: [Profile; 2],
    inputs: Vec<Sender<Request>>,
    results: Receiver<Outcome>,
    threads: Vec<JoinHandle<Result<(), String>>>,
    pending: RefCell<[HashSet<usize>; 2]>,
    stopped: Arc<AtomicBool>,
}

// The coordinator owns admission and result pickup. Only the dedicated lane
// thread touches its llama-server once the two calibrations are complete.
trait Engine: Send + 'static {
    fn probe(&self) -> Result<f64, String>;
    fn infer(&self, prompt: &str, budget: u32) -> Result<Completion, String>;
    fn stop(&mut self) -> Result<(), String>;
}

impl Engine for Worker {
    fn probe(&self) -> Result<f64, String> {
        self.health_ms()
    }
    fn infer(&self, prompt: &str, budget: u32) -> Result<Completion, String> {
        self.chat(prompt, budget)
    }
    fn stop(&mut self) -> Result<(), String> {
        self.shutdown()
    }
}

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

impl Pool {
    pub fn start(server: &Path, model: &Path) -> Result<Self, String> {
        let load = |threads| {
            let start = Instant::now();
            Worker::spawn(server, model, threads).map(|worker| (worker, ms(start)))
        };
        // Worker::drop also reaps any children started before a setup failure.
        Self::launch([load(THREADS[0])?, load(THREADS[1])?])
    }

    fn launch<E: Engine>(workers: [(E, f64); 2]) -> Result<Self, String> {
        let mut probes = [[None; 8]; 2];
        for round in 0..8 {
            for (samples, (engine, _)) in probes.iter_mut().zip(&workers) {
                samples[round] = engine.probe().ok();
            }
        }
        let calibrate = |lane: usize| -> Result<Profile, String> {
            let (engine, load_ms) = &workers[lane];
            let warm = engine.infer(CALIBRATION, CALIBRATION_LIMIT)?;
            let score = scheduler::assess(
                &probes[lane],
                warm.wall_ms,
                warm.decode_ms,
                warm.tokens,
                CALIBRATION_LIMIT,
            )?;
            Ok(Profile {
                threads: THREADS[lane],
                load_ms: *load_ms,
                health_ms: probes[lane],
                calibration_ms: warm.wall_ms,
                calibration_tokens: warm.tokens,
                decode_ms: warm.decode_ms,
                jitter_ms: score.jitter_ms,
            })
        };
        // Calibrate one at a time before accepting any concurrent work.
        let profiles = [calibrate(0)?, calibrate(1)?];
        let (output, results) = mpsc::channel();
        let mut pool = Self {
            profiles,
            inputs: Vec::new(),
            results,
            threads: Vec::new(),
            pending: RefCell::default(),
            stopped: Arc::new(AtomicBool::new(false)),
        };
        for (lane, (engine, _)) in workers.into_iter().enumerate() {
            let (tx, rx) = mpsc::channel();
            let output = output.clone();
            let stopped = Arc::clone(&pool.stopped);
            let handle = thread::Builder::new()
                .name(format!("cpu-lane-{lane}"))
                .spawn(move || serve(lane, engine, rx, output, stopped))
                .map_err(|_| "Could not start CPU lane")?;
            pool.inputs.push(tx);
            pool.threads.push(handle);
        }
        Ok(pool)
    }

    /// Nonblocking admission. An ID can be reused only after picking up its result.
    pub fn submit(
        &self,
        worker: usize,
        id: usize,
        prompt: &str,
        budget: u32,
    ) -> Result<(), String> {
        let queue = self
            .inputs
            .get(worker)
            .ok_or("Unknown or closed CPU lane")?;
        if self.stopped.load(Ordering::Acquire) {
            return Err("CPU pool unavailable".into());
        }
        if prompt.trim().is_empty() || prompt.len() > 1536 || !(1..=2048).contains(&budget) {
            return Err("Invalid CPU task prompt or token budget".into());
        }
        let mut pending = self.pending.borrow_mut();
        if pending.iter().any(|set| set.contains(&id)) {
            return Err("Duplicate pending task ID".into());
        }
        // Bound both directions of the channel, even when the caller is slow
        // to receive. Neither worker has to block on the other worker's output.
        if pending[worker].len() >= MAX_PENDING_PER_WORKER {
            return Err("CPU lane full".into());
        }
        queue
            .send(Request {
                id,
                prompt: prompt.to_owned(),
                budget,
                admitted: Instant::now(),
            })
            .map_err(|_| "CPU lane disconnected")?;
        pending[worker].insert(id);
        Ok(())
    }

    fn empty(&self) -> bool {
        self.pending.borrow().iter().all(HashSet::is_empty)
    }

    fn collect(&self, result: Outcome) -> Outcome {
        self.pending.borrow_mut()[result.worker].remove(&result.id);
        result
    }

    /// Whichever lane finishes first. The caller must have outstanding work.
    pub fn recv(&self) -> Result<Outcome, String> {
        if self.empty() {
            return Err("No pending CPU tasks".into());
        }
        let outcome = self.results.recv().map_err(|_| "CPU pool disconnected")?;
        Ok(self.collect(outcome))
    }

    pub fn try_recv(&self) -> Result<Option<Outcome>, String> {
        match self.results.try_recv() {
            Ok(result) => Ok(Some(self.collect(result))),
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) if self.empty() => Ok(None),
            Err(TryRecvError::Disconnected) => Err("CPU pool disconnected".into()),
        }
    }

    /// Stop admission, drain accepted jobs and join both lanes even on error.
    /// Any yet-unread results can still be retrieved after shutdown.
    pub fn shutdown(&mut self) -> Result<(), String> {
        self.inputs.clear();
        let mut status = Ok(());
        for handle in self.threads.drain(..) {
            let result = handle
                .join()
                .unwrap_or_else(|_| Err("CPU lane panicked".into()));
            status = status.and(result);
        }
        status
    }
}

impl Drop for Pool {
    fn drop(&mut self) {
        // On an early return, do not start inference on abandoned requests.
        self.stopped.store(true, Ordering::Release);
        let _ = self.shutdown();
    }
}

fn serve<E: Engine>(
    worker: usize,
    mut engine: E,
    rx: Receiver<Request>,
    tx: Sender<Outcome>,
    stopped: Arc<AtomicBool>,
) -> Result<(), String> {
    for job in rx {
        let queue_ms = ms(job.admitted);
        let result = if stopped.load(Ordering::Acquire) {
            Err("Cancelled after CPU pool failure".into())
        } else {
            // Retire both lanes after a failed comparison. Catching an engine
            // panic here lets the other lane's sender stay alive without
            // stranding a caller waiting on the failed request.
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                engine.infer(&job.prompt, job.budget)
            }))
            .unwrap_or_else(|_| Err("CPU inference panicked".into()))
        };
        if result.is_err() {
            stopped.store(true, Ordering::Release);
        }
        let outcome = Outcome {
            worker,
            id: job.id,
            queue_ms,
            elapsed_ms: ms(job.admitted),
            result,
        };
        if tx.send(outcome).is_err() {
            break;
        }
    }
    engine.stop()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::time::Duration;

    #[derive(Default)]
    struct Fake {
        probes: Cell<usize>,
        missed: usize,
        gate: Option<(Sender<()>, Receiver<()>)>,
        stopped: Arc<AtomicBool>,
        fail_cleanup: bool,
    }

    impl Engine for Fake {
        fn probe(&self) -> Result<f64, String> {
            let n = self.probes.get() + 1;
            self.probes.set(n);
            if n <= self.missed {
                Err("missed probe".into())
            } else {
                Ok(n as f64)
            }
        }

        fn infer(&self, prompt: &str, budget: u32) -> Result<Completion, String> {
            if prompt == CALIBRATION {
                assert_eq!(self.probes.get(), 8);
                assert_eq!(budget, 16);
            }
            if prompt == "hold" {
                let (began, resume) = self.gate.as_ref().unwrap();
                began.send(()).unwrap();
                resume
                    .recv_timeout(Duration::from_secs(5))
                    .map_err(|_| "gate timeout")?;
            }
            if prompt == "fail" {
                return Err("engine failure".into());
            }
            Ok(Completion {
                text: prompt.into(),
                tokens: budget,
                wall_ms: 30.0,
                prompt_ms: 10.0,
                decode_ms: 20.0,
                finish: "length".into(),
            })
        }

        fn stop(&mut self) -> Result<(), String> {
            self.stopped.store(true, Ordering::Release);
            if self.fail_cleanup {
                return Err("stop failed".into());
            }
            Ok(())
        }
    }

    fn pair(a: Fake, b: Fake) -> Result<Pool, String> {
        Pool::launch([(a, 15.0), (b, 25.0)])
    }

    #[test]
    fn startup_probes_and_validates_both_lanes() {
        let faulty = |missed| Fake {
            missed,
            ..Fake::default()
        };
        assert!(pair(Fake::default(), faulty(2)).is_err());
        let pool = pair(faulty(1), Fake::default()).unwrap();
        let [a, b] = &pool.profiles;
        assert_eq!((a.threads, b.threads), (2, 6));
        assert_eq!(a.health_ms[0], None);
        assert_eq!(a.jitter_ms, 3.0);
        assert_eq!(b.load_ms, 25.0);
        assert_eq!(b.calibration_tokens, 16);
    }

    #[test]
    fn busy_lane_is_fifo_and_does_not_block_another_lane() {
        let (began, started) = mpsc::channel();
        let (release, resume) = mpsc::channel();
        let slow = Fake {
            gate: Some((began, resume)),
            ..Fake::default()
        };
        let mut pool = pair(slow, Fake::default()).unwrap();
        pool.submit(0, 1, "hold", 16).unwrap();
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        pool.submit(0, 2, "next", 16).unwrap();
        assert!(pool.try_recv().unwrap().is_none());
        assert!(pool.submit(1, 1, "duplicate", 16).is_err());
        pool.submit(1, 3, "free", 32).unwrap();
        let first = pool.recv().unwrap();
        assert_eq!((first.worker, first.id), (1, 3));
        assert_eq!(first.result.unwrap().tokens, 32);
        release.send(()).unwrap();
        pool.shutdown().unwrap();
        for (id, text) in [(1, "hold"), (2, "next")] {
            let done = pool.try_recv().unwrap().unwrap();
            assert_eq!((done.worker, done.id), (0, id));
            assert!(done.queue_ms >= 0.0 && done.elapsed_ms >= done.queue_ms);
            assert_eq!(done.result.unwrap().text, text);
        }
        assert!(pool.try_recv().unwrap().is_none());
        assert!(pool.submit(0, 1, "closed", 16).is_err());
        pool.shutdown().unwrap();
    }

    #[test]
    fn capacity_covers_uncollected_results_and_reopens_after_pickup() {
        let pool = pair(Fake::default(), Fake::default()).unwrap();
        assert!(pool.recv().is_err());
        assert!(pool.submit(2, 0, "unknown", 16).is_err());
        assert!(pool.submit(0, 0, " ", 16).is_err());
        assert!(pool.submit(0, 0, "budget", 0).is_err());
        for id in 0..MAX_PENDING_PER_WORKER {
            pool.submit(0, id, "item", 16).unwrap();
        }
        assert!(pool.submit(0, 99, "full", 16).is_err());
        assert_eq!(pool.recv().unwrap().id, 0);
        pool.submit(0, 0, "reused ID", 16).unwrap();
    }

    #[test]
    fn failed_comparison_stops_admission_and_drop_joins_both_lanes() {
        let (a, b) = (Fake::default(), Fake::default());
        let stopped = [a.stopped.clone(), b.stopped.clone()];
        let pool = pair(a, b).unwrap();
        pool.submit(0, 1, "fail", 16).unwrap();
        assert_eq!(
            pool.recv().unwrap().result.err().as_deref(),
            Some("engine failure")
        );
        assert!(pool.submit(1, 2, "after failure", 16).is_err());
        drop(pool);
        assert!(stopped.iter().all(|s| s.load(Ordering::Acquire)));
    }

    #[test]
    fn shutdown_attempts_both_stops_even_if_the_first_fails() {
        let bad = Fake {
            fail_cleanup: true,
            ..Fake::default()
        };
        let good = Fake::default();
        let stopped = good.stopped.clone();
        let mut pool = pair(bad, good).unwrap();
        assert!(pool.shutdown().is_err());
        assert!(stopped.load(Ordering::Acquire));
    }
}
