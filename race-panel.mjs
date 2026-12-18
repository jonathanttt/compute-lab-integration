// Controls change one input at a time. The owner keeps the cursor in sync
// with the network map and supplies the four runs on the same event clock.
const modes = {
  none: ["無預約", () => "A 和 M 各自依照同一份快照派工。兩邊都看不到對方剛做的承諾。"],
  reserve: ["原子預約", () => "F 一次完成檢查與保留。額度不足就等候，先取得的預約不會自動到期。"],
  lease: ["預約 + Lease", ms => "預約有 " + ms + " ms 租期，未續租就歸還。執行端仍會接受延遲抵達的舊指令。"],
  fence: ["再加 Fencing", ms => "租期 " + ms + " ms。F 記住各槽已核准的最新權杖（fencing token），拒絕較舊的指令。"],
};

const controls = `
  <div class="gr-head"><h2>派工策略</h2><span>切換時保留進度</span></div>
  <div class="gr-controls">
    <div class="gr-modes" role="group" aria-label="派工策略">
      ${Object.keys(modes).map((mode,i) =>
        '<button type="button" data-mode="' + mode + '"><small>0' + (i+1) + '</small>' + modes[mode][0] + '</button>'
      ).join("")}
    </div>
    <p class="gr-method"></p>
    <div class="gr-options">
      <div role="group" aria-label="F 可借額度，單位 GiB">
        <p>F 可借額度 <small>GiB</small></p>
        <div><button type="button" data-capacity="24">24</button><button type="button" data-capacity="32">32</button></div>
      </div>
      <div role="group" aria-label="A 指令延遲，單位 ms">
        <p>A 指令延遲 <small>ms</small></p>
        <div><button type="button" data-delay="100">100</button><button type="button" data-delay="500">500</button></div>
      </div>
    </div>
  </div>
  <div class="gr-hosts">
    <div class="gr-head"><h3>排程器</h3><span class="gr-demand"></span></div>
    ${["A","M"].map(id =>
      '<div class="gr-host" data-agent="' + id + '"><strong>' + id + '</strong><span></span><code></code></div>'
    ).join("")}
  </div>
  <div class="gr-now" aria-live="polite" aria-atomic="true">
    <div class="gr-head"><span class="gr-counter"></span><span class="gr-clock"></span></div>
    <h3></h3>
    <p></p>
  </div>`;

const details = `
  <div class="panel gr-trace">
    <div class="gr-head"><h2>事件時間軸</h2><span>點選事件，同步查看四種策略</span></div>
    <div class="gr-steps" role="group" aria-label="選擇事件"></div>
  </div>
  <div class="panel gr-table">
    <div class="gr-head"><h2>四種策略對照</h2><span class="gr-moment"></span></div>
    <div class="gr-grid gr-labels" aria-hidden="true">
      <span>策略</span><span>當下事件</span><span>派工承諾</span><span>已預約</span><span>核准啟動</span><span>最高超額</span><span>最終結果</span>
    </div>
    <div class="gr-rows" role="group" aria-label="切換派工策略"></div>
    <p class="gr-caption">前三個數字隨時間更新。核准啟動是 F 同意的顯存需求，實體顯存仍有上限。最高超額取整輪承諾或核准超出可借額度的最大值。</p>
  </div>`;

const reading = `
  <strong></strong><span class="gr-event"></span>
  <span data-label="派工承諾"></span><span data-label="已預約"></span><span data-label="核准啟動"></span><span data-label="最高超額"></span>
  <span class="gr-outcome"></span>`;

const clock = ms => "T+" + ms + " ms";
const gib = n => n + " GiB";

export function mountRacePanel(side, below, {onMode, onStep, onCapacity, onDelay}) {
  side.innerHTML = controls;
  below.innerHTML = details;
  const field = selector => side.querySelector(selector);
  const steps = below.querySelector(".gr-steps");
  const rows = below.querySelector(".gr-rows");
  const rowButtons = {};
  for (const mode of Object.keys(modes)) {
    const button = rows.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "gr-grid";
    button.dataset.compare = mode;
    button.innerHTML = reading;
    button.firstElementChild.textContent = modes[mode][0];
    button.onclick = () => onMode(mode);
    rows.append(button);
    rowButtons[mode] = button;
  }

  function switches(key, handle) {
    const buttons = side.querySelectorAll("[data-" + key + "]");
    for (const b of buttons) b.onclick = () => handle(b.dataset[key]);
    return value => {
      for (const b of buttons) b.setAttribute("aria-pressed", String(b.dataset[key] === String(value)));
    };
  }
  const showMode = switches("mode", onMode);
  const showCapacity = switches("capacity", value => onCapacity(Number(value)));
  const showDelay = switches("delay", value => onDelay(Number(value)));

  function showSteps(events) {
    // Keep each button in place during playback and when switching modes so
    // keyboard focus stays on the selected event.
    if (steps.children.length !== events.length) {
      steps.replaceChildren();
      events.forEach((event, i) => {
        const button = steps.ownerDocument.createElement("button");
        button.type = "button";
        button.dataset.step = i;
        button.innerHTML = "<small></small><span></span>";
        button.onclick = () => onStep(i);
        steps.append(button);
      });
    }
    events.forEach((event, i) => {
      const button = steps.children[i];
      button.firstElementChild.textContent = clock(event.atMs);
      button.lastElementChild.textContent = event.title;
      button.title = event.detail;
    });
  }

  function compare({mode,events,summary}, current, index, capacity) {
    const button = rowButtons[mode];
    const event = events[index];
    button.setAttribute("aria-pressed", String(mode === current));
    button.querySelector(".gr-event").textContent = event.title;
    const text = [modes[mode][0], event.title];
    const numbers = [event.promisedGiB, event.heldGiB, event.acceptedGiB, summary.oversoldGiB];
    button.querySelectorAll("[data-label]").forEach((cell,i) => {
      cell.textContent = gib(numbers[i]);
      cell.classList.toggle("gr-over", numbers[i] > (i === 3 ? 0 : capacity));
      text.push(cell.dataset.label + " " + cell.textContent);
    });
    const outcome = button.querySelector(".gr-outcome");
    outcome.textContent = summary.outcome;
    outcome.dataset.tone = summary.staleAccepted || summary.oversoldGiB > 0 ? "risk" :
      summary.blocked ? "wait" : "ok";
    button.setAttribute("aria-label", [...text, "最終結果 " + summary.outcome].join("，"));
  }

  let previousReport, previousMode, previousIndex;
  return {
    update(report, mode, index) {
      const changed = report !== previousReport || mode !== previousMode;
      if (!changed && index === previousIndex) return;
      const {capacity, demand, delayMs, leaseMs, runs} = report;
      const {events} = runs.find(run => run.mode === mode);
      const now = events[index];
      if (changed) {
        showMode(mode);
        showCapacity(capacity);
        showDelay(delayMs);
        field(".gr-method").textContent = modes[mode][1](leaseMs);
        field(".gr-demand").textContent = "各需 " + gib(demand);
        showSteps(events);
      }
      for (const agent of ["A","M"]) {
        const row = field('[data-agent="' + agent + '"]');
        const prefix = agent.toLowerCase(), token = now[prefix + "Token"];
        row.querySelector("span").textContent = now[prefix + "Status"];
        row.querySelector("code").textContent = token == null ? "" : "權杖 #" + token;
      }
      field(".gr-counter").textContent = "事件 " + (index+1) + " / " + events.length;
      field(".gr-clock").textContent = clock(now.atMs);
      field(".gr-now h3").textContent = now.title;
      field(".gr-now p").textContent = now.detail;
      for (const [i,b] of [...steps.children].entries()) {
        b.setAttribute("aria-pressed", String(i === index));
      }
      below.querySelector(".gr-moment").textContent = clock(now.atMs) + " · 點選任一列切換策略";
      for (const run of runs) compare(run, mode, index, capacity);
      previousReport = report;
      previousMode = mode;
      previousIndex = index;
    }
  };
}
