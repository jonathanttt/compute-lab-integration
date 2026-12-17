// Usage: node check-plan.mjs <path-to-compiled-controller>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { plan } from "./vendor/network-aware-placement/placement.mjs";

const exe = process.argv[2];
if (!exe || process.argv.length !== 3) {
  console.error("Usage: node check-plan.mjs <path-to-compiled-controller>");
  process.exit(2);
}

// #5's example fixture. No live worker or model is required for these checks.
const job = { requestMB: 2, responseMB: 0.5, requiredGiB: 10 };
const near = {
  id: "near", trusted: true, capacityGiB: 12, rttMs: 2, upMbps: 1000,
  downMbps: 1000, queueMs: 180, coldMs: 0, computeMs: 60,
};
const far = {
  id: "far", trusted: true, capacityGiB: 16, rttMs: 24, upMbps: 200,
  downMbps: 400, queueMs: 0, coldMs: 0, computeMs: 24,
};

function run(input, workers) {
  const result = spawnSync(exe, ["plan"], {
    input: JSON.stringify({ job: input, workers }),
    encoding: "utf8", timeout: 10000, windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

const examples = [
  ["busy", job, [near, far]],
  ["tie keeps first", job, [{ ...near, queueMs: 56 }, far]],
  ["extra millisecond", job, [{ ...near, queueMs: 57 }, far]],
  ["slow upload", job, [near, { ...far, upMbps: 40 }]],
  ["slow download", job, [near, { ...far, downMbps: 20 }]],
  ["cold start", job, [near, { ...far, coldMs: 300 }]],
  ["asymmetric", { ...job, requestMB: 1 }, [{ ...far, upMbps: 8, downMbps: 16 }]],
  ["exact fit", job, [near, { ...far, capacityGiB: 10 }]],
  ["two blockers", job, [near, { ...far, trusted: false, capacityGiB: 9 }]],
  ["none eligible", { ...job, requiredGiB: 17 }, [near, far]],
  ["empty", job, []],
  ["third candidate", { ...job, requestMB: 0.125 }, [
    near, far, { ...far, id: "third", upMbps: 31.5, downMbps: 87.25, computeMs: 6 },
  ]],
];
for (const [name, input, workers] of examples) {
  const expected = plan(input, workers);
  const result = run(input, workers);
  assert.equal(result.status, 0, name + ": " + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), expected, name);
}

const invalid = [
  ["duplicate IDs", job, [near, near]],
  ["blank ID", job, [{ ...near, id: " " }]],
  ["zero bandwidth", job, [{ ...far, upMbps: 0 }]],
  ["negative time", job, [{ ...far, queueMs: -1 }]],
  ["negative size", { ...job, requestMB: -1 }, [near]],
  ["zero memory requirement", { ...job, requiredGiB: 0 }, [near]],
  ["overflow", { ...job, responseMB: Number.MAX_VALUE }, [near]],
];
for (const [name, input, workers] of invalid) {
  assert.throws(() => plan(input, workers), name);
  const result = run(input, workers);
  assert.notEqual(result.status, 0, name + " must be rejected by Rust");
}
console.log("JS/Rust placement parity passed:", examples.length, "plans,", invalid.length, "rejections.");
