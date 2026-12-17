import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runNative } from "./native.mjs";

const cli = (...args) => promisify(execFile)(process.execPath,
  [fileURLToPath(new URL("./native.mjs", import.meta.url)), "--ports", ...args]);

async function worker(t, fault, predictedMs = 4) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ path: req.url, method: req.method, body });
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (fault === "redirect") {
      res.writeHead(302, { location: "/redirect-target" });
      return res.end();
    }
    if (req.url === "/health") return res.end(JSON.stringify({ status: fault === "busy" ? "loading" : "ok" }));
    if (req.url === "/props")
      return res.end(JSON.stringify({ model_path: (fault === "other" ? "D" : "C") + ":\\private\\stories.gguf" }));
    const n = body.n_predict;
    if (fault === "final" && n === 24) {
      res.statusCode = 503;
      return res.end('{"error":"private"}');
    }
    const timings = fault === "timings" ? {} : {
      predicted_ms: predictedMs, predicted_n: n, debug_filename: "private",
    };
    res.end(JSON.stringify({ content: fault === "empty" ? "" : "fixture text", tokens_predicted: n, timings }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { port: server.address().port, calls };
}

test("one-worker CLI uses real HTTP fixtures and omits private paths", async t => {
  const host = await worker(t);
  const { stdout, stderr } = await cli(String(host.port));
  assert.equal(stderr, "");
  assert.doesNotMatch(stdout, /private/);
  const result = JSON.parse(stdout);
  assert.equal(result.deployment, "one-host");
  assert.equal(result.model, "stories.gguf");
  assert.equal(result.completion.tokens_predicted, 24);
  assert.equal(result.completion.content, "fixture text");
  assert.equal(result.selected, "near");
  assert.equal(result.forced, false);
  assert.deepEqual(host.calls.map(r => [r.method, r.path]), [
    ["GET", "/health"], ["GET", "/props"], ["POST", "/completion"], ["POST", "/completion"],
  ]);
  assert.deepEqual(host.calls.slice(2).map(r => r.body.n_predict), [8, 24]);
  for (const { body } of host.calls.slice(2)) {
    assert.equal(body.prompt, "Once upon a time");
    assert.equal(body.temperature, 0);
    assert.equal(body.stream, false);
    assert.equal(body.cache_prompt, false);
  }
});

test("rank both warm workers, send final once, and expose manual override", async t => {
  const near = await worker(t, null, 5000), far = await worker(t);
  const ports = [near.port, far.port];
  const result = await runNative({ ports });
  assert.equal(result.selected, "far");
  assert.equal(result.estimatedMs.far, result.workers[1].calibration.wallMs + 8);
  assert.equal(near.calls.length, 3);
  assert.equal(far.calls.length, 4);
  const override = JSON.parse((await cli(ports.join(","), "--prefer", "near")).stdout);
  assert.equal(override.recommended, "far");
  assert.equal(override.selected, "near");
  assert.equal(override.forced, true);
  assert.equal(near.calls.at(-1).body.n_predict, 24);
  assert.equal(far.calls.at(-1).body.n_predict, 8);
});

test("no generation if either model path differs, even with identical basenames", async t => {
  const a = await worker(t), b = await worker(t, "other");
  await assert.rejects(runNative({ ports: [a.port, b.port] }), /MODEL_MISMATCH/);
  assert.equal(a.calls.length + b.calls.length, 4);
});

test("never reroute a failed final request", async t => {
  const a = await worker(t), b = await worker(t, "final");
  await assert.rejects(cli([a.port, b.port].join(","), "--prefer", "far"), e => {
    assert.deepEqual(JSON.parse(e.stderr), { error: "HTTP_503", worker: "far" });
    return e.stdout === "" && e.code === 1;
  });
  assert.equal(a.calls.length, 3);
  assert.equal(b.calls.length, 4);
});

test("reject redirects, loading, malformed completions and missing timings", async t => {
  for (const [fault, message] of [
    ["redirect", /HTTP_302/], ["busy", /NOT_READY/],
    ["empty", /INVALID_COMPLETION/], ["timings", /INVALID_TIMINGS/],
  ]) {
    const host = await worker(t, fault);
    await assert.rejects(runNative({ ports: [host.port] }), message);
    assert.equal(host.calls.filter(r => r.path === "/redirect-target").length, 0);
  }
});

test("hostnames, duplicate ports, extra workers and invalid overrides fail before I/O", async () => {
  for (const ports of [[], [65536], ["localhost:18081"], [1, 2, 3], [8, 8]])
    await assert.rejects(runNative({ ports }), /INVALID_PORTS/);
  await assert.rejects(runNative({ ports: [10000], prefer: "far" }), /INVALID_PREFERENCE/);
  await assert.rejects(cli("127.0.0.1:1234"), e => JSON.parse(e.stderr).error === "INVALID_PORTS");
});
