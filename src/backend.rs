//! One local llama.cpp process per CPU profile. No remote endpoint or shell.
use serde_json::{json, Value};
use std::io::Read;
use std::net::{Ipv4Addr, TcpListener};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const STARTUP: Duration = Duration::from_secs(90);
const PROBE: Duration = Duration::from_secs(2);
const GENERATE: Duration = Duration::from_secs(120);
const MAX_BODY: u64 = 1024 * 1024;

pub struct Worker {
    child: Child,
    http: ureq::Agent,
    base: String,
    alias: String,
    #[cfg(windows)]
    job: windows::Job,
}

pub struct Completion {
    pub text: String,
    pub tokens: u32,
    pub wall_ms: f64,
    pub prompt_ms: f64,
    pub decode_ms: f64,
    pub finish: String,
}

impl Worker {
    pub fn spawn(binary: &Path, model: &Path, threads: usize) -> Result<Self, String> {
        if threads == 0 || !binary.is_file() || !model.is_file() {
            return Err("Expected a local llama-server, a GGUF file and a CPU thread count".into());
        }
        let binary = std::path::absolute(binary).map_err(|_| "Invalid llama-server path")?;
        let model = std::path::absolute(model).map_err(|_| "Invalid GGUF path")?;
        let model = model.to_str().ok_or("Expected a UTF-8 GGUF path")?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(|_| "Could not reserve a loopback port")?;
        let port = listener
            .local_addr()
            .map_err(|_| "No loopback address")?
            .port();
        let alias = format!("cpu-{}-{port}", std::process::id());
        let threads = threads.to_string();
        let mut cmd = Command::new(binary);
        cmd.args(["--host", "127.0.0.1", "--port", &port.to_string()])
            .args(["-m", model, "--alias", &alias, "--offline"])
            .args(["--device", "none", "-ngl", "0", "-c", "2048", "-np", "1"])
            .args(["-t", &threads, "-tb", &threads, "--no-webui", "--no-slots"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // An inherited setting must not change the bind address, model, or device.
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy().to_ascii_uppercase();
            if name.starts_with("LLAMA_")
                || matches!(name.as_str(), "HF_TOKEN" | "MTMD_BACKEND_DEVICE")
            {
                cmd.env_remove(key);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let http = ureq::AgentBuilder::new()
            .try_proxy_from_env(false)
            .redirects(0)
            .timeout_connect(Duration::from_millis(500))
            .build();
        // llama-server binds its own socket. Verify both the child and its alias
        // after the handoff, before allowing the caller to send a prompt.
        #[cfg(windows)]
        let job = windows::Job::new()?;
        drop(listener);
        let mut worker = Self {
            child: cmd.spawn().map_err(|_| "Could not start llama-server")?,
            http,
            base: format!("http://127.0.0.1:{port}"),
            alias,
            #[cfg(windows)]
            job,
        };
        #[cfg(windows)]
        worker.job.attach(&worker.child)?;
        worker.wait_ready(model)?;
        Ok(worker)
    }

    fn check_running(&mut self) -> Result<(), String> {
        match self.child.try_wait() {
            Ok(None) => Ok(()),
            Ok(Some(_)) => Err("llama-server exited. Check the build, GGUF and CPU support".into()),
            Err(_) => Err("Could not check llama-server status".into()),
        }
    }

    fn wait_ready(&mut self, model: &str) -> Result<(), String> {
        let deadline = Instant::now() + STARTUP;
        let remaining = || deadline.saturating_duration_since(Instant::now());
        while !remaining().is_zero() {
            self.check_running()?;
            let probe = self
                .http
                .get(&format!("{}/health", self.base))
                .timeout(PROBE.min(remaining()));
            match probe.call() {
                // Connection refused before bind, HTTP 503 while loading weights.
                Err(ureq::Error::Transport(_) | ureq::Error::Status(503, _)) => {
                    std::thread::sleep(Duration::from_millis(100).min(remaining()));
                }
                result => {
                    check_health(read_json(result)?)?;
                    let props = self
                        .http
                        .get(&format!("{}/props", self.base))
                        .timeout(PROBE.min(remaining()));
                    check_model(&read_json(props.call())?, model, &self.alias)?;
                    if remaining().is_zero() {
                        break;
                    }
                    return self.check_running();
                }
            }
        }
        Err("Timed out waiting for the CPU worker to load".into())
    }

    pub fn health_ms(&self) -> Result<f64, String> {
        let request = self
            .http
            .get(&format!("{}/health", self.base))
            .timeout(PROBE);
        let start = Instant::now();
        check_health(read_json(request.call())?)?;
        Ok(start.elapsed().as_secs_f64() * 1000.0)
    }

    pub fn chat(&self, prompt: &str, max_tokens: u32) -> Result<Completion, String> {
        if prompt.trim().is_empty() || !(1..=2048).contains(&max_tokens) {
            return Err("Expected a prompt and a positive token limit within context".into());
        }
        let request = self
            .http
            .post(&format!("{}/v1/chat/completions", self.base))
            .timeout(GENERATE);
        let payload = json!({
            "model": self.alias,
            "messages": [{"role": "user", "content": prompt}],
            "temperature": 0,
            "stream": false,
            "cache_prompt": false,
            "max_tokens": max_tokens
        });
        let start = Instant::now();
        let body = read_json(request.send_json(payload))?;
        let wall_ms = start.elapsed().as_secs_f64() * 1000.0;
        parse_completion(&body, &self.alias, max_tokens, wall_ms)
    }

    pub fn shutdown(&mut self) -> Result<(), String> {
        // Child caches its exit status, including on repeated shutdown calls.
        if self
            .child
            .try_wait()
            .map_err(|_| "Could not check CPU worker")?
            .is_none()
            && self.child.kill().is_err()
            && self.child.try_wait().ok().flatten().is_none()
        {
            return Err("Could not stop CPU worker".into());
        }
        self.child.wait().map_err(|_| "Could not reap CPU worker")?;
        Ok(())
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

// Ctrl+C or a forced parent exit can bypass Rust destructors. Windows closes
// our unique job handle on exit, terminating only this job's process tree.
#[cfg(windows)]
mod windows {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::Child;
    use std::ptr::null;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub(super) struct Job(OwnedHandle);

    impl Job {
        pub(super) fn new() -> Result<Self, String> {
            // SAFETY: Both parameters are optional. A null security descriptor
            // creates a non-inheritable handle and the unnamed job is new.
            let raw = unsafe { CreateJobObjectW(null(), null()) };
            if raw.is_null() {
                return Err("Could not create a private Windows job".into());
            }
            // SAFETY: The non-null job handle is transferred exactly once.
            let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
            // SAFETY: the Win32 structure contains only integers and accounting
            // counters. Zero initializes all unused limit flags and fields.
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: The class, pointer and byte count refer to the same live
            // structure. Windows copies the settings during this call.
            let ok = unsafe {
                SetInformationJobObject(
                    handle.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    std::ptr::from_ref(&limits).cast(),
                    std::mem::size_of_val(&limits) as u32,
                )
            };
            if ok == 0 {
                return Err("Could not configure Windows worker cleanup".into());
            }
            Ok(Self(handle))
        }

        pub(super) fn attach(&self, child: &Child) -> Result<(), String> {
            // SAFETY: Both handles are borrowed and remain live for the call.
            let ok =
                unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) };
            if ok == 0 {
                return Err("Could not attach CPU worker to the Windows job".into());
            }
            Ok(())
        }
    }
}

// A server error body can include the prompt, a model path or a stack trace.
// Return only locally defined diagnostics and numeric HTTP status codes.
fn read_json(result: Result<ureq::Response, ureq::Error>) -> Result<Value, String> {
    let response = match result {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) => return Err(format!("llama-server HTTP {code}")),
        Err(ureq::Error::Transport(_)) => return Err("CPU worker unreachable or timed out".into()),
    };
    if response.status() != 200 {
        return Err(format!("llama-server HTTP {}", response.status()));
    }
    if !response
        .content_type()
        .trim()
        .eq_ignore_ascii_case("application/json")
    {
        return Err("Expected a JSON response from llama-server".into());
    }
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_BODY + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Failed to read llama-server response within timeout")?;
    if bytes.len() as u64 > MAX_BODY {
        return Err("Oversized llama-server response".into());
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid llama-server JSON")?;
    if !body.is_object() || body.get("error").is_some() {
        return Err("Unexpected or failed llama-server response".into());
    }
    Ok(body)
}

fn check_health(body: Value) -> Result<(), String> {
    if body["status"] != "ok" {
        return Err("CPU worker not ready".into());
    }
    Ok(())
}

fn check_model(props: &Value, model: &str, alias: &str) -> Result<(), String> {
    if props["model_path"] != model || props["model_alias"] != alias {
        return Err("CPU worker reported a different model or alias".into());
    }
    Ok(())
}

fn parse_completion(
    body: &Value,
    alias: &str,
    max_tokens: u32,
    wall_ms: f64,
) -> Result<Completion, String> {
    if body["model"] != alias || body["object"] != "chat.completion" {
        return Err("Unexpected model or chat response type".into());
    }
    let choices = body["choices"].as_array().ok_or("Missing chat choices")?;
    let [choice] = choices.as_slice() else {
        return Err("Expected exactly one chat choice".into());
    };
    let finish = choice["finish_reason"]
        .as_str()
        .ok_or("Missing finish reason")?;
    if !matches!(finish, "stop" | "length") || choice["message"]["role"] != "assistant" {
        return Err("Unexpected finish reason or role".into());
    }
    let text = choice["message"]["content"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("Empty assistant reply")?;
    let usage = &body["usage"];
    let tokens = usage["completion_tokens"]
        .as_u64()
        .filter(|n| (1..=u64::from(max_tokens)).contains(n))
        .ok_or("Invalid completion token count")?;
    let prompt = usage["prompt_tokens"]
        .as_u64()
        .filter(|&n| n > 0)
        .ok_or("Invalid prompt token count")?;
    let total = prompt.checked_add(tokens).ok_or("Token count overflow")?;
    let timings = &body["timings"];
    if usage["total_tokens"] != total || timings["predicted_n"] != tokens {
        return Err("Inconsistent llama-server token counts".into());
    }
    let duration = |key: &str| {
        timings[key]
            .as_f64()
            .filter(|ms| ms.is_finite() && *ms >= 0.0)
            .ok_or("Missing or invalid llama-server timing")
    };
    Ok(Completion {
        text: text.to_owned(),
        tokens: tokens as u32,
        wall_ms,
        prompt_ms: duration("prompt_ms")?,
        decode_ms: duration("predicted_ms")?,
        finish: finish.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply() -> Value {
        json!({
            "model":"test", "object":"chat.completion",
            "choices":[{"finish_reason":"stop", "message":{"role":"assistant","content":"台北"}}],
            "usage":{"completion_tokens":2,"prompt_tokens":20,"total_tokens":22},
            "timings":{"prompt_ms":12.5,"predicted_ms":4.0,"predicted_n":2}
        })
    }

    #[test]
    fn verifies_worker_identity_before_sending_prompts() {
        let props = json!({"model_path":"a.gguf","model_alias":"cpu-a"});
        assert!(check_model(&props, "a.gguf", "cpu-a").is_ok());
        assert!(check_model(&props, "b.gguf", "cpu-a").is_err());
        assert!(check_model(&props, "a.gguf", "cpu-b").is_err());
        assert!(check_health(json!({"status":"loading"})).is_err());
    }

    #[test]
    fn preserves_stop_vs_length_and_distinct_timings() {
        let mut body = reply();
        for reason in ["stop", "length"] {
            body["choices"][0]["finish_reason"] = json!(reason);
            let result = parse_completion(&body, "test", 2, 19.0).unwrap();
            assert_eq!(result.finish, reason);
            assert_eq!(result.text, "台北");
            assert_eq!(result.tokens, 2);
            assert_eq!(
                (result.wall_ms, result.prompt_ms, result.decode_ms),
                (19.0, 12.5, 4.0)
            );
        }
    }

    #[test]
    fn rejects_malformed_or_inconsistent_completions() {
        assert!(parse_completion(&reply(), "test", 1, 0.0).is_err());
        for (field, bad) in [
            ("/model", json!("wrong")),
            ("/choices/0/finish_reason", json!("tool_calls")),
            ("/choices/0/message/role", json!("user")),
            ("/choices/0/message/content", json!("  \n ")),
            ("/usage/completion_tokens", json!(0)),
            ("/usage/completion_tokens", json!(1.5)),
            ("/usage/total_tokens", json!(21)),
            ("/timings/predicted_n", json!(3)),
            ("/timings/predicted_ms", json!(-1.0)),
            ("/timings/prompt_ms", Value::Null),
        ] {
            let mut body = reply();
            *body.pointer_mut(field).unwrap() = bad;
            assert!(parse_completion(&body, "test", 2, 1.0).is_err(), "{field}");
        }
    }

    #[test]
    fn rejects_redirects_non_json_and_private_error_details() {
        for (code, kind, data) in [
            (302, "application/json", "{}"),
            (200, "text/plain", "{}"),
            (200, "application/json", "private"),
            (200, "application/json", r#"{"error":"private"}"#),
        ] {
            let raw = format!("HTTP/1.1 {code} Test\r\nContent-Type: {kind}\r\n\r\n{data}");
            let error = read_json(raw.parse()).unwrap_err();
            assert!(!error.contains("private"));
        }
    }

    #[test]
    fn accepts_json_with_charset_but_bounds_response_bytes() {
        let headers = "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n\r\n";
        let raw = format!("{headers}{}", reply());
        assert_eq!(read_json(raw.parse()).unwrap(), reply());
        let oversized = format!("{headers}{{}}{}", " ".repeat(MAX_BODY as usize));
        assert!(read_json(oversized.parse()).is_err());
    }
}
