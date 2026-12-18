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
  .cat-pane{--ink:#eef3f8;--muted:#98a6b4;--cat-line:#202930;--cat-blue:#539dff;--cat-pad:17px;container:catalog / inline-size;color-scheme:dark;min-width:0;color:var(--ink);font-size:13px;line-height:1.5}
  .cat-pane .cat-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;padding:10px var(--cat-pad)}
  .cat-pane .cat-target{color:var(--muted);font-weight:500;font-variant-numeric:tabular-nums}
  .cat-pane .cat-filter{background:#10171d;color:var(--ink);border:1px solid #2a353e;border-radius:7px;font-size:13px;padding:5px 7px;width:auto;cursor:pointer}
  .cat-pane .cat-list{border-bottom:1px solid var(--cat-line)}
  .cat-pane button.cat-entry{display:grid;grid-template-columns:19px minmax(0,1fr) auto;align-items:center;gap:11px;padding:11px var(--cat-pad);text-align:left;width:100%;background:transparent;color:var(--ink);border:0;border-top:1px solid var(--cat-line);border-radius:0;line-height:1.5;font-weight:400}
  .cat-pane button.cat-entry[hidden]{display:none}
  .cat-pane button.cat-entry:hover{background:#ffffff06}
  .cat-pane button.cat-entry[aria-pressed=true]{background:#539dff10;box-shadow:inset 2px 0 var(--cat-blue)}
  .cat-pane :is(select,button):focus-visible{outline:2px solid var(--cat-blue);outline-offset:-2px}
  .cat-entry .cat-icon{display:grid;place-items:center;color:var(--muted)}
  .cat-entry[aria-pressed=true] .cat-icon{color:var(--cat-blue)}
  .cat-entry .cat-check,.cat-entry[aria-pressed=true] .cat-box{display:none}
  .cat-entry[aria-pressed=true] .cat-check{display:block}
  .cat-entry .cat-name{display:block;font-size:14px;font-weight:600;overflow-wrap:anywhere}
  .cat-entry .cat-meta{display:flex;flex-wrap:wrap;align-items:center;gap:0 7px;color:var(--muted);font-size:13px;margin-top:1px}
  .cat-entry .cat-count,.cat-entry .cat-gib{white-space:nowrap}
  .cat-entry .cat-count:before{content:"·";margin-right:7px}
  .cat-entry .cat-status{display:inline-flex;align-items:center;gap:6px;border-radius:99px;padding:3px 9px;font-size:13px;white-space:nowrap;color:#a3afbb;background:#98a6b412}
  .cat-entry .cat-status:before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
  .cat-entry[data-phase=warm] .cat-status{color:#64d7af;background:#56d6af10}
  .cat-entry[data-phase=cold] .cat-status{color:#e7b779;background:#f1b86e10}
  .cat-pane .cat-note,.cat-pane .cat-empty{font-size:13px;line-height:1.65;color:var(--muted);padding:12px var(--cat-pad);margin:0}
  @container catalog (max-width:300px){
    .cat-pane :is(.cat-top,button.cat-entry,.cat-note,.cat-empty){--cat-pad:11px}
    .cat-pane button.cat-entry{gap:7px}
    .cat-entry .cat-meta{font-size:12px;gap:0 5px}
    .cat-entry .cat-count:before{margin-right:5px}
    .cat-entry .cat-status{font-size:12px;gap:4px;padding:3px 7px}
  }
  @container catalog (max-width:240px){
    .cat-pane button.cat-entry{grid-template-columns:19px minmax(0,1fr);row-gap:5px}
    .cat-entry .cat-status{grid-column:2;justify-self:start}
  }
  @media(pointer:coarse){.cat-pane .cat-filter{min-height:44px}}
</style>
<div class="cat-pane">
  <div class="cat-top">
    <div class="cat-title cat-target"></div>
    <select class="cat-filter" aria-label="篩選情境模型">
      <option value="all">全部</option>
      <option value="eligible">可執行</option>
    </select>
  </div>
  <div class="cat-list" role="group" aria-label="切換整批最低顯存"></div>
  <p class="cat-empty" role="status" hidden>這一筆沒有可執行的模型。</p>
  <p class="cat-note">虛構模型，切換僅調整整批顯存門檻。狀態以派工時的預選主機為準，冷啟動 0 ms 視為已熱機。</p>
</div>`;

const entry = `<span class="cat-icon" aria-hidden="true">
  <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round">
    <path class="cat-box" d="M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5"/>
    <g class="cat-check"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></g>
  </svg></span>
  <span><span class="cat-name"></span>
    <span class="cat-meta"><span class="cat-gib"></span><span class="cat-count"></span></span>
  </span>
  <span class="cat-status"></span>`;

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
        b.querySelector(".cat-count").textContent = row.hosts.length + " 台可用";
        b.title = row.hosts.length ? "可執行主機 " + row.hosts.join("、") : "切換以查看阻擋原因";
      });
      refreshFilter();
    },
  };
}
