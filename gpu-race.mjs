// Counterfactual replay for the campus A/M → F experiment. Event timestamps
// are fixed arrivals at the coordinator or worker, not measured network RTTs.
// All jobs request the same size. A grant owns one reusable slot of that size.
// Successful starts run past the observation window and renew any valid lease.
// A stale start can be accepted by F without recreating its expired grant.

export function runRace({capacity = 24, demand = 16, leaseMs = 300, delayMs = 500} = {}) {
  // Keep both traces comparable. Only the command's arrival crosses the
  // expiration/retry pair; there are no simultaneous events or tie-breakers.
  if (![24, 32].includes(capacity) || demand !== 16 || leaseMs !== 300 || ![100, 500].includes(delayMs))
    throw new RangeError("Unknown campus GPU race preset");
  const scenario = {capacity, demand, leaseMs, delayMs};
  const runs = ["none", "reserve", "lease", "fence"].map(mode => replay(scenario, mode));
  return {...scenario, runs};
}

function replay({capacity, demand, leaseMs, delayMs}, mode) {
  const reserved = mode !== "none";
  const leased = mode === "lease" || mode === "fence";
  const fenced = mode === "fence";
  const expires = 10 + leaseMs, arrival = 10 + delayMs;
  const events = [];
  const slots = Array.from({length: Math.floor(capacity / demand)}, () => ({owner: null, seen: 0}));
  const client = () => ({status: "讀取快照", token: null, slot: null, promised: false, accepted: false});
  const a = client(), m = client();
  let serial = 0, oversoldGiB = 0, expired = false, staleRejected = false, staleAccepted = false;

  function emit(atMs, actor, title, detail, transfer = actor !== "F") {
    // Promises include independent decisions made from local snapshots.
    // Holds count live coordinator grants, including running jobs. Accepted
    // demand counts worker approvals, not successful physical allocations.
    const promisedGiB = demand * (Number(a.promised) + Number(m.promised));
    const heldGiB = demand * slots.filter(s => s.owner).length;
    const acceptedGiB = demand * (Number(a.accepted) + Number(m.accepted));
    oversoldGiB = Math.max(oversoldGiB, promisedGiB - capacity, acceptedGiB - capacity);
    // Waiting and a skipped retry are local events. Avoid animating a
    // message just because a scheduler appears in a timeline entry.
    events.push({atMs, actor, transfer, title, detail, promisedGiB, heldGiB, acceptedGiB,
      aStatus: a.status, mStatus: m.status, aToken: a.token, mToken: m.token});
  }

  function claim(c) {
    if (reserved) {
      // Single atomic check-and-reserve at the allocator. Each scheduler's
      // earlier free-space snapshot is advisory only.
      const slot = slots.find(s => !s.owner);
      if (!slot) {
        c.status = "等待空位";
        return false;
      }
      slot.owner = c;
      c.slot = slot;
      if (fenced) c.token = ++serial;
    }
    c.promised = true;
    c.status = "指令在途";
    return true;
  }

  function start(c) {
    // Only the fenced worker checks a generation. It remembers the highest
    // token it accepted for THIS slot. A newer token on an unrelated slot
    // cannot supersede this command. TTL alone is invisible to the worker.
    const stale = c === a && expired;
    if (fenced && c.token < c.slot.seen) {
      c.status = "舊指令遭拒";
      staleRejected = stale;
      return;
    }
    if (fenced) c.slot.seen = c.token;
    c.accepted = true;
    c.status = stale ? "舊指令獲准" : "啟動獲准";
    if (stale) staleAccepted = true;
  }

  emit(0, "both", "兩地讀到同一份快照",
    `A 和 M 都看到 F 可借 ${capacity} GiB。每筆需要 ${demand} GiB，兩筆共需 ${2 * demand} GiB。`);
  claim(a);
  const grant = !reserved ? "A 直接承諾派工" : leased ? `A 取得 ${leaseMs} ms 租約` : "A 取得無期限預約";
  emit(10, "A", "A 送出啟動指令",
    `${grant}${fenced ? "與權杖 #1" : ""}。指令延遲 ${delayMs} ms，將於 T+${arrival} ms 抵達 F。`);

  if (!claim(m)) {
    emit(20, "M", "M 預約失敗",
      `原子預約時只剩 ${capacity - demand} GiB，放不下 M。M 等到 T+${expires + 10} ms 再試。`);
  } else if (!reserved) {
    emit(20, "M", "M 也自行承諾",
      `沒有共同預約，兩地各自承諾 ${demand} GiB。` +
      (2 * demand > capacity ? `已超賣 ${2 * demand - capacity} GiB，兩筆都還沒啟動。` : "這次容量剛好足夠。"));
  } else {
    emit(20, "M", "M 取得另一個空位",
      `F 還能保留 ${demand} GiB 給 M。` + (fenced ? "權杖 #2 屬於另一個槽，不會取代 A 的 #1。" : "兩筆可同時執行。"));
  }

  if (m.promised) {
    start(m);
    emit(30, "M", "F 核准 M 啟動",
      `M 的指令先抵達，F 核准 ${demand} GiB 啟動需求。` + (leased ? "執行期間會續租。" : "A 的指令仍在途中。"));
  } else {
    emit(30, "M", "M 等待，F 尚未啟動",
      `A 占有 ${demand} GiB 預約，指令仍在途中。M 沒取得預約，不能啟動。`,false);
  }

  function deliverA() {
    start(a);
    if (staleRejected) {
      emit(arrival, "A", "F 拒絕 A 的舊指令",
        `同一個槽已接受 M 的 #${a.slot.seen}。A 的 #${a.token} 較舊，F 在啟動前拒絕它。`);
    } else if (staleAccepted) {
      emit(arrival, "A", "F 核准了過期指令", fenced
        ? "M 使用另一個槽。A 的槽未收到更新權杖，單靠世代比較無法辨認租約過期。"
        : "租約只在預約端到期。F 沒有查驗指令世代，仍核准 A 啟動。");
    } else {
      emit(arrival, "A", "F 核准 A 啟動", !reserved
        ? `F 先後核准兩筆，啟動需求合計 ${2 * demand} GiB。`
        : leased ? "A 在租期內抵達，啟動後持續續租。" : "A 的預約一直有效，啟動後繼續占用空位。");
    }
  }
  if (arrival < expires) deliverA();

  if (leased && !a.accepted) {
    expired = true;
    a.slot.owner = null;
    a.promised = false;
    a.status = "租約到期";
    emit(expires, "F", "回收 A 的預約",
      `A 未及時啟動或續租，釋出 ${demand} GiB。回收不會撤回網路中已送出的指令。`);
  } else {
    emit(expires, "F", leased ? "A 已續租" : "沒有到期回收", !reserved
      ? "兩地都沒有預約，沒有租約可回收。"
      : a.accepted ? "A 已獲准啟動，執行中仍占用空位。" : "A 的指令還沒到。無期限預約使空位一直被占住。");
  }
  if (m.accepted) {
    emit(expires + 10, "M", "M 無須重試", "M 已在 T+30 ms 獲准啟動，不再申請第二份容量。",false);
  } else if (claim(m)) {
    start(m);
    emit(expires + 10, "M", "M 重試並獲准啟動", fenced
      ? "M 接手 A 的槽。F 在啟動前記住這個槽的新權杖 #2。"
      : "M 接手釋出的空位，啟動後持續續租。A 的舊指令還在途中。");
  } else {
    emit(expires + 10, "M", "M 重試仍需等待", a.accepted
      ? "A 正在執行，M 正常排隊等候資源。"
      : "F 尚未核准任何啟動，A 的預約卻無法自動釋出，M 只能空等。");
  }
  if (arrival > expires) deliverA();

  const blocked = !m.accepted;
  let outcome, detail;
  if (staleRejected) {
    outcome = "拒絕舊指令，只有 M 啟動";
    detail = "租約讓空位可以重用。F 記住新持有者的世代，擋下舊指令。";
  } else if (oversoldGiB) {
    outcome = (staleAccepted ? "舊指令獲准，超額 " : "重複承諾，超賣 ") + oversoldGiB + " GiB";
    detail = `F 核准的啟動需求達 ${2 * demand} GiB，超出 ${capacity} GiB。實機可能配置失敗，這裡只計核准量。`;
  } else if (staleAccepted) {
    outcome = "過期指令獲准，未超額";
    detail = "容量足夠，但 A 的權限已到期。若到期就要拒絕，F 還須查驗租約或接收撤銷通知。";
  } else if (blocked) {
    outcome = arrival > expires ? "A 延遲，M 曾空等" : "A 執行中，M 正常排隊";
    detail = arrival > expires ? "A 一直保留空位，M 重試時 F 仍閒置。若 A 永久失聯，需另行回收。"
      : "觀察結束時 A 仍在執行，剩餘容量不足。M 必須等 A 釋出資源。";
  } else {
    outcome = "容量足夠，兩筆獲准";
    detail = fenced ? "M 和 A 使用不同的槽。較新的 #2 不會擋掉另一個槽仍有效的 #1。"
      : "這次兩筆需求都放得下，觀察期間沒有超賣。";
  }
  emit(520, "F", outcome, detail);
  return {mode, events, summary: {oversoldGiB, staleAccepted, staleRejected, blocked, outcome}};
}
