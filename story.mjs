// Narrate the decisions already returned by runLab. Never re-run a policy
// during playback or turn a skipped stage into a successful operation.
const machine = {near: "A", far: "B"};
const link = {ethernet: "有線", wifi: "Wi-Fi", relay: "中繼"};
const fmt = n => Number(n.toFixed(2));

function history(r) {
  const {rows, windows, windowSize, limitMs} = r.replay;
  const past = rows.find(row => row.policy === "recentP95");
  if (!past) return `最後沒有連續 ${windowSize * 2} 輪同時收到有線和 Wi-Fi 的正值延遲。先跳過雙路比較，仍能用單一路徑的探測結果選路。`;
  return `每 ${windowSize} 輪一批，回看 ${windows} 批。若選上一批 p95 較低的路，後續超過 ${limitMs} ms 的比例是 ${past.missPct}%。每批只有 ${windowSize} 筆，p95 就是最慢那筆。當前路況會另算。`;
}

function path(r) {
  const key = r.activePath;
  if (!key) return "有線、Wi-Fi 和中繼目前都沒通過連線檢查。即使遠端 B 還有顯存，工作也送不到，只能往下檢查近端 A。";
  const current = r.paths[key];
  const eligible = Object.entries(r.paths).filter(([, entry]) => entry.eligible);
  const [best, rival] = eligible.reduce((a,b) => a[1].score <= b[1].score ? a : b);
  const reason = r.trace.at(-1).reason;
  let why;
  if (eligible.length === 1) why = "只有這條路通過連線檢查。";
  else if (reason === "hold") why = "剛換過路，先等路況穩定。";
  else if (reason === "pending") why = `${link[best]} 剛領先一輪，需連贏兩輪才換路。`;
  else if (current.score > rival.score) why = "其他路徑領先不到換路所需的幅度。";
  else why = "延遲加漏包罰分，" + eligible.map(([id,p]) => link[id]+" "+fmt(p.score)).join("、") + "，越低越好。";
  return `${why}用 ${link[key]} 連到 B，p95 為 ${fmt(r.rttMs)} ms，假設頻寬 ${r.farMbps} Mbps。`;
}

function loan(r) {
  const a = r.workers.find(w => w.id === "near");
  if (r.guard.reason === "FOREGROUND") return "使用者回到 A 工作，前景操作優先。即使顯存夠，這次也不向 A 借 GPU，先讓背景工作退讓。";
  if (r.guard.reason === "POWER") return "A 拔掉了外接電源。為了避免背景推論耗盡電池，先停止接單，這次排程也不能用 A 的顯存。";
  const seconds = (r.guard.checkedAt - r.guard.quietSince) / 1000;
  return `A 已接上電源，使用者沒有操作，連續 ${seconds} 秒符合借用條件。可借 ${a.capacityGiB} GiB，接著檢查模型能否整個放進去。`;
}

function placement(r) {
  const feasible = r.placement.routes.filter(route => route.totalMs !== null);
  if (feasible.length === 2) {
    const [a,b] = feasible;
    const decision = a.totalMs === b.totalMs ? "同分時先選 A" : `選預估較快的 ${machine[r.chosen]}`;
    return `兩台都放得下。加上排隊、傳輸、往返與計算，A 要 ${fmt(a.totalMs)} ms，B 要 ${fmt(b.totalMs)} ms，${decision}。`;
  }
  if (feasible.length === 1) {
    const [w] = feasible;
    const other = w.id === "near" ? "far" : "near";
    const block = r.eligible[other] ? "顯存不夠" : "目前不可用";
    return `${machine[other]} ${block}。只有 ${machine[w.id]} 能獨自容納 ${r.job.requiredGiB} GiB 的模型，把排隊、傳輸和計算都算進去，預計 ${fmt(w.totalMs)} ms 完成。`;
  }
  const available = r.workers.filter(w => r.eligible[w.id]);
  if (!available.length) return "近端 A 暫停外借，遠端 B 又沒有合格路徑。現在連一台能執行的電腦都沒有，不能安排這份工作。";
  const sum = available.reduce((total,w) => total + w.capacityGiB, 0);
  const budgets = available.map(w => `${machine[w.id]} 有 ${w.capacityGiB} GiB`).join("，");
  const option = sum < r.job.requiredGiB ? "連分層都放不下，停止規劃。" : "單台都放不下，試著把模型分成兩段。";
  return `可用的主機中，${budgets}。合計 ${sum} GiB，需求 ${r.job.requiredGiB} GiB。${option}`;
}

function allocation(r,e) {
  if (e.mode === "single") return `${machine[e.stages[0].id]} 放得下整個模型，照單機方案處理全部 ${e.stages[0].end} 層。這樣就省下把中間結果送到另一台的時間。`;
  const counts = e.stages.map(s => `${machine[s.id]} 跑 ${s.end - s.start} 層`).join("，");
  const [fast, slow] = [...r.workers].sort((a,b) => a.computeMs - b.computeMs);
  const why = fast.computeMs < slow.computeMs ? `${machine[fast.id]} 每層 ${fmt(fast.computeMs/r.job.requiredGiB)} ms，比 ${machine[slow.id]} 的 ${fmt(slow.computeMs/r.job.requiredGiB)} ms 快。` : "兩張卡的計算速度相同。";
  return `每層假設占 1 GiB。${why}${counts}。這輪計算和跨機傳輸估計 ${fmt(e.planMs)} ms，尚未計入客戶端傳輸及排隊。`;
}

function deployment(e) {
  if (e.mode === "single") return `Dora 設定把唯一的流程節點指定給 ${machine[e.stages[0].id]}。再核對一次顯存上限，這次不用設定跨機的模型分界。`;
  const ranges = e.stages.map(s => `${machine[s.id]} 負責第 ${s.start + 1}${s.end - s.start === 1 ? "" : "–" + s.end} 層`);
  return `Dora 設定把兩段工作指定給各自主機。Mesh 設定記下分界，${ranges.join("，")}，每一層只分配一次。`;
}

function warm(e) {
  const total = e.stages.length;
  if (e.ready) return `已預約 ${total} 台主機，全部回報模型就緒。先等每一段都準備好，避免前面算完才發現後面接不了。`;
  const ready = e.events.filter(event => event === "WARM_NEAR" || event === "WARM_FAR").length;
  return `${total} 台裡只有 ${ready} 台回報就緒，${machine[e.stages.at(-1).id]} 尚未完成暖機。少了任何一段都無法完成推論，取消整組預約。`;
}

function inference(e) {
  const gateway = machine[e.stages[0].id];
  if (e.reason === "HTTP_409") return `模擬請求已送往指定入口 ${gateway}。它在查詢時可用，收到請求時卻回傳 HTTP 409。先檢查狀態，不能假設模型已算完。`;
  if (e.mode === "single") return `把完整請求交給 ${gateway}。模擬中由同一台處理全部模型層並回傳結果，不需要等另一台主機傳回中間資料。`;
  const peer = machine[e.stages[1].id];
  return `模擬請求先到 ${gateway}。它算完前段，把中間結果交給 ${peer} 接著算。預期由 ${gateway} 回覆，因此下一步要核對的入口是 ${gateway}。`;
}

function verification(e) {
  const target = machine[e.stages[0].id];
  if (e.verified) return `收到 HTTP 200，回報的服務節點和指定的 ${target} 相符，助理回覆也有文字。三項都通過才接受這份模擬結果。`;
  if (e.reason === "HTTP_409") return "入口回報請求與目前狀態衝突。缺少成功回應，先停止檢查，不把這次請求當成已完成的推論。";
  if (e.reason === "INVALID_COMPLETION") return "雖然 HTTP 200 和服務節點都對，回應裡卻沒有可供交付的助理文字。驗證失敗，不能把空答案交給使用者。";
  const problem = e.provider.servedBy ? "回覆來自另一個節點" : "回覆沒有標明服務節點";
  return `要求由 ${target} 回覆，卻發現${problem}。即使收到 HTTP 200，也不能確認是指定節點完成的，因此拒收。`;
}

// This is a separate what-if calculation, after the original request.
function migration(e) {
  const m = e.migration;
  if (!m) {
    const reason = {
      NO_SINGLE_HOST_FIT: "單台都放不下這個模型",
      NO_ALTERNATE_HOST: "目前沒有可用的第二台主機",
      ALTERNATE_VRAM: "另一台的顯存放不下整個模型",
    }[e.migrationReason];
    return `另外評估後續批次工作。${reason}，所以略過整機搬移。這項檢查不會改動本次推論的分配。`;
  }
  if (m.action === "COMPLETE") return "另外檢查後續批次工作。進度已經全部完成，無須安排搬移或重算，本次推論的分配維持不變。";
  if (m.action === "INFEASIBLE") return "另外評估後續批次工作。留在原機或換機都來不及在期限內做完，先不建議搬移。本次推論不受影響。";
  const stay = m.plans.find(p => p.mode === "STAY");
  if (m.action === "STAY") {
    const why = {COOLDOWN:"尚在冷卻期",SMALL_GAIN:"換機省下的時間太少",LOCAL_FASTEST:"換機沒有更快"}[m.reason];
    return `另估後續批次工作。留在 ${machine[m.from]} 要 ${fmt(stay.total)} 秒，${why}，建議留在原機。這項估算不改動本次推論。`;
  }
  const move = m.plans.find(p => p.mode === m.action);
  const how = m.action === "RESTORE" ? "還原進度" : "從頭重算";
  return `另估後續批次工作。留在 ${machine[m.from]} 要 ${fmt(stay.total)} 秒，改到 ${machine[m.to]} ${how}要 ${fmt(move.total)} 秒，預估省 ${fmt(m.savedSeconds)} 秒。只做比較，未搬移推論狀態。`;
}

function finish(e) {
  if (e.verified) return "模擬推論完成。已釋放本次預約，把通過驗證的一行待辦交給使用者。瀏覽器回放預設文字，沒有啟動 GPU。";
  if (e.dispatched) return "模擬請求已送出，回應未通過驗證。本次預約已釋放，使用者只收到錯誤狀態，沒有收到推論文字。";
  if (e.events.includes("RELEASED")) {
    const why = {MODEL_MISMATCH:"目錄中的模型與請求不符",UNAVAILABLE:"指定的服務節點已離線",WARMUP_FAILED:"暖機失敗"}[e.reason];
    return `模擬在派工前停止。${why}，整組預約已釋放。沒有送出推論請求，也沒有可交付的答案。`;
  }
  return "目前無法安排這份模擬工作。沒有預約任何主機，也沒有送出推論請求。調整資源或網路條件後可再試一次。";
}

export function story({routing:r, execution:e}) {
  const steps = [];
  const add = (id,title,text) => steps.push({id,title,text});
  add("inbox","收到任務",`收到一筆會議紀錄，要整理成一行待辦。這次模擬需要 ${r.job.requiredGiB} GiB 顯存，假設上傳 ${r.job.requestMB} MB、回傳 ${r.job.responseMB} MB，先找能接單的電腦。`);
  add("replay","回看延遲",history(r));
  add("path",r.activePath ? "選擇路徑" : "遠端不通",path(r));
  add("guard","檢查借用",loan(r));
  add("place","比較單機",placement(r));
  if (e.stages.length) {
    add("split",e.mode === "split" ? "模型分層" : "單機執行",allocation(r,e));
    add("deploy","部署計畫",deployment(e));
  }
  if (e.events.includes("RESERVED")) add("warm",e.ready ? "預約暖機" : "暖機失敗",warm(e));
  if (e.dispatched) {
    add("infer","送出推論",inference(e));
    add("verify",e.verified ? "驗證回覆" : "拒收回覆",verification(e));
  }
  if (e.verified) add("migrate","後續批次",migration(e));
  add("done",e.verified ? "交付結果" : "停止任務",finish(e));
  return steps;
}
