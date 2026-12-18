// Only scenario inputs are used. The editor never inspects the host device.
const limits = {
  factor: [0.1, 10], coldMs: [0, 600000], untilMs: [0, 3600000], guardMs: [0, 60000],
  gib: [0, 256], wh: [0, 10000], writeMiB: [0, 1048576],
  utcOffset: [-12, 14, 0.25], startHour: [0, 23, 1], endHour: [0, 23, 1],
  mbps: [0.1, 1000000], rtt: [0, 60000], jitter: [0, 60000],
  busy: [0, 99], loss: [0, 100],
};
const kinds = {
  eth: {name: "有線網路", defaults: {rtt: 1, jitter: 0.2, loss: 0, mbps: 1000}},
  wifi: {name: "Wi-Fi", defaults: {rtt: 9, jitter: 5, loss: 0.5, mbps: 160}},
  wan: {name: "跨網域 WAN", defaults: {rtt: 22, jitter: 4, loss: 0.1, mbps: 200}},
};

function checkRange(raw, keys) {
  for (const k of keys) {
    const n = raw[k];
    if (k === "untilMs" && n === null) continue;
    const [min, max, step] = limits[k];
    if (!Number.isFinite(n) || n < min || n > max || (step && !Number.isInteger(n / step)))
      throw new RangeError("Invalid " + k);
  }
}

export function nodeDefaults(id) {
  return {
    id, factor: 1, coldMs: 0, untilMs: null, guardMs: 100,
    online: true, trusted: true, plugged: true,
    gib: 16, wh: 2, writeMiB: 1024, utcOffset: 8, startHour: 0, endHour: 0,
  };
}

// Fixed offsets make the simulated clock independent of browser time and DST.
function localHour(raw, requirements) {
  return (requirements.utcHour + raw.utcOffset + 24) % 24;
}

function blockers(raw, requirements) {
  checkRange(raw, ["factor", "coldMs", "untilMs", "guardMs", "gib", "wh", "writeMiB",
    "utcOffset", "startHour", "endHour"]);
  for (const key of ["gib", "wh", "writeMiB", "utcHour"]) {
    if (!Number.isFinite(requirements[key]) || requirements[key] < 0)
      throw new RangeError("Invalid batch requirement " + key);
  }
  if (requirements.utcHour >= 24) throw new RangeError("Invalid UTC hour");
  const reasons = [];
  if (raw.online !== true) reasons.push("主機離線");
  if (raw.trusted !== true) reasons.push("未信任");
  if (raw.plugged !== true) reasons.push("未接電源");
  if (raw.gib < requirements.gib) reasons.push("顯存不足");
  if (raw.wh < requirements.wh) reasons.push("電量預算不足");
  if (raw.writeMiB < requirements.writeMiB) reasons.push("SSD 寫入額度不足");
  const hour = localHour(raw, requirements);
  const {startHour: start, endHour: end} = raw;
  const open = start === end || (start < end ? hour >= start && hour < end : hour >= start || hour < end);
  if (!open) reasons.push("非借用時段");
  // The scheduler also checks each job's finish time, including its queue.
  if (raw.untilMs === 0) reasons.push("前景使用中");
  else if (raw.untilMs !== null && raw.untilMs <= raw.guardMs) reasons.push("已到交班時間");
  return reasons;
}

export function prepareNode(raw, requirements) {
  const {id, factor, coldMs, untilMs, guardMs} = raw;
  return {id, factor, coldMs, untilMs, guardMs, blocked: blockers(raw, requirements)[0] ?? null};
}

export function prepareEdge(raw) {
  const {id, from, to, kind, rtt, jitter, loss, mbps, busy = 0, enabled = true} = raw;
  checkRange({rtt, jitter, loss, mbps, busy}, ["rtt", "jitter", "loss", "mbps", "busy"]);
  if (typeof enabled !== "boolean" || typeof kind !== "string" || !Object.hasOwn(kinds, kind))
    throw new TypeError("Invalid link state");
  return {id, from, to, kind, rtt, jitter, loss, mbps: mbps * (100 - busy) / 100, enabled};
}

// The template is static. Scenario names and values only enter text nodes or inputs.
const template = `<style>
  .nc-card{display:grid;gap:8px;min-width:0;overflow-wrap:anywhere}
  .nc-card .nc-head{font-size:15px;font-weight:700}
  .nc-card .nc-state{padding:9px 11px;background:#e2f7ed;color:#075943;border-radius:10px;font-size:13px}
  .nc-card .nc-state[data-stop=true]{color:#8d3c13;background:#fff0df}
  .nc-card .nc-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(92px,100%),1fr));gap:8px}
  .nc-card .nc-clock{grid-template-columns:repeat(3,minmax(0,1fr));gap:4px}
  .nc-card label{display:grid;gap:3px;font-size:13px;min-width:0;margin:0}
  .nc-card input[type=number],.nc-card select{padding:5px 7px;min-height:34px;font-size:14px}
  .nc-card .nc-toggles{display:flex;gap:6px 14px;flex-wrap:wrap}
  .nc-card .nc-toggles label{display:flex;align-items:center;min-height:30px;gap:0;cursor:pointer}
  .nc-card .nc-group{border-top:1px solid var(--line);padding-top:9px;display:grid;gap:8px}
  .nc-card .nc-hint{font-size:12px;color:var(--muted);line-height:1.6}
  .nc-card input:invalid{border-color:var(--orange)}
  .nc-card .nc-warning{color:var(--orange);font-size:13px}
  @media(pointer:coarse){
    .nc-card input[type=number],.nc-card select{font-size:16px;min-height:44px}
    .nc-card .nc-toggles label{min-height:44px}
  }
</style><div class="nc-card">
  <h3 class="nc-head"></h3>
  <div class="nc-state" role="status"></div>
  <div class="nc-warning" role="alert" hidden></div>
  <div class="nc-toggles"></div>
</div>`;

function element(parent, tag, text, cls) {
  const el = parent.ownerDocument.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  parent.appendChild(el);
  return el;
}

/** Mount for a new selection. Call the returned refresh after changing batch requirements. */
export function mountControls(root, {node, edge, requirements, onChange, vramCap=null}) {
  if (!!node === !!edge) throw new Error("Select one worker or one link");
  const raw = node || edge;
  root.innerHTML = template;
  const card = root.querySelector(".nc-card");
  const status = card.querySelector(".nc-state");
  const warning = card.querySelector(".nc-warning");
  const toggles = card.querySelector(".nc-toggles");
  card.querySelector(".nc-head").textContent = node
    ? "運算節點 " + node.id
    : edge.from + " ↔ " + edge.to + " · " + edge.id;
  const inputs = new Map();
  let hours;
  const value = key => raw[key] === undefined && key === "enabled" ? true
    : raw[key] === undefined && key === "busy" ? 0 : raw[key];

  function bind(key, input) {
    const sync = () => {
      if (input.type === "checkbox") input.checked = value(key) === true;
      else input.value = value(key) ?? "";
    };
    inputs.set(input, sync);
    input.name = key;
    input.dataset.nc = key;
    sync();
    input.addEventListener(input.type === "number" ? "input" : "change", () => {
      if (!input.validity.valid) {
        warning.textContent = "請輸入 " + input.min + " 至 " + input.max + " 的有效數值，暫時沿用上個設定。";
        warning.hidden = false;
        return;
      }
      warning.hidden = true;
      raw[key] = input.type === "checkbox" ? input.checked : input.type === "number"
        ? (input.value === "" ? null : input.valueAsNumber) : input.value;
      if (key === "kind") Object.assign(raw, kinds[input.value].defaults);
      refresh();
      onChange();
    });
    input.addEventListener("blur", () => {
      if (!input.validity.valid) sync();
      warning.hidden = true;
    });
  }
  function fields(parent, pairs, cls = "nc-row") {
    const row = element(parent, "div", undefined, cls);
    for (const [key, caption] of pairs) {
      const label = element(row, "label", caption);
      const input = element(label, "input");
      const [min, max, step = "any"] = limits[key];
      Object.assign(input, {type: "number", min, max, step, required: key !== "untilMs"});
      if (key === "untilMs") input.placeholder = "不限";
      bind(key, input);
    }
  }
  function toggle(key, caption) {
    const label = element(toggles, "label");
    const input = element(label, "input");
    input.type = "checkbox";
    label.append(caption);
    bind(key, input);
  }

  if (node) {
    toggle("online", "上線");
    toggle("trusted", "信任");
    toggle("plugged", "接電源");
    fields(card, [["factor", "耗時倍率 ×"], ["coldMs", "冷啟動 ms"]]);
    const budget = element(card, "div", undefined, "nc-group");
    fields(budget, [["gib", "可借顯存 GiB"], ["wh", "可用電量 Wh"], ["writeMiB", "SSD 可寫 MiB"]]);
    element(budget, "small", vramCap?"比較時另套用單機上限。完整模型需 8 GiB，分層時每台遠端需 4 GiB。":"按整批需求檢查。改用電池即停止借用。", "nc-hint");
    const time = element(card, "div", undefined, "nc-group");
    fields(time, [["untilMs", "前景回來 ms"], ["guardMs", "交班預留 ms"]]);
    element(time, "small", "從模擬起點計時，留空不限，填 0 表示前景使用中。", "nc-hint");
    fields(time, [["utcOffset", "UTC 時差 h"], ["startHour", "起始小時"], ["endHour", "結束小時"]], "nc-row nc-clock");
    hours = element(time, "small", undefined, "nc-hint");
  } else {
    toggle("enabled", "連線");
    const label = element(card, "label", "連線類型");
    const select = element(label, "select");
    for (const [key, {name}] of Object.entries(kinds)) element(select, "option", name).value = key;
    bind("kind", select);
    element(card, "small", "切換類型會套用預設參數，保留背景占用與連線狀態。", "nc-hint");
    fields(card, [["rtt", "往返延遲 ms"], ["jitter", "抖動 ms"]]);
    fields(card, [["mbps", "頻寬 Mbps"], ["busy", "背景占用 %"], ["loss", "封包遺失 %"]]);
  }
  function refresh() {
    for (const [input, sync] of inputs) if (input !== input.ownerDocument.activeElement) sync();
    if (node) {
      const capacity = vramCap ? Math.min(node.gib,vramCap()) : node.gib;
      const reasons = vramCap ? blockers({...node,gib:capacity},{...requirements,gib:node.id==="A"?8:4}) : blockers(node, requirements);
      status.dataset.stop = String(reasons.length > 0);
      status.textContent = reasons.length ? "暫停借用 · " + reasons.join("、")
        : node.untilMs === null ? "通過整批門檻"
        : "通過整批門檻 · 需在 " + (node.untilMs - node.guardMs) + " ms 內完成";
      if(vramCap){
        const ready=capacity<8?"僅可分層":"可放完整模型";
        const deadline=node.untilMs===null?"":" · 須在 "+(node.untilMs-node.guardMs)+" ms 內完成";
        status.textContent="有效 "+capacity+" GiB · "+(reasons.length?reasons.join("、"):ready+deadline);
      }
      const minutes = Math.floor(localHour(node, requirements) * 60);
      const two = n => String(n).padStart(2, "0");
      hours.textContent = "當地 " + two(Math.floor(minutes / 60)) + ":" + two(minutes % 60) +
        " · " + (node.startHour === node.endHour ? "起訖相同，全天可借。" : "以當地時間判斷，可跨午夜，不含結束小時。");
    } else {
      const link = prepareEdge(edge);
      status.dataset.stop = String(!link.enabled || link.loss === 100);
      status.textContent = !link.enabled ? "連線已中斷" : link.loss === 100 ? "封包全數遺失"
        : "扣除背景占用後 " + Number(link.mbps.toFixed(3)) + " Mbps";
    }
  }
  refresh();
  return refresh;
}
