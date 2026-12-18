// Index the selected routes once per report. Scrolling between jobs can move
// the absolute simulation clock in either direction.
function countThrough(times, t) {
  let left = 0, right = times.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (times[mid] <= t) left = mid + 1;
    else right = mid;
  }
  return left;
}

export function indexStats(state, report) {
  const offline = new Set(state.disabled);
  const capacity = new Map();
  for (const n of state.nodes) {
    if (!n.online) offline.add(n.id);
    capacity.set(n.id, n.gib);
  }
  const online = state.nodes.filter(n => !offline.has(n.id)).length;
  const active = state.edges.filter(e => e.enabled && e.loss < 100 &&
    !offline.has(e.from) && !offline.has(e.to)).length;
  const hosts = state.nodes.length, links = state.edges.length, total = report.jobs.length;
  const sent = [], finished = [], denied = [], queued = [], dequeued = [];
  const candidates = report.jobs.map(job => {
    let eligible = 0, gib = 0;
    for (const r of job.routes) {
      if (r.blocker !== null) continue;
      eligible++;
      gib += capacity.get(r.id);
    }
    if (job.selected === null) {
      denied.push(job.atMs);
    } else {
      const route = job.routes.find(r => r.id === job.selected);
      sent.push(job.atMs);
      finished.push(route.finishMs);
      // Host queue excludes link contention and model startup.
      if (route.queueMs > 0) {
        queued.push(job.atMs + route.uploadMs);
        dequeued.push(route.startMs - route.coldMs);
      }
    }
    return {eligible, gib};
  });
  for (const list of [sent, finished, denied, queued, dequeued]) list.sort((a,b) => a-b);

  return (index, clockMs) => {
    const completed = countThrough(finished, clockMs);
    const choice = candidates[index];
    return {
      online, hosts, active, links, total,
      eligible: choice?.eligible ?? 0, gib: choice?.gib ?? 0,
      inFlight: countThrough(sent, clockMs) - completed,
      queued: countThrough(queued, clockMs) - countThrough(dequeued, clockMs),
      completed, rejected: countThrough(denied, clockMs)
    };
  };
}

const template = `<style>
  .ns-wrap{width:100%;min-width:0;container-type:inline-size}
  .ns-strip{margin:0;display:grid;grid-template-columns:repeat(8,minmax(0,1fr));
    border:1px solid #202930;border-radius:10px;background:#10171d;color:#eef3f8;
    font-variant-numeric:tabular-nums;line-height:1.3}
  .ns-strip .ns-cell{position:relative;min-width:0;display:grid;align-content:center;
    min-height:74px;padding:0 clamp(10px,1.45cqi,27px);gap:6px;cursor:help}
  .ns-strip .ns-cell+.ns-cell:before{content:"";position:absolute;left:0;inset-block:14px;width:1px;background:#202930}
  .ns-strip dt{display:flex;align-items:center;gap:6px;color:#acb9c7;font-size:12.5px;font-weight:500;white-space:nowrap}
  .ns-strip dt svg{width:15px;height:15px;color:#95a7b6;fill:none;stroke:currentColor;
    stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0}
  .ns-strip dd{margin:0;display:flex;align-items:baseline;gap:5px;white-space:nowrap}
  .ns-strip b{font:600 20px/1.1 ui-monospace,"Cascadia Mono",Consolas,monospace;letter-spacing:-.025em;color:#eef3f8}
  .ns-strip .ns-unit{font-size:12px;color:#9cafbf;font-weight:400}
  .ns-strip .ns-gib b[data-long]{font-size:15px}
  .ns-strip dt .ns-unit{display:none}
  .ns-strip .ns-note{position:absolute;z-index:20;top:calc(100% + 3px);left:0;
    display:none;pointer-events:none;border:1px solid #34434f;border-radius:7px;background:#19232d;
    color:#e3edf6;box-shadow:0 4px 14px #0003;font-size:12px;font-weight:400;line-height:1.55;
    padding:7px 10px;width:max-content;max-width:min(225px,48cqi);white-space:normal}
  .ns-strip .ns-cell:nth-child(4n+3) .ns-note,.ns-strip .ns-cell:nth-child(4n+4) .ns-note{left:auto;right:0}
  .ns-strip .ns-cell:hover .ns-note,.ns-strip:not(:has(.ns-cell:hover)) .ns-cell:focus .ns-note{display:block}
  .ns-strip .ns-cell:focus-visible{outline:2px solid #90aabb;outline-offset:-2px;border-radius:7px}
  @container (max-width:979px){
    .ns-strip{grid-template-columns:repeat(4,minmax(0,1fr))}
    .ns-strip .ns-cell{padding:0 clamp(7px,2.1cqi,18px);min-height:59px;gap:4px}
    .ns-strip .ns-cell+.ns-cell:before{inset-block:9px}
    .ns-strip .ns-cell:nth-child(5):before{display:none}
    .ns-strip .ns-cell:nth-child(n+5){border-top:1px solid #202930}
    .ns-strip b{font-size:18px}
  }
  @container (max-width:510px){
    .ns-strip .ns-cell{padding:0 clamp(4px,1.5cqi,7px);min-height:57px}
    .ns-strip dt svg,.ns-strip .ns-gib dd .ns-unit{display:none}
    .ns-strip dt .ns-unit{display:inline}
    .ns-strip dt{gap:3px;font-size:clamp(11px,3.2cqi,12px)}
    .ns-strip dd{gap:3px}
    .ns-strip b{font-size:16px}
    .ns-strip .ns-unit{font-size:11px}
    .ns-strip dt .ns-unit{font-size:10px}
    .ns-strip .ns-gib b[data-long]{font-size:14px}
  }
</style>
<div class="ns-wrap">
  <dl class="ns-strip" aria-label="網路模擬統計">
    <div class="ns-cell ns-available" tabindex="0">
      <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>主機在線</dt>
      <dd><b data-ns="online">—</b><span class="ns-unit" data-ns="hosts"></span><span class="ns-note">在線主機／全部運算主機，不含網路設備。</span></dd>
    </div>
    <div class="ns-cell" tabindex="0">
      <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a4 4 0 0 0 6 .3l4-4a4 4 0 0 0-5.7-5.7L12 6m2 5a4 4 0 0 0-6-.3l-4 4a4 4 0 0 0 5.7 5.7L12 18"/></svg>有效連線</dt>
      <dd><b data-ns="active">—</b><span class="ns-unit" data-ns="links"></span><span class="ns-note">兩端都在線、已啟用且遺失率低於 100% 的線路／全部線路。</span></dd>
    </div>
    <div class="ns-cell ns-available" tabindex="0">
      <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="2"/><path d="M7 7.5h1M7 17h1m2 3H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h8m1 4 2.5 2.5L22 14"/></svg>本筆可借</dt>
      <dd><b data-ns="eligible">—</b><span class="ns-unit">台</span><span class="ns-note"><span data-ns="index"></span>可到達且通過借用條件的主機。</span></dd>
    </div>
    <div class="ns-cell ns-gib" tabindex="0">
      <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="6" width="20" height="11" rx="2"/><path d="M6 10v3m4-3v3m4-3v3m4-3v3M6 17v2m4-2v2m4-2v2m4-2v2"/></svg>顯存合計<span class="ns-unit">GiB</span></dt>
      <dd><b data-ns="gib">—</b><span class="ns-unit">GiB</span><span class="ns-note">本筆可借主機的顯存總和，不能當單機容量。</span></dd>
    </div>
    <div class="ns-cell ns-flow" tabindex="0">
      <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12h5l3-8 4 16 3-8h5"/></svg>在途任務</dt>
      <dd><b data-ns="inFlight">—</b><span class="ns-unit">筆</span><span class="ns-note">已派出、尚未收到回覆的任務，包含等候主機的任務。</span></dd>
    </div>
    <div class="ns-cell ns-flow" tabindex="0">
      <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>等候主機</dt>
      <dd><b data-ns="queued">—</b><span class="ns-unit">筆</span><span class="ns-note">在途任務中已送達並等候主機的筆數，不含線路排隊或暖機。</span></dd>
    </div>
    <div class="ns-cell ns-available" tabindex="0">
      <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>已完成</dt>
      <dd><b data-ns="completed">—</b><span class="ns-unit" data-ns="total"></span><span class="ns-note">已收到回覆的任務／整批任務。</span></dd>
    </div>
    <div class="ns-cell ns-denied" tabindex="0">
      <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M6 6l12 12"/></svg>已拒派</dt>
      <dd><b data-ns="rejected">—</b><span class="ns-unit">筆</span><span class="ns-note">提交時沒有合格主機，未派出的任務。</span></dd>
    </div>
  </dl>
</div>`;

function formatGiB(n) {
  return n > 0 && n < 0.01 ? "<0.01" : String(Number(n.toFixed(2)));
}

export function mountStats(root) {
  root.innerHTML = template;
  const fields = Object.fromEntries(Array.from(root.querySelectorAll("[data-ns]"), el => [el.dataset.ns, el]));
  const rejected = root.querySelector(".ns-denied");
  let previousState, previousReport, read, currentIndex, last;
  function set(key, value) {
    const text = String(value);
    if (fields[key].textContent !== text) fields[key].textContent = text;
  }
  return {
    update(state, report, index, clockMs) {
      const changed = previousReport !== report || previousState !== state;
      if (changed) {
        read = indexStats(state, report);
        previousReport = report;
        previousState = state;
      }
      const now = read(index, clockMs);
      if (changed) {
        set("online", now.online);
        set("hosts", "/ " + now.hosts);
        set("active", now.active);
        set("links", "/ " + now.links);
        set("total", "/ " + now.total);
      }
      if (changed || currentIndex !== index) {
        currentIndex = index;
        set("index", report.jobs[index] ? "第 " + (index + 1) + " 筆" : "無任務");
        set("eligible", now.eligible);
        set("gib", formatGiB(now.gib));
        fields.gib.toggleAttribute("data-long", fields.gib.textContent.length > 5);
      }
      for (const field of ["inFlight", "queued", "completed", "rejected"]) {
        if (now[field] !== last?.[field]) set(field, now[field]);
      }
      if (last?.rejected !== now.rejected) rejected.toggleAttribute("data-nonzero", now.rejected > 0);
      last = now;
    }
  };
}
