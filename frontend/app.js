// JellyCore Frontend Controller: Portable Youth/Lite Edition + Zero-JS Robot Profile Wizard.
"use strict";

const $ = (id) => document.getElementById(id);
const { t, tl, getUiLang, setUiLang, applyI18nToDom } = window.JC_I18N;

const state = {
  status: null,
  telem: null,
  commResults: {},
  commFailCounts: {},
  commTesting: {},
  fontSizePx: 17,
  fontKey: "auto",
  wizDraft: null,
  wizTargetPresets: [],
  tcLast: null,
  oceanTimer: 0,
};

const FONT_SIZE_KEY = "jc_font_size_px";
const FONT_FAM_KEY = "jc_font_family";

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtVal(v, d = 0) {
  if (v === null || v === undefined || v === "") return "--";
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(d) : "--";
}

async function rpc(method, params = {}) {
  const res = await fetch("/api/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || `RPC ${method} failed`);
  return data.result;
}

function appendLog(text, level = "info") {
  const box = $("logConsole");
  if (!box) return;
  const ts = new Date().toTimeString().slice(0, 8);
  const tag = level === "error" ? "ERR" : level === "warn" ? "WRN" : "INF";
  box.textContent += `[${ts}] [${tag}] ${text}\n`;
  if (box.textContent.length > 48000) box.textContent = box.textContent.slice(-36000);
  box.scrollTop = box.scrollHeight;
}

function showToast(title, detail = "", kind = "info", ms = 3600) {
  const stack = $("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast-item ${kind}`;
  el.innerHTML = `<div class="toast-title">${esc(title)}</div>${detail ? `<div class="toast-detail">${esc(detail)}</div>` : ""}`;
  el.addEventListener("click", () => el.remove());
  stack.prepend(el);
  while (stack.children.length > 4) stack.lastElementChild.remove();
  if (ms > 0) setTimeout(() => el.remove(), ms);
}

function showBanner(msg, kind = "err") {
  const el = $("globalBanner");
  if (!el) return;
  if (!msg) { el.classList.add("hidden"); return; }
  el.className = `banner ${kind === "ok" ? "ok" : kind === "warn" ? "warn" : ""}`;
  el.innerHTML = `<span>${esc(msg)}</span><button type="button" class="btn btn-sm btn-ghost" onclick="this.parentElement.classList.add('hidden')">×</button>`;
}

function triggerOceanConnectEffect() {
  if (state.oceanTimer) clearTimeout(state.oceanTimer);
  document.body.classList.remove("swd-ocean-flash");
  void document.body.offsetWidth;
  document.body.classList.add("swd-ocean-flash");
  state.oceanTimer = setTimeout(() => {
    document.body.classList.remove("swd-ocean-flash");
    state.oceanTimer = 0;
  }, 2450);
}

// ==================== Font & Display Settings ====================
function applyFontSizePx(px, save = true) {
  const clamped = Math.max(12, Math.min(28, Math.round(Number(px) || 17)));
  state.fontSizePx = clamped;
  document.documentElement.style.setProperty("--ui-base-size", `${clamped}px`);
  if ($("rngFontSize")) $("rngFontSize").value = String(clamped);
  if ($("lblFontSizeVal")) $("lblFontSizeVal").textContent = `${clamped} px`;
  document.querySelectorAll("[data-font-preset]").forEach((b) => {
    b.classList.toggle("btn-gold", Number(b.dataset.fontPreset) === clamped);
    b.classList.toggle("btn-ghost", Number(b.dataset.fontPreset) !== clamped);
  });
  if (save) { try { localStorage.setItem(FONT_SIZE_KEY, String(clamped)); } catch {} }
}

function initFonts() {
  const sel = $("selUiFont");
  if (sel) {
    const opts = [
      ["auto", tl("自动识别系统字体", "Auto System Font")],
      ['"Microsoft YaHei", sans-serif', "Microsoft YaHei"],
      ['"Noto Sans SC", "Microsoft YaHei", sans-serif', "Noto Sans SC"],
      ['"Segoe UI", "Microsoft YaHei", sans-serif', "Segoe UI"],
      ['"PingFang SC", "Microsoft YaHei", sans-serif', "PingFang SC"],
    ];
    sel.innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join("");
    try {
      const sf = localStorage.getItem(FONT_FAM_KEY);
      if (sf && opts.some(([v]) => v === sf)) { state.fontKey = sf; sel.value = sf; }
    } catch {}
    applyFontFamily(state.fontKey);
    sel.addEventListener("change", () => applyFontFamily(sel.value));
  }
  let initPx = 17;
  try {
    const sp = Number(localStorage.getItem(FONT_SIZE_KEY));
    if (sp >= 12 && sp <= 28) initPx = sp;
  } catch {}
  applyFontSizePx(initPx, false);
}

function applyFontFamily(key) {
  state.fontKey = key;
  try { localStorage.setItem(FONT_FAM_KEY, key); } catch {}
  const val = key === "auto"
    ? '"Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif'
    : key;
  document.documentElement.style.setProperty("--ui", val);
}

function setLang(lang) {
  setUiLang(lang);
  applyI18nToDom();
  document.querySelectorAll("[data-lang-opt]").forEach((b) => b.classList.toggle("active", b.dataset.langOpt === getUiLang()));
  renderAll();
}

// ==================== Main Youth Renderers ====================
function renderStatus(st) {
  if (!st) return;
  state.status = st;
  state.wizTargetPresets = st.targetPresets || [];

  const prof = st.activeProfile;
  const connected = Boolean(st.connected);
  if ($("topbarProfileCrumb")) $("topbarProfileCrumb").textContent = prof ? prof.name : "--";
  if ($("btnConnect")) $("btnConnect").disabled = connected || !prof;
  if ($("btnDisconnect")) $("btnDisconnect").disabled = !connected;
  if ($("badgeSwd")) {
    $("badgeSwd").className = `pill ${connected ? "pill-ok" : "pill-off"}`;
    $("badgeSwd").textContent = connected ? t("top.swd_on") : t("top.swd_off");
  }

  // Profile dropdown
  const pSel = $("selProfile");
  if (pSel) {
    const list = st.profiles || [];
    const cur = prof?.id || "";
    pSel.innerHTML = list.length
      ? list.map((p) => `<option value="${esc(p.id)}"${p.id === cur ? " selected" : ""}>${esc(p.name)}</option>`).join("")
      : `<option value="">${tl("无配置（点向导新建）", "No Profile")}</option>`;
  }

  // Probe dropdown
  const prSel = $("selProbe");
  if (prSel) {
    const prev = prSel.value;
    const probes = st.probes || [];
    prSel.innerHTML = probes.length
      ? probes.map((p, i) => `<option value="${i}">${esc(p.name || p.family || `Probe ${i + 1}`)}${p.serialHint ? ` (${esc(p.serialHint)})` : ""}</option>`).join("")
      : `<option value="">${tl("未发现调试探针", "No Probe Found")}</option>`;
    if (prev && prSel.querySelector(`option[value="${prev}"]`)) prSel.value = prev;
  }

  if ($("profileSummaryPill")) {
    $("profileSummaryPill").textContent = prof
      ? `${(prof.motors || []).length} ${tl("电机", "M")} · ${(prof.imus || []).length} IMU · ${(prof.commChecks || []).length} ${tl("链路", "Links")}`
      : "--";
  }
  if ($("elfMetaPill")) {
    const ri = st.resolvedInfo;
    const verTag = st.coreVersion ? `v${st.coreVersion} · ` : "";
    $("elfMetaPill").textContent = ri
      ? `${verTag}${ri.fwIdentity ? `${ri.fwIdentity.carName}/${ri.fwIdentity.boardName} @ ${ri.fwIdentity.time}` : `ELF ${ri.sha256.slice(0, 8)}`} (${ri.symbolCount} syms${ri.fromLegacyCache ? " · cache" : ""})`
      : `${verTag}${prof ? (prof.elfExists ? tl("ELF 待解析", "ELF Pending") : tl("ELF 不存在", "ELF Missing")) : "--"}`;
  }

  if (st.identityMatch && !st.identityMatch.skipped && !st.identityMatch.ok) {
    showBanner(st.identityMatch.reason, "warn");
  } else if (st.disconnectReason) {
    showBanner(st.disconnectReason, "err");
  }

  renderAll();
}

function tempBarHtml(tVal) {
  const n = Number(tVal);
  if (!Number.isFinite(n)) return `<div class="temp-rail"><div class="temp-fill ok" style="width:0%"></div></div>`;
  const pct = Math.max(4, Math.min(100, ((n - 15) / 75) * 100));
  const cls = n >= 70 ? "err" : n >= 55 ? "warn" : "ok";
  return `<div class="temp-rail"><div class="temp-fill ${cls}" style="width:${pct.toFixed(0)}%"></div></div>`;
}

function renderAll() {
  const st = state.status;
  const prof = st?.activeProfile;
  const connected = Boolean(st?.connected);
  const telem = state.telem;

  // 1) Comm cards
  const commGrid = $("commGrid");
  if (commGrid) {
    const cards = [];
    const prSel = $("selProbe");
    const probeTxt = prSel && prSel.value !== "" ? (prSel.options[prSel.selectedIndex]?.text || "SWD") : tl("未选择探针", "No Probe");
    const idSub = connected ? (st?.identityMatch?.skipped ? tl("免验签只读监视", "No JFT1 · Read-only") : (st?.identityMatch?.ok ? tl("JFT1 签名匹配", "JFT1 Verified") : tl("签名不一致", "Mismatch"))) : tl("点击顶部「连接 SWD」开始", "Click Connect SWD");
    cards.push(`
      <div class="comm-card ${connected ? (st?.identityMatch?.ok === false ? "is-warn" : "is-ok") : ""}">
        <div class="comm-head"><span class="comm-title">${esc(t("comm.swd_title"))}</span><span class="pill ${connected ? "pill-ok" : "pill-off"}">${esc(connected ? t("comm.online") : t("comm.offline"))}</span></div>
        <div class="comm-main">${esc(probeTxt)}</div>
        <div class="comm-foot"><span>${esc(idSub)}</span></div>
      </div>
    `);

    const canEsrCfg = prof?.canEsr || {};
    const busKeys = Object.keys(canEsrCfg);
    if (busKeys.length > 0) {
      let anyErr = false, anyWarn = false;
      const lines = busKeys.map((b) => {
        const e = connected ? telem?.canEsr?.[b] : null;
        if (!e) return `${b}: --`;
        if (e.boff) { anyErr = true; return `${b}: BUS-OFF (TEC=${e.tec})`; }
        if (e.epvf || e.ewgf || e.tec > 0 || e.rec > 0) { anyWarn = true; return `${b}: ${e.lecName} TEC=${e.tec} REC=${e.rec}`; }
        return `${b}: 0 ${tl("错误", "Err")}`;
      });
      const cls = !connected ? "" : anyErr ? "is-err" : anyWarn ? "is-warn" : "is-ok";
      const pCls = !connected ? "pill-dim" : anyErr ? "pill-err" : anyWarn ? "pill-warn" : "pill-ok";
      const pTxt = !connected ? t("comm.standby") : anyErr ? t("comm.err") : anyWarn ? t("comm.warn") : t("comm.ok");
      cards.push(`
        <div class="comm-card ${cls}">
          <div class="comm-head"><span class="comm-title">${esc(t("comm.can_title"))}</span><span class="pill ${pCls}">${esc(pTxt)}</span></div>
          <div class="comm-main">${lines.map(esc).join("<br/>")}</div>
          <div class="comm-foot"><span>${tl("硬件 ESR 错误计数", "Hardware ESR")}</span></div>
        </div>
      `);
    }

    for (const cc of prof?.commChecks || []) {
      const live = connected ? (telem?.comm?.[cc.id] || {}) : {};
      const last = state.commResults[cc.id];
      const fails = state.commFailCounts[cc.id] || 0;
      const testing = Boolean(state.commTesting[cc.id]);
      let cls = "", pCls = "pill-off", pTxt = t("comm.offline");
      if (connected) {
        if (testing) { cls = "is-warn"; pCls = "pill-warn"; pTxt = tl("测试中...", "Testing..."); }
        else if (last?.error) { cls = "is-err"; pCls = "pill-err"; pTxt = tl("✕ 失败", "✕ Failed"); }
        else if (last?.ok || live.online === 1) { cls = fails > 0 ? "is-warn" : "is-ok"; pCls = fails > 0 ? "pill-warn" : "pill-ok"; pTxt = tl("● 在线", "● Online"); }
        else if (live.online === 0) { cls = "is-err"; pCls = "pill-err"; pTxt = tl("✕ 离线", "✕ Offline"); }
        else { pCls = "pill-dim"; pTxt = tl("等待读取", "Waiting"); }
      }
      const mainLine = connected
        ? `rx=${live.rxCnt ?? "--"}${live.txCnt !== undefined ? ` tx=${live.txCnt}` : ""}${last?.ok ? ` · ${last.rttMs}ms` : ""} · ${tl("失败", "Fails")} ${fails}`
        : `${cc.type === "token_echo" ? tl("双向回环", "Token Echo") : tl("在线检测", "Link Monitor")}`;
      cards.push(`
        <div class="comm-card ${cls}">
          <div class="comm-head"><span class="comm-title">${esc(getUiLang() === "en" ? (cc.labelEn || cc.labelZh || cc.id) : (cc.labelZh || cc.id))}</span><span class="pill ${pCls}">${esc(pTxt)}</span></div>
          <div class="comm-main">${esc(mainLine)}</div>
          <div class="comm-foot">
            <span>${fails > 0 ? `<button type="button" class="btn btn-sm btn-ghost" data-comm-reset="${esc(cc.id)}">${esc(t("comm.reset_fails"))}</button>` : ""}</span>
            <button type="button" class="btn btn-sm btn-gold" data-comm-test="${esc(cc.id)}" ${!connected || testing ? "disabled" : ""}>${esc(t("comm.test"))}</button>
          </div>
        </div>
      `);
    }
    commGrid.innerHTML = cards.join("");
  }

  // 2) IMUs
  const imuSec = $("imuSection");
  const imuGrid = $("imuGrid");
  const imuDefs = prof?.imus || [];
  if (imuSec && imuGrid) {
    imuSec.classList.toggle("hidden", imuDefs.length === 0);
    if (imuDefs.length > 0) {
      const liveList = connected && telem?.imus?.length ? telem.imus : imuDefs.map((i) => ({ ...i, ready: false, online: false, healthState: "standby", bus: "--", gyro: [null, null, null] }));
      const onCnt = liveList.filter((i) => i.online).length;
      if ($("imuOnlineStat")) $("imuOnlineStat").textContent = `${onCnt} / ${liveList.length} ${tl("在线", "Online")}`;
      imuGrid.innerHTML = liveList.map((imu) => {
        const stCls = !connected ? "" : imu.online ? "is-ok" : "is-err";
        const pCls = !connected ? "pill-dim" : imu.online ? "pill-ok" : imu.healthState === "detecting" ? "pill-warn" : "pill-err";
        const pTxt = !connected ? t("comm.standby") : imu.online ? (imu.activeMode === "active" ? tl("在线 · 主动上报", "Active") : tl("在线", "Online")) : (imu.healthState || "Offline");
        return `
          <div class="imu-card ${stCls}">
            <div class="comm-head">
              <span class="comm-title">${esc(imu.label || imu.expr)}</span>
              <span class="pill ${pCls}">${esc(pTxt)}</span>
            </div>
            <div class="imu-metrics">
              <div class="metric"><span class="metric-lbl">Pitch / Roll</span><div class="metric-val">${fmtVal(imu.pitch, 1)} / ${fmtVal(imu.roll, 1)}<small>°</small></div></div>
              <div class="metric"><span class="metric-lbl">Yaw / Total</span><div class="metric-val">${fmtVal(imu.yaw, 1)} / ${fmtVal(imu.yawTotal, 0)}<small>°</small></div></div>
              <div class="metric"><span class="metric-lbl">${tl("角速度 Y/Z", "Gyro Y/Z")}</span><div class="metric-val">${fmtVal(imu.gyro?.[1], 2)} / ${fmtVal(imu.gyro?.[2], 2)}<small>r/s</small></div></div>
              <div class="metric"><span class="metric-lbl">${tl("帧率 欧拉/角速度", "Rate E/G")}</span><div class="metric-val">${imu.eulerHz ?? "--"} / ${imu.gyroHz ?? "--"}<small>Hz</small></div></div>
            </div>
            <div class="motor-foot"><span>${esc(imu.bus || "--")} ${imu.txId !== null && imu.txId !== undefined ? `· tx=0x${Number(imu.txId).toString(16)} rx=0x${Number(imu.rxId ?? 0).toString(16)}` : ""}</span><span>${esc(imu.expr)}</span></div>
          </div>
        `;
      }).join("");
    }
  }

  // 3) Motors grouped dynamically
  const mc = $("motorsContainer");
  if (!mc) return;
  const motorDefs = prof?.motors || [];
  if (!motorDefs.length) {
    mc.innerHTML = `
      <div class="empty-state">
        <h3>${esc(t("sec.motors_empty_title"))}</h3>
        <p>${esc(t("sec.motors_empty_desc"))}</p>
        <button type="button" class="btn btn-gold" id="btnEmptyOpenWiz">${esc(t("sec.open_wizard"))}</button>
      </div>
    `;
    $("btnEmptyOpenWiz")?.addEventListener("click", () => openWizard(prof?.id));
    return;
  }

  const liveMotors = connected && telem?.motors?.length ? telem.motors : motorDefs.map((m) => ({
    id: m.id || m.expr, expr: m.expr, label: m.label || m.expr, group: m.group || "motors",
    kind: m.kind || "generic", motorType: m.structType || m.kind, ready: false, online: false, bus: "--",
  }));
  const groupLabels = new Map((prof?.groups || []).map((g) => [g.id, getUiLang() === "en" ? (g.labelEn || g.labelZh || g.id) : (g.labelZh || g.id)]));
  const grouped = new Map();
  for (const m of liveMotors) {
    const gk = m.group || "motors";
    if (!grouped.has(gk)) grouped.set(gk, []);
    grouped.get(gk).push(m);
  }

  const html = [];
  for (const [gk, list] of grouped.entries()) {
    const gTitle = groupLabels.get(gk) || gk;
    const onCnt = connected ? list.filter((m) => m.online).length : 0;
    const gridCls = list.length === 1 ? "one-wide" : list.length === 2 ? "two-wide" : list.length === 3 ? "three-wide" : "";
    const cardsHtml = list.map((m) => renderMotorCard(m, connected)).join("");
    html.push(`
      <div>
        <div class="group-head"><h3>${esc(gTitle)}</h3><span>${onCnt} / ${list.length} ${tl("在线", "Online")}</span></div>
        <div class="motor-grid ${gridCls}">${cardsHtml}</div>
      </div>
    `);
  }
  mc.innerHTML = html.join("");
}

function renderMotorCard(m, connected) {
  let cardCls = "", pCls = "pill-dim", pTxt = t("comm.standby");
  if (connected) {
    if (!m.ready) { pCls = "pill-off"; pTxt = tl("未初始化", "Uninit"); }
    else if (!m.online) { cardCls = "is-fault"; pCls = "pill-err"; pTxt = tl("CAN 离线", "Offline"); }
    else if (m.stalled) { cardCls = "is-fault"; pCls = "pill-err"; pTxt = tl("堵转", "Stalled"); }
    else if (m.kind === "dm" && m.state >= 0x08) { cardCls = "is-fault"; pCls = "pill-err"; pTxt = m.stateText; }
    else {
      const tMax = m.kind === "dm" ? Math.max(Number(m.tRotor) || 0, Number(m.tMos) || 0) : Number(m.tempC);
      if (Number.isFinite(tMax) && tMax >= 70) { cardCls = "is-fault"; pCls = "pill-err"; pTxt = tl("过温告警", "Over-Temp"); }
      else if (Number.isFinite(tMax) && tMax >= 55) { cardCls = "is-warn"; pCls = "pill-warn"; pTxt = tl("▲ 温度偏高", "▲ Warm"); }
      else if (m.stopFlag === 0) { pCls = "pill-warn"; pTxt = m.kind === "dm" ? `ZERO (${m.stateText})` : "STOP"; }
      else { pCls = "pill-ok"; pTxt = tl("在线", "Online"); }
    }
  }
  const busTxt = m.bus && m.bus !== "--"
    ? `${m.bus}${m.rxId !== null && m.rxId !== undefined ? ` · 0x${Number(m.rxId).toString(16)}` : ""}`
    : "CAN --";
  const dmnTxt = m.daemonTemp !== null && m.daemonTemp !== undefined ? `${tl("守护", "Dmn")} ${m.daemonTemp}/${m.daemonReload ?? "--"}` : esc(m.expr);

  let metrics = "";
  if (m.kind === "dm") {
    const tMax = Math.max(Number(m.tRotor) || 0, Number(m.tMos) || 0);
    const tDisp = connected && m.online ? `${fmtVal(m.tRotor, 0)} / ${fmtVal(m.tMos, 0)}<small>°C</small>` : `-- / --<small>°C</small>`;
    metrics = `
      <div class="metric"><span class="metric-lbl">${tl("角度", "Angle")}</span><div class="metric-val">${connected && m.online ? fmtVal(m.angleDeg, 1) : "--"}<small>°</small></div></div>
      <div class="metric"><span class="metric-lbl">${tl("力矩", "Torque")}</span><div class="metric-val">${connected && m.online ? fmtVal(m.torque, 2) : "--"}<small>Nm</small></div></div>
      <div class="metric"><span class="metric-lbl">${tl("转子/MOS", "Rotor/MOS")}</span><div class="metric-val">${tDisp}</div>${tempBarHtml(connected && m.online ? tMax : NaN)}</div>
    `;
  } else if (m.kind === "dji") {
    metrics = `
      <div class="metric"><span class="metric-lbl">${tl("转速", "Speed")}</span><div class="metric-val">${connected && m.online ? fmtVal(m.speedRpm, 0) : "--"}<small>rpm</small></div></div>
      <div class="metric"><span class="metric-lbl">${tl("电流", "Current")}</span><div class="metric-val">${connected && m.online ? fmtVal(m.realCurrent, 0) : "--"}<small>mA</small></div></div>
      <div class="metric"><span class="metric-lbl">${tl("温度", "Temp")}</span><div class="metric-val">${connected && m.online ? fmtVal(m.tempC, 0) : "--"}<small>°C</small></div>${tempBarHtml(connected && m.online ? m.tempC : NaN)}</div>
    `;
  } else {
    metrics = `
      <div class="metric"><span class="metric-lbl">${tl("角度", "Angle")}</span><div class="metric-val">${connected && m.online ? fmtVal(m.angleDeg, 1) : "--"}<small>°</small></div></div>
      <div class="metric"><span class="metric-lbl">${tl("速度", "Vel")}</span><div class="metric-val">${connected && m.online ? fmtVal(m.vel, 1) : "--"}</div></div>
      <div class="metric"><span class="metric-lbl">${tl("温度", "Temp")}</span><div class="metric-val">${connected && m.online ? fmtVal(m.tempC, 0) : "--"}<small>°C</small></div>${tempBarHtml(connected && m.online ? m.tempC : NaN)}</div>
    `;
  }
  return `
    <div class="motor-card ${cardCls}">
      <div class="motor-top">
        <div class="motor-name">${esc(m.label)}</div>
        <span class="pill ${pCls}">${esc(pTxt)}</span>
      </div>
      <div class="motor-metrics">${metrics}</div>
      <div class="motor-foot"><span>${esc(busTxt)}</span><span>${dmnTxt}</span></div>
    </div>
  `;
}

// ==================== Zero-JS Robot Profile Wizard ====================
function newBlankDraft() {
  const defT = state.wizTargetPresets[0] || { id: "stm32f4x", targetCfg: "target/stm32f4x.cfg", canEsr: { CAN1: 0x40006418, CAN2: 0x40006818 } };
  return {
    id: "", name: "", description: "", board: "", targetCfg: defT.targetCfg,
    elfPath: "", identityExpr: null, canEsr: { ...(defT.canEsr || {}) },
    canBuses: [], groups: [], motors: [], imus: [], commChecks: [], structAdapters: {},
  };
}

async function openWizard(editId = null) {
  const sel = $("wizSelExisting");
  const list = state.status?.profiles || [];
  if (sel) {
    sel.innerHTML = `<option value="">${tl("-- 新建兵种配置 --", "-- New Profile --")}</option>` +
      list.map((p) => `<option value="${esc(p.id)}"${p.id === editId ? " selected" : ""}>${esc(p.name)} (${esc(p.id)})</option>`).join("");
  }
  const tSel = $("wizTarget");
  if (tSel) {
    const presets = state.wizTargetPresets.length ? state.wizTargetPresets : [{ id: "stm32f4x", label: "STM32F4", targetCfg: "target/stm32f4x.cfg" }];
    tSel.innerHTML = presets.map((t) => `<option value="${esc(t.targetCfg)}">${esc(t.label)}</option>`).join("");
  }
  if (editId) {
    try {
      const loaded = await rpc("profile.get", { id: editId });
      state.wizDraft = {
        ...newBlankDraft(),
        ...loaded,
        motors: (loaded.motors || []).map((m) => ({ ...m, selected: true })),
        imus: (loaded.imus || []).map((i) => ({ ...i, selected: true })),
        commChecks: (loaded.commChecks || []).map((c) => ({ ...c, selected: true })),
      };
    } catch {
      state.wizDraft = newBlankDraft();
    }
  } else {
    state.wizDraft = newBlankDraft();
  }
  $("wizScanNote")?.classList.add("hidden");
  $("wizValidateBox")?.classList.add("hidden");
  syncWizardUi();
  $("profileWizardModal")?.classList.remove("hidden");
}

function syncWizardUi() {
  const d = state.wizDraft;
  if (!d) return;
  $("wizId").value = d.id || "";
  $("wizName").value = d.name || "";
  $("wizElfPath").value = d.elfPath || "";
  if ($("wizTarget")) $("wizTarget").value = d.targetCfg || "target/stm32f4x.cfg";
  if ($("wizAdapters")) $("wizAdapters").value = Object.keys(d.structAdapters || {}).length ? JSON.stringify(d.structAdapters, null, 2) : "";

  const mBox = $("wizMotorList");
  if (mBox) {
    mBox.innerHTML = (d.motors || []).length
      ? d.motors.map((m, i) => `
          <div class="wiz-item">
            <input type="checkbox" data-wm-chk="${i}" ${m.selected !== false ? "checked" : ""} />
            <div class="expr">${esc(m.expr)}<small>${esc(m.structType || m.kind)}${m.isPointer ? "*" : ""}${m.isPool ? ` · ${tl("驱动池", "Pool")}` : ""}</small></div>
            <input type="text" class="rog-input" data-wm-lbl="${i}" value="${esc(m.label || m.expr)}" placeholder="显示名称" />
            <input type="text" class="rog-input" style="width:95px" data-wm-grp="${i}" value="${esc(m.groupLabelZh || m.group || "motors")}" placeholder="分组" />
            <select class="rog-select" data-wm-kind="${i}">
              <option value="dji"${m.kind === "dji" ? " selected" : ""}>DJI</option>
              <option value="dm"${m.kind === "dm" ? " selected" : ""}>DM</option>
              <option value="generic"${m.kind === "generic" ? " selected" : ""}>Custom</option>
            </select>
          </div>
        `).join("")
      : `<div class="mini-note">${tl("尚未扫描到电机 — 请先选择 *.elf 点击「扫描实际电机与设备」，或在下方手动添加变量名。", "No motors yet — select *.elf and click Scan ELF, or add manually below.")}</div>`;
  }

  const iBox = $("wizImuList");
  if (iBox) {
    iBox.innerHTML = (d.imus || []).length
      ? d.imus.map((im, i) => `
          <div class="wiz-item">
            <input type="checkbox" data-wi-chk="${i}" ${im.selected !== false ? "checked" : ""} />
            <div class="expr">${esc(im.expr)}<small>${esc(im.structType || im.kind)}${im.isPointer ? "*" : ""}</small></div>
            <input type="text" class="rog-input" data-wi-lbl="${i}" value="${esc(im.label || im.expr)}" placeholder="显示名称" />
            <span class="pill pill-dim">${esc(im.kind)}</span>
            <span></span>
          </div>
        `).join("")
      : `<div class="mini-note">${tl("无 IMU（可跳过或手动添加）。", "No IMUs selected.")}</div>`;
  }

  const cBox = $("wizCommList");
  if (cBox) {
    cBox.innerHTML = (d.commChecks || []).length
      ? d.commChecks.map((cc, i) => `
          <div class="wiz-item">
            <input type="checkbox" data-wc-chk="${i}" ${cc.selected !== false ? "checked" : ""} />
            <div class="expr">${esc(cc.id)}<small>${esc([cc.req, cc.ok, cc.online].filter(Boolean).join(" / "))}</small></div>
            <input type="text" class="rog-input" data-wc-lbl="${i}" value="${esc(cc.labelZh || cc.id)}" placeholder="链路名称" />
            <span class="pill pill-dim">${esc(cc.type)}</span>
            <span></span>
          </div>
        `).join("")
      : `<div class="mini-note">${tl("未发现通信检测变量组（无 g_*_comm_test_* 时自动仅显示 SWD 与 CAN 状态）。", "No comm test variable groups detected.")}</div>`;
  }
}

function collectWizardDraft() {
  const d = state.wizDraft || newBlankDraft();
  const targetCfg = $("wizTarget")?.value || d.targetCfg || "target/stm32f4x.cfg";
  const preset = state.wizTargetPresets.find((p) => p.targetCfg === targetCfg);
  let adapters = {};
  const rawAdapters = String($("wizAdapters")?.value || "").trim();
  if (rawAdapters) {
    try { adapters = JSON.parse(rawAdapters); } catch { throw new Error(tl("高级字段映射 JSON 格式有误，请检查括号与引号（不需要请留空）", "Invalid JSON in structAdapters")); }
  }
  const motors = (d.motors || []).filter((m) => m.selected !== false).map(({ selected, isPool, arrayParent, arrayIndex, groupLabelZh, groupLabelEn, ...rest }) => {
    const grpLabel = String(groupLabelZh || rest.group || "motors").trim();
    const grpId = rest.group || grpLabel.toLowerCase().replace(/[^a-z0-9_]+/g, "_") || "motors";
    return { ...rest, group: grpId, _grpZh: grpLabel, _grpEn: groupLabelEn || grpLabel };
  });
  const grpMap = new Map();
  for (const m of motors) {
    if (!grpMap.has(m.group)) grpMap.set(m.group, { id: m.group, labelZh: m._grpZh, labelEn: m._grpEn });
    delete m._grpZh;
    delete m._grpEn;
  }
  return {
    schemaVersion: 1,
    id: String($("wizId")?.value || "").trim(),
    name: String($("wizName")?.value || "").trim(),
    description: d.description || "",
    board: d.board || "",
    targetCfg,
    elfPath: String($("wizElfPath")?.value || "").trim(),
    identityExpr: d.identityExpr || null,
    canEsr: preset ? { ...preset.canEsr } : (d.canEsr || {}),
    canBuses: d.canBuses || [],
    groups: [...grpMap.values()],
    motors,
    imus: (d.imus || []).filter((i) => i.selected !== false).map(({ selected, ...rest }) => rest),
    commChecks: (d.commChecks || []).filter((c) => c.selected !== false).map(({ selected, ...rest }) => rest),
    structAdapters: adapters,
  };
}

function setWizNote(id, text, kind = "") {
  const el = $(id);
  if (!el) return;
  el.className = `mini-note ${kind}`;
  el.textContent = text;
}

// ==================== Toolchain Modal ====================
async function openToolchainModal() {
  $("toolchainModal")?.classList.remove("hidden");
  await refreshToolchain();
}
async function refreshToolchain(extraInsp = null) {
  const insp = extraInsp || await rpc("toolchain.inspect");
  state.tcLast = insp;
  const body = $("tcTableBody");
  if (!body) return;
  body.innerHTML = (insp.tools || []).map((tool) => `
    <tr>
      <td><strong>${esc(tool.labelZh || tool.id)}</strong><br/><small class="muted">${esc(tool.exeName)}</small></td>
      <td><span class="pill ${tool.found ? "pill-ok" : "pill-warn"}">${tool.found ? tl("✓ 已找到", "✓ Found") : tl("缺失", "Missing")}</span></td>
      <td style="overflow-wrap:anywhere">${esc(tool.path || "--")}</td>
      <td><span class="pill ${tool.inPath ? "pill-ok" : "pill-dim"}">${tool.inPath ? "PATH ✓" : "--"}</span></td>
    </tr>
  `).join("");
}

// ==================== Events & Bindings ====================
function bindEvents() {
  $("brandJellyLogo")?.addEventListener("dblclick", () => {
    const logo = $("brandJellyLogo");
    logo.classList.remove("is-wiggling");
    void logo.offsetWidth;
    logo.classList.add("is-wiggling");
  });

  $("selProfile")?.addEventListener("change", async (e) => {
    if (!e.target.value) return;
    try {
      state.telem = null;
      state.commResults = {};
      state.commFailCounts = {};
      renderStatus(await rpc("profile.select", { id: e.target.value }));
      showToast(tl("已切换兵种配置", "Profile Switched"), e.target.options[e.target.selectedIndex]?.text || "", "ok", 2200);
    } catch (err) { showToast(tl("切换失败", "Switch Failed"), err.message, "err"); }
  });

  $("btnRefreshProbes")?.addEventListener("click", async () => {
    try {
      const inv = await rpc("probes.list");
      renderStatus({ ...state.status, probes: inv.probes, openocdProcesses: inv.openocdProcesses });
      showToast(tl("探针刷新完成", "Probes Refreshed"), `${(inv.probes || []).length} ${tl("个", "found")}`, "ok", 1800);
    } catch (err) { showToast(tl("刷新失败", "Refresh Failed"), err.message, "err"); }
  });

  $("btnConnect")?.addEventListener("click", async () => {
    const prSel = $("selProbe");
    const idx = prSel && prSel.value !== "" ? Number(prSel.value) : -1;
    const probe = idx >= 0 ? (state.status?.probes?.[idx] || null) : null;
    try {
      $("btnConnect").disabled = true;
      showBanner("");
      const st = await rpc("connect", { probe });
      renderStatus(st);
      triggerOceanConnectEffect();
      showToast(tl("SWD 连接成功", "SWD Connected"), st.activeProfile?.name || "", "ok", 2800);
      // Optional auto-run configured comm tests once on connect
      for (const cc of st.activeProfile?.commChecks || []) {
        if (cc.autoTestOnConnect && cc.req) runOneCommTest(cc.id, true).catch(() => {});
      }
    } catch (err) {
      $("btnConnect").disabled = false;
      showBanner(err.message, "err");
      showToast(tl("连接失败", "Connect Failed"), err.message, "err", 5500);
    }
  });

  $("btnDisconnect")?.addEventListener("click", async () => {
    try {
      await rpc("disconnect");
      state.telem = null;
      renderAll();
    } catch (err) { showToast(tl("断开失败", "Disconnect Failed"), err.message, "err"); }
  });

  $("commGrid")?.addEventListener("click", (e) => {
    const tBtn = e.target.closest("[data-comm-test]");
    if (tBtn) return runOneCommTest(tBtn.dataset.commTest, false);
    const rBtn = e.target.closest("[data-comm-reset]");
    if (rBtn) {
      const id = rBtn.dataset.commReset;
      state.commFailCounts[id] = 0;
      delete state.commResults[id];
      renderAll();
    }
  });

  $("btnOpenWizard")?.addEventListener("click", () => openWizard(state.status?.activeProfile?.id || null));
  $("btnCloseWizard")?.addEventListener("click", () => $("profileWizardModal")?.classList.add("hidden"));
  $("btnWizNew")?.addEventListener("click", () => openWizard(null));
  $("wizSelExisting")?.addEventListener("change", (e) => openWizard(e.target.value || null));
  $("btnWizDelete")?.addEventListener("click", async () => {
    const id = $("wizSelExisting")?.value;
    if (!id) return;
    if (!confirm(tl(`确认删除配置 ${id}？`, `Delete profile ${id}?`))) return;
    try {
      const res = await rpc("profile.delete", { id });
      renderStatus(res.status);
      openWizard(res.status?.activeProfile?.id || null);
      showToast(tl("已删除配置", "Profile Deleted"), id, "ok");
    } catch (err) { showToast(tl("删除失败", "Delete Failed"), err.message, "err"); }
  });

  $("btnWizBrowseElf")?.addEventListener("click", async () => {
    try {
      const res = await rpc("profile.browseElf");
      if (!res.cancelled && res.filePath) {
        $("wizElfPath").value = res.filePath;
        state.wizDraft.elfPath = res.filePath;
        if (!$("wizId").value) {
          const base = res.filePath.replace(/^.*[\\/]/, "").replace(/\.elf$/i, "").replace(/[^a-zA-Z0-9_-]/g, "_");
          $("wizId").value = base || "my_robot";
        }
      }
    } catch (err) { showToast(tl("打开文件对话框失败", "Picker Failed"), err.message, "err"); }
  });

  $("btnWizScanElf")?.addEventListener("click", async () => {
    const elfPath = String($("wizElfPath")?.value || "").trim();
    if (!elfPath) return setWizNote("wizScanNote", tl("请先选择 *.elf 文件", "Please select an *.elf file first"), "warn");
    try {
      setWizNote("wizScanNote", tl("正在用 arm-none-eabi-nm / gdb 扫描实际电机、IMU 与通信变量...", "Scanning ELF with arm-none-eabi-nm / gdb..."), "");
      const scan = await rpc("profile.scanElf", { elfPath, force: true });
      const d = state.wizDraft || newBlankDraft();
      d.elfPath = elfPath;
      d.targetCfg = scan.targetCfg || d.targetCfg;
      d.canEsr = scan.canEsr || d.canEsr;
      d.canBuses = scan.canBuses || [];
      d.identityExpr = scan.hasFwIdentity ? "g_fw_identity" : null;
      d.motors = scan.motors || [];
      d.imus = scan.imus || [];
      d.commChecks = scan.commChecks || [];
      if (scan.fwIdentity) {
        d.board = scan.fwIdentity.boardName;
        if (!$("wizId").value) d.id = `${scan.fwIdentity.carName}_${scan.fwIdentity.boardName}`.toLowerCase();
        if (!$("wizName").value) d.name = `${scan.fwIdentity.carName} / ${scan.fwIdentity.boardName}`;
      } else {
        if (!$("wizId").value) d.id = "custom_robot";
        if (!$("wizName").value) d.name = tl("自定义兵种", "Custom Robot");
      }
      state.wizDraft = d;
      syncWizardUi();
      setWizNote("wizScanNote", tl(`扫描完成：发现 ${d.motors.length} 个电机项（已默认勾选真实命名电机 ${d.motors.filter((m) => m.selected).length} 个）、${d.imus.length} 个 IMU、${d.commChecks.length} 组通信链路、${d.canBuses.length} 条 CAN 总线。`, `Scan complete: ${d.motors.length} motors, ${d.imus.length} IMUs, ${d.commChecks.length} comm links.`), "ok");
    } catch (err) {
      setWizNote("wizScanNote", err.message, "err");
    }
  });

  // Sync wizard list edits inline
  $("profileWizardModal")?.addEventListener("input", (e) => {
    const d = state.wizDraft;
    if (!d) return;
    if (e.target.dataset.wmLbl !== undefined) d.motors[e.target.dataset.wmLbl].label = e.target.value;
    if (e.target.dataset.wmGrp !== undefined) {
      const m = d.motors[e.target.dataset.wmGrp];
      m.groupLabelZh = e.target.value;
      m.groupLabelEn = e.target.value;
      m.group = e.target.value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_") || "motors";
    }
    if (e.target.dataset.wiLbl !== undefined) d.imus[e.target.dataset.wiLbl].label = e.target.value;
    if (e.target.dataset.wcLbl !== undefined) d.commChecks[e.target.dataset.wcLbl].labelZh = e.target.value;
  });
  $("profileWizardModal")?.addEventListener("change", (e) => {
    const d = state.wizDraft;
    if (!d) return;
    if (e.target.dataset.wmChk !== undefined) d.motors[e.target.dataset.wmChk].selected = e.target.checked;
    if (e.target.dataset.wmKind !== undefined) d.motors[e.target.dataset.wmKind].kind = e.target.value;
    if (e.target.dataset.wiChk !== undefined) d.imus[e.target.dataset.wiChk].selected = e.target.checked;
    if (e.target.dataset.wcChk !== undefined) d.commChecks[e.target.dataset.wcChk].selected = e.target.checked;
  });

  $("btnWizSelNamed")?.addEventListener("click", () => { state.wizDraft.motors.forEach((m) => { m.selected = !m.isPool; }); syncWizardUi(); });
  $("btnWizSelAll")?.addEventListener("click", () => { state.wizDraft.motors.forEach((m) => { m.selected = true; }); syncWizardUi(); });
  $("btnWizSelNone")?.addEventListener("click", () => { state.wizDraft.motors.forEach((m) => { m.selected = false; }); syncWizardUi(); });
  $("btnWizAddMotor")?.addEventListener("click", () => {
    const expr = String($("wizAddMotorExpr")?.value || "").trim();
    if (!expr) return;
    const kind = $("wizAddMotorKind")?.value || "dji";
    state.wizDraft.motors.push({ id: expr.replace(/[^a-zA-Z0-9_]/g, "_"), expr, label: expr, kind, group: "custom", groupLabelZh: tl("自定义电机", "Custom Motors"), structType: kind === "dm" ? "DMMotorInstance" : kind === "dji" ? "DJIMotorInstance" : "", isPointer: false, selected: true });
    $("wizAddMotorExpr").value = "";
    syncWizardUi();
  });
  $("btnWizAddImu")?.addEventListener("click", () => {
    const expr = String($("wizAddImuExpr")?.value || "").trim();
    if (!expr) return;
    const kind = $("wizAddImuKind")?.value || "dm_imu";
    state.wizDraft.imus.push({ id: expr.replace(/[^a-zA-Z0-9_]/g, "_"), expr, label: expr, kind, structType: kind === "dm_imu" ? "imu_t" : "INS_t", isPointer: false, selected: true });
    $("wizAddImuExpr").value = "";
    syncWizardUi();
  });

  $("btnWizValidate")?.addEventListener("click", async () => {
    try {
      const profile = collectWizardDraft();
      const res = await rpc("profile.validate", { profile });
      const lines = [];
      if (res.ok) lines.push(tl(`✓ 体检通过（共解析 ${Object.keys(res.resolved?.symbols || {}).length} 个变量）`, `✓ Validation passed (${Object.keys(res.resolved?.symbols || {}).length} symbols)`));
      for (const e of res.errors || []) lines.push(`✕ ${e}`);
      for (const w of res.warnings || []) lines.push(`⚠ ${w}`);
      setWizNote("wizValidateBox", lines.join("\n"), res.ok ? (res.warnings?.length ? "warn" : "ok") : "err");
    } catch (err) {
      setWizNote("wizValidateBox", err.message, "err");
    }
  });

  $("btnWizSave")?.addEventListener("click", async () => {
    try {
      const profile = collectWizardDraft();
      if (!profile.id) return setWizNote("wizValidateBox", tl("请填写配置 ID", "Profile ID is required"), "err");
      const val = await rpc("profile.validate", { profile });
      if (!val.ok) {
        setWizNote("wizValidateBox", val.errors.map((e) => `✕ ${e}`).join("\n"), "err");
        return;
      }
      const res = await rpc("profile.save", { profile, select: true });
      state.telem = null;
      state.commResults = {};
      state.commFailCounts = {};
      renderStatus(res.status);
      $("profileWizardModal")?.classList.add("hidden");
      showToast(tl("兵种配置已保存并启用", "Profile Saved"), profile.name || profile.id, "ok", 3000);
    } catch (err) {
      setWizNote("wizValidateBox", err.message, "err");
    }
  });

  // Settings
  $("btnOpenSettings")?.addEventListener("click", () => $("settingsModal")?.classList.remove("hidden"));
  $("btnCloseSettings")?.addEventListener("click", () => $("settingsModal")?.classList.add("hidden"));
  $("btnDoneSettings")?.addEventListener("click", () => $("settingsModal")?.classList.add("hidden"));
  document.querySelectorAll("[data-lang-opt]").forEach((b) => b.addEventListener("click", () => setLang(b.dataset.langOpt)));
  $("rngFontSize")?.addEventListener("input", (e) => applyFontSizePx(e.target.value));
  document.querySelectorAll("[data-font-preset]").forEach((b) => b.addEventListener("click", () => applyFontSizePx(b.dataset.fontPreset)));
  $("btnResetSettings")?.addEventListener("click", () => {
    applyFontSizePx(17);
    applyFontFamily("auto");
    if ($("selUiFont")) $("selUiFont").value = "auto";
    setLang("zh");
  });

  // Toolchain
  $("btnOpenToolchain")?.addEventListener("click", () => openToolchainModal());
  $("btnCloseToolchain")?.addEventListener("click", () => $("toolchainModal")?.classList.add("hidden"));
  $("btnTcRescan")?.addEventListener("click", () => refreshToolchain());
  $("btnTcBrowse")?.addEventListener("click", async () => {
    const res = await rpc("toolchain.browseFolder");
    if (!res.cancelled && res.dir) {
      $("inpTcDir").value = res.dir;
      const out = await rpc("toolchain.scan", { dir: res.dir, existing: state.tcLast?.effectiveMap || {} });
      setWizNote("tcNote", out.scan?.empty ? tl("所选目录为空文件夹", "Folder is empty") : tl(`扫描完成，发现 ${Object.keys(out.scan?.found || {}).length} 项工具`, `Found ${Object.keys(out.scan?.found || {}).length} tools`), out.scan?.empty ? "warn" : "ok");
      await refreshToolchain(out.inspected);
    }
  });
  $("btnTcScan")?.addEventListener("click", async () => {
    const dir = String($("inpTcDir")?.value || "").trim();
    if (!dir) return setWizNote("tcNote", tl("请先输入或选择目录", "Enter a directory first"), "warn");
    const out = await rpc("toolchain.scan", { dir, existing: state.tcLast?.effectiveMap || {} });
    setWizNote("tcNote", out.scan?.empty ? tl("所选目录为空文件夹", "Folder is empty") : tl(`扫描完成`, "Scan complete"), out.scan?.empty ? "warn" : "ok");
    await refreshToolchain(out.inspected);
  });
  $("btnTcSave")?.addEventListener("click", async () => {
    const out = await rpc("toolchain.applyConfig", { paths: state.tcLast?.effectiveMap || {} });
    await refreshToolchain(out.inspected);
    showToast(tl("工具链路径已保存", "Toolchain Saved"), "", "ok");
  });
  $("btnTcAddPath")?.addEventListener("click", async () => {
    const dirs = (state.tcLast?.missingPathDirs || []).map((x) => x.dir || x).filter(Boolean);
    if (!dirs.length) return setWizNote("tcNote", tl("所有已识别工具均已在 PATH 中", "All detected tools are already in PATH"), "ok");
    const out = await rpc("toolchain.addToPath", { dirs, scope: "user" });
    await refreshToolchain(out.inspected);
    setWizNote("tcNote", tl("已写入用户环境变量 PATH", "Added to User PATH"), "ok");
  });

  // Logs
  $("btnToggleLog")?.addEventListener("click", () => $("logDrawer")?.classList.toggle("hidden"));
  $("btnCloseLog")?.addEventListener("click", () => $("logDrawer")?.classList.add("hidden"));
  $("btnClearLog")?.addEventListener("click", () => { if ($("logConsole")) $("logConsole").textContent = ""; });
}

async function runOneCommTest(commId, silentOk = false) {
  if (!commId || state.commTesting[commId]) return;
  state.commTesting[commId] = true;
  renderAll();
  try {
    const res = await rpc("comm.runTest", { id: commId });
    state.commResults[commId] = res;
    if (!silentOk) showToast(tl("通信测试通过", "Comm Test OK"), `${commId} · ${res.rttMs} ms`, "ok", 2600);
  } catch (err) {
    state.commFailCounts[commId] = (state.commFailCounts[commId] || 0) + 1;
    state.commResults[commId] = { ok: false, error: err.message };
    showToast(tl("通信测试失败", "Comm Test Failed"), `${commId}: ${err.message}`, "err", 4800);
  } finally {
    state.commTesting[commId] = false;
    renderAll();
  }
}

function initFramelessWindowControls() {
  const isFrameless = Boolean(window.__JFT_FRAMELESS_HOST__ && window.chrome?.webview?.postMessage);
  document.body.classList.toggle("is-frameless-host", isFrameless);
  if (!isFrameless) return;
  const post = (m) => { try { window.chrome.webview.postMessage(m); } catch {} };
  window.chrome.webview.addEventListener("message", (ev) => {
    let data = ev.data;
    if (typeof data === "string") { try { data = JSON.parse(data); } catch { return; } }
    if (data?.type === "winState" && $("winMaxIcon")) {
      $("winMaxIcon").innerHTML = data.maximized
        ? '<rect x="1.6" y="3.2" width="7.0" height="7.0" rx="0.8"/><path d="M3.4 3.2V2.2a0.8 0.8 0 0 1 0.8-0.8h5.6a0.8 0.8 0 0 1 0.8 0.8v5.6a0.8 0.8 0 0 1-0.8 0.8h-1.2"/>'
        : '<rect x="1.8" y="1.8" width="8.4" height="8.4" rx="1"/>';
    }
  });
  post("win:queryState");
  $("btnWinMin")?.addEventListener("click", () => post("win:minimize"));
  $("btnWinMax")?.addEventListener("click", () => post("win:toggleMaximize"));
  $("btnWinClose")?.addEventListener("click", () => post("win:close"));
  $("appTopbar")?.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest("button, select, input, a, .brand-logo")) return;
    post("win:drag");
  });
  $("appTopbar")?.addEventListener("dblclick", (e) => {
    if (e.target.closest("button, select, input, a, .brand-logo")) return;
    post("win:toggleMaximize");
  });
}

function startEvents() {
  const es = new EventSource("/api/events");
  es.addEventListener("status", (e) => { try { renderStatus(JSON.parse(e.data)); } catch {} });
  es.addEventListener("telemetry", (e) => {
    try {
      state.telem = JSON.parse(e.data);
      renderAll();
    } catch {}
  });
  es.addEventListener("log", (e) => {
    try { const d = JSON.parse(e.data); appendLog(d.text, d.level); } catch {}
  });
}

(async function init() {
  initFramelessWindowControls();
  applyI18nToDom();
  initFonts();
  bindEvents();
  try {
    renderStatus(await rpc("status.get"));
    startEvents();
  } catch (e) {
    appendLog(`Init error: ${e.message}`, "error");
    showBanner(e.message, "err");
  }
})();
