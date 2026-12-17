import test from "node:test";
import assert from "node:assert/strict";
import { summarize } from "./preflight.mjs";

test("pick one GPU by free MiB and a separate negotiated link ceiling", () => {
  const smi = {status: 0, stdout:
    "NVIDIA A, 16000, 24576\r\nNVIDIA B, 17000, 20480\r\nNVIDIA C, N/A, 8192\r\n"};
  const result = summarize({ smi, speedsMbps: [100, 1000, -1, null], platform: "linux" });
  assert.equal(result.schema, "compute-lab.host.v1");
  assert.equal(new Date(result.capturedAt).toISOString(), result.capturedAt);
  assert.equal(result.ready, true);
  assert.equal(result.issue, null);
  assert.equal(result.gpuName, "NVIDIA B");
  assert.equal(result.freeMiB, 17000);
  assert.equal(result.totalMiB, 20480);
  assert.equal(result.linkMbps, 1000);
});

test("Windows code 43 outranks a command permission failure and other display errors", () => {
  const displays = [{ code: 10, name: "NVIDIA A" }, { code: 43, name: "NVIDIA B" }];
  for (const smi of [{status: 4}, {status: 0, stdout: "NVIDIA A, 4000, 8000"}]) {
    const r = summarize({ smi, displays, platform: "win32" });
    assert.equal(r.issue, "WINDOWS_CODE_43");
    assert.equal(r.ready, false);
    assert.equal(r.gpuName, "NVIDIA B");
    assert.equal(r.freeMiB, null);
    assert.equal(r.totalMiB, null);
  }
});

test("unknown data never becomes estimated VRAM or synthetic bandwidth", () => {
  for (const [smi, issue] of [
    [{status: 0, stdout: "NVIDIA A, [N/A], 8192"}, "VRAM_UNKNOWN"],
    [{status: 0, stdout: "NVIDIA A, 1025, 1024"}, "VRAM_UNKNOWN"],
    [{status: 0, stdout: ""}, "VRAM_UNKNOWN"],
    [{status: 4}, "NVIDIA_SMI_PERMISSION"],
    [{status: 9}, "NVIDIA_SMI_FAILED"],
    [{error: {code:"ENOENT"}}, "NVIDIA_SMI_MISSING"],
    [{error: {code:"ETIMEDOUT"}}, "NVIDIA_SMI_TIMEOUT"],
  ]) {
    const r = summarize({smi, platform:"linux"});
    assert.equal(r.issue, issue);
    assert.equal(r.ready, false);
    assert.equal(r.linkMbps, null);
    assert.equal(r.freeMiB, null);
  }
});

test("raw diagnostic messages and identifying fields never reach the JSON", () => {
  const r = summarize({
    platform: "win32",
    smi: {status: 4, stderr:"sensitive-value", stdout:"sensitive-value"},
    displays: [{name:"C:\\sensitive-value", code:0, deviceId:"sensitive-value"}],
    hostname:"sensitive-value", speedsMbps:["sensitive-value"],
  });
  assert.equal(r.gpuName, null);
  assert.doesNotMatch(JSON.stringify(r), /sensitive-value/);
  assert.deepEqual(Object.keys(r).sort(),
    ["schema","capturedAt","ready","gpuName","freeMiB","totalMiB","linkMbps","issue"].sort());
});

test("zero free memory is visible but does not imply admission", () => {
  const r = summarize({ smi:{status:0, stdout:"NVIDIA A, 0, 8192"}, platform:"linux" });
  assert.equal(r.ready, true);
  assert.equal(r.freeMiB, 0);
});
