import test from "node:test";
import assert from "node:assert/strict";
import { campus } from "./campus.mjs";
import { configuration, replay } from "./topology.mjs";
import { runRace } from "./gpu-race.mjs";
import { raceRoutes } from "./race-player.mjs";
import { planModes, modePresets } from "./mode-engine.mjs";
import { describePoint } from "./map-info.mjs";

function point(state, cfg, context, id) {
  const { title, rows } = describePoint(state, cfg, context, id);
  assert.ok(title.startsWith(id));
  assert.ok(rows.every(([, v]) => typeof v === "string" && !/undefined|NaN|Infinity/.test(v)));
  return Object.fromEntries(rows);
}

function raceInfo(options) {
  const state = campus(), cfg = configuration(state);
  const routes = raceRoutes(cfg);
  const { capacity, demand, runs } = runRace(options);
  return (mode, at, id) => {
    const run = runs.find(r => r.mode === mode);
    const event = run.events.find(e => e.atMs === at);
    const race = { name: mode, capacity, demand, event, routes };
    return point(state, cfg, { race }, id);
  };
}

test("F and both schedulers show only the token and grant known at the displayed event", () => {
  const inspect = raceInfo();
  const f = at => inspect("fence", at, "F");
  assert.equal(f(0)["本次開放"], "24 GiB"); // F has 80 GiB outside the race.
  assert.equal(f(0).A, "讀取快照");
  assert.equal(f(10).A, "指令在途 · #1");
  assert.equal(f(20).M, "等待空位");
  assert.equal(f(310)["承諾 / 預約"], "0 / 0 GiB");
  assert.equal(f(310).A, "租約到期 · #1");
  assert.equal(f(320).M, "啟動獲准 · #2");
  assert.equal(f(510).A, "舊指令遭拒 · #1");
  assert.equal(f(510)["核准啟動"], "16 GiB");
  for (const at of [0, 10, 20, 310, 320, 510, 20]) {
    for (const id of ["A", "M"]) {
      const tip = inspect("fence", at, id);
      assert.equal(tip.fence, `T+${at} ms`);
      assert.equal(tip["向 F 申請"], "16 GiB");
      assert.equal(tip["目前狀態"], f(at)[id]);
      assert.ok(tip["傳送路線"].startsWith(id + " → "));
      assert.ok(tip["傳送路線"].endsWith(" → F"));
    }
  }
});

test("overcommit can stem from early promises or late approvals, independently of held slots", () => {
  const inspect = raceInfo();
  const none = inspect("none", 20, "F");
  assert.equal(none["承諾 / 預約"], "32 / 0 GiB");
  assert.equal(none["核准啟動"], "0 GiB");
  assert.equal(none["當前超額"], "8 GiB");
  const lease = inspect("lease", 510, "F");
  assert.equal(lease["承諾 / 預約"], "16 / 16 GiB");
  assert.equal(lease["核准啟動"], "32 GiB");
  assert.equal(lease["當前超額"], "8 GiB");
  assert.equal(inspect("reserve", 320, "M")["F 有效預約"], "16 / 24 GiB");
  assert.equal(inspect("fence", 510, "F")["當前超額"], "0 GiB");
  const twoSlots = raceInfo({ capacity: 32 })("fence", 510, "F");
  assert.equal(twoSlots.A, "舊指令獲准 · #1");
  assert.equal(twoSlots["當前超額"], "0 GiB");
  const early = raceInfo({ delayMs: 100 })("fence", 110, "F");
  assert.equal(early.A, "啟動獲准 · #1");
});

test("race route details distinguish individual, shared and unused links and devices", () => {
  const inspect = raceInfo();
  const tip = id => inspect("lease", 10, id);
  assert.equal(tip("L1")["狀態"], "A 的路線");
  assert.equal(tip("L13")["狀態"], "M 的路線");
  assert.equal(tip("L6")["狀態"], "A、M 的路線");
  assert.equal(tip("S2")["狀態"], "A、M 的路線");
  assert.equal(tip("P4")["狀態"], "未參與爭用");
  assert.equal(tip("B")["本次角色"], "未參與爭用");
});

test("a non-winning mode preview controls the route and stage labels, not the last winner", () => {
  const s = campus(), cfg = configuration(s);
  const options = { ...modePresets.default, jitter: 2 };
  const report = planModes(s, options);
  const tip = (view, id) => point(s, cfg, { mode: { report, options, view } }, id);
  assert.equal(report.winner, "boost");
  const split = report.modes.find(m => m.id === "split");
  const [first, last] = split.hosts;
  assert.equal(tip("split", first)["本次角色"], "第 1 段");
  assert.equal(tip("split", last)["本次角色"], "第 2 段");
  assert.equal(tip("split", "A")["本次角色"], "送出請求");
  assert.equal(tip("local", "A")["本次角色"], "執行推論");
  const cut = split.legs[1].edgeIds.at(-1);
  assert.equal(tip("split", cut)["狀態"], "選用路徑");
  assert.equal(tip("local", cut)["狀態"], "未經過");
  assert.equal(tip("split", "L1")["額外 jitter"], "2 ms");
  assert.equal(tip("split", cut)["額外 jitter"], undefined);
  const cap = modePresets.split;
  const mode = { report: planModes(s, cap), options: cap, view: "split" };
  assert.equal(point(s, cfg, { mode }, "F")["可借顯存"], cap.vram + " GiB");
  assert.equal(point(s, cfg, { mode }, "F")["資源門檻"], "僅能放半份");
  assert.equal(point(s, cfg, { mode }, "A")["資源門檻"], "本機顯存不足");
});

test("normal campus details use relative job time, effective capacity and current reachability", () => {
  const s = campus();
  s.edges.find(e => e.id === "L1").busy = 25;
  s.disabled.add("R2");
  const cfg = configuration(s);
  const job = replay(s).jobs[1];
  assert.ok(job.atMs > 0);
  const chosen = job.routes.find(r => r.id === job.selected);
  const tip = id => point(s, cfg, { job }, id);
  assert.equal(tip(job.selected)["本筆狀態"], "已選中");
  assert.equal(tip(job.selected)["預計回覆"], Number((chosen.finishMs - job.atMs).toFixed(2)) + " ms");
  assert.equal(tip("F")["本筆狀態"], "沒有可用路徑");
  assert.equal(tip("F")["預計回覆"], undefined);
  assert.equal(tip("L1")["標稱頻寬"], "1000 Mbps");
  assert.equal(tip("L1")["可用頻寬"], "750 Mbps");
  assert.equal(tip("L30")["狀態"], "中斷");
  assert.equal(tip("L30")["可用頻寬"], "0 Mbps");
  assert.equal(tip("R2")["狀態"], "離線");
  assert.equal(tip("R2")["鄰接點"], "無");
});
