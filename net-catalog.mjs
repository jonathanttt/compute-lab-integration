import {replay} from "./topology.mjs";

// Fictional model labels. Picking a row only changes the GiB admission gate.
const models = [
  ["CL Nano 3B", 4],
  ["CL Chat 7B", 8],
  ["CL Code 12B", 12],
  ["CL Instruct 20B", 16],
  ["CL Reason 32B", 24],
  ["CL Atlas 70B", 48],
];

function phase(state, jobs, index) {
  const current = jobs[index];
  if (current.selected === null) return "unavailable";
  const host = state.nodes.find(n => n.id === current.selected);
  if (host.coldMs === 0) return "warm";
  // A reservation removes the startup charge from later jobs. Its upload or
  // startup may still be pending at dispatch, so coldMs on the route alone
  // cannot tell us whether the selected worker has finished warming up.
  for (let i = 0; i < index; i++) {
    if (jobs[i].selected !== host.id) continue;
    const first = jobs[i].routes.find(r => r.id === host.id);
    return first.startMs <= current.atMs ? "warm" : "cold";
  }
  return "cold";
}

export function catalogRows(state, report, jobIndex) {
  if (!Number.isInteger(jobIndex) || jobIndex < 0 || jobIndex >= state.count)
    throw new RangeError("Invalid catalog request index");
  return models.map(([name, gib]) => {
    const active = state.requirements.gib === gib;
    // Every other model gets an independent batch prefix. Reusing the active
    // model's queues would miscount both foreground deadlines and warm hosts.
    const {jobs} = active ? report : replay({
      ...state, count: jobIndex + 1, requirements: {...state.requirements, gib},
    });
    const job = jobs[jobIndex];
    const hosts = job.routes.filter(r => !r.blocker && Number.isFinite(r.finishMs)).map(r => r.id);
    return {name, gib, active, hosts, selected: job.selected, phase: phase(state, jobs, jobIndex)};
  });
}

const template = `<style>
  .cat-pane{color-scheme:dark;background:#101a27;color:#e7f0fa;min-width:0;display:grid;gap:11px}
  .cat-pane .cat-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px}
  .cat-pane .cat-title{font-size:14px;line-height:1.5;letter-spacing:0}
  .cat-pane .cat-target{font-size:12px;color:#9caec1;font-weight:500}
  .cat-pane .cat-filter{background:#152333;color:#d8e7f7;border:1px solid #30445b;border-radius:7px;font-size:12px;padding:6px;width:auto;cursor:pointer}
  .cat-pane .cat-list{display:grid;grid-template-columns:minmax(0,1fr);gap:6px}
  .cat-pane button.cat-entry{display:grid;grid-template-columns:25px minmax(0,1fr) auto;align-items:center;gap:1px 8px;padding:9px 10px;text-align:left;width:100%;background:#131f2d;color:#e7f0fa;border:1px solid #263645;border-radius:10px;line-height:1.5;font-weight:500}
  .cat-pane button.cat-entry[hidden]{display:none}
  .cat-pane button.cat-entry[aria-pressed=true]{border-color:#64b5ff;background:#172e45}
  .cat-pane button.cat-entry:hover{border-color:#64b5ff;background:#192e40}
  .cat-pane :is(select,button):focus-visible{outline:2px solid #64b5ff;outline-offset:2px}
  .cat-entry .cat-icon{grid-row:1/3;align-self:center;display:grid;place-items:center;color:#9caec1}
  .cat-entry[aria-pressed=true] .cat-icon{color:#64b5ff}
  .cat-entry .cat-check,.cat-entry[aria-pressed=true] .cat-box{display:none}
  .cat-entry[aria-pressed=true] .cat-check{display:block}
  .cat-entry .cat-name{font-size:13px;font-weight:650;overflow-wrap:anywhere}
  .cat-entry .cat-gib{font-size:12px;font-weight:600;text-align:right;white-space:nowrap;color:#cfdef0}
  .cat-entry[aria-pressed=true] .cat-gib{color:#83c5ff}
  .cat-entry .cat-count,.cat-entry .cat-status{font-size:12px;color:#9caec1;overflow-wrap:anywhere}
  .cat-entry .cat-count{text-align:right}
  .cat-entry[data-phase=warm] .cat-status{color:#5cdbba}
  .cat-entry[data-phase=cold] .cat-status{color:#ffca8a}
  .cat-pane .cat-note,.cat-pane .cat-empty{font-size:12px;line-height:1.65;color:#9caec1;margin:0}
  .cat-pane .cat-empty{padding:10px 0;color:#ffca8a}
  @media(pointer:coarse){.cat-pane .cat-filter{min-height:44px}}
</style>
<div class="cat-pane">
  <div class="cat-top">
    <div><h3 class="cat-title">情境模型</h3><div class="cat-target"></div></div>
    <select class="cat-filter" aria-label="篩選情境模型">
      <option value="all">全部</option>
      <option value="eligible">可執行</option>
    </select>
  </div>
  <div class="cat-list" role="group" aria-label="切換整批最低顯存"></div>
  <p class="cat-empty" role="status" hidden>這一筆沒有可執行的模型。</p>
  <p class="cat-note">規格為虛構情境。切換只改整批顯存門檻。各列顯示該筆可執行台數與預選主機送出時的狀態。冷啟動為 0 視為已熱機。</p>
</div>`;

const entry = `<span class="cat-icon" aria-hidden="true">
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round">
    <path class="cat-box" d="M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5"/>
    <g class="cat-check"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></g>
  </svg></span>
  <span class="cat-name"></span><span class="cat-gib"></span>
  <span class="cat-status"></span><span class="cat-count"></span>`;

export function mountCatalog(root, onPick) {
  root.innerHTML = template;
  const find = name => root.querySelector(".cat-" + name);
  const filter = find("filter");
  const list = find("list");
  const buttons = models.map(([name, gib]) => {
    const button = root.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "cat-entry";
    button.dataset.gib = gib;
    button.innerHTML = entry;
    button.querySelector(".cat-name").textContent = name;
    button.querySelector(".cat-gib").textContent = gib + " GiB";
    button.onclick = () => onPick(gib);
    list.append(button);
    return button;
  });
  function refreshFilter() {
    const eligible = buttons.filter(b => b.dataset.phase !== "unavailable").length;
    filter.options[0].textContent = "全部 · " + buttons.length;
    filter.options[1].textContent = "可執行 · " + eligible;
    for (const b of buttons)
      b.hidden = filter.value === "eligible" && b.dataset.phase === "unavailable";
    find("empty").hidden = eligible > 0 || filter.value === "all";
  }
  filter.onchange = refreshFilter;
  return {
    update(state, report, jobIndex) {
      const rows = catalogRows(state, report, jobIndex);
      const label = rows.some(r => r.active) ? "" : "自訂 ";
      find("target").textContent = "第 " + (jobIndex + 1) + " 筆 · " + label + state.requirements.gib + " GiB";
      rows.forEach((row, i) => {
        const b = buttons[i];
        b.setAttribute("aria-pressed", String(row.active));
        b.dataset.phase = row.phase;
        const status = row.phase === "unavailable" ? "不可用" :
          row.selected + " · " + (row.phase === "warm" ? "已熱機" : "待冷啟動");
        b.querySelector(".cat-status").textContent = status;
        b.querySelector(".cat-count").textContent = row.hosts.length + " 台";
        b.title = row.hosts.length ? "可執行主機 " + row.hosts.join("、") : "切換以查看阻擋原因";
      });
      refreshFilter();
    },
  };
}
