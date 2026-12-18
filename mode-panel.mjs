// The same report feeds the summary, map preview and cost breakdown. A preview
// never changes admission or the scheduler's recommendation.
const labels = {
  local: "本機推論", boost: "借遠端 GPU", rpc: "整筆遠端", split: "跨機分層"
};
const actions = {
  local: "A 直接運算",
  boost: "Boost · 借卡",
  rpc: "RPC · 送請求",
  split: "Split · 送中間結果"
};
const cases = {
  default: "少量同步", chat: "頻繁同步", unstable: "連線不穩", split: "顯存受限"
};
const costs = {
  queue: "等待", cold: "暖機", compute: "運算", transfer: "傳輸", sync: "同步", jitter: "抖動裕量"
};
const controls = {
  sync: ["借卡同步次數", 0, 128, "次", "每筆推論額外等遠端回覆幾次？"],
  jitter: ["網路抖動 Jitter", 0, 80, "ms", "A 每次網路來回多預留的時間。"],
  queue: ["RPC 排隊時間", 0, 800, "ms", "只有整筆送給遠端模型才會排這個隊。"],
  vram: ["單機可用顯存上限", 1, 80, "GiB", "每台都套用上限，原有顯存不會增加。"],
  remoteDelay: ["遠端額外等待", 0, 1200, "ms", "每個遠端方案各加一次，本機不加。"]
};
const slider = key => {
  const [title, min, max, unit, hint] = controls[key];
  return `<div class="mp-slider">
    <label for="mode-${key}">${title}</label>
    <output for="mode-${key}" aria-live="off"></output>
    <input type="range" id="mode-${key}" min="${min}" max="${max}" step="1"
      aria-describedby="hint-${key}" data-unit="${unit}">
    <small id="hint-${key}">${hint}</small>
  </div>`;
};
const metrics = [
  ["task", "同一筆模擬推論", "M3 5h18v12H3zM7 21h10m-5-4v4"],
  ["available", "可行方案", "M4 5h10M4 12h7M4 19h5m4-3 3 3 6-7"],
  ["winner", "AC 推薦", "m3 12 6 6L21 6"],
  ["hosts", "執行主機", "M3 4h18v6H3zM3 14h18v6H3zM7 7h2M7 17h2"],
  ["total", "預估完成", "M12 7v6l3 2M7 3h10M12 3v2M12 5a8 8 0 1 0 .01 0"],
  ["margin", "領先次名", "M3 17h18M3 7h11M17 4l4 3-4 3"]
];
const stats = `<dl class="mp-strip" aria-label="17 台園區模擬的推薦方案">
  ${metrics.map(([key, name, d]) => `<div>
    <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>${name}</dt>
    <dd data-stat="${key}"><b></b><small></small></dd>
  </div>`).join("")}
</dl>`;
const sidebar = `
  <div class="mp-tuning">
    <div class="mp-primary">${slider("sync")}${slider("jitter")}</div>
    <details class="mp-extra">
      <summary>排隊與顯存 <span></span></summary>
      <div>${slider("queue")}${slider("vram")}${slider("remoteDelay")}</div>
    </details>
  </div>
  <div class="mp-head"><h2>四種執行方式</h2><span>點選預覽路徑</span></div>
  <div class="mp-options" role="group" aria-label="預覽執行方式">
    ${Object.keys(labels).map(id => `
      <button type="button" data-preview="${id}">
        <span class="mp-line"><strong>${labels[id]}</strong><span class="mp-tag"></span><b></b></span>
        <span class="mp-line mp-sub"><span>${actions[id]}</span><span></span></span>
        <span class="mp-track" aria-hidden="true"><i></i></span>
      </button>`).join("")}
  </div>
  <p class="mp-note">橫條越短越快。藍框為地圖預覽，綠色為推薦。</p>`;
const table = `
  <section class="panel mp-costs">
    <div class="mp-head"><h2>預估完成時間拆解</h2><span>單位 ms · 各欄獨立四捨五入</span></div>
    <table aria-label="四種執行方式的估算成本，單位毫秒">
      <thead><tr><th scope="col">執行方式</th><th scope="col">主機</th>
        ${Object.values(costs).map(name => `<th scope="col">${name}</th>`).join("")}
        <th scope="col">合計</th></tr></thead>
      <tbody>${Object.entries(labels).map(([id, name]) => `
        <tr data-cost="${id}">
          <th scope="row">${name}</th><td class="mp-host"></td>
          ${Object.entries(costs).map(([key, label]) => `<td data-part="${key}" data-label="${label}"></td>`).join("")}
          <td class="mp-total"></td><td class="mp-blocker" colspan="8" hidden></td>
        </tr>`).join("")}</tbody>
    </table>
    <p class="mp-note">每列取該方式中最快的可行組合。傳輸列出資料通過線路的時間，同步計入基礎往返及額外等待回覆的時間。抖動裕量另計。</p>
  </section>`;

const format = new Intl.NumberFormat("en-US", {maximumFractionDigits: 1});
const number = n => n > 0 && n < 0.05 ? "<0.1" : format.format(n);
const ms = n => number(n) + " ms";
const hostNames = r => r.hosts.join(" → ");
const usable = r => !r.blocker && Number.isFinite(r.totalMs);

// Compare the component differences rather than the largest absolute cost.
// Gains minus losses reconcile to the margin before display rounding.
function compare(best, other) {
  const margin = other.totalMs - best.totalMs;
  if (margin < 1e-8) return `與「${labels[other.id]}」的總耗時相同。`;
  const diff = Object.keys(costs).map(k => ({key:k, ms:other.parts[k] - best.parts[k]}));
  const gain = diff.filter(d => d.ms > 0), loss = diff.filter(d => d.ms < 0);
  const sum = ds => Math.abs(ds.reduce((n,d) => n + d.ms, 0));
  const names = ds => ds.map(d => costs[d.key]).join("、");
  const trade = loss.length ? `，${names(loss)}多花 ${ms(sum(loss))}，合計快 ${ms(margin)}` : "";
  return `和「${labels[other.id]}」相比，${names(gain)}省下 ${ms(sum(gain))}${trade}。`;
}

function explain(best, next, preview, prior, axis, options) {
  if (!best) return ["暫不派工", "四種方式都受限。查看各列原因，再確認可用顯存、主機借用條件和線路是否連通。"];
  const who = `「${labels[best.id]}」· ${hostNames(best)}`;
  if (preview && preview !== best) {
    return [`預覽「${labels[preview.id]}」，AC 仍選${who}`, compare(best, preview)];
  }
  if (prior && prior !== best) {
    const change = axis && {
      sync: `借卡要額外等待 ${options.sync} 次網路來回。`,
      jitter: `A 的每次網路來回都得多留 ${options.jitter} ms。`,
      queue: `整筆交付時，常駐模型要先排隊 ${options.queue} ms。`,
      remoteDelay: `所有遠端方式都要多等 ${options.remoteDelay} ms。`,
      vram: `單機顯存上限調到 ${options.vram} GiB。`
    }[axis];
    const why = usable(prior) ? compare(best, prior) : `${prior.blocker}，無法繼續使用「${labels[prior.id]}」。`;
    return [`從「${labels[prior.id]}」改選${who}`, (change || "") + why];
  }
  if (!next) return [`唯一可行方案是${who}`, "其餘三種方式都無法滿足條件。查看下方各列的排除原因。"];
  return [`為什麼選${who}？`, compare(best, next)];
}

function updateRoute(button, row, route, longest, isBest, isShown) {
  const ok = usable(route);
  button.disabled = !ok;
  button.setAttribute("aria-pressed", String(isShown));
  button.classList.toggle("mp-best", isBest);
  button.querySelector(".mp-tag").textContent = isBest ? "推薦" : isShown ? "預覽" : "";
  button.querySelector("b").textContent = ok ? ms(route.totalMs) : "受限";
  button.querySelector(".mp-sub > span:last-child").textContent = ok ? hostNames(route) : route.blocker;
  button.querySelector(".mp-track i").style.width = ok && longest ? route.totalMs / longest * 100 + "%" : "0%";

  row.classList.toggle("mp-best", isBest);
  row.classList.toggle("mp-preview", isShown);
  const block = row.querySelector(".mp-blocker");
  block.hidden = ok;
  block.textContent = route.blocker || "";
  for (const td of row.querySelectorAll("td:not(.mp-blocker)")) {
    td.hidden = !ok;
    if (!ok) td.textContent = "";
    else if (td.dataset.part) td.textContent = number(route.parts[td.dataset.part]);
    else td.textContent = td.classList.contains("mp-host") ? hostNames(route) : number(route.totalMs);
  }
}

export function mountModePanel({onInput, onPreset, onInspect}) {
  const get = id => document.getElementById("mode-" + id);
  const side = get("side"), detail = get("detail"), strip = get("stats"), feedback = get("feedback");
  const presets = get("cases");
  // Build only once to preserve keyboard focus, expanded sections and slider
  // capture when the owner recalculates all routes on every input.
  side.innerHTML = sidebar;
  strip.innerHTML = stats;
  detail.innerHTML = table;
  feedback.innerHTML = '<div class="mp-why" aria-atomic="true"><h3></h3><p></p></div>';
  presets.innerHTML = Object.entries(cases).map(([key, title]) =>
    `<button type="button" data-preset="${key}">${title}</button>`).join("");
  const inputs = Object.keys(controls).map(key => {
    const input = get(key), out = input.parentElement.querySelector("output");
    input.oninput = () => onInput(key, input.valueAsNumber);
    return {key, input, out};
  });
  const buttons = side.querySelectorAll("[data-preview]");
  for (const button of buttons) button.onclick = () => onInspect(button.dataset.preview);
  for (const button of presets.children) button.onclick = () => onPreset(button.dataset.preset);
  function stat(key, value, unit = "") {
    const dd = strip.querySelector(`[data-stat="${key}"]`);
    dd.firstElementChild.textContent = value;
    dd.lastElementChild.textContent = unit;
  }
  function duration(key, value) {
    if (value == null) stat(key, "—");
    else if (value >= 10000) stat(key, number(value / 1000), "s");
    else stat(key, number(value), "ms");
  }
  // While dragging one slider, retain the last displaced plan even when the
  // pointer moves past the crossover. A change on another axis, a reset or a
  // topology edit starts a fresh comparison with the runner-up.
  let lastReport, lastOptions, lastAxis, displaced;
  return {
    render({options, preset, view, report, previous}) {
      if (lastReport !== report) {
        const changed = Object.keys(controls).filter(key => options[key] !== lastOptions?.[key]);
        const axis = changed.length === 1 ? changed[0] : null;
        if (!previous || !axis || lastAxis !== axis) displaced = null;
        if (previous?.winner && previous.winner !== report.winner) displaced = previous.winner;
        lastReport = report;
        lastOptions = {...options};
        lastAxis = axis;
      }
      const find = id => report.modes.find(m => m.id === id);
      const best = find(report.winner);
      const feasible = report.modes.filter(usable).sort((a,b) => a.totalMs - b.totalMs);
      const next = feasible.find(r => r !== best);
      const shown = find(view) || best;
      stat("task", "8 GiB", "32 tokens");
      stat("available", feasible.length, "/ 4");
      stat("winner", best ? labels[best.id] : "未派工");
      stat("hosts", best ? hostNames(best) : "—");
      duration("total", best?.totalMs);
      duration("margin", next && best ? next.totalMs - best.totalMs : null);
      strip.querySelector(".mp-strip").classList.toggle("mp-none", !best);
      for (const b of presets.children) b.setAttribute("aria-pressed", String(b.dataset.preset === preset));
      for (const {key, input, out} of inputs) {
        const value = options[key];
        if (input.valueAsNumber !== value) input.value = value;
        out.value = value + " " + input.dataset.unit;
        input.setAttribute("aria-valuetext", out.value);
      }
      side.querySelector(".mp-extra summary span").textContent =
        `RPC ${options.queue} ms · 顯存 ${options.vram} GiB · 遠端 +${options.remoteDelay} ms`;
      for (const button of buttons) {
        const route = find(button.dataset.preview);
        const row = detail.querySelector(`[data-cost="${route.id}"]`);
        updateRoute(button, row, route, feasible.at(-1)?.totalMs, route === best, route === shown);
      }
      const [heading, reason] = explain(best, next, shown, find(displaced), lastAxis, options);
      feedback.querySelector("h3").textContent = heading;
      feedback.querySelector("p").textContent = reason;
      feedback.querySelector(".mp-why").classList.toggle("mp-none", !best);
    }
  };
}
