import {
  POLICIES,
  evaluateGuardrails,
  formatCsv,
  runTriadExperiment,
  simulateRound,
} from "./contention-triad.mjs";
import { runRace } from "./gpu-race.mjs";
import { LeaseGuard } from "./lease-guard.mjs";

const POLICY_LABELS = {
  remote_primary: "固定主遠端 F（對照基準）",
  backup_direct: "直接走備援 B（不搶主卡）",
  eta_aware: "Lab 05 預估完成時間選機",
  retarget_1: "單次超標立即退讓（1 窗）",
  retarget_2: "連續兩次超標退讓（2 窗）",
  local: "固定本機 L",
};

const state = {
  tab: "triad",
  mode: "focal_third",
  rttProfile: "spiky",
  intervalMs: 220,
  seeds: 12,
  foreground: true,
  selectedPolicy: "retarget_1",
  guardCapacity: 32,
  guardDelay: 500,
};

const $ = id => document.getElementById(id);

function download(filename, text, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

let lastSummaries = [];

function renderTriad() {
  $("out-interval").textContent = `${state.intervalMs} ms`;
  $("out-seeds").textContent = `${state.seeds} 組（${state.seeds * 3} 輪）`;

  const summaries = runTriadExperiment({
    seeds: state.seeds,
    intervalMs: state.intervalMs,
    modes: [state.mode],
    rttProfiles: [state.rttProfile],
    policies: POLICIES,
    foreground: state.foreground,
  });
  lastSummaries = summaries;

  const byPolicy = Object.fromEntries(summaries.map(s => [s.policy, s]));
  const base = byPolicy.remote_primary;
  const order = ["remote_primary", "backup_direct", "eta_aware", "retarget_1", "retarget_2", "local"];

  const r1 = byPolicy.retarget_1;
  const r2 = byPolicy.retarget_2;
  const bDirect = byPolicy.backup_direct;

  $("denom-note").textContent =
    `${base.rounds} 輪配對 · 共 ${base.totalRequests.toLocaleString()} 筆請求 · 觀察視界嚴格因果`;

  $("tri-kpis").innerHTML = [
    [
      "對照基準（固定主遠端 F）",
      `${base.focalCompletionP95Ms} ms`,
      `成功 ${base.succeeded}/${base.totalRequests} · 前景等待 P95 ${base.fgWaitP95Ms} ms`,
    ],
    [
      "單次超標退讓（retarget_1）",
      `${r1.focalCompletionP95Ms} ms`,
      `TTFT P95 ${r1.focalTtftP95Ms} ms · 改派 ${r1.retargetCount} 次`,
    ],
    [
      "連續兩次超標（retarget_2）",
      `${r2.focalCompletionP95Ms} ms`,
      `TTFT P95 ${r2.focalTtftP95Ms} ms · 改派 ${r2.retargetCount} 次`,
    ],
    [
      "直接走備援 B（backup_direct）",
      `${bDirect.focalCompletionP95Ms} ms`,
      state.mode === "all_adopt"
        ? `全員擠向 B 發生踩踏（成功 ${bDirect.succeeded}/${bDirect.totalRequests}）`
        : `單獨避開競爭時享空閒備援（成功 ${bDirect.succeeded}/${bDirect.totalRequests}）`,
    ],
  ].map(([title, val, sub]) =>
    `<div class="tri-card"><span>${title}</span><strong>${val}</strong><small>${sub}</small></div>`
  ).join("");

  const tbody = $("policy-table").querySelector("tbody");
  tbody.innerHTML = "";
  for (const pol of order) {
    const row = byPolicy[pol];
    const verdict = pol === "remote_primary"
      ? { badge: '<span class="badge base">基準對照</span>' }
      : (() => {
          const v = evaluateGuardrails(base, row);
          return {
            badge: v.adopt
              ? '<span class="badge ok">通過採納</span>'
              : `<span class="badge no" title="${v.reasons.join(", ")}">保留原策略</span>`,
          };
        })();

    const tr = document.createElement("tr");
    tr.setAttribute("aria-selected", String(pol === state.selectedPolicy));
    tr.innerHTML = `
      <td><strong>${POLICY_LABELS[pol]}</strong></td>
      <td>${verdict.badge}</td>
      <td>${row.focalCompletionP95Ms} ms</td>
      <td>${row.focalTtftP95Ms} ms</td>
      <td>${row.allCompletionP95Ms} ms</td>
      <td>${row.worstStreamP95Ms} ms</td>
      <td>${row.succeeded} / ${row.totalRequests}</td>
      <td>${row.fgWaitP95Ms} ms</td>
      <td>${row.retargetCount}</td>
      <td>${(row.misrouteRate * 100).toFixed(1)}%</td>`;
    tr.onclick = () => {
      state.selectedPolicy = pol;
      renderTriad();
    };
    tbody.append(tr);
  }

  // Render single-round request bar timeline for selected policy (seed 1, focalStream 2).
  const sample = simulateRound({
    seed: 1,
    focalStream: 2,
    policy: state.selectedPolicy,
    mode: state.mode,
    rttProfile: state.rttProfile,
    intervalMs: state.intervalMs,
    foreground: state.foreground,
  });
  $("trace-caption").textContent =
    `${POLICY_LABELS[state.selectedPolicy]} · 白框為第三觀察流（Stream #2）`;
  const maxLat = Math.max(400, ...sample.records.map(r => r.latencyMs ?? 650));
  $("round-bars").innerHTML = sample.records.map(rec => {
    const cls = rec.rejected ? "x" : rec.target.toLowerCase();
    const focalCls = rec.stream === 2 ? " focal" : "";
    const h = Math.max(8, Math.min(100, Math.round(((rec.latencyMs ?? maxLat) / maxLat) * 100)));
    const label = rec.rejected
      ? `T+${rec.submitMs}ms Stream#${rec.stream} → ${rec.target}（前景撤回拒絕）`
      : `T+${rec.submitMs}ms Stream#${rec.stream} → ${rec.target}：完成 ${rec.latencyMs}ms / TTFT ${rec.ttftMs}ms`;
    return `<i class="${cls}${focalCls}" style="height:${h}%" title="${label}"></i>`;
  }).join("");

  // Contextual regime summary
  if (state.intervalMs >= 450 && state.rttProfile === "spiky") {
    $("regime-insight").innerHTML =
      "<b>輕負載尖峰區間：</b>主卡 F 幾乎不排隊，偶發 110 ms 網路抖動使 <code>retarget_1</code> 誤判退讓；<code>retarget_2</code> 的兩窗遲滯可過濾單發尖峰並降低誤派率。";
  } else if (state.mode === "all_adopt") {
    $("regime-insight").innerHTML =
      "<b>全員同時改派（群聚踩踏檢驗）：</b>若三流同時改走靜態備援 <code>backup_direct</code>，備援 B 立即塞爆；而具備遲滯的 <code>retarget_2</code> 在尖峰網路下可抑制同步震盪，取得最低全體 P95。";
  } else {
    $("regime-insight").innerHTML =
      "<b>單改第三流（臨界競爭區間）：</b>當兩條背景流持續占滿 F 時，F 的擁塞不會自行消退；<code>retarget_1</code> 單次確認即退讓，比等待第二窗的 <code>retarget_2</code> 省下逾百毫秒尾延遲。";
  }
}

function renderGuard() {
  const cap = state.guardCapacity;
  const delay = state.guardDelay;
  const oldFence = runRace({ capacity: cap, delayMs: delay }).runs.find(r => r.mode === "fence");

  let clock = 0;
  const guard = new LeaseGuard({ capacityGiB: cap, slotGiB: 16, leaseMs: 300, now: () => clock });
  const trace = [];

  clock = 10;
  const gA = guard.acquire({ clientId: "A" });
  trace.push([10, "A 申請 16 GiB 租約並送出指令", `取得權杖 #${gA.token}（槽 ${gA.slotIndex}），300 ms 租期`]);

  clock = 20;
  const gM1 = guard.acquire({ clientId: "M" });
  trace.push([
    20,
    "M 申請 16 GiB 租約",
    gM1.ok ? `取得權杖 #${gM1.token}（槽 ${gM1.slotIndex}）` : `拒絕（${gM1.code}），等候重試`,
  ]);

  clock = 30;
  if (gM1.ok) {
    guard.start(gM1);
    trace.push([30, "M 抵達 Worker F 啟動", `核准啟動（槽 ${gM1.slotIndex} 記住 #${gM1.token}）`]);
  } else {
    trace.push([30, "M 等待空位", "尚未持有租約，不送出啟動"]);
  }

  let aStartedEarly = false;
  if (10 + delay < 310) {
    clock = 10 + delay;
    const sA = guard.start(gA);
    aStartedEarly = sA.ok;
    trace.push([clock, "A 指令在租期內抵達 F", `核准啟動（權杖 #${gA.token}，執行期間續租）`]);
  }

  clock = 310;
  guard.reap(clock);
  trace.push([
    310,
    "T+310 ms 租期檢查點",
    aStartedEarly ? "A 已啟動並續租，保留槽位" : "A 未啟動，Worker 自動回收過期槽 0",
  ]);

  clock = 320;
  if (gM1.ok) {
    trace.push([320, "M 重試檢查", "M 已在槽 1 執行中，無須重試（槽 0 維持未重用）"]);
  } else {
    const gM2 = guard.acquire({ clientId: "M" });
    if (gM2.ok) {
      guard.start(gM2);
      trace.push([320, "M 重試並接手槽 0", `核准啟動（槽 0 更新至權杖 #${gM2.token}）`]);
    } else {
      trace.push([320, "M 重試仍滿載", `拒絕（${gM2.code}），正常排隊`]);
    }
  }

  if (10 + delay > 310) {
    clock = 10 + delay;
    const lateA = guard.start(gA);
    trace.push([
      clock,
      "A 延遲指令抵達 Worker F",
      `拒絕啟動（${lateA.code}）— 阻擋過期指令！`,
    ]);
  }

  $("guard-summary-tag").textContent = `F 容量 ${cap} GiB · A 延遲 ${delay} ms`;
  const tbody = $("guard-table").querySelector("tbody");
  tbody.innerHTML = trace.map(([atMs, title, newResult]) => {
    const oldEv = oldFence.events.find(e => e.atMs === atMs);
    const oldText = oldEv ? `${oldEv.title}（核准 ${oldEv.acceptedGiB} GiB）` : "—";
    const highlight = atMs === 510 && cap === 32
      ? ' style="color:var(--jade);font-weight:600"'
      : "";
    return `<tr>
      <td><code>T+${atMs} ms</code></td>
      <td>${title}</td>
      <td>${oldText}</td>
      <td${highlight}>${newResult}</td>
    </tr>`;
  }).join("");

  $("guard-note").innerHTML = cap === 32 && delay === 500
    ? "<b>關鍵差異（T+510 ms）：</b>32 GiB 時 M 走槽 1（#2），槽 0 的 <code>seenToken</code> 仍是 0。舊版僅比對同槽權杖而誤放行 A 的過期指令；新版 <code>LeaseGuard</code> 同時核驗租約存活狀態，回傳 <code>409 LEASE_EXPIRED</code> 擋下過期啟動。"
    : "切換至「32 GiB + 500 ms 延遲」即可觀察未重用槽位下 Per-slot Fencing 與 LeaseGuard 的攔截差異。";
}

// Wire controls
$("tab-triad").onclick = () => {
  state.tab = "triad";
  $("tab-triad").setAttribute("aria-pressed", "true");
  $("tab-guard").setAttribute("aria-pressed", "false");
  $("view-triad").hidden = false;
  $("view-guard").hidden = true;
};
$("tab-guard").onclick = () => {
  state.tab = "guard";
  $("tab-triad").setAttribute("aria-pressed", "false");
  $("tab-guard").setAttribute("aria-pressed", "true");
  $("view-triad").hidden = true;
  $("view-guard").hidden = false;
  renderGuard();
};

document.querySelectorAll("[data-mode]").forEach(btn => {
  btn.onclick = () => {
    state.mode = btn.dataset.mode;
    document.querySelectorAll("[data-mode]").forEach(b =>
      b.setAttribute("aria-pressed", String(b === btn)));
    renderTriad();
  };
});

document.querySelectorAll("[data-rtt]").forEach(btn => {
  btn.onclick = () => {
    state.rttProfile = btn.dataset.rtt;
    document.querySelectorAll("[data-rtt]").forEach(b =>
      b.setAttribute("aria-pressed", String(b === btn)));
    renderTriad();
  };
});

$("in-interval").oninput = e => {
  state.intervalMs = Number(e.target.value);
  renderTriad();
};
$("in-seeds").oninput = e => {
  state.seeds = Number(e.target.value);
  renderTriad();
};
$("in-fg").onchange = e => {
  state.foreground = e.target.checked;
  renderTriad();
};
$("tri-reset").onclick = () => {
  state.mode = "focal_third";
  state.rttProfile = "spiky";
  state.intervalMs = 220;
  state.seeds = 12;
  state.foreground = true;
  $("in-interval").value = "220";
  $("in-seeds").value = "12";
  $("in-fg").checked = true;
  document.querySelectorAll("[data-mode]").forEach(b =>
    b.setAttribute("aria-pressed", String(b.dataset.mode === "focal_third")));
  document.querySelectorAll("[data-rtt]").forEach(b =>
    b.setAttribute("aria-pressed", String(b.dataset.rtt === "spiky")));
  renderTriad();
};

$("export-csv").onclick = () => {
  const full = runTriadExperiment({
    seeds: state.seeds,
    intervalMs: state.intervalMs,
    foreground: state.foreground,
  });
  download(`ac-triad-${state.intervalMs}ms.csv`, formatCsv(full), "text/csv;charset=utf-8");
};
$("export-json").onclick = () => {
  download(`ac-triad-${state.intervalMs}ms.json`, JSON.stringify(lastSummaries, null, 2), "application/json");
};

document.querySelectorAll("[data-cap]").forEach(btn => {
  btn.onclick = () => {
    state.guardCapacity = Number(btn.dataset.cap);
    document.querySelectorAll("[data-cap]").forEach(b =>
      b.setAttribute("aria-pressed", String(b === btn)));
    renderGuard();
  };
});
document.querySelectorAll("[data-gdelay]").forEach(btn => {
  btn.onclick = () => {
    state.guardDelay = Number(btn.dataset.gdelay);
    document.querySelectorAll("[data-gdelay]").forEach(b =>
      b.setAttribute("aria-pressed", String(b === btn)));
    renderGuard();
  };
});

renderTriad();
