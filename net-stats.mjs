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
  .ns-strip{margin:0;display:grid;grid-template-columns:repeat(8,minmax(0,1fr));overflow:hidden;
    border:1px solid #263645;border-radius:13px;background:#263645;gap:1px;color:#e7f0fa;
    font-variant-numeric:tabular-nums;line-height:1.3}
  .ns-strip .ns-cell{padding:12px clamp(10px,1.35cqi,23px);min-width:0;background:#101a27;
    display:flex;flex-direction:column;justify-content:space-between;gap:5px}
  .ns-strip dt{font-size:13px;font-weight:500;color:#c9d7e6}
  .ns-strip dd{margin:0;display:flex;gap:5px;align-items:baseline;flex-wrap:wrap}
  .ns-strip b{font-size:clamp(19px,1.7cqi,26px);font-weight:650;letter-spacing:-.025em;line-height:1.12}
  .ns-strip .ns-available b{color:#5cdbba}
  .ns-strip .ns-flow b{color:#64b5ff}
  .ns-strip .ns-denied[data-nonzero] b{color:#ffbf86}
  .ns-strip .ns-unit,.ns-strip .ns-note{font-size:12px;color:#9caec1;font-weight:400}
  .ns-strip .ns-note{flex-basis:100%}
  .ns-strip .ns-gib b{font-size:clamp(17px,1.65cqi,25px)}
  @container (max-width:1019px){
    .ns-strip{grid-template-columns:repeat(4,minmax(0,1fr))}
    .ns-strip .ns-cell{padding:9px 12px;gap:4px}
  }
  @container (max-width:485px){
    .ns-strip{grid-template-columns:repeat(2,minmax(0,1fr))}
    .ns-strip .ns-cell{padding:8px 10px;gap:4px}
    .ns-strip dt{font-size:12px}
    .ns-strip b{font-size:18px}
  }
</style>
<div class="ns-wrap">
  <dl class="ns-strip" aria-label="網路模擬統計">
    <div class="ns-cell ns-available">
      <dt>主機在線</dt><dd><b data-ns="online">—</b><span class="ns-unit" data-ns="hosts"></span><span class="ns-note">僅計運算主機</span></dd>
    </div>
    <div class="ns-cell">
      <dt>有效連線</dt><dd><b data-ns="active">—</b><span class="ns-unit" data-ns="links"></span><span class="ns-note">兩端在線</span></dd>
    </div>
    <div class="ns-cell ns-available">
      <dt>本筆可借</dt><dd><b data-ns="eligible">—</b><span class="ns-unit">台</span><span class="ns-note" data-ns="index"></span></dd>
    </div>
    <div class="ns-cell ns-gib">
      <dt>可借顯存合計</dt><dd><b data-ns="gib">—</b><span class="ns-unit">GiB</span><span class="ns-note">不能當單機容量</span></dd>
    </div>
    <div class="ns-cell ns-flow">
      <dt>在途任務</dt><dd><b data-ns="inFlight">—</b><span class="ns-unit">筆</span><span class="ns-note">已派未回覆</span></dd>
    </div>
    <div class="ns-cell ns-flow">
      <dt>其中等候主機</dt><dd><b data-ns="queued">—</b><span class="ns-unit">筆</span><span class="ns-note">不含線路排隊</span></dd>
    </div>
    <div class="ns-cell ns-available">
      <dt>已完成</dt><dd><b data-ns="completed">—</b><span class="ns-unit" data-ns="total"></span><span class="ns-note">回覆已抵達</span></dd>
    </div>
    <div class="ns-cell ns-denied">
      <dt>已拒派</dt><dd><b data-ns="rejected">—</b><span class="ns-unit">筆</span><span class="ns-note">無合格主機</span></dd>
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
      }
      for (const field of ["inFlight", "queued", "completed", "rejected"]) {
        if (now[field] !== last?.[field]) set(field, now[field]);
      }
      if (last?.rejected !== now.rejected) rejected.toggleAttribute("data-nonzero", now.rejected > 0);
      last = now;
    }
  };
}
