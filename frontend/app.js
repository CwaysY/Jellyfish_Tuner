// Jellyfish Tuner Frontend Controller
"use strict";

const $ = (id) => document.getElementById(id);

const { t, tl, getUiLang, setUiLang, applyI18nToDom } = window.JFT_I18N || {
  t: (k) => k,
  tl: (zh) => zh,
  getUiLang: () => "zh",
  setUiLang: () => {},
  applyI18nToDom: () => {},
};

const state = {
  status: null,
  telem: null,
  board: "GIMBAL",
  car: "SENTRY",
  pitchLimitResult: null,
  prevPitchLimitResult: null,
  pitchLimitMarginDeg: 0.5,
  zeroMarginWriteWarned: false,
  pitchGravityResult: null,
  tauArmResult: null,
  legZeroResult: null,
  swLegTable: null,
  scopePaused: false,
  scopeNormalize: false,
  scopePickerOpen: true,
  scopeSelected: {}, // boardKey -> Set/Array of channel ids
  scopeFilter: "",
  scopeHistory: [], // { ts, ch: { ...all evaluated channel ids... } }
  stagedMacros: {}, // macroName -> value ready for C code patch
  lastDisconnectReason: null,
  lastIdentityAlertKey: null,
  commFailCount: 0,
  pcCommFailCount: 0,
  commAutoRunning: false,
  commAutoProgress: "",
  commConnSeq: 0,
  commAutoTestedSeq: 0,
  idAudit: null,
  idAuditScope: "active",
  rttLogOpen: false,
  rttWarnOnly: false,
  lastIdConflictToastKey: "",
  releaseUpdate: null,
  pendingUpdateModal: false,
  releaseUpdateBusy: false,
  prevGimbalMotorsSig: null,
  canvasMonoFont: '"Cascadia Mono", "Consolas", "Noto Sans SC", "Microsoft YaHei", monospace',
  fontSizePx: 17,
  fontScale: 1,
  graphRowHeight: 28,
  detectedFonts: null,
  uiMode: "full",
  defaultUiMode: "full",
  sidebarCollapsed: false,
  autoFontSize: true,
  taskHudMinimized: false,
  taskHudOpen: false,
  taskHudMeta: null,
  wizDraft: { mode: "full", lang: "zh", gh: "skip" },
};

const FONT_STORAGE_KEY = "jft_ui_font";
const FONT_SIZE_KEY = "jft_font_size_px";
const FONT_AUTO_KEY = "jft_font_auto";
const FONT_MIN_PX = 12;
const FONT_DEFAULT_PX = 17;
const FONT_MAX_PX = 28;
const UI_MODE_KEY = "jft_ui_mode";
const SIDEBAR_COLLAPSED_KEY = "jft_sidebar_collapsed";
const LATIN_UI_FONT_CANDIDATES = ["Segoe UI Variable Text", "Segoe UI", "SF Pro Text", "Inter", "Roboto"];
const CJK_UI_FONT_CANDIDATES = [
  { id: "PingFang SC", label: "苹方 PingFang SC" },
  { id: "HarmonyOS Sans SC", label: "HarmonyOS Sans SC" },
  { id: "Noto Sans SC", label: "思源黑体 Noto Sans SC" },
  { id: "Source Han Sans CN", label: "思源黑体 Source Han Sans" },
  { id: "Microsoft YaHei", label: "微软雅黑 Microsoft YaHei" },
  { id: "MiSans", label: "小米 MiSans" },
  { id: "DengXian", label: "等线 DengXian" },
  { id: "WenQuanYi Micro Hei", label: "文泉驿微米黑" },
];
const MONO_FONT_CANDIDATES = [
  "Cascadia Mono",
  "Cascadia Code",
  "JetBrains Mono",
  "Sarasa Mono SC",
  "YaHei Consolas Hybrid",
  "SF Mono",
  "Consolas",
];

function quoteFont(name) {
  return /^(system-ui|-apple-system|BlinkMacSystemFont|sans-serif|serif|monospace)$/i.test(name)
    ? name
    : `"${name}"`;
}

function getCanvasMonoFont(sizePx = 12) {
  const scaled = Math.max(10, Math.round(sizePx * (state.fontScale || 1)));
  return `${scaled}px ${state.canvasMonoFont}`;
}

function applyFontSizePx(rawPx, { save = true, redraw = true } = {}) {
  const px = Math.max(FONT_MIN_PX, Math.min(FONT_MAX_PX, Math.round(Number(rawPx) || FONT_DEFAULT_PX)));
  state.fontSizePx = px;
  state.fontScale = px / FONT_DEFAULT_PX;
  state.graphRowHeight = Math.max(28, Math.round(28 * state.fontScale));
  document.documentElement.style.setProperty("--ui-base-size", `${px}px`);
  document.documentElement.style.setProperty("--graph-row-h", `${state.graphRowHeight}px`);
  if (save) {
    try { localStorage.setItem(FONT_SIZE_KEY, String(px)); } catch {}
  }
  if ($("rngFontSize")) $("rngFontSize").value = String(px);
  if ($("lblFontSizeVal")) $("lblFontSizeVal").textContent = `${px} px (${Math.round(state.fontScale * 100)}%)`;
  document.querySelectorAll("[data-font-preset]").forEach((btn) => {
    const active = Number(btn.dataset.fontPreset) === px;
    btn.classList.toggle("btn-gold", active);
    btn.classList.toggle("btn-ghost", !active);
  });
  if (redraw) {
    redrawAllCharts();
    if (gitState?.graph) renderGitGraph(gitState.graph);
  }
}

function detectInstalledSystemFonts() {
  const cvs = document.createElement("canvas");
  const ctx = cvs.getContext("2d");
  const baselines = ["monospace", "sans-serif", "serif"];
  const isAvailable = (fontName, sample) => {
    for (const base of baselines) {
      ctx.font = `72px ${base}`;
      const baseW = ctx.measureText(sample).width;
      ctx.font = `72px "${fontName}", ${base}`;
      const testW = ctx.measureText(sample).width;
      if (Math.abs(testW - baseW) > 0.5) return true;
    }
    return false;
  };
  const latin = LATIN_UI_FONT_CANDIDATES.filter((f) => isAvailable(f, "mmmmmmmmmmlli1234567890"));
  const cjk = CJK_UI_FONT_CANDIDATES.filter((f) => isAvailable(f.id, "中文清晰度测试字体宽度123"));
  const mono = MONO_FONT_CANDIDATES.filter((f) => isAvailable(f, "mmmmmmmmmmlli0123456789"));
  return { latin, cjk, mono };
}

function applyUiFontPreference(choiceId, detected) {
  const { latin, cjk, mono } = detected;
  const cjkIds = cjk.map((x) => x.id);
  const latinList = latin.length ? latin : ["Segoe UI"];
  const monoList = mono.length ? mono : ["Consolas"];
  let uiStack;
  let monoStack;

  if (choiceId === "system-default") {
    uiStack = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    monoStack = [...monoList, ...cjkIds.slice(0, 2), "monospace"].map(quoteFont).join(", ");
  } else if (choiceId && choiceId !== "auto") {
    const isDualMono = choiceId === "YaHei Consolas Hybrid" || choiceId === "Sarasa Mono SC";
    const restCjk = cjkIds.filter((id) => id !== choiceId);
    uiStack = isDualMono
      ? [...latinList, choiceId, ...restCjk, "system-ui", "sans-serif"].map(quoteFont).join(", ")
      : [...latinList, choiceId, ...restCjk, "system-ui", "sans-serif"].map(quoteFont).join(", ");
    monoStack = isDualMono
      ? [choiceId, ...monoList.filter((m) => m !== choiceId), ...restCjk.slice(0, 1), "monospace"].map(quoteFont).join(", ")
      : [...monoList, choiceId, ...restCjk.slice(0, 1), "monospace"].map(quoteFont).join(", ");
  } else {
    uiStack = [...latinList, ...cjkIds, "system-ui", "-apple-system", "sans-serif"].map(quoteFont).join(", ");
    monoStack = [...monoList, ...cjkIds.slice(0, 2), "monospace"].map(quoteFont).join(", ");
  }

  document.documentElement.style.setProperty("--ui", uiStack);
  document.documentElement.style.setProperty("--mono", monoStack);
  state.canvasMonoFont = monoStack;
}

function redrawAllCharts() {
  if (state.swLegTable || state.status?.workspaceConfig?.legTable) {
    drawLegTableChart(state.swLegTable || state.status.workspaceConfig.legTable);
  }
  if (state.pitchGravityResult && !$("cardPitchGravityCalib")?.classList.contains("hidden")) {
    drawPitchGravityChart(state.pitchGravityResult);
  }
  if (state.tauArmResult && !$("cardTauArmCalib")?.classList.contains("hidden")) {
    drawTauArmChart(state.tauArmResult);
  }
  if ($("tab-tuner")?.classList.contains("active")) drawScope();
}

function renderFontSelectorOptions(detected) {
  const sel = $("selUiFont");
  if (!sel || !detected) return;
  const primaryCjk = detected.cjk[0]?.label || tl("系统默认", "System Default");
  const primaryMono = detected.mono[0] || "monospace";
  let saved = "auto";
  try { saved = localStorage.getItem(FONT_STORAGE_KEY) || "auto"; } catch {}
  const validIds = new Set(["auto", "system-default", ...detected.cjk.map((c) => c.id), ...detected.mono]);
  if (!validIds.has(saved)) saved = "auto";

  const opts = [
    `<option value="auto">${tl("自动识别", "Auto")} (${escHtml(primaryCjk)})</option>`,
    ...detected.cjk.map((f) => `<option value="${escHtml(f.id)}">${escHtml(f.label)}</option>`),
    ...detected.mono
      .filter((m) => /Hybrid|Sarasa/i.test(m))
      .map((m) => `<option value="${escHtml(m)}">${escHtml(m)} (${tl("双语等宽", "Dual Mono")})</option>`),
    `<option value="system-default">${tl("系统原装 (system-ui)", "System Native (system-ui)")}</option>`,
  ];
  sel.innerHTML = opts.join("");
  sel.value = saved;
  const summary = tl(
    `已识别本机字体: ${[...detected.latin.slice(0, 1), primaryCjk].join(" + ")} | 等宽: ${primaryMono}`,
    `Detected fonts: ${[...detected.latin.slice(0, 1), primaryCjk].join(" + ")} | Mono: ${primaryMono}`
  );
  sel.title = summary;
  if ($("lblFontDetectedInfo")) $("lblFontDetectedInfo").textContent = summary;
}

function initSystemFonts() {
  const detected = detectInstalledSystemFonts();
  state.detectedFonts = detected;
  let saved = "auto";
  try { saved = localStorage.getItem(FONT_STORAGE_KEY) || "auto"; } catch {}
  const validIds = new Set(["auto", "system-default", ...detected.cjk.map((c) => c.id), ...detected.mono]);
  if (!validIds.has(saved)) saved = "auto";

  renderFontSelectorOptions(detected);
  const sel = $("selUiFont");
  if (sel) {
    sel.onchange = () => {
      const next = sel.value || "auto";
      try { localStorage.setItem(FONT_STORAGE_KEY, next); } catch {}
      applyUiFontPreference(next, detected);
      redrawAllCharts();
      showToast(tl("已切换界面字体", "UI Font Updated"), sel.options[sel.selectedIndex]?.text || next, "ok", 2200);
    };
  }
  applyUiFontPreference(saved, detected);

  let savedPx = FONT_DEFAULT_PX;
  try {
    const raw = Number(localStorage.getItem(FONT_SIZE_KEY));
    if (Number.isFinite(raw) && raw >= FONT_MIN_PX && raw <= FONT_MAX_PX) savedPx = raw;
  } catch {}
  applyFontSizePx(savedPx, { save: false, redraw: false });
}

function computeAutoFontSizePx() {
  const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement.clientHeight || 720;
  // Unified Standard baseline (17px on 1080p/1440px, matching Youth Edition's readable default) for BOTH Full & Youth modes.
  if (vw <= 1080 || vh <= 640) return 15;
  if (vw <= 1360 || vh <= 760) return 16;
  if (vw <= 1980) return FONT_DEFAULT_PX;
  if (vw <= 2700) return 18;
  return 19;
}

function applyAutoFontSizeIfEnabled({ redraw = true } = {}) {
  if (!state.autoFontSize) return;
  const autoPx = computeAutoFontSizePx();
  if (autoPx !== state.fontSizePx || redraw) {
    applyFontSizePx(autoPx, { save: false, redraw });
  }
  syncAutoFontBtn();
}

function syncAutoFontBtn() {
  const btn = $("btnFontAuto");
  if (!btn) return;
  btn.classList.toggle("btn-gold", Boolean(state.autoFontSize));
  btn.classList.toggle("btn-ghost", !state.autoFontSize);
}

function setUiMode(mode, { save = true, notify = false } = {}) {
  const next = mode === "youth" ? "youth" : "full";
  state.uiMode = next;
  document.body.classList.toggle("ui-mode-youth", next === "youth");
  document.querySelectorAll("[data-ui-mode-opt]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.uiModeOpt === next);
  });
  if (save) {
    try { localStorage.setItem(UI_MODE_KEY, next); } catch {}
  }
  if (state.autoFontSize) {
    applyFontSizePx(computeAutoFontSizePx(next), { save: false, redraw: false });
    syncAutoFontBtn();
  }
  if (next === "youth") {
    renderYouthDashboard();
  } else {
    requestAnimationFrame(() => {
      redrawAllCharts();
      if (gitState?.graph && $("tab-git")?.classList.contains("active")) renderGitGraph(gitState.graph);
    });
  }
  if (notify) {
    showToast(
      next === "youth" ? tl("已切换到青春版", "Switched to Lite Mode") : tl("已切换到完整版", "Switched to Full Mode"),
      next === "youth"
        ? tl("仅显示电机状态与通信状态（连接 SWD 含海底水母特效）", "Motors & communication only (with ocean jellyfish SWD effect)")
        : tl("已恢复全部仪表盘、标定、示波器与 Git 工具", "Full dashboard, calibration, scope & Git restored"),
      "ok",
      2600
    );
  }
}

function setSidebarCollapsed(collapsed, { save = true } = {}) {
  const next = Boolean(collapsed);
  state.sidebarCollapsed = next;
  document.body.classList.toggle("sidebar-collapsed", next);
  const btn = $("btnToggleSidebar");
  if (btn) {
    btn.textContent = next ? "»" : "«";
    btn.title = `${next ? t("nav.expand") : t("nav.collapse")} (Ctrl+B)`;
  }
  if (save) {
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0"); } catch {}
  }
  // Allow CSS width transition to settle, then resize canvases cleanly.
  setTimeout(() => {
    redrawAllCharts();
    if (gitState?.graph && $("tab-git")?.classList.contains("active")) renderGitGraph(gitState.graph);
  }, 290);
}

function initDisplayAndModeControls() {
  let savedMode = "full";
  try {
    const raw = localStorage.getItem(UI_MODE_KEY);
    if (raw === "youth" || raw === "full") savedMode = raw;
  } catch {}
  setUiMode(savedMode, { save: false, notify: false });

  let savedCol = null;
  try { savedCol = localStorage.getItem(SIDEBAR_COLLAPSED_KEY); } catch {}
  const initCollapsed = savedCol === "1" ? true : (savedCol === "0" ? false : (window.innerWidth > 0 && window.innerWidth < 1100));
  setSidebarCollapsed(initCollapsed, { save: false });

  let savedAuto = null;
  try { savedAuto = localStorage.getItem(FONT_AUTO_KEY); } catch {}
  state.autoFontSize = savedAuto !== "0";
  if (state.autoFontSize) {
    applyFontSizePx(computeAutoFontSizePx(), { save: false, redraw: false });
  }
  syncAutoFontBtn();

  let resizeRaf = 0;
  const onViewportChange = () => {
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if (state.autoFontSize) applyAutoFontSizeIfEnabled({ redraw: false });
      redrawAllCharts();
    });
  };
  window.addEventListener("resize", onViewportChange);

  // Re-bind matchMedia listener whenever display DPI changes (moving window across monitors).
  let dpiMq = null;
  const bindDpiWatcher = () => {
    if (typeof window.matchMedia !== "function") return;
    if (dpiMq && dpiMq.removeEventListener) dpiMq.removeEventListener("change", onDpiChange);
    dpiMq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    if (dpiMq && dpiMq.addEventListener) dpiMq.addEventListener("change", onDpiChange);
  };
  const onDpiChange = () => {
    bindDpiWatcher();
    onViewportChange();
  };
  bindDpiWatcher();

  const mainPanel = $("mainPanel");
  if (mainPanel && typeof ResizeObserver === "function") {
    let roRaf = 0;
    const ro = new ResizeObserver(() => {
      if (roRaf) cancelAnimationFrame(roRaf);
      roRaf = requestAnimationFrame(() => {
        roRaf = 0;
        if (state.uiMode !== "youth") redrawAllCharts();
      });
    });
    ro.observe(mainPanel);
  }
}

function syncSettingsModalState() {
  const lang = getUiLang();
  document.querySelectorAll("[data-lang-opt]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.langOpt === lang);
  });
  document.querySelectorAll("[data-default-mode-opt]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.defaultModeOpt === state.defaultUiMode);
  });
  applyFontSizePx(state.fontSizePx, { save: false, redraw: false });
  syncAutoFontBtn();
  if (state.detectedFonts) renderFontSelectorOptions(state.detectedFonts);
}

function applyLanguageChange(lang) {
  setUiLang(lang);
  applyI18nToDom();
  syncSettingsModalState();
  setSidebarCollapsed(state.sidebarCollapsed, { save: false });
  renderYouthDashboard();

  tunerRenderedBoard = null;
  lastScopePickerSig = "";
  if (state.status) renderStatus(state.status);
  else {
    renderStandbyGauges(state.board);
    renderDmCanButtons();
    renderTunerGroups();
    renderScopePicker(true);
    renderPitchLimitCompare();
    renderCalibBoardVisibility(state.board);
  }
  if (state.telem) renderTelemetry(state.telem);
  if (gitState.auth) renderGitAuthGate(gitState.auth);
  if (gitState.overview) renderGitOverview(gitState.overview);
  if (gitState.graph) renderGitGraph(gitState.graph);
  syncUpdateControlsLabel();
  if (gitState.lastUpdateResult) {
    applyUpdateBadgeUI(gitState.lastUpdateResult, { toastOnUpdate: false });
  } else if (gitState.overview) {
    syncUpdatePillFromOverview(gitState.overview);
  }
  if ($("btnToggleMiniLog")) {
    $("btnToggleMiniLog").textContent = $("miniLogDrawer")?.classList.contains("hidden")
      ? t("log.toggle_up")
      : t("log.toggle_dn");
  }
  if ($("btnScopePause")) {
    $("btnScopePause").textContent = state.scopePaused ? t("tuner.resume") : t("tuner.pause");
  }
  if ($("btnScopeTogglePicker")) {
    $("btnScopeTogglePicker").textContent = state.scopePickerOpen ? t("tuner.scope_hide") : t("tuner.scope_show");
  }
  applyPitchMargin({ showFeedback: false });
  renderToolchainButton();
  if (!$("toolchainModal")?.classList.contains("hidden")) renderToolchainModal();
  refreshBackups();
  refreshComList();
  redrawAllCharts();
}

const SCOPE_COLORS = [
  "#ff1e38", "#d6a04b", "#38bdf8", "#4ade80", "#c084fc",
  "#fb923c", "#2dd4bf", "#f472b6", "#facc15", "#60a5fa",
];

const R2D = 57.2957795;
const LEG4 = ["LF", "LB", "RB", "RF"];

function buildBoardScopeCatalog(board) {
  const gimbal = [
    { id: "gimbal_imu_pitch", cat: tl("Pitch 常用", "Pitch Common"), label: tl("IMU Pitch (°)", "IMU Pitch (°)"), def: true, fn: (r) => r["gimbal_dbg_imu_pitch_deg"] ?? r["dmImu.pitch"] },
    { id: "gimbal_ref_pitch", cat: tl("Pitch 常用", "Pitch Common"), label: tl("Ref Pitch (°)", "Ref Pitch (°)"), def: true, fn: (r) => r["gimbal_cmd_send.pitch"] },
    { id: "gimbal_pitch_tau", cat: tl("Pitch 常用", "Pitch Common"), label: tl("Pitch 扭矩 (Nm)", "Pitch Torque (Nm)"), def: true, fn: (r) => r["pitchMotor.torque"] ?? r["gimbal_dbg_pitch_torque"] },
    { id: "gimbal_grav_ff", cat: tl("Pitch 常用", "Pitch Common"), label: tl("重力前馈 (Nm)", "Gravity FF (Nm)"), def: true, fn: (r) => r["gimbal_pitch_gravity_ff"] },
    { id: "gimbal_pitch_err", cat: tl("Pitch 常用", "Pitch Common"), label: tl("Pitch 误差 (°)", "Pitch Error (°)"), def: true, fn: (r) => r["gimbal_dbg_pitch_err_deg"] },

    { id: "pitch_total_deg", cat: tl("Pitch 细节", "Pitch Detail"), label: tl("Pitch 电机总角 (°)", "Pitch Total Angle (°)"), fn: (r) => r["pitchMotor.total_deg"] },
    { id: "pitch_vel", cat: tl("Pitch 细节", "Pitch Detail"), label: tl("Pitch 电机速 (r/s)", "Pitch Motor Vel (r/s)"), fn: (r) => r["pitchMotor.vel"] },
    { id: "pitch_imu_spd", cat: tl("Pitch 细节", "Pitch Detail"), label: tl("Pitch IMU 速 (r/s)", "Pitch IMU Vel (r/s)"), fn: (r) => r["s_pitch_speed_fb"] },
    { id: "pitch_fb_deg", cat: tl("Pitch 细节", "Pitch Detail"), label: tl("Pitch 反馈角 (°)", "Pitch Fb Angle (°)"), fn: (r) => r["s_pitch_angle_fb"] },
    { id: "pitch_temp", cat: tl("Pitch 细节", "Pitch Detail"), label: tl("Pitch 转子温 (°C)", "Pitch Rotor Temp (°C)"), fn: (r) => r["pitchMotor.t_rotor"] },
    { id: "pitch_test_ff", cat: tl("Pitch 细节", "Pitch Detail"), label: tl("扫角测试前馈 (Nm)", "Sweep Test FF (Nm)"), fn: (r) => r["gimbal_pitch_gravity_test_tau"] },

    { id: "yaw_cmd", cat: "Yaw / DM-IMU", label: tl("Yaw 目标 (°)", "Yaw Target (°)"), fn: (r) => r["gimbal_cmd_send.yaw"] },
    { id: "yaw_fb", cat: "Yaw / DM-IMU", label: tl("Yaw IMU 反馈 (°)", "Yaw IMU Fb (°)"), fn: (r) => r["s_yaw_angle_fb"] ?? r["dmImu.yaw_total"] },
    { id: "yaw_total_deg", cat: "Yaw / DM-IMU", label: tl("Yaw 电机总角 (°)", "Yaw Total Angle (°)"), fn: (r) => r["yawMotor.total_deg"] },
    { id: "yaw_vel", cat: "Yaw / DM-IMU", label: tl("Yaw 电机速 (r/s)", "Yaw Motor Vel (r/s)"), fn: (r) => r["yawMotor.vel"] },
    { id: "yaw_imu_spd", cat: "Yaw / DM-IMU", label: tl("Yaw IMU 速 (r/s)", "Yaw IMU Vel (r/s)"), fn: (r) => r["s_yaw_speed_fb"] },
    { id: "yaw_tau", cat: "Yaw / DM-IMU", label: tl("Yaw 扭矩 (Nm)", "Yaw Torque (Nm)"), fn: (r) => r["yawMotor.torque"] },
    { id: "yaw_fric_ff", cat: "Yaw / DM-IMU", label: tl("Yaw 摩擦前馈 (Nm)", "Yaw Friction FF (Nm)"), fn: (r) => r["gimbal_yaw_fric_ff"] },
    { id: "yaw_temp", cat: "Yaw / DM-IMU", label: tl("Yaw 转子温 (°C)", "Yaw Rotor Temp (°C)"), fn: (r) => r["yawMotor.t_rotor"] },
    { id: "dm_imu_roll", cat: "Yaw / DM-IMU", label: "DM-IMU Roll (°)", fn: (r) => r["dmImu.roll"] },

    { id: "fric_l_spd", cat: tl("发射机构", "Shooter"), label: tl("左摩擦轮速 (rpm)", "Fric L Speed (rpm)"), fn: (r) => r["frictionL.speed"] },
    { id: "fric_r_spd", cat: tl("发射机构", "Shooter"), label: tl("右摩擦轮速 (rpm)", "Fric R Speed (rpm)"), fn: (r) => r["frictionR.speed"] },
    { id: "loader_spd", cat: tl("发射机构", "Shooter"), label: tl("拨弹盘速 (rpm)", "Loader Speed (rpm)"), fn: (r) => r["loader.speed"] },
    { id: "loader_cur", cat: tl("发射机构", "Shooter"), label: tl("拨弹盘电流", "Loader Current"), fn: (r) => r["loader.real_current"] },
  ];

  const chassis = [
    { id: "ch_z", cat: tl("底盘常用", "Chassis Common"), label: tl("高度 s_z (cm)", "Height s_z (cm)"), def: true, fn: (r) => Number.isFinite(r["s_out.z"] ?? r["s_z"]) ? (r["s_out.z"] ?? r["s_z"]) * 100 : undefined },
    { id: "ch_pitch", cat: tl("底盘常用", "Chassis Common"), label: tl("机身 Pitch (°)", "Body Pitch (°)"), def: true, fn: (r) => r["chassisImu.pitch"] ?? (Number.isFinite(r["s_in.theta"]) ? r["s_in.theta"] * R2D : undefined) },
    { id: "ch_tau0", cat: tl("底盘常用", "Chassis Common"), label: tl("LF 力矩 tau[0]", "LF Torque tau[0]"), def: true, fn: (r) => r["s_in.tau[0]"] },
    { id: "ch_tau2", cat: tl("底盘常用", "Chassis Common"), label: tl("RB 力矩 tau[2]", "RB Torque tau[2]"), def: true, fn: (r) => r["s_in.tau[2]"] },
    { id: "ch_n0", cat: tl("底盘常用", "Chassis Common"), label: tl("LF 支撑力 n_hat[0]", "LF Support n_hat[0]"), def: true, fn: (r) => r["s_out.n_hat[0]"] },

    { id: "ch_zt", cat: tl("高度与姿态", "Height & Attitude"), label: tl("目标高 z_t (cm)", "Target z_t (cm)"), fn: (r) => Number.isFinite(r["s_z_t"]) ? r["s_z_t"] * 100 : undefined },
    { id: "ch_zman", cat: tl("高度与姿态", "Height & Attitude"), label: tl("限幅高 z_managed (cm)", "z_managed (cm)"), fn: (r) => Number.isFinite(r["s_out.dbg.z_managed"]) ? r["s_out.dbg.z_managed"] * 100 : undefined },
    { id: "ch_roll", cat: tl("高度与姿态", "Height & Attitude"), label: tl("机身 Roll (°)", "Body Roll (°)"), fn: (r) => r["chassisImu.roll"] ?? (Number.isFinite(r["s_in.phi"]) ? r["s_in.phi"] * R2D : undefined) },
    { id: "ch_slope_p", cat: tl("高度与姿态", "Height & Attitude"), label: tl("地形坡度 Pitch (°)", "Terrain Pitch (°)"), fn: (r) => Number.isFinite(r["s_slope_p_lpf"]) ? r["s_slope_p_lpf"] * R2D : undefined },
    { id: "ch_slope_r", cat: tl("高度与姿态", "Height & Attitude"), label: tl("地形坡度 Roll (°)", "Terrain Roll (°)"), fn: (r) => Number.isFinite(r["s_slope_r_lpf"]) ? r["s_slope_r_lpf"] * R2D : undefined },
    { id: "ch_nsum", cat: tl("高度与姿态", "Height & Attitude"), label: tl("四腿总支撑力 nsum (N)", "4-Leg Support nsum (N)"), fn: (r) => r["s_out.dbg.nsum"] },
    { id: "ch_ax", cat: tl("高度与姿态", "Height & Attitude"), label: tl("前向加速度 ax", "Accel ax"), fn: (r) => r["s_in.ax"] },
    { id: "ch_ay", cat: tl("高度与姿态", "Height & Attitude"), label: tl("侧向加速度 ay", "Accel ay"), fn: (r) => r["s_in.ay"] },
    { id: "ch_wx", cat: tl("高度与姿态", "Height & Attitude"), label: tl("横滚角速 wx", "Roll Rate wx"), fn: (r) => r["s_in.wx"] },
    { id: "ch_wy", cat: tl("高度与姿态", "Height & Attitude"), label: tl("俯仰角速 wy", "Pitch Rate wy"), fn: (r) => r["s_in.wy"] },
    { id: "ch_gimbal_yaw", cat: tl("高度与姿态", "Height & Attitude"), label: tl("云台偏角 (°)", "Gimbal Yaw (°)"), fn: (r) => Number.isFinite(r["chassis_cmd_recv.gimbal_yaw"]) ? r["chassis_cmd_recv.gimbal_yaw"] : (Number.isFinite(r["chassis_cmd_recv.gimbal_yaw_cdeg"]) ? r["chassis_cmd_recv.gimbal_yaw_cdeg"] * 0.01 : undefined) },

    ...LEG4.map((n, i) => ({ id: `ch_q${i}`, cat: tl("髋角 q / q*", "Hip q / q*"), label: tl(`${n} 髋角 q[${i}] (°)`, `${n} Hip q[${i}] (°)`), fn: (r) => Number.isFinite(r[`s_in.q[${i}]`]) ? r[`s_in.q[${i}]`] * R2D : undefined })),
    ...LEG4.map((n, i) => ({ id: `ch_qs${i}`, cat: tl("髋角 q / q*", "Hip q / q*"), label: tl(`${n} 目标 q*[${i}] (°)`, `${n} Target q*[${i}] (°)`), fn: (r) => Number.isFinite(r[`s_out.q_star[${i}]`]) ? r[`s_out.q_star[${i}]`] * R2D : undefined })),
    ...LEG4.map((n, i) => ({ id: `ch_ql${i}`, cat: tl("髋角 q / q*", "Hip q / q*"), label: tl(`${n} 载荷 q_load[${i}] (°)`, `${n} Load q_load[${i}] (°)`), fn: (r) => Number.isFinite(r[`s_out.q_load[${i}]`]) ? r[`s_out.q_load[${i}]`] * R2D : undefined })),
    ...LEG4.map((n, i) => ({ id: `ch_qd${i}`, cat: tl("髋角 q / q*", "Hip q / q*"), label: tl(`${n} 髋速 qd[${i}]`, `${n} Hip Vel qd[${i}]`), fn: (r) => r[`s_in.qd[${i}]`] })),

    { id: "ch_tau1", cat: tl("力矩 & 姿态力", "Torque & f_att"), label: tl("LB 力矩 tau[1]", "LB Torque tau[1]"), fn: (r) => r["s_in.tau[1]"] },
    { id: "ch_tau3", cat: tl("力矩 & 姿态力", "Torque & f_att"), label: tl("RF 力矩 tau[3]", "RF Torque tau[3]"), fn: (r) => r["s_in.tau[3]"] },
    ...LEG4.map((n, i) => ({ id: `ch_tcmd${i}`, cat: tl("力矩 & 姿态力", "Torque & f_att"), label: `${n} tau_cmd`, fn: (r) => r[`s_out.tau_cmd[${i}]`] })),
    ...LEG4.map((n, i) => ({ id: `ch_timp${i}`, cat: tl("力矩 & 姿态力", "Torque & f_att"), label: `${n} tau_imp`, fn: (r) => r[`s_out.tau_imp[${i}]`] })),
    ...LEG4.map((n, i) => ({ id: `ch_tff${i}`, cat: tl("力矩 & 姿态力", "Torque & f_att"), label: `${n} tau_ff`, fn: (r) => r[`s_out.tau_ff[${i}]`] })),
    ...LEG4.map((n, i) => ({ id: `ch_fatt${i}`, cat: tl("力矩 & 姿态力", "Torque & f_att"), label: `${n} f_att`, fn: (r) => r[`s_out.dbg.f_att[${i}]`] })),
    ...LEG4.slice(1).map((n, k) => ({ id: `ch_n${k + 1}`, cat: tl("力矩 & 姿态力", "Torque & f_att"), label: `${n} n_hat[${k + 1}]`, fn: (r) => r[`s_out.n_hat[${k + 1}]`] })),

    ...LEG4.map((n, i) => ({ id: `w${i}_spd`, cat: tl("四轮转速 / 电流", "Wheel Speed / Cur"), label: tl(`W${i + 1}[${n}] 转速 rpm`, `W${i + 1}[${n}] Speed rpm`), fn: (r) => r[`driven${i}.speed`] })),
    ...LEG4.map((n, i) => ({ id: `w${i}_ref`, cat: tl("四轮转速 / 电流", "Wheel Speed / Cur"), label: tl(`W${i + 1}[${n}] 目标 ref`, `W${i + 1}[${n}] Ref`), fn: (r) => r[`driven${i}.pid_ref`] })),
    ...LEG4.map((n, i) => ({ id: `w${i}_cur`, cat: tl("四轮转速 / 电流", "Wheel Speed / Cur"), label: tl(`W${i + 1}[${n}] 电流 cur`, `W${i + 1}[${n}] Cur`), fn: (r) => r[`driven${i}.real_current`] })),
    ...LEG4.map((n, i) => ({ id: `w${i}_set`, cat: tl("四轮转速 / 电流", "Wheel Speed / Cur"), label: tl(`W${i + 1}[${n}] 给定 set`, `W${i + 1}[${n}] Set`), fn: (r) => r[`driven${i}.set`] })),
  ];

  if (board === "CHASSIS") return chassis;
  if (board === "ONE") return [...gimbal, ...chassis];
  return gimbal;
}

function getActiveScopeBoard() {
  return state.mcuIdentity?.boardName || state.board || "GIMBAL";
}

function getSelectedScopeIds(board = getActiveScopeBoard()) {
  const cat = buildBoardScopeCatalog(board);
  if (!state.scopeSelected[board]) {
    try {
      const saved = JSON.parse(localStorage.getItem(`jft_scope_${board}`) || "null");
      if (Array.isArray(saved) && saved.length) {
        const validSet = new Set(cat.map((c) => c.id));
        const filtered = saved.filter((id) => validSet.has(id));
        if (filtered.length) {
          state.scopeSelected[board] = filtered;
          return filtered;
        }
      }
    } catch {}
    state.scopeSelected[board] = cat.filter((c) => c.def).map((c) => c.id);
  }
  return state.scopeSelected[board];
}

function saveSelectedScopeIds(board, ids) {
  state.scopeSelected[board] = ids;
  try { localStorage.setItem(`jft_scope_${board}`, JSON.stringify(ids)); } catch {}
}

async function rpc(method, params = {}) {
  const res = await fetch("/api/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "RPC 失败");
  return data.result;
}

function appendLog(text, level = "info") {
  const stamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const prefix = level === "error" ? "[ERR]" : level === "warn" ? "[WRN]" : "[INF]";
  const line = `${stamp} ${prefix} ${text}\n`;
  for (const el of [$("logConsole"), $("miniLogConsole")]) {
    if (!el) continue;
    el.textContent += line;
    if (el.textContent.length > 48000) el.textContent = el.textContent.slice(-36000);
    el.scrollTop = el.scrollHeight;
  }
  const last = $("lastLogLine");
  if (last) {
    last.textContent = `${stamp} ${prefix} ${text}`;
    last.style.color = level === "error" ? "#fda4af" : level === "warn" ? "#fcd34d" : "#94a3b8";
  }
}

function showToast(title, detail = "", type = "info", durationMs = 3800) {
  const stack = $("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast-item ${type}`;
  el.innerHTML = `<div class="toast-title">${title}</div>${detail ? `<div class="toast-detail">${detail}</div>` : ""}`;
  el.onclick = () => el.remove();
  stack.prepend(el);
  while (stack.children.length > 5 && stack.lastElementChild) stack.lastElementChild.remove();
  setTimeout(() => { if (el.parentNode) el.remove(); }, durationMs);
}

function setActivity(text, busy = false) {
  const pill = $("actState");
  if (!pill) return;
  pill.textContent = text;
  pill.classList.toggle("busy", Boolean(busy));
}

function syncManagedButtons() {
  const connected = Boolean(state.status?.connected);
  const limRun = Boolean(state.status?.pitchLimitState?.running);
  if ($("btnConnect")) $("btnConnect").disabled = connected;
  if ($("btnDisconnect")) $("btnDisconnect").disabled = !connected;
  if ($("btnStartPitchLim")) $("btnStartPitchLim").disabled = limRun;
  if ($("btnStopPitchLim")) $("btnStopPitchLim").disabled = !limRun;
  if ($("btnSavePitchLim")) $("btnSavePitchLim").disabled = !state.pitchLimitResult;
  if ($("btnSaveLegZero")) $("btnSaveLegZero").disabled = !state.legZeroResult;
  if ($("btnSaveLegTable")) $("btnSaveLegTable").disabled = !state.swLegTable;
  if ($("btnApplyPitchGravityRam")) $("btnApplyPitchGravityRam").disabled = !state.pitchGravityResult;
  if ($("btnSavePitchGravityCode")) $("btnSavePitchGravityCode").disabled = !state.pitchGravityResult;
  if ($("btnSaveTauArmCode")) $("btnSaveTauArmCode").disabled = !state.tauArmResult;
  if ($("btnOpenCom")) $("btnOpenCom").disabled = Boolean(state.status?.serialOpen);
  if ($("btnCloseCom")) $("btnCloseCom").disabled = !state.status?.serialOpen;
  if (typeof syncUpdateControlsLabel === "function") syncUpdateControlsLabel();
  if (typeof renderDualCommStatus === "function" && state.status) renderDualCommStatus(state.status, state.telem);
  if (typeof renderIdAuditPanel === "function" && state.idAudit) renderIdAuditPanel(state.idAudit);
}

async function withBusy(btn, busyLabel, actionTitle, fn) {
  const origHtml = btn ? btn.innerHTML : null;
  if (btn) {
    btn.disabled = true;
    btn.classList.add("is-busy");
    if (busyLabel) btn.textContent = busyLabel;
  }
  setActivity(actionTitle, true);
  appendLog(`[OP] ${actionTitle}`);
  showToast(actionTitle, tl("正在执行，请稍候...", "Executing, please wait..."), "info", 2200);
  try {
    return await fn();
  } catch (e) {
    toastError(e);
  } finally {
    if (btn) {
      btn.classList.remove("is-busy");
      if (origHtml !== null) btn.innerHTML = origHtml;
      btn.disabled = false;
    }
    syncManagedButtons();
    setActivity(t("log.ready"), false);
  }
}

function toastError(err) {
  const msg = err.message || String(err);
  appendLog(msg, "error");
  showBanner(`${tl("操作失败：", "Error: ")}${msg}`, "error");
  showToast(tl("操作失败", "Operation Failed"), msg, "err", 6500);
}

function showBanner(msg, type = "warn") {
  const b = $("globalBanner");
  if (!msg) {
    b.classList.add("hidden");
    b.textContent = "";
    return;
  }
  b.className = `banner ${type === "warn" ? "warn" : ""}`;
  b.innerHTML = `<span>${msg}</span><button class="btn btn-sm btn-ghost" onclick="document.getElementById('globalBanner').classList.add('hidden')">${tl("忽略", "Dismiss")}</button>`;
}

// ==================== Navigation ====================
document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    $(`tab-${btn.dataset.tab}`).classList.add("active");
    setTimeout(() => {
      if (state.swLegTable || state.status?.workspaceConfig?.legTable) {
        drawLegTableChart(state.swLegTable || state.status.workspaceConfig.legTable);
      }
      if (state.pitchGravityResult && !$("cardPitchGravityCalib")?.classList.contains("hidden")) {
        drawPitchGravityChart(state.pitchGravityResult);
      }
      if (state.tauArmResult && !$("cardTauArmCalib")?.classList.contains("hidden")) {
        drawTauArmChart(state.tauArmResult);
      }
      renderScopePicker();
      drawScope();
    }, 30);
  });
});

// ==================== BMW M4 / M Power SVG Instrument Dial Renderer ====================
const GAUGE_CX = 110;
const GAUGE_CY = 98;
const GAUGE_START_DEG = 145;
const GAUGE_SWEEP_DEG = 250;

function arcPathDeg(cx, cy, r, d0, d1) {
  if (Math.abs(d1 - d0) < 0.08) return "";
  const a0 = (d0 * Math.PI) / 180;
  const a1 = (d1 * Math.PI) / 180;
  const x0 = cx + r * Math.cos(a0);
  const y0 = cy + r * Math.sin(a0);
  const x1 = cx + r * Math.cos(a1);
  const y1 = cy + r * Math.sin(a1);
  const sweepFlag = d1 >= d0 ? 1 : 0;
  const largeFlag = Math.abs(d1 - d0) > 180 ? 1 : 0;
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${largeFlag} ${sweepFlag} ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

const GAUGE_SMOOTH_TAU_S = 0.085;
const gaugeAnimState = new Map();
let gaugeAnimRaf = 0;
let gaugeAnimLastTs = 0;

function gaugeValToDeg(val, min, max) {
  const ratio = Math.max(0, Math.min(1, (val - min) / (max - min || 1)));
  return GAUGE_START_DEG + ratio * GAUGE_SWEEP_DEG;
}

function isGaugeInRedline(num, { redFrom = null, redAbs = null, redAbove = null, redBelow = null } = {}) {
  if (!Number.isFinite(num)) return false;
  if (redFrom !== null && num >= redFrom) return true;
  if (redAbove !== null && num >= redAbove) return true;
  if (redBelow !== null && num <= redBelow) return true;
  if (redAbs !== null && Math.abs(num) >= redAbs) return true;
  return false;
}

function computeGaugeState(spec) {
  const { val, min, max, centerZero = false, redFrom = null, redAbs = null, redAbove = null, redBelow = null, accent = "#00a8ff", fmt = (v) => v.toFixed(2) } = spec;
  const num = Number(val);
  const valid = Number.isFinite(num);
  const hasZero = (min < 0 && max > 0) || (max < 0 && min > 0);
  const parkVal = centerZero && hasZero ? 0 : min;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const effVal = valid ? Math.max(lo, Math.min(hi, num)) : parkVal;
  const valDeg = gaugeValToDeg(effVal, min, max);
  const zeroDeg = centerZero && hasZero ? gaugeValToDeg(0, min, max) : GAUGE_START_DEG;
  const rotDeg = valDeg - 270; // local needle points UP (270 deg)
  const inRed = valid && isGaugeInRedline(num, { redFrom, redAbs, redAbove, redBelow });
  const arcD = valid ? arcPathDeg(GAUGE_CX, GAUGE_CY, 77, zeroDeg, valDeg) : "";
  return {
    valid,
    num,
    rotDeg,
    zeroDeg,
    inRed,
    arcD,
    arcColor: inRed ? "#ff2424" : accent,
    text: valid ? fmt(num) : "--",
  };
}

function renderGaugeCard(spec) {
  const {
    key,
    label,
    min,
    max,
    unit,
    majorSteps = 6,
    minorPerStep = 3,
    centerZero = false,
    redFrom = null,
    redAbs = null,
    redAbove = null,
    redBelow = null,
    tickFmt = (v) => (Math.abs(v) < 1e-6 ? "0" : Number.isInteger(v) ? String(v) : v.toFixed(2)),
  } = spec;
  const gs = computeGaugeState(spec);
  const endDeg = GAUGE_START_DEG + GAUGE_SWEEP_DEG;

  const tickParts = [];
  for (let i = 0; i <= majorSteps; i++) {
    const frac = i / majorSteps;
    const v = min + (max - min) * frac;
    const deg = GAUGE_START_DEG + frac * GAUGE_SWEEP_DEG;
    const rad = (deg * Math.PI) / 180;
    const isRed = isGaugeInRedline(v, { redFrom, redAbs, redAbove, redBelow });
    const isZero = centerZero && Math.abs(v) < 1e-6;
    const x1 = GAUGE_CX + 62 * Math.cos(rad);
    const y1 = GAUGE_CY + 62 * Math.sin(rad);
    const x2 = GAUGE_CX + 73 * Math.cos(rad);
    const y2 = GAUGE_CY + 73 * Math.sin(rad);
    const tx = GAUGE_CX + 49 * Math.cos(rad);
    const ty = GAUGE_CY + 49 * Math.sin(rad);
    const tickCol = isRed ? "#ff3b4a" : isZero ? "#38bdf8" : "#cbd5e1";
    const numCol = isRed ? "#fda4af" : isZero ? "#7dd3fc" : "#94a3b8";
    tickParts.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${tickCol}" stroke-width="${isZero ? 2.2 : 1.8}" stroke-linecap="round"/>`);
    tickParts.push(`<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" fill="${numCol}" font-size="9.5" font-weight="700" font-family="var(--mono)" text-anchor="middle" dominant-baseline="central">${tickFmt(v)}</text>`);

    if (i < majorSteps && minorPerStep > 1) {
      for (let m = 1; m < minorPerStep; m++) {
        const mf = (i + m / minorPerStep) / majorSteps;
        const mv = min + (max - min) * mf;
        const md = GAUGE_START_DEG + mf * GAUGE_SWEEP_DEG;
        const mrad = (md * Math.PI) / 180;
        const mRed = isGaugeInRedline(mv, { redFrom, redAbs, redAbove, redBelow });
        const mx1 = GAUGE_CX + 67.5 * Math.cos(mrad);
        const my1 = GAUGE_CY + 67.5 * Math.sin(mrad);
        const mx2 = GAUGE_CX + 73 * Math.cos(mrad);
        const my2 = GAUGE_CY + 73 * Math.sin(mrad);
        tickParts.push(`<line x1="${mx1.toFixed(1)}" y1="${my1.toFixed(1)}" x2="${mx2.toFixed(1)}" y2="${my2.toFixed(1)}" stroke="${mRed ? "#991b1b" : "#475569"}" stroke-width="1"/>`);
      }
    }
  }

  const redZonePaths = [];
  const loVal = Math.min(min, max);
  const hiVal = Math.max(min, max);
  const pushRedArc = (vA, vB) => {
    const cA = Math.max(loVal, Math.min(hiVal, vA));
    const cB = Math.max(loVal, Math.min(hiVal, vB));
    const dA = gaugeValToDeg(cA, min, max);
    const dB = gaugeValToDeg(cB, min, max);
    const a0 = Math.min(dA, dB);
    const a1 = Math.max(dA, dB);
    if (a1 - a0 > 0.2) {
      redZonePaths.push(`<path d="${arcPathDeg(GAUGE_CX, GAUGE_CY, 77, a0, a1)}" fill="none" stroke="#e21b22" stroke-width="4.5" stroke-opacity="0.72"/>`);
    }
  };
  if (redFrom !== null && redFrom < hiVal) pushRedArc(redFrom, hiVal);
  if (redAbove !== null && redAbove < hiVal) pushRedArc(redAbove, hiVal);
  if (redBelow !== null && redBelow > loVal) pushRedArc(loVal, redBelow);
  if (redAbs !== null && redAbs < Math.max(Math.abs(min), Math.abs(max))) {
    if (loVal < -redAbs) pushRedArc(loVal, -redAbs);
    if (hiVal > redAbs) pushRedArc(redAbs, hiVal);
  }

  const gid = `g_${key}`;
  return `
    <div class="gauge-card ${gs.valid ? "is-live" : ""} ${gs.inRed ? "is-redline" : ""}" id="gauge_${key}">
      <div class="gauge-head">
        <span class="gauge-label" title="${escHtml(label)}">${escHtml(label)}</span>
        <span class="m-stripes" aria-hidden="true"><i></i><i></i><i></i></span>
      </div>
      <svg class="gauge-svg" viewBox="0 0 220 176">
        <defs>
          <radialGradient id="dial_${gid}" cx="50%" cy="46%" r="54%">
            <stop offset="0%" stop-color="#1c2231"/>
            <stop offset="70%" stop-color="#0f121a"/>
            <stop offset="100%" stop-color="#080a0f"/>
          </radialGradient>
          <linearGradient id="ndl_${gid}" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stop-color="#b91c1c"/>
            <stop offset="45%" stop-color="#ff2a1f"/>
            <stop offset="100%" stop-color="#ff6b4a"/>
          </linearGradient>
          <radialGradient id="hub_${gid}" cx="40%" cy="35%" r="65%">
            <stop offset="0%" stop-color="#64748b"/>
            <stop offset="45%" stop-color="#1e2433"/>
            <stop offset="100%" stop-color="#090b10"/>
          </radialGradient>
        </defs>
        <!-- Outer anodized dial plate & M-cluster bezel -->
        <circle cx="${GAUGE_CX}" cy="${GAUGE_CY}" r="85" fill="url(#dial_${gid})" stroke="#2d3548" stroke-width="1.5"/>
        <circle cx="${GAUGE_CX}" cy="${GAUGE_CY}" r="81.5" fill="none" stroke="#192030" stroke-width="1"/>
        <circle cx="${GAUGE_CX}" cy="${GAUGE_CY}" r="58.5" fill="none" stroke="#1c2231" stroke-width="1"/>
        <!-- M-Power top eyebrow accent -->
        <path d="${arcPathDeg(GAUGE_CX, GAUGE_CY, 83.2, 244, 261)}" fill="none" stroke="#009ada" stroke-width="2.2"/>
        <path d="${arcPathDeg(GAUGE_CX, GAUGE_CY, 83.2, 262, 278)}" fill="none" stroke="#1b3e94" stroke-width="2.2"/>
        <path d="${arcPathDeg(GAUGE_CX, GAUGE_CY, 83.2, 279, 296)}" fill="none" stroke="#e21b22" stroke-width="2.2"/>
        <!-- Perimeter track, redline zones & live value arc -->
        <path d="${arcPathDeg(GAUGE_CX, GAUGE_CY, 77, GAUGE_START_DEG, endDeg)}" fill="none" stroke="#1e2434" stroke-width="4.5" stroke-linecap="butt"/>
        ${redZonePaths.join("")}
        <path data-gauge-arc d="${gs.arcD}" fill="none" stroke="${gs.arcColor}" stroke-width="4.5" stroke-linecap="round" opacity="${gs.valid ? "0.95" : "0"}"/>
        <!-- Precision major & minor scale ticks -->
        ${tickParts.join("")}
        <!-- BMW M4 Tapered Needle -->
        <g class="gauge-needle-group" data-gauge-needle transform="rotate(${gs.rotDeg.toFixed(2)} ${GAUGE_CX} ${GAUGE_CY})" style="opacity:${gs.valid ? "1" : "0.75"}">
          <polygon points="${GAUGE_CX - 5.2},${GAUGE_CY + 14} ${GAUGE_CX},${GAUGE_CY - 68} ${GAUGE_CX + 5.2},${GAUGE_CY + 14}" fill="#ff2419" opacity="0.22"/>
          <polygon points="${GAUGE_CX - 3.2},${GAUGE_CY + 15} ${GAUGE_CX - 0.9},${GAUGE_CY - 67} ${GAUGE_CX + 0.9},${GAUGE_CY - 67} ${GAUGE_CX + 3.2},${GAUGE_CY + 15}" fill="url(#ndl_${gid})"/>
          <line x1="${GAUGE_CX}" y1="${GAUGE_CY + 8}" x2="${GAUGE_CX}" y2="${GAUGE_CY - 64}" stroke="#ffd7cf" stroke-width="0.9" opacity="0.88"/>
        </g>
        <!-- Metallic Pivot Cap -->
        <circle cx="${GAUGE_CX}" cy="${GAUGE_CY}" r="10.5" fill="#0f131c" stroke="#64748b" stroke-width="1.3"/>
        <circle cx="${GAUGE_CX}" cy="${GAUGE_CY}" r="7.2" fill="url(#hub_${gid})"/>
        <circle data-gauge-pin cx="${GAUGE_CX}" cy="${GAUGE_CY}" r="2.5" fill="${gs.valid ? "#ff3b30" : "#64748b"}"/>
        <!-- Lower M Digital Readout Window -->
        <rect x="50" y="131" width="120" height="39" rx="4" fill="#080a0f" stroke="#262e40" stroke-width="1"/>
        <text data-gauge-val x="${GAUGE_CX}" y="149" fill="${gs.inRed ? "#fda4af" : "#f8fafc"}" font-size="17" font-weight="800" font-family="var(--mono)" text-anchor="middle">${gs.text}</text>
        <text x="${GAUGE_CX}" y="164" fill="#d6a04b" font-size="9.5" font-weight="700" font-family="var(--mono)" text-anchor="middle">${escHtml(unit)}</text>
      </svg>
    </div>
  `;
}

function getBoardGaugeSpecs(board, r = null) {
  if (board === "CHASSIS") {
    const zVal = r ? (r["s_out.z"] ?? r["s_z"]) : NaN;
    const nsum = r ? r["s_out.dbg.nsum"] : NaN;
    const th = r ? (r["chassisImu.pitch"] ?? (Number.isFinite(r["s_in.theta"]) ? r["s_in.theta"] * R2D : NaN)) : NaN;
    const ph = r ? (r["chassisImu.roll"] ?? (Number.isFinite(r["s_in.phi"]) ? r["s_in.phi"] * R2D : NaN)) : NaN;
    const q0 = r && Number.isFinite(r["s_in.q[0]"]) ? r["s_in.q[0]"] * R2D : NaN;
    const tau0 = r ? r["s_in.tau[0]"] : NaN;
    return [
      { key: "ch_z", label: tl("质心高度 s_z", "CoM Height s_z"), val: zVal, min: 0.05, max: 0.17, majorSteps: 6, minorPerStep: 2, unit: "m", fmt: (v) => v.toFixed(3), tickFmt: (v) => v.toFixed(2), accent: "#4ade80" },
      { key: "ch_nsum", label: tl("四腿总支撑力 nsum", "4-Leg Support nsum"), val: nsum, min: 0, max: 160, majorSteps: 8, minorPerStep: 2, redFrom: 130, unit: "N", fmt: (v) => v.toFixed(1), tickFmt: (v) => String(Math.round(v)), accent: "#d6a04b" },
      { key: "ch_pitch", label: tl("机身 Pitch (INS)", "Body Pitch (INS)"), val: th, min: -30, max: 30, majorSteps: 6, minorPerStep: 2, centerZero: true, redAbs: 22, unit: "deg", fmt: (v) => v.toFixed(2), tickFmt: (v) => String(Math.round(v)), accent: "#38bdf8" },
      { key: "ch_roll", label: tl("机身 Roll (INS)", "Body Roll (INS)"), val: ph, min: -30, max: 30, majorSteps: 6, minorPerStep: 2, centerZero: true, redAbs: 22, unit: "deg", fmt: (v) => v.toFixed(2), tickFmt: (v) => String(Math.round(v)), accent: "#c084fc" },
      { key: "ch_q0", label: tl("LF 关节 q[0]", "LF Hip q[0]"), val: q0, min: 15, max: -75, majorSteps: 6, minorPerStep: 3, centerZero: true, redAbove: 3, redBelow: -70, unit: "deg", fmt: (v) => v.toFixed(1), tickFmt: (v) => String(Math.round(v)), accent: "#00a8ff" },
      { key: "ch_tau0", label: tl("LF 力矩 tau[0]", "LF Torque tau[0]"), val: tau0, min: -12, max: 12, majorSteps: 6, minorPerStep: 2, centerZero: true, redAbs: 9.5, unit: "Nm", fmt: (v) => v.toFixed(2), tickFmt: (v) => String(Math.round(v)), accent: "#fb923c" },
    ];
  }
  const pDeg = r ? (r["gimbal_dbg_imu_pitch_deg"] ?? r["dmImu.pitch"]) : NaN;
  const pTrq = r ? (r["pitchMotor.torque"] ?? r["gimbal_dbg_pitch_torque"]) : NaN;
  const pErr = r ? r["gimbal_dbg_pitch_err_deg"] : NaN;
  const gFf = r ? r["gimbal_pitch_gravity_ff"] : NaN;
  const pTemp = r ? r["pitchMotor.t_rotor"] : NaN;
  const yDeg = r ? (r["dmImu.yaw_total"] ?? r["s_yaw_angle_fb"]) : NaN;
  return [
    { key: "gm_pitch", label: tl("Pitch IMU 角", "Pitch IMU Angle"), val: pDeg, min: -45, max: 15, majorSteps: 4, minorPerStep: 3, centerZero: true, unit: "deg", fmt: (v) => v.toFixed(2), tickFmt: (v) => String(Math.round(v)), accent: "#38bdf8" },
    { key: "gm_tau", label: tl("Pitch 力矩", "Pitch Torque"), val: pTrq, min: -8, max: 8, majorSteps: 8, minorPerStep: 2, centerZero: true, redAbs: 6, unit: "Nm", fmt: (v) => v.toFixed(2), tickFmt: (v) => String(Math.round(v)), accent: "#00a8ff" },
    { key: "gm_err", label: tl("Pitch 跟踪误差", "Pitch Track Error"), val: pErr, min: -10, max: 10, majorSteps: 4, minorPerStep: 5, centerZero: true, redAbs: 7, unit: "deg", fmt: (v) => v.toFixed(2), tickFmt: (v) => String(Math.round(v)), accent: "#d6a04b" },
    { key: "gm_grav", label: tl("重力前馈输出", "Gravity FF Out"), val: gFf, min: -6, max: 6, majorSteps: 6, minorPerStep: 2, centerZero: true, unit: "Nm", fmt: (v) => v.toFixed(2), tickFmt: (v) => String(Math.round(v)), accent: "#4ade80" },
    { key: "gm_temp", label: tl("Pitch 转子温度", "Pitch Rotor Temp"), val: pTemp, min: 20, max: 90, majorSteps: 7, minorPerStep: 2, redFrom: 70, unit: "°C", fmt: (v) => v.toFixed(1), tickFmt: (v) => String(Math.round(v)), accent: "#d6a04b" },
    { key: "gm_yaw", label: tl("DM-IMU Yaw 累计", "DM-IMU Yaw Total"), val: yDeg, min: -180, max: 180, majorSteps: 6, minorPerStep: 3, centerZero: true, unit: "deg", fmt: (v) => v.toFixed(1), tickFmt: (v) => String(Math.round(v)), accent: "#c084fc" },
  ];
}

let swdNeedleSweepPeakUntil = 0;

function applyGaugeNeedleDom(card, entry, overrideArc = null) {
  const needleEl = card.querySelector("[data-gauge-needle]");
  if (needleEl) {
    needleEl.setAttribute("transform", `rotate(${entry.curRot.toFixed(2)} ${GAUGE_CX} ${GAUGE_CY})`);
    needleEl.style.opacity = overrideArc || entry.valid ? "1" : "0.75";
  }
  const arcEl = card.querySelector("[data-gauge-arc]");
  if (arcEl) {
    const useValid = overrideArc ? true : entry.valid;
    const arcColor = overrideArc ? overrideArc.color : entry.arcColor;
    const zeroDeg = overrideArc ? overrideArc.zeroDeg : entry.zeroDeg;
    const arcD = useValid ? arcPathDeg(GAUGE_CX, GAUGE_CY, 77, zeroDeg, entry.curRot + 270) : "";
    arcEl.setAttribute("d", arcD);
    arcEl.setAttribute("stroke", arcColor);
    arcEl.setAttribute("opacity", useValid ? "0.95" : "0");
  }
}

function stepGaugeAnimations(now) {
  const rawDt = gaugeAnimLastTs > 0 ? (now - gaugeAnimLastTs) / 1000 : 1 / 60;
  gaugeAnimLastTs = now;
  const dt = Math.min(0.05, Math.max(0.001, rawDt));
  const curClock = typeof performance !== "undefined" ? performance.now() : Date.now();
  const sweepPeaking = swdNeedleSweepPeakUntil > 0 && curClock < swdNeedleSweepPeakUntil;
  if (swdNeedleSweepPeakUntil > 0 && !sweepPeaking) {
    swdNeedleSweepPeakUntil = 0;
  }
  const tau = sweepPeaking ? 0.055 : GAUGE_SMOOTH_TAU_S;
  const alpha = 1 - Math.exp(-dt / tau);
  const peakRot = GAUGE_START_DEG + GAUGE_SWEEP_DEG - 270;
  let anyMoving = sweepPeaking;
  for (const [key, entry] of gaugeAnimState.entries()) {
    const card = $(`gauge_${key}`);
    if (!card) continue;
    const goalRot = sweepPeaking ? peakRot : entry.targetRot;
    const diff = goalRot - entry.curRot;
    const overrideArc = sweepPeaking ? { color: "#009ada", zeroDeg: GAUGE_START_DEG } : null;
    if (!sweepPeaking && Math.abs(diff) <= 0.04) {
      if (entry.curRot !== goalRot) {
        entry.curRot = goalRot;
      }
      applyGaugeNeedleDom(card, entry, null);
      continue;
    }
    entry.curRot += diff * alpha;
    applyGaugeNeedleDom(card, entry, overrideArc);
    anyMoving = true;
  }
  if (anyMoving && typeof requestAnimationFrame === "function") {
    gaugeAnimRaf = requestAnimationFrame(stepGaugeAnimations);
  } else {
    gaugeAnimRaf = 0;
    gaugeAnimLastTs = 0;
  }
}

function scheduleGaugeAnimation() {
  if (gaugeAnimRaf || typeof requestAnimationFrame !== "function") return;
  gaugeAnimLastTs = 0;
  gaugeAnimRaf = requestAnimationFrame(stepGaugeAnimations);
}

function updateOrRenderDashboardGauges(board, raw = null) {
  const container = $("dashGauges");
  if (!container) return;
  const specs = getBoardGaugeSpecs(board, raw);
  const sig = `${board}:${getUiLang()}`;
  const canPatch = container.dataset.boardKey === sig && specs.every((s) => $(`gauge_${s.key}`));
  if (!canPatch) {
    container.dataset.boardKey = sig;
    container.innerHTML = specs.map((s) => renderGaugeCard(s)).join("");
    const activeKeys = new Set(specs.map((s) => s.key));
    for (const k of gaugeAnimState.keys()) {
      if (!activeKeys.has(k)) gaugeAnimState.delete(k);
    }
    let needsAnim = false;
    for (const spec of specs) {
      const gs = computeGaugeState(spec);
      const prev = gaugeAnimState.get(spec.key);
      const curRot = prev ? prev.curRot : gs.rotDeg;
      const entry = { curRot, targetRot: gs.rotDeg, zeroDeg: gs.zeroDeg, arcColor: gs.arcColor, valid: gs.valid };
      gaugeAnimState.set(spec.key, entry);
      const card = $(`gauge_${spec.key}`);
      if (card) applyGaugeNeedleDom(card, entry);
      if (Math.abs(entry.targetRot - entry.curRot) > 0.04) needsAnim = true;
    }
    if (needsAnim) scheduleGaugeAnimation();
    return;
  }
  let needsAnim = false;
  for (const spec of specs) {
    const card = $(`gauge_${spec.key}`);
    const gs = computeGaugeState(spec);
    card.classList.toggle("is-live", gs.valid);
    card.classList.toggle("is-redline", gs.inRed);
    let entry = gaugeAnimState.get(spec.key);
    if (!entry) {
      entry = { curRot: gs.rotDeg, targetRot: gs.rotDeg, zeroDeg: gs.zeroDeg, arcColor: gs.arcColor, valid: gs.valid };
      gaugeAnimState.set(spec.key, entry);
      applyGaugeNeedleDom(card, entry);
    } else {
      const stateChanged = entry.valid !== gs.valid || entry.arcColor !== gs.arcColor || entry.zeroDeg !== gs.zeroDeg;
      entry.targetRot = gs.rotDeg;
      entry.zeroDeg = gs.zeroDeg;
      entry.arcColor = gs.arcColor;
      entry.valid = gs.valid;
      const curClock = typeof performance !== "undefined" ? performance.now() : Date.now();
      const inWelcomeSweep = swdNeedleSweepPeakUntil > 0 && curClock < swdNeedleSweepPeakUntil;
      if (inWelcomeSweep) {
        needsAnim = true;
      } else if (Math.abs(entry.targetRot - entry.curRot) > 0.04) {
        needsAnim = true;
        if (stateChanged) applyGaugeNeedleDom(card, entry);
      } else {
        entry.curRot = entry.targetRot;
        applyGaugeNeedleDom(card, entry);
      }
    }
    const pinEl = card.querySelector("[data-gauge-pin]");
    if (pinEl) pinEl.setAttribute("fill", gs.valid ? "#ff3b30" : "#64748b");
    const valEl = card.querySelector("[data-gauge-val]");
    if (valEl) {
      valEl.textContent = gs.text;
      valEl.setAttribute("fill", gs.inRed ? "#fda4af" : "#f8fafc");
    }
  }
  if (needsAnim) scheduleGaugeAnimation();
}

let swdIgnitionTimer = 0;
function triggerBmwIgnitionFlash() {
  const body = document.body;
  if (!body) return;
  if (swdIgnitionTimer) {
    clearTimeout(swdIgnitionTimer);
    swdIgnitionTimer = 0;
  }
  body.classList.remove("swd-ocean-flash");
  body.classList.remove("swd-ignition-flash");
  void body.offsetWidth;
  body.classList.add("swd-ignition-flash");
  const curClock = typeof performance !== "undefined" ? performance.now() : Date.now();
  swdNeedleSweepPeakUntil = curClock + 380;
  scheduleGaugeAnimation();
  swdIgnitionTimer = setTimeout(() => {
    body.classList.remove("swd-ignition-flash");
    swdIgnitionTimer = 0;
  }, 1920);
}

let swdOceanTimer = 0;
function triggerOceanJellyfishFlash() {
  const body = document.body;
  if (!body) return;
  if (swdOceanTimer) {
    clearTimeout(swdOceanTimer);
    swdOceanTimer = 0;
  }
  body.classList.remove("swd-ignition-flash");
  body.classList.remove("swd-ocean-flash");
  void body.offsetWidth;
  body.classList.add("swd-ocean-flash");
  swdOceanTimer = setTimeout(() => {
    body.classList.remove("swd-ocean-flash");
    swdOceanTimer = 0;
  }, 2650);
}

function formatDurationMMSS(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function formatTaskTitle(name) {
  if (name === "chassis_tau_arm_sweep") {
    return tl("底盘 TAU_ARM 连续双向扫高辨识", "Chassis TAU_ARM Bidirectional Height Sweep");
  }
  if (name === "pitch_gravity_sweep") {
    return tl("云台 Pitch 重力前馈双向扫角拟合", "Gimbal Pitch Gravity Bidirectional Sweep");
  }
  return name || tl("正在执行自动任务", "Running Task");
}

function updateMiniProgressRing(pct) {
  const fill = $("sideMiniRingFill");
  if (!fill) return;
  const clamped = Math.max(0, Math.min(100, pct));
  const circumference = 87.96;
  fill.style.strokeDashoffset = (circumference * (1 - clamped / 100)).toFixed(2);
}

function renderTaskFocusMetrics(metric) {
  const wrap = $("taskHudMetrics");
  if (!wrap) return;
  if (!metric || typeof metric !== "object") {
    wrap.innerHTML = "";
    return;
  }
  const chips = [];
  if (Number.isFinite(metric.targetZ)) {
    chips.push([tl("目标高度 Z_t", "Target Z_t"), `${metric.targetZ.toFixed(3)} m`]);
  }
  if (Number.isFinite(metric.thetaDeg)) {
    chips.push([tl("当前 Pitch 角", "Pitch Angle"), `${metric.thetaDeg.toFixed(1)} °`]);
  }
  if (Number.isFinite(metric.frames)) {
    const rate = Number.isFinite(metric.hz) ? ` (~${metric.hz} Hz)` : "";
    chips.push([tl("实测采样帧", "Samples"), `${metric.frames}${rate}`]);
  }
  if (Number.isFinite(metric.maxTorqueNm)) {
    chips.push([tl("当前峰值力矩", "Peak Torque"), `${metric.maxTorqueNm.toFixed(2)} Nm`]);
  } else if (Number.isFinite(metric.torqueNm)) {
    chips.push([tl("当前力矩", "Torque"), `${metric.torqueNm.toFixed(2)} Nm`]);
  }
  wrap.innerHTML = chips.slice(0, 3).map(([k, v]) => `<div class="task-hud-chip"><span>${escHtml(k)}</span><strong>${escHtml(v)}</strong></div>`).join("");
}

function playTaskHudFlipIn() {
  const card = $("taskFocusCard");
  if (!card) return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const originEl = state.uiMode === "youth" ? null : $("sideTaskWidget");
  const cardRect = card.getBoundingClientRect();
  if (!cardRect.width || !cardRect.height) return;
  let dx = 0;
  let dy = Math.round(window.innerHeight * 0.34);
  let sx = 0.35;
  let sy = 0.24;
  if (originEl) {
    const r = originEl.getBoundingClientRect();
    if (r.width > 10 && r.height > 10) {
      dx = (r.left + r.width / 2) - (cardRect.left + cardRect.width / 2);
      dy = (r.top + r.height / 2) - (cardRect.top + cardRect.height / 2);
      sx = Math.max(0.18, Math.min(0.6, r.width / cardRect.width));
      sy = Math.max(0.12, Math.min(0.5, r.height / cardRect.height));
    }
  }
  card.style.transition = "none";
  card.style.transform = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
  card.style.opacity = "0.35";
  void card.offsetWidth;
  card.style.transition = "transform 0.36s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.24s ease";
  card.style.transform = "translate(0px, 0px) scale(1, 1)";
  card.style.opacity = "1";
}

function openTaskHud() {
  const overlay = $("taskFocusOverlay");
  if (!overlay) return;
  state.taskHudMinimized = false;
  const wasClosed = !state.taskHudOpen;
  state.taskHudOpen = true;
  overlay.classList.remove("hidden");
  document.body.classList.add("task-focus-open");
  if (wasClosed) {
    requestAnimationFrame(() => playTaskHudFlipIn());
  }
}

function closeTaskHud({ minimize = false } = {}) {
  const overlay = $("taskFocusOverlay");
  if (!overlay) return;
  if (minimize) state.taskHudMinimized = true;
  state.taskHudOpen = false;
  document.body.classList.remove("task-focus-open");
  overlay.classList.add("hidden");
}

function updateTaskFocusHud(activeTask, progressEv = null) {
  const sideWidget = $("sideTaskWidget");
  if (!activeTask && !progressEv) {
    state.taskHudMeta = null;
    state.taskHudMinimized = false;
    if (sideWidget) sideWidget.classList.remove("has-active-task");
    updateMiniProgressRing(0);
    closeTaskHud({ minimize: false });
    return;
  }

  const prev = state.taskHudMeta || { startedAt: Date.now(), name: "", phase: "", pct: 0, elapsedMs: 0, metric: null };
  const name = activeTask?.name || progressEv?.task || prev.name;
  const isNewTask = !state.taskHudMeta || (name && name !== prev.name);
  const pct = progressEv
    ? Math.max(0, Math.min(100, Math.round((progressEv.index / Math.max(1, progressEv.total)) * 100)))
    : Math.max(0, Math.min(100, Math.round((activeTask?.progress || 0) * 100)));
  const phase = progressEv?.phase || activeTask?.phase || prev.phase || tl("正在准备...", "Preparing...");
  const startedAt = isNewTask ? Date.now() : prev.startedAt;
  const elapsedMs = Number.isFinite(progressEv?.elapsedMs) ? progressEv.elapsedMs : (Date.now() - startedAt);
  const metric = progressEv?.metric || prev.metric || null;

  state.taskHudMeta = { name, phase, pct, startedAt, elapsedMs, metric };

  if (sideWidget) sideWidget.classList.add("has-active-task");
  $("sideProgressBar").style.width = `${pct}%`;
  updateMiniProgressRing(pct);

  $("taskHudTitle").textContent = formatTaskTitle(name);
  $("taskHudPhase").textContent = phase;
  $("taskHudBar").style.width = `${pct}%`;
  $("taskHudPct").textContent = `${pct}%`;
  let etaText = "";
  if (pct >= 4 && pct < 100 && elapsedMs > 800) {
    const remSec = Math.max(1, Math.round((elapsedMs * (100 - pct)) / pct / 1000));
    etaText = ` · ${t("hud.eta", { sec: remSec })}`;
    $("taskHudTimer").textContent = `${formatDurationMMSS(elapsedMs)} / ~${formatDurationMMSS(elapsedMs + remSec * 1000)}`;
  } else {
    $("taskHudTimer").textContent = formatDurationMMSS(elapsedMs);
  }
  $("taskHudSubPct").textContent = `${t("hud.done_pct", { pct })}${etaText}`;
  renderTaskFocusMetrics(metric);

  if (isNewTask) state.taskHudMinimized = false;
  if (!state.taskHudMinimized) openTaskHud();
}

// ==================== Render Status & Telemetry ====================
function renderStatus(st) {
  const wasConnected = Boolean(state.status?.connected);
  state.status = st;
  renderHostVersionDisplay();
  if (!st) return;
  if (!wasConnected && st.connected) {
    state.commConnSeq += 1;
    if (state.uiMode === "youth") triggerOceanJellyfishFlash();
    else triggerBmwIgnitionFlash();
  } else if (wasConnected && !st.connected) {
    state.commConnSeq += 1;
    state.commAutoRunning = false;
    state.commAutoProgress = "";
  }

  const probes = st.probes || [];
  const selProbe = $("selProbe");
  const prevProbe = selProbe.value;
  selProbe.innerHTML = probes.length
    ? probes.map((p, i) => `<option value="${i}">${p.name || p.family.toUpperCase()}${p.serialHint ? ` (${p.serialHint})` : ""}</option>`).join("")
    : `<option value="">${tl("未发现调试探针", "No Debug Probe Found")}</option>`;
  if (prevProbe && probes[prevProbe]) selProbe.value = prevProbe;

  if (st.config) {
    state.car = st.config.activeCar || "SENTRY";
    state.board = st.config.activeBoard || "GIMBAL";
    $("selCar").value = state.car;
    $("selBoard").value = state.board;
    if (!$("inpSwDir").value && st.config.swDefaultDir) $("inpSwDir").value = st.config.swDefaultDir;
  }

  $("btnConnect").disabled = st.connected;
  $("btnDisconnect").disabled = !st.connected;
  const lh = st.linkHealth?.state;
  if (st.connected) {
    state.lastDisconnectReason = null;
    if (lh === "lost") {
      $("badgeSwd").className = "pill pill-warn";
      $("badgeSwd").textContent = tl("SWD 失联重试", "SWD Retrying");
    } else if (lh === "degraded") {
      $("badgeSwd").className = "pill pill-warn";
      $("badgeSwd").textContent = tl("SWD 波动", "SWD Degraded");
    } else {
      $("badgeSwd").className = "pill pill-ok";
      $("badgeSwd").textContent = tl("SWD 已连", "SWD Connected");
    }
  } else {
    state.telem = null;
    $("badgeMode").textContent = "MODE: --";
    if (st.disconnectReason) {
      $("badgeSwd").className = "pill pill-err";
      $("badgeSwd").textContent = tl("SWD 断电/失联", "SWD Lost/Power Off");
      if (wasConnected || state.lastDisconnectReason !== st.disconnectReason) {
        state.lastDisconnectReason = st.disconnectReason;
        showToast(tl("SWD 已自动断开", "SWD Auto-Disconnected"), st.disconnectReason, "err", 5500);
      }
    } else {
      state.lastDisconnectReason = null;
      $("badgeSwd").className = "pill pill-off";
      $("badgeSwd").textContent = t("top.swd_off");
    }
  }

  const idMatch = st.identityMatch;
  const flashSt = st.elfFlashStatus;
  const badgeId = $("badgeIdentity");
  if (!st.connected) {
    if (st.disconnectReason) {
      badgeId.className = "pill pill-dim";
      badgeId.textContent = tl("ELF 待核验", "ELF Pending");
      showBanner(`${st.disconnectReason}${tl("（重新上电后请点击【连接 SWD】）", " (Click Connect SWD after power-on)")}`, "error");
    } else if (flashSt && flashSt.stale) {
      badgeId.className = "pill pill-warn";
      badgeId.textContent = tl("ELF 待烧录", "ELF Outdated");
      showBanner(flashSt.reason || tl("本地 ELF 已更新，与上次烧录固件不一致，请重新烧录。", "Local ELF updated since last flash; please re-flash."), "warn");
      const alertKey = `stale:${st.elfInfo?.sha256 || ""}`;
      if (state.lastIdentityAlertKey !== alertKey) {
        state.lastIdentityAlertKey = alertKey;
        showToast(tl("检测到固件已更新", "New Firmware Detected"), flashSt.reason || "", "warn", 5500);
      }
    } else {
      badgeId.className = "pill pill-dim";
      badgeId.textContent = tl("ELF 待核验", "ELF Pending");
      showBanner("");
      state.lastIdentityAlertKey = null;
    }
  } else if (idMatch && idMatch.ok) {
    badgeId.className = "pill pill-ok";
    badgeId.textContent = `JFT1 ✓ ${st.mcuIdentity.carName}/${st.mcuIdentity.boardName}`;
    if (st.idAudit && st.idAudit.errorCount > 0) {
      const firstErr = (st.idAudit.conflicts || []).find((c) => c.severity === "error");
      showBanner(firstErr ? firstErr.message : tl(`检测到 ${st.idAudit.errorCount} 项 CAN ID / RTT 冲突！`, `${st.idAudit.errorCount} CAN ID / RTT conflict(s) detected!`), "error");
    } else {
      showBanner("");
    }
    state.lastIdentityAlertKey = null;
  } else {
    badgeId.className = "pill pill-err";
    badgeId.textContent = tl("ELF ✗ 不一致", "ELF ✗ Mismatch");
    const reason = idMatch ? idMatch.reason : tl("ELF 与板载固件签名不一致，禁止写参数！请先一键编译+烧录。", "ELF mismatches target firmware signature! Build & Flash first.");
    showBanner(reason, "error");
    const alertKey = `mismatch:${st.elfInfo?.sha256 || "none"}:${st.mcuIdentity?.rawHex || "none"}`;
    if (state.lastIdentityAlertKey !== alertKey) {
      state.lastIdentityAlertKey = alertKey;
      showToast(tl("固件不一致", "Firmware Mismatch"), reason, "err", 6500);
    }
  }

  $("sideTaskState").textContent = st.activeTask ? st.activeTask.phase : t("side.idle");
  $("sideProgressBar").style.width = `${Math.round((st.activeTask?.progress || 0) * 100)}%`;
  updateTaskFocusHud(st.activeTask || null, null);

  const elfId = st.elfInfo?.fwIdentity;
  const mcuId = st.mcuIdentity;
  const showShortSha = Boolean(st.elfInfo?.sha256 && ((idMatch && !idMatch.ok && idMatch.shaMatch === false) || flashSt?.stale));
  $("sideElfTag").textContent = elfId ? `${elfId.carName}/${elfId.boardName} ${elfId.time}${showShortSha ? ` [${st.elfInfo.sha256.slice(0, 6)}]` : ""}` : "--";
  $("sideMcuTag").textContent = mcuId ? `${mcuId.carName}/${mcuId.boardName} ${mcuId.time}` : "--";

  $("identityDetail").innerHTML = `
    <span>${tl("工作区路径", "Workspace")}</span><strong>${st.config?.workspaceDir || "--"}</strong>
    <span>${tl("活动 ELF", "Active ELF")}</span><strong>${st.elfInfo?.elfPath || "--"}</strong>
    <span>${tl("ELF 编译时间", "ELF Build Time")}</span><strong>${elfId ? `${elfId.carName} / ${elfId.boardName} @ ${elfId.date} ${elfId.time}` : tl("无 JFT1 签名", "No JFT1 signature")}</strong>
    <span>${tl("MCU 片内签名", "MCU Signature")}</span><strong>${mcuId ? `${mcuId.carName} / ${mcuId.boardName} @ ${mcuId.date} ${mcuId.time}` : (st.connected ? tl("未检测到 JFT1 签名", "JFT1 not detected") : tl("未连接", "Disconnected"))}</strong>
    <span>ELF SHA256</span><strong>${st.elfInfo?.sha256?.slice(0, 18) || "--"}... (${st.elfInfo?.symbolCount || 0} ${tl("符号", "syms")})</strong>
    <span>${tl("上次烧录 SHA256", "Last Flashed SHA256")}</span><strong>${flashSt?.lastFlashedSha256 ? `${flashSt.lastFlashedSha256.slice(0, 18)}...${flashSt.stale ? tl(" (已过期)", " (stale)") : ""}` : "--"}</strong>
    <span>${tl("残留 OpenOCD", "Stale OpenOCD")}</span><strong>${(st.openocdProcesses || []).length} ${tl("个外部进程", "proc(s)")}</strong>
  `;

  renderDmCanButtons();
  renderDualCommStatus(st, state.telem);
  if (st.idAudit) handleIdAuditUpdate(st.idAudit, { notify: false });
  renderTunerGroups();
  renderScopePicker();
  renderPitchLimitCompare();
  const activeBoard = (st.connected && st.mcuIdentity?.boardName) ? st.mcuIdentity.boardName : state.board;
  if ($("topbarBoardCrumb")) $("topbarBoardCrumb").textContent = activeBoard || state.board;
  renderCalibBoardVisibility(activeBoard);
  updateImuTopBadge(activeBoard, state.telem?.dmImu || null, Boolean(st.connected && state.telem));
  renderYouthDashboard();
  if (!state.telem) {
    renderStandbyGauges(activeBoard);
  }
  renderMotorStatus(activeBoard, state.telem?.motors || null, state.telem?.canEsr || null, state.telem?.dmImu || null);
  syncGimbalMotorTypeChangeFeedback(st);
  const legN = st.workspaceConfig?.legTable?.length;
  if (legN) {
    if ($("taSteps")) $("taSteps").textContent = String(legN);
    if (!state.swLegTable) {
      drawLegTableChart(st.workspaceConfig.legTable);
      renderLegTableText(st.workspaceConfig.legTable);
    }
  }
  // Auto-seed pitch gravity bounds from robot_param.h
  const defs = st.workspaceConfig?.defines;
  if (defs && Number.isFinite(defs.PITCH_MIN_ANGLE) && Number.isFinite(defs.PITCH_MAX_ANGLE)) {
    const pgMargin = defs.PITCH_MAX_ANGLE - defs.PITCH_MIN_ANGLE > 12 ? 4 : 2;
    if ($("pgMin").dataset.touched !== "1") $("pgMin").value = (defs.PITCH_MIN_ANGLE + pgMargin).toFixed(1);
    if ($("pgMax").dataset.touched !== "1") $("pgMax").value = (defs.PITCH_MAX_ANGLE - pgMargin).toFixed(1);
    if (defs.LEG_MASS && $("taMass").dataset.touched !== "1") $("taMass").value = defs.LEG_MASS;
    if ($("taSpeed") && $("taSpeed").dataset.touched !== "1" && Number.isFinite(defs.CHASSIS_H_MIN) && Number.isFinite(defs.CHASSIS_H_HIGH)) {
      const spanM = Math.max(0.02, defs.CHASSIS_H_HIGH - defs.CHASSIS_H_MIN - 0.006);
      $("taSpeed").value = String(Math.round(Math.max(14, Math.min(28, spanM * 200))));
    }
  }
  syncManagedButtons();
  const board = String(st.mcuIdentity?.boardName || st.elfInfo?.boardName || "").toUpperCase();
  const hasAutoTarget = Boolean(st.elfInfo?.hasDualComm) || (Boolean(st.elfInfo?.hasPcComm) && (board === "GIMBAL" || board === "ONE"));
  if (st.connected && st.identityMatch?.ok && hasAutoTarget && state.commAutoTestedSeq !== state.commConnSeq && !state.commAutoRunning) {
    state.commAutoTestedSeq = state.commConnSeq;
    runAutoConnectCommTests(state.commConnSeq);
  }
}

function renderDmCanButtons() {
  const board = state.mcuIdentity?.boardName || state.board;
  const box = $("dmCanButtons");
  if (board === "CHASSIS") {
    box.innerHTML = `
      <button class="btn btn-gold" onclick="sendDmCmd('CHASSIS', 1, this)">${tl("四条腿全部写零 (0xFE)", "Zero All 4 Legs (0xFE)")}</button>
      <button class="btn btn-ghost" onclick="sendDmCmd('CHASSIS', 2, this)">${tl("四条腿清错使能 (0xFB)", "Clear Errors & Enable (0xFB)")}</button>
      <button class="btn btn-ghost" onclick="sendDmCmd('CHASSIS', 10, this)">${tl("LF 单腿写零", "Zero LF")}</button>
      <button class="btn btn-ghost" onclick="sendDmCmd('CHASSIS', 11, this)">${tl("LB 单腿写零", "Zero LB")}</button>
      <button class="btn btn-ghost" onclick="sendDmCmd('CHASSIS', 12, this)">${tl("RB 单腿写零", "Zero RB")}</button>
      <button class="btn btn-ghost" onclick="sendDmCmd('CHASSIS', 13, this)">${tl("RF 单腿写零", "Zero RF")}</button>
    `;
  } else {
    box.innerHTML = `
      <button class="btn btn-gold" onclick="sendDmCmd('GIMBAL', 1, this)">${tl("Yaw 电机写零 (0xFE)", "Zero Yaw Motor (0xFE)")}</button>
      <button class="btn btn-gold" onclick="sendDmCmd('GIMBAL', 2, this)">${tl("Pitch 电机写零 (0xFE)", "Zero Pitch Motor (0xFE)")}</button>
      <button class="btn btn-ghost" onclick="sendDmCmd('GIMBAL', 3, this)">${tl("Yaw + Pitch 清错恢复 (0xFB)", "Clear Yaw+Pitch Errors (0xFB)")}</button>
    `;
  }
}

window.sendDmCmd = (board, cmd, btn) => withBusy(btn, tl("⏳ 下发中...", "⏳ Sending..."), tl(`发送 ${board} DM CAN 指令 cmd=${cmd}`, `Send ${board} DM CAN cmd=${cmd}`), async () => {
  await rpc("dm.calibCmd", { board, cmd });
  appendLog(`Sent ${board} DM CAN cmd=${cmd}`);
  showToast(tl("DM CAN 指令完成", "DM CAN Command Done"), `${board} cmd=${cmd}`, "ok");
});

function renderDualCommStatus(st, telem) {
  const card = $("dualCommCard");
  const badge = $("badgeDualComm");
  const detail = $("dualCommDetail");
  const btnDual = $("btnTestDualComm");
  const btnPc = $("btnTestPcComm");
  const btnReset = $("btnResetCommFails");
  if (!badge || !detail || !btnDual) return;

  const connected = Boolean(st?.connected);
  if (!connected) {
    state.lastDualCommResult = null;
    state.lastPcCommResult = null;
  }
  const board = st?.mcuIdentity?.boardName || st?.config?.activeBoard || state.board;
  const peer = board === "CHASSIS" ? "GIMBAL" : board === "GIMBAL" ? "CHASSIS" : "LOOPBACK";
  const isGimbalCapable = board === "GIMBAL" || board === "ONE";
  const pfx = board === "CHASSIS" ? "g_chassis" : "g_gimbal";
  const raw = telem?.raw || null;

  const onlineVal = raw ? raw[`${pfx}_dual_online`] : undefined;
  const rxCnt = raw ? raw[`${pfx}_comm_rx_cnt`] : undefined;
  const ackVal = raw ? raw[`${pfx}_comm_test_ack`] : undefined;
  const hasDualField = raw && Object.prototype.hasOwnProperty.call(raw, `${pfx}_dual_online`);

  const pcOnlineVal = raw ? raw.g_pc_comm_online : undefined;
  const pcRxCnt = raw ? raw.g_pc_comm_rx_cnt : undefined;
  const pcTxCnt = raw ? raw.g_pc_comm_tx_cnt : undefined;
  const pcAckVal = raw ? raw.g_pc_comm_test_ack : undefined;
  const hasPcField = raw && Object.prototype.hasOwnProperty.call(raw, "g_pc_comm_online");

  const dualLast = state.lastDualCommResult;
  const pcLast = state.lastPcCommResult;
  const totalFails = (state.commFailCount || 0) + (state.pcCommFailCount || 0);
  if (card) card.classList.toggle("is-comm-fail", Boolean(connected && (dualLast?.error || pcLast?.error)));
  if (btnReset) btnReset.disabled = totalFails === 0;

  if (!connected) {
    badge.className = totalFails > 0 ? "pill pill-warn" : "pill pill-off";
    badge.textContent = totalFails > 0
      ? tl(`未连 · 历史失败 ${totalFails} 次`, `Offline · Fails ${totalFails}`)
      : tl("SWD 未连接", "Disconnected");
  } else if (state.commAutoRunning) {
    badge.className = "pill pill-warn";
    badge.textContent = tl(`⏳ 自动测试 ${state.commAutoProgress || "1/2"}...`, `⏳ Auto Check ${state.commAutoProgress || "1/2"}...`);
  } else if (dualLast?.error || pcLast?.error) {
    badge.className = "pill pill-err";
    const errParts = [];
    if (dualLast?.error) {
      errParts.push(tl(`CAN 失败 (累计 ${state.commFailCount || 1} 次)`, `CAN Fail (${state.commFailCount || 1})`));
    } else if (dualLast?.ok) {
      errParts.push("CAN ✓");
    }
    if (pcLast?.error) {
      errParts.push(tl(`PC 失败 (累计 ${state.pcCommFailCount || 1} 次)`, `PC Fail (${state.pcCommFailCount || 1})`));
    } else if (pcLast?.ok) {
      errParts.push("PC ✓");
    }
    badge.textContent = errParts.join(" · ");
  } else if (dualLast?.ok || pcLast?.ok) {
    badge.className = totalFails > 0 ? "pill pill-warn" : "pill pill-ok";
    const parts = [];
    if (dualLast?.ok) {
      parts.push(`CAN ✓${dualLast.autoRound ? `(${dualLast.autoRound})` : ""} ${dualLast.rttMs}ms`);
    }
    if (pcLast?.ok) {
      parts.push(`PC ✓${pcLast.autoRound ? `(${pcLast.autoRound})` : ""} ${pcLast.rttMs}ms`);
    }
    if (totalFails > 0) parts.push(tl(`曾失败${totalFails}次`, `Fails:${totalFails}`));
    badge.textContent = parts.join(" · ");
  } else if (raw && !hasDualField) {
    badge.className = "pill pill-warn";
    badge.textContent = tl("需更新固件签名", "Needs New Firmware");
  } else if (onlineVal === 1 && (!isGimbalCapable || !hasPcField || pcOnlineVal === 1)) {
    badge.className = "pill pill-ok";
    badge.textContent = isGimbalCapable && hasPcField
      ? tl("CAN · 小电脑均在线", "CAN & Mini-PC Online")
      : tl("对端 CAN 在线", "Peer CAN Online");
  } else if (onlineVal === 0 || (isGimbalCapable && pcOnlineVal === 0)) {
    badge.className = "pill pill-err";
    badge.textContent = isGimbalCapable && onlineVal === 1 && pcOnlineVal === 0
      ? tl("CAN 在线 · 小电脑离线", "CAN OK · Mini-PC Off")
      : tl("对端未应答 (离线)", "Link Offline");
  } else {
    badge.className = "pill pill-dim";
    badge.textContent = tl("等待读取...", "Waiting...");
  }

  const idOk = Boolean(st?.identityMatch?.ok);
  btnDual.disabled = !connected || !idOk || state.commAutoRunning;
  btnDual.title = connected && !idOk
    ? tl("ELF 与 MCU 签名不一致，请先烧录一致固件", "Firmware/ELF signature mismatch; flash consistent firmware first")
    : "";
  if (btnPc) {
    btnPc.disabled = !connected || !idOk || !isGimbalCapable || state.commAutoRunning;
    btnPc.title = !isGimbalCapable
      ? tl("当前接入的是底盘板；请接入云台 C 板 SWD 测试与小电脑通信", "Connected to CHASSIS; switch SWD to GIMBAL C-board to test Mini-PC USB link")
      : connected && !idOk
        ? tl("ELF 与 MCU 签名不一致，请先烧录一致固件", "Firmware/ELF signature mismatch")
        : "";
  }

  const onlineStr = !connected
    ? "--"
    : !hasDualField && raw
      ? tl("未含检测字段 (请重编双板)", "Missing field (rebuild both)")
      : onlineVal === 1
        ? tl(`在线 ✓ (${board} ↔ ${peer} · rx=${rxCnt ?? "--"}${ackVal !== undefined ? `, ack=${ackVal}` : ""})`, `Online ✓ (${board} ↔ ${peer} · rx=${rxCnt ?? "--"})`)
        : onlineVal === 0
          ? tl(`离线 ✕ (未收到来自 ${peer} 的 CAN2 帧)`, `Offline ✕ (no CAN2 frames from ${peer})`)
          : "--";

  const pcStr = !connected
    ? "--"
    : !isGimbalCapable
      ? tl("仅云台 C 板接入时可测 (当前为底盘板)", "Connect SWD to GIMBAL C-board to check Mini-PC link")
      : !hasPcField && raw
        ? tl("当前云台固件未含小电脑检测字段", "Gimbal ELF missing g_pc_comm_*")
        : pcOnlineVal === 1
          ? tl(`在线 ✓ (rx=${pcRxCnt ?? "--"} / tx=${pcTxCnt ?? "--"} / seq=${pcAckVal ?? "--"})`, `Online ✓ (rx=${pcRxCnt ?? "--"} / tx=${pcTxCnt ?? "--"} / seq=${pcAckVal ?? "--"})`)
          : pcOnlineVal === 0
            ? tl(`离线 ✕ (200ms 无合法 52B 帧 · tx=${pcTxCnt ?? "--"})`, `Offline ✕ (no valid 52B frame · tx=${pcTxCnt ?? "--"})`)
            : "--";

  const summaryParts = [];
  if (state.commAutoRunning) summaryParts.push(tl(`正在自动执行连接自检 (${state.commAutoProgress})...`, `Auto checking (${state.commAutoProgress})...`));
  if (dualLast?.ok) summaryParts.push(`CAN${dualLast.autoRound ? `[${dualLast.autoRound}]` : ""}: ${dualLast.token}→${dualLast.ack} (${dualLast.rttMs}ms)`);
  else if (dualLast?.error) summaryParts.push(`CAN${dualLast.autoRound ? `[${dualLast.autoRound}]` : ""} ✕ ${dualLast.error}`);
  if (pcLast?.ok) summaryParts.push(`Mini-PC${pcLast.autoRound ? `[${pcLast.autoRound}]` : ""}: OK (seq=${pcLast.ack}, ${pcLast.rttMs}ms)`);
  else if (pcLast?.error) summaryParts.push(`Mini-PC${pcLast.autoRound ? `[${pcLast.autoRound}]` : ""} ✕ ${pcLast.error}`);
  const summaryText = summaryParts.length
    ? summaryParts.join(" | ")
    : tl("SWD 连接后将自动连测 2 次，之后可随时手动点击测试", "Runs 2 auto checks on SWD connect; manual afterwards");
  const summaryColor = (dualLast?.error || pcLast?.error)
    ? "#fda4af"
    : (dualLast?.ok || pcLast?.ok)
      ? "#86efac"
      : "var(--text)";

  const failCountText = tl(
    `双板 CAN 失败 ${state.commFailCount} 次${state.pcCommFailCount > 0 ? ` · 小电脑失败 ${state.pcCommFailCount} 次` : ""}`,
    `CAN Fails: ${state.commFailCount}${state.pcCommFailCount > 0 ? ` · Mini-PC Fails: ${state.pcCommFailCount}` : ""}`
  );

  detail.innerHTML = `
    <span>${tl("CAN2 双板链路", "CAN2 Dual Link")}</span><strong>${escHtml(onlineStr)}</strong>
    <span>${tl("小电脑 USB 链路", "Mini-PC USB Link")}</span><strong>${escHtml(pcStr)}</strong>
    <span>${tl("失败次数统计", "Failure Count")}</span><strong style="color:${totalFails > 0 ? "#fda4af" : "#86efac"}">${escHtml(failCountText)}</strong>
    <span>${tl("最近检测结果", "Last Test Result")}</span><strong style="color:${summaryColor}">${escHtml(summaryText)}</strong>
  `;
  if (state.uiMode === "youth") renderYouthDashboard();
}

async function runAutoConnectCommTests(seq) {
  const st = state.status;
  const hasDual = Boolean(st?.elfInfo?.hasDualComm);
  const board = String(st?.mcuIdentity?.boardName || st?.elfInfo?.boardName || "").toUpperCase();
  const hasPc = Boolean(st?.elfInfo?.hasPcComm) && (board === "GIMBAL" || board === "ONE");
  if (!hasDual && !hasPc) return;

  state.commAutoRunning = true;
  state.commAutoProgress = hasDual ? (hasPc ? "CAN 1/2" : "1/2") : "PC 1/2";
  renderDualCommStatus(state.status, state.telem);
  let dualPass = 0;
  let dualFail = 0;
  let pcPass = 0;
  let pcFail = 0;
  try {
    await new Promise((r) => setTimeout(r, 260));
    if (hasDual) {
      for (let round = 1; round <= 2; round++) {
        if (!state.status?.connected || state.commConnSeq !== seq) return;
        state.commAutoProgress = hasPc ? `CAN ${round}/2` : `${round}/2`;
        renderDualCommStatus(state.status, state.telem);
        try {
          const res = await rpc("comm.dualTest", { timeoutMs: 1200 });
          dualPass++;
          state.lastDualCommResult = { ...res, autoRound: `${round}/2`, at: Date.now() };
          const peer = res.board === "CHASSIS" ? "GIMBAL" : res.board === "GIMBAL" ? "CHASSIS" : "LOOPBACK";
          appendLog(`SWD 自动通信自检 (${round}/2) 通过: ${res.board} ↔ ${peer} (req=${res.token}, ack=${res.ack}, ${res.rttMs}ms)`);
        } catch (err) {
          dualFail++;
          state.commFailCount += 1;
          state.lastDualCommResult = { ok: false, error: err.message, autoRound: `${round}/2`, failCount: state.commFailCount };
          renderDualCommStatus(state.status, state.telem);
          appendLog(`双板通信测试失败 (${round}/2 · 累计失败 ${state.commFailCount} 次): ${err.message}`, "error");
          showBanner(
            `${tl(`双板通信测试失败 (${round}/2 · 累计失败 ${state.commFailCount} 次)：`, `Dual Comm Test Failed (${round}/2 · Fails: ${state.commFailCount}): `)}${err.message}`,
            "error"
          );
          showToast(
            tl(`双板通信测试失败 (${round}/2 · 失败 ${state.commFailCount} 次)`, `Dual Comm Failed (${round}/2 · Fails: ${state.commFailCount})`),
            err.message,
            "err",
            6500
          );
        }
        if (round === 1 && state.status?.connected && state.commConnSeq === seq) {
          await new Promise((r) => setTimeout(r, 150));
        }
      }
    }

    if (hasPc && state.status?.connected && state.commConnSeq === seq) {
      if (hasDual) {
        await new Promise((r) => setTimeout(r, 120));
      }
      for (let round = 1; round <= 2; round++) {
        if (!state.status?.connected || state.commConnSeq !== seq) return;
        state.commAutoProgress = `PC ${round}/2`;
        renderDualCommStatus(state.status, state.telem);
        try {
          const res = await rpc("comm.pcTest", { timeoutMs: 800 });
          pcPass++;
          state.lastPcCommResult = { ...res, autoRound: `${round}/2`, at: Date.now() };
          appendLog(`SWD 小电脑自动通信自检 (${round}/2) 通过: ${res.board} ↔ Mini-PC (seq=${res.ack}, rx+${res.rxDelta}, ${res.rttMs}ms)`);
        } catch (err) {
          pcFail++;
          state.pcCommFailCount = (state.pcCommFailCount || 0) + 1;
          const totalFails = (state.commFailCount || 0) + state.pcCommFailCount;
          state.lastPcCommResult = { ok: false, error: err.message, autoRound: `${round}/2`, failCount: state.pcCommFailCount };
          renderDualCommStatus(state.status, state.telem);
          appendLog(`小电脑通信测试失败 (${round}/2 · 小电脑失败 ${state.pcCommFailCount} 次 / 总失败 ${totalFails} 次): ${err.message}`, "error");
          showBanner(
            `${tl(`小电脑通信测试失败 (${round}/2 · 累计失败 ${state.pcCommFailCount} 次)：`, `Mini-PC Comm Failed (${round}/2 · Fails: ${state.pcCommFailCount}): `)}${err.message}`,
            "error"
          );
          showToast(
            tl(`小电脑通信测试失败 (${round}/2 · 失败 ${state.pcCommFailCount} 次)`, `Mini-PC Comm Failed (${round}/2 · Fails: ${state.pcCommFailCount})`),
            err.message,
            "err",
            6500
          );
        }
        if (round === 1 && state.status?.connected && state.commConnSeq === seq) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    }

    if (state.status?.connected && state.commConnSeq === seq) {
      const dualOk = !hasDual || (dualFail === 0 && dualPass === 2);
      const pcOk = !hasPc || (pcFail === 0 && pcPass === 2);
      if (dualOk && pcOk) {
        if (hasDual && hasPc) {
          showToast(
            tl("SWD 自动通信自检通过 (CAN 2/2 · PC 2/2)", "SWD Auto Comm Passed (CAN 2/2 · PC 2/2)"),
            tl("双板 CAN 与小电脑均连续 2 次测试成功，后续由手动触发", "Both CAN2 & Mini-PC passed 2 checks; further tests are manual"),
            "ok",
            4500
          );
        } else if (hasDual) {
          showToast(
            tl("SWD 自动通信自检通过 (2/2)", "SWD Auto Comm Check Passed (2/2)"),
            tl("双板 CAN 连续 2 次闭环测试成功，后续由手动触发", "2 consecutive CAN2 checks passed; further tests are manual"),
            "ok",
            4200
          );
        } else {
          showToast(
            tl("SWD 小电脑自动自检通过 (2/2)", "SWD Mini-PC Auto Check Passed (2/2)"),
            tl("小电脑 USB CDC 连续 2 次通信成功，后续由手动触发", "2 consecutive Mini-PC checks passed; further tests are manual"),
            "ok",
            4200
          );
        }
      } else if (hasDual && dualFail === 0 && pcFail > 0) {
        appendLog("SWD 自动自检完成: 双板 CAN 2/2 通过，小电脑 USB CDC 通信失败 (后续可点击按钮手动重测)", "error");
      }
    }
  } finally {
    state.commAutoRunning = false;
    state.commAutoProgress = "";
    renderDualCommStatus(state.status, state.telem);
  }
}

$("btnTestDualComm")?.addEventListener("click", () => {
  if (state.commAutoRunning) return;
  return withBusy($("btnTestDualComm"), tl("⏳ CAN 测试...", "⏳ Testing..."), tl("双板 CAN2 通信闭环检测", "Dual-Board CAN2 Link Check"), async () => {
    try {
      const res = await rpc("comm.dualTest", { timeoutMs: 1200 });
      state.lastDualCommResult = res;
      renderDualCommStatus(state.status, state.telem);
      const peer = res.board === "CHASSIS" ? "GIMBAL" : res.board === "GIMBAL" ? "CHASSIS" : "LOOPBACK";
      const msg = tl(
        `${res.board} → ${peer} → ${res.board} 收到应答 (req=${res.token}, ack=${res.ack}, 耗时 ${res.rttMs}ms)`,
        `${res.board} ↔ ${peer} echoed (req=${res.token}, ack=${res.ack}, ${res.rttMs}ms)`
      );
      appendLog(`双板 CAN 通信成功: ${msg}`);
      showToast(tl("双板 CAN 通信成功！", "Dual-Board CAN Comm OK!"), msg, "ok", 5000);
    } catch (err) {
      state.commFailCount += 1;
      state.lastDualCommResult = { ok: false, error: err.message, failCount: state.commFailCount };
      renderDualCommStatus(state.status, state.telem);
      appendLog(`手动双板通信测试失败 (累计失败 ${state.commFailCount} 次): ${err.message}`, "error");
      showBanner(
        `${tl(`双板通信测试失败 (累计失败 ${state.commFailCount} 次)：`, `Dual Comm Test Failed (Fails: ${state.commFailCount}): `)}${err.message}`,
        "error"
      );
      showToast(
        tl(`双板通信测试失败 (失败 ${state.commFailCount} 次)`, `Dual Comm Test Failed (Fails: ${state.commFailCount})`),
        err.message,
        "err",
        6500
      );
    }
  });
});

$("btnTestPcComm")?.addEventListener("click", () => {
  if (state.commAutoRunning) return;
  return withBusy($("btnTestPcComm"), tl("⏳ 检测小电脑...", "⏳ Testing PC..."), tl("云台 ↔ 小电脑 USB 通信检测", "Gimbal ↔ Mini-PC USB Link Check"), async () => {
    try {
      const res = await rpc("comm.pcTest", { timeoutMs: 1500 });
      state.lastPcCommResult = res;
      renderDualCommStatus(state.status, state.telem);
      const msg = tl(
        `收到小电脑 52B 新报文且链路在线 (token=${res.token}, cmd_seq=${res.ack}, rx=${res.rxCnt ?? "--"}, 耗时 ${res.rttMs}ms)`,
        `Mini-PC 52B frame received (token=${res.token}, cmd_seq=${res.ack}, rx=${res.rxCnt ?? "--"}, ${res.rttMs}ms)`
      );
      appendLog(`云台 ↔ 小电脑通信成功: ${msg}`);
      showToast(tl("云台 ↔ 小电脑通信成功！", "Gimbal ↔ Mini-PC Comm OK!"), msg, "ok", 5000);
    } catch (err) {
      state.pcCommFailCount += 1;
      state.lastPcCommResult = { ok: false, error: err.message, failCount: state.pcCommFailCount };
      renderDualCommStatus(state.status, state.telem);
      appendLog(`小电脑通信测试失败 (累计失败 ${state.pcCommFailCount} 次): ${err.message}`, "error");
      showBanner(
        `${tl(`小电脑通信测试失败 (累计失败 ${state.pcCommFailCount} 次)：`, `Mini-PC Comm Test Failed (Fails: ${state.pcCommFailCount}): `)}${err.message}`,
        "error"
      );
      showToast(
        tl(`小电脑通信测试失败 (失败 ${state.pcCommFailCount} 次)`, `Mini-PC Comm Test Failed (Fails: ${state.pcCommFailCount})`),
        err.message,
        "err",
        6500
      );
    }
  });
});

$("btnResetCommFails")?.addEventListener("click", () => {
  state.commFailCount = 0;
  state.pcCommFailCount = 0;
  if (state.lastDualCommResult?.error) state.lastDualCommResult = null;
  if (state.lastPcCommResult?.error) state.lastPcCommResult = null;
  renderDualCommStatus(state.status, state.telem);
  showToast(tl("已清零通信失败计数", "Communication Fail Counter Reset"), "", "ok", 1800);
});

function fmtCanIdHex(id) {
  return Number.isInteger(id) ? "0x" + id.toString(16).toUpperCase().padStart(id > 0xff ? 3 : 2, "0") : "--";
}

function getModuleIdAlert(key) {
  return (state.idAudit && state.idAudit.statusByKey && state.idAudit.statusByKey[key]) || null;
}

function renderIdConflictFlagHtml(key) {
  const al = getModuleIdAlert(key);
  if (!al || al.severity === "ok") return "";
  const isErr = al.severity === "error";
  const tip = escHtml((al.reasons || []).join("\n"));
  const txt = isErr ? tl("ID 冲突!", "ID Clash!") : tl("ID 告警", "ID Warn");
  return `<span class="motor-id-flag ${isErr ? "is-err" : "is-warn"}" title="${tip}">${txt}</span>`;
}

function handleIdAuditUpdate(audit, { notify = true } = {}) {
  if (!audit) return;
  state.idAudit = audit;
  renderIdAuditPanel(audit);
  renderYouthIdStrip(audit);

  if (notify && audit.errorCount > 0) {
    const errs = (audit.conflicts || []).filter((c) => c.severity === "error");
    const sig = errs.map((c) => `${c.code}:${c.bus}:${(c.ids || []).join(",")}:${(c.modules || []).join(",")}`).sort().join("|");
    if (sig && sig !== state.lastIdConflictToastKey) {
      state.lastIdConflictToastKey = sig;
      const first = errs[0];
      showToast(tl("检测到 CAN ID / RTT 冲突", "CAN ID / RTT Conflict"), first.message, "err", 7500);
      showBanner(first.message, "error");
    }
  } else if (audit.errorCount === 0) {
    state.lastIdConflictToastKey = "";
    const curBanner = $("globalBanner")?.textContent || "";
    if (/CAN ID|ID 冲突|RTT 捕获/.test(curBanner) && (!state.status?.connected || state.status?.identityMatch?.ok)) {
      showBanner("");
    }
  }
}

function renderYouthIdStrip(audit) {
  const strip = $("youthIdAuditStrip");
  if (!strip) return;
  const a = audit || state.idAudit;
  const rtt = a?.rtt || null;
  const errCnt = a?.errorCount || 0;
  const warnCnt = a?.warnCount || 0;

  let cls = "";
  let badgeCls = "pill-dim";
  let badgeTxt = tl("待检测", "Pending");
  let msg = tl("未发现电机 / IMU ID 冲突", "No Motor / IMU ID conflicts");
  if (errCnt > 0) {
    cls = "is-err"; badgeCls = "pill-err";
    badgeTxt = tl(`✕ ${errCnt} 项 ID 冲突`, `✕ ${errCnt} Conflict(s)`);
    const first = (a.conflicts || []).find((c) => c.severity === "error");
    msg = first ? first.message : msg;
  } else if (warnCnt > 0) {
    cls = "is-warn"; badgeCls = "pill-warn";
    badgeTxt = tl(`⚠ ${warnCnt} 项告警`, `⚠ ${warnCnt} Warn(s)`);
    const first = (a.conflicts || []).find((c) => c.severity === "warn");
    msg = first ? first.message : msg;
  } else if (a?.sourceOk || a?.runtimeOk) {
    cls = "is-ok"; badgeCls = "pill-ok";
    badgeTxt = tl("✓ ID 核验正常", "✓ IDs Clean");
    msg = a.connected && a.runtimeOk
      ? tl(`源码 + 实板 ${a.runtimeCount} 项 + RTT 正常无冲突`, `Source + ${a.runtimeCount} live slots + RTT clean`)
      : tl("源码静态核验正常（连 SWD 后自动结合 RTT 检测）", "Static source clean (connect SWD for live RTT check)");
  }

  const rttPill = !a?.connected
    ? `<span class="pill pill-off">${tl("RTT 未连", "RTT Off")}</span>`
    : rtt?.crashCount > 0
      ? `<span class="pill pill-err">${tl(`RTT 崩:${rtt.crashCount}`, `RTT Crash:${rtt.crashCount}`)}</span>`
      : rtt?.state === "active"
        ? `<span class="pill pill-ok">${tl(`RTT 监听(${rtt.totalLines})`, `RTT Live(${rtt.totalLines})`)}</span>`
        : `<span class="pill pill-warn">RTT ${escHtml(rtt?.state || "--")}</span>`;

  strip.className = `youth-id-strip ${cls}`;
  strip.innerHTML = `
    <div class="youth-id-strip-main">
      <strong>${tl("CAN ID & RTT 检测", "CAN ID & RTT Check")}</strong>
      <span class="pill ${badgeCls}">${escHtml(badgeTxt)}</span>
      ${rttPill}
      <span class="youth-id-strip-msg">${escHtml(msg)}</span>
    </div>
    <button type="button" class="btn btn-sm btn-ghost" data-youth-id-act="scan">${tl("立即核验", "Verify Now")}</button>
  `;
}

function renderIdAuditPanel(audit) {
  const card = $("canIdAuditCard");
  if (!card) return;
  const a = audit || state.idAudit;
  const badge = $("badgeIdAudit");
  const rttBadge = $("badgeRttState");
  const conflictBox = $("idConflictBox");
  const wrap = $("idAuditTableWrap");
  const metaNote = $("idAuditMetaNote");
  const pre = $("rttLogConsole");
  const lineCnt = $("rttLineCount");
  const toggleBtn = $("btnToggleRttLog");

  if ($("idAuditCardTitle")) $("idAuditCardTitle").textContent = tl("模块 CAN ID 核验 & RTT 自动冲突检测", "Module CAN ID Audit & RTT Conflict Detection");
  if ($("idAuditCardDesc")) $("idAuditCardDesc").textContent = tl("自动检查全部电机、外置 IMU（DM-IMU-L1）、板间 CANComm、超级电容与功率计的物理总线 ID，结合 SEGGER RTT 实时捕获启动期与运行期 ID 冲突告警。", "Checks CAN bus IDs of all motors, external DM-IMU-L1, CANComm, SuperCap & PowerMeter, combined with live SEGGER RTT crash/fault detection.");
  if ($("btnIdAuditScan")) $("btnIdAuditScan").textContent = tl("立即核验 (源码+实板+RTT)", "Verify (Source+MCU+RTT)");
  if ($("btnRttClear")) $("btnRttClear").textContent = tl("清空 RTT", "Clear RTT");

  if (!a) {
    if (badge) { badge.className = "pill pill-dim"; badge.textContent = tl("待检测", "Pending"); }
    if (wrap) wrap.innerHTML = `<div class="mini-note" style="margin:8px">${tl("等待加载工作区固件源码...", "Waiting for workspace scan...")}</div>`;
    return;
  }

  const errCnt = a.errorCount || 0;
  const warnCnt = a.warnCount || 0;
  card.classList.toggle("is-id-conflict", errCnt > 0);
  card.classList.toggle("is-id-warn", errCnt === 0 && warnCnt > 0);

  if (badge) {
    if (errCnt > 0) {
      badge.className = "pill pill-err";
      badge.textContent = tl(`✕ ${errCnt} 项冲突${warnCnt ? ` · ${warnCnt} 告警` : ""}`, `✕ ${errCnt} Conflict(s)${warnCnt ? ` · ${warnCnt} Warn` : ""}`);
    } else if (warnCnt > 0) {
      badge.className = "pill pill-warn";
      badge.textContent = tl(`⚠ ${warnCnt} 项告警`, `⚠ ${warnCnt} Warning(s)`);
    } else {
      badge.className = "pill pill-ok";
      badge.textContent = tl("✓ 全部正常 · 无冲突", "✓ Clean · No Conflicts");
    }
  }

  const rtt = a.rtt || null;
  if (rttBadge) {
    if (!a.connected) {
      rttBadge.className = "pill pill-off";
      rttBadge.textContent = tl("RTT 未连接", "RTT Disconnected");
    } else if (rtt?.crashCount > 0) {
      rttBadge.className = "pill pill-err";
      rttBadge.textContent = tl(`RTT 捕获 ID 冲突 (${rtt.crashCount})`, `RTT ID Crash (${rtt.crashCount})`);
    } else if (rtt?.state === "active") {
      rttBadge.className = rtt.faultCount > 0 ? "pill pill-warn" : "pill pill-ok";
      rttBadge.textContent = rtt.faultCount > 0
        ? tl(`RTT 监听中 · 故障 ${rtt.faultCount}`, `RTT Live · Fault ${rtt.faultCount}`)
        : tl(`RTT 监听中 · ${rtt.cbAddr || "OK"}`, `RTT Live · ${rtt.cbAddr || "OK"}`);
    } else if (rtt?.state === "no_symbol") {
      rttBadge.className = "pill pill-warn";
      rttBadge.textContent = tl("ELF 无 _SEGGER_RTT", "No _SEGGER_RTT");
    } else {
      rttBadge.className = "pill pill-warn";
      rttBadge.textContent = `RTT: ${rtt?.state || "--"}`;
    }
  }

  // Conflict details box
  const conflicts = a.conflicts || [];
  if (conflictBox) {
    if (!conflicts.length) {
      conflictBox.classList.add("hidden");
      conflictBox.innerHTML = "";
    } else {
      conflictBox.classList.remove("hidden");
      conflictBox.classList.toggle("is-warn-only", errCnt === 0);
      conflictBox.innerHTML = conflicts.map((c) => `
        <div class="id-conflict-item ${c.severity === "warn" ? "is-warn" : ""}">
          <strong>${c.severity === "error" ? "✕" : "⚠"} ${escHtml(c.message)}</strong>
          <span>[${escHtml(c.scope || "")}] ${escHtml(c.hint || "")}${c.raw ? ` · RAW: ${escHtml(c.raw)}` : ""}</span>
        </div>
      `).join("");
    }
  }

  // Scope selection
  const activeBoard = a.activeBoard === "ONE" ? "GIMBAL" : (a.activeBoard || "CHASSIS");
  const scope = state.idAuditScope || "active";
  document.querySelectorAll("#idAuditScopeSwitch [data-id-scope]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.idScope === scope);
  });
  let rows = [];
  if (scope === "GIMBAL") rows = a.boards?.GIMBAL || [];
  else if (scope === "CHASSIS") rows = a.boards?.CHASSIS || [];
  else if (scope === "CAN2") {
    rows = [...(a.boards?.GIMBAL || []), ...(a.boards?.CHASSIS || [])].filter((r) => r.bus === "CAN2" || r.live?.bus === "CAN2");
  } else {
    rows = a.activeBoard === "ONE"
      ? [...(a.boards?.GIMBAL || []), ...(a.boards?.CHASSIS || [])]
      : (a.boards?.[activeBoard] || []);
  }

  if (metaNote) {
    metaNote.textContent = a.connected && a.runtimeOk
      ? tl(`实板已读出 ${a.runtimeCount}/16 个 CAN 实例 · 当前视图 ${rows.length} 项`, `MCU registry ${a.runtimeCount}/16 · Showing ${rows.length}`)
      : a.connected
        ? tl(`已连接（使用 motorMeta 回退核验）· 当前视图 ${rows.length} 项`, `Connected (motorMeta fallback) · ${rows.length} items`)
        : tl(`离线源码预检模式 · 当前视图 ${rows.length} 项`, `Offline source pre-check · ${rows.length} items`);
  }

  if (wrap) {
    if (!rows.length) {
      wrap.innerHTML = `<div class="mini-note" style="margin:8px">${tl("当前视图无 CAN 模块记录", "No CAN modules in this view")}</div>`;
    } else {
      const trs = rows.map((r) => {
        const rowCls = r.status === "error" ? "row-err" : r.status === "warn" ? "row-warn" : "";
        const txText = r.kind === "dji"
          ? `${r.txId ?? "--"} → ${fmtCanIdHex(r.groupTxId || r.wireTxId)}`
          : fmtCanIdHex(r.txId);
        const rxText = fmtCanIdHex(r.rxId);
        const liveTxt = !r.live
          ? `<span class="id-dim">${a.connected ? tl("未读到", "N/A") : tl("离线", "Off")}</span>`
          : `${escHtml(r.live.bus)} ${fmtCanIdHex(r.live.txId)}/${fmtCanIdHex(r.live.rxId)}${Number.isInteger(r.live.echoId) ? ` <span class="id-dim">(回:${fmtCanIdHex(r.live.echoId & 0x0f)})</span>` : ""}`;
        const stBadge = r.status === "error"
          ? `<span class="pill pill-err" title="${escHtml((r.reasons || []).join("\n"))}">${tl("冲突/异常", "Conflict")}</span>`
          : r.status === "warn"
            ? `<span class="pill pill-warn" title="${escHtml((r.reasons || []).join("\n"))}">${tl("告警", "Warn")}</span>`
            : `<span class="pill pill-ok">${tl("正常", "OK")}</span>`;
        const boardTag = scope === "CAN2" ? ` <span class="id-dim">[${escHtml(r.board || "")}]</span>` : "";
        return `
          <tr class="${rowCls}">
            <td><strong>${escHtml(r.label)}</strong>${boardTag}</td>
            <td class="id-mono">${escHtml(r.motorType || r.kind || "--")}</td>
            <td class="id-mono">${escHtml(r.bus || "--")}</td>
            <td class="id-mono">${escHtml(txText)}</td>
            <td class="id-mono">${escHtml(rxText)}</td>
            <td class="id-dim">${escHtml(r.sourceFile ? r.sourceFile.split("/").pop() : "SRAM")}</td>
            <td class="id-mono">${liveTxt}</td>
            <td>${stBadge}</td>
          </tr>
        `;
      }).join("");
      wrap.innerHTML = `
        <table class="id-audit-table">
          <thead>
            <tr>
              <th>${tl("模块", "Module")}</th>
              <th>${tl("类型", "Type")}</th>
              <th>${tl("总线", "Bus")}</th>
              <th>${tl("TX / 指令ID", "TX / Cmd ID")}</th>
              <th>${tl("RX / 反馈ID", "RX / Fb ID")}</th>
              <th>${tl("来源", "Source")}</th>
              <th>${tl("实板/回显", "MCU / Echo")}</th>
              <th>${tl("状态", "Status")}</th>
            </tr>
          </thead>
          <tbody>${trs}</tbody>
        </table>
      `;
    }
  }

  // RTT log console
  const allLines = rtt?.lines || [];
  const filtered = state.rttWarnOnly ? allLines.filter((l) => l.level === "error" || l.level === "warn") : allLines;
  if (lineCnt) {
    lineCnt.textContent = tl(`${filtered.length} / ${rtt?.totalLines || 0} 行${rtt?.totalBytes ? ` · ${rtt.totalBytes} B` : ""}`, `${filtered.length} / ${rtt?.totalLines || 0} lines`);
  }
  if (toggleBtn) {
    toggleBtn.textContent = state.rttLogOpen ? tl("收起 RTT 实时日志 ▲", "Hide RTT Logs ▲") : tl("展开 RTT 实时日志 ▼", "Show RTT Logs ▼");
  }
  if (pre) {
    pre.classList.toggle("hidden", !state.rttLogOpen);
    if (state.rttLogOpen) {
      if (!filtered.length) {
        pre.textContent = a.connected
          ? tl("RTT 通道监听中，暂无日志输出...", "RTT active, waiting for logs...")
          : tl("连接 SWD 后自动读取 SEGGER RTT 启动与运行期日志。", "Connect SWD to stream SEGGER RTT boot & runtime logs.");
      } else {
        pre.innerHTML = filtered.map((l) => {
          const ts = new Date(l.ts).toTimeString().slice(0, 8);
          const cls = l.level === "error" ? "rtt-ln-err" : l.level === "warn" ? "rtt-ln-warn" : "rtt-ln-info";
          const rep = l.repeat > 1 ? ` (×${l.repeat})` : "";
          return `<span class="${cls}">[${ts}] ${escHtml(l.text)}${rep}</span>`;
        }).join("\n");
        pre.scrollTop = pre.scrollHeight;
      }
    }
  }
}

$("idAuditScopeSwitch")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-id-scope]");
  if (!btn) return;
  state.idAuditScope = btn.dataset.idScope;
  renderIdAuditPanel(state.idAudit);
});

$("btnToggleRttLog")?.addEventListener("click", () => {
  state.rttLogOpen = !state.rttLogOpen;
  renderIdAuditPanel(state.idAudit);
});

$("chkRttWarnOnly")?.addEventListener("change", (e) => {
  state.rttWarnOnly = Boolean(e.target.checked);
  renderIdAuditPanel(state.idAudit);
});

$("btnIdAuditScan")?.addEventListener("click", () => withBusy(
  $("btnIdAuditScan"),
  tl("⏳ 核验中...", "⏳ Scanning..."),
  tl("CAN ID 与 RTT 冲突核验", "CAN ID & RTT Conflict Audit"),
  async () => {
    const res = await rpc("canId.audit");
    handleIdAuditUpdate(res, { notify: false });
    if (res.errorCount > 0) {
      const first = (res.conflicts || []).find((c) => c.severity === "error");
      showToast(tl(`发现 ${res.errorCount} 项 ID 冲突`, `${res.errorCount} ID Conflict(s)`), first?.message || "", "err", 7000);
      showBanner(first?.message || "", "error");
    } else if (res.warnCount > 0) {
      showToast(tl(`发现 ${res.warnCount} 项告警`, `${res.warnCount} ID Warning(s)`), (res.conflicts || [])[0]?.message || "", "warn", 5000);
    } else {
      showToast(tl("ID 核验通过", "CAN ID Audit Passed"), tl("全部电机、IMU 与总线 ID 均无冲突", "All motors, IMU & bus IDs clean"), "ok", 3200);
    }
  }
));

$("btnRttClear")?.addEventListener("click", async () => {
  try {
    const res = await rpc("rtt.clear");
    handleIdAuditUpdate(res, { notify: false });
    showToast(tl("已清空 RTT 日志缓存", "RTT Log Cleared"), "", "ok", 1800);
  } catch (e) { toastError(e); }
});

$("youthIdAuditStrip")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-youth-id-act='scan']");
  if (btn) $("btnIdAuditScan")?.click();
});

function renderStandbyGauges(board) {
  updateOrRenderDashboardGauges(board, null);
}

  const fmtVal = (v, d = 2, unit = "") => (Number.isFinite(Number(v)) ? `${Number(v).toFixed(d)}${unit}` : "--");

  function renderCanPill(name, esr) {
    if (!esr) return `<span class="pill pill-dim">${name}: --</span>`;
    if (esr.boff) return `<span class="pill pill-err">${name}: BUS-OFF (TEC=${esr.tec})</span>`;
    if (esr.epvf || esr.ewgf || esr.tec > 0 || esr.rec > 0) {
      return `<span class="pill pill-warn">${name}: ${esr.lecName} TEC=${esr.tec} REC=${esr.rec}</span>`;
    }
    if (esr.lec && esr.lec !== 0) {
      return `<span class="pill pill-dim">${name}: ${tl("历史", "Prev")}=${esr.lecName}</span>`;
    }
    return `<span class="pill pill-ok">${name}: ${tl("正常", "OK")}</span>`;
  }

  function dmCardBadge(m, connected) {
    if (!connected) return { cls: "pill-dim", text: tl("待机", "Standby"), cardCls: "" };
    if (!m.ready) return { cls: "pill-off", text: tl("未初始化", "Uninit"), cardCls: "" };
    if (!m.online) return { cls: "pill-err", text: tl("CAN 离线", "CAN Offline"), cardCls: "is-fault" };
    if (m.state >= 0x08) return { cls: "pill-err", text: m.stateText, cardCls: "is-fault" };
    if (m.stopFlag === 0) return { cls: "pill-warn", text: `ZERO_FORCE (${m.stateText})`, cardCls: "is-warn" };
    if (m.state === 0x00) return { cls: "pill-warn", text: tl("失能 (0x00)", "Disabled (0x00)"), cardCls: "is-warn" };
    return { cls: "pill-ok", text: tl("使能 · 在线", "Enabled · Online"), cardCls: "" };
  }

  function djiCardBadge(m, connected) {
    if (!connected) return { cls: "pill-dim", text: tl("待机", "Standby"), cardCls: "" };
    if (!m.ready) return { cls: "pill-off", text: tl("未初始化", "Uninit"), cardCls: "" };
    if (!m.online) return { cls: "pill-err", text: tl("CAN 离线", "CAN Offline"), cardCls: "is-fault" };
    if (m.stalled) return { cls: "pill-err", text: tl("疑似堵转/卡死", "Stalled"), cardCls: "is-fault" };
    if (m.stopFlag === 0) return { cls: "pill-warn", text: tl("停机 (STOP)", "STOP"), cardCls: "is-warn" };
    return { cls: "pill-ok", text: tl("使能 · 在线", "Enabled · Online"), cardCls: "" };
  }

  function dmImuBadge(imu, connected) {
    if (!connected) return { cls: "pill-dim", text: tl("待机", "Standby"), shortText: "--", cardCls: "" };
    if (!imu || !imu.ready) return { cls: "pill-off", text: tl("未初始化", "Uninit"), shortText: tl("未初始化", "Uninit"), cardCls: "" };
    const stMap = {
      detecting: { cls: "pill-warn", text: tl("检测中...", "Checking..."), shortText: tl("检测中", "Checking"), cardCls: "is-warn" },
      no_data: { cls: "pill-err", text: tl("无反馈 · 检查接线/1M", "No CAN Data"), shortText: tl("无反馈", "No Data"), cardCls: "is-fault" },
      euler_lost: { cls: "pill-err", text: tl("欧拉角丢失 · 零力", "Euler Lost · ZeroForce"), shortText: tl("欧拉角丢失", "Euler Lost"), cardCls: "is-fault" },
      gyro_lost: { cls: "pill-err", text: tl("角速度丢失 · 零力", "Gyro Lost · ZeroForce"), shortText: tl("角速度丢失", "Gyro Lost"), cardCls: "is-fault" },
      timeout: { cls: "pill-err", text: tl("CAN 离线 / 超时", "CAN Offline / Timeout"), shortText: tl("离线/超时", "Timeout"), cardCls: "is-fault" },
      active: { cls: "pill-ok", text: tl("在线 · 主动上报", "Online · Active"), shortText: tl("在线(主动)", "Active"), cardCls: "" },
      polling: { cls: "pill-ok", text: tl("在线 · 问询模式", "Online · Polling"), shortText: tl("在线(问询)", "Polling"), cardCls: "" },
      online: { cls: "pill-ok", text: tl("在线", "Online"), shortText: tl("在线", "Online"), cardCls: "" },
    };
    return stMap[imu.healthState] || { cls: "pill-dim", text: "--", shortText: "--", cardCls: "" };
  }

  function updateImuTopBadge(board, imu, connected) {
    const el = $("badgeImu");
    if (!el) return;
    const isGimbal = board === "GIMBAL" || board === "ONE";
    el.classList.toggle("hidden", !isGimbal);
    if (!isGimbal) return;
    const b = dmImuBadge(imu, connected);
    el.className = `pill ${b.cls}`;
    el.textContent = `IMU: ${b.shortText}`;
  }

  function tempCls(t) {
    if (!Number.isFinite(t)) return "";
    if (t >= 80) return "text-red";
    if (t >= 65) return "text-gold";
    return "";
  }

  function getGimbalAxisTypeInfo(motorKey, telemMotor = null) {
    const isYaw = motorKey === "yawMotor" || motorKey === "yaw";
    const axis = isYaw ? "yaw" : "pitch";
    const gm = state.status?.workspaceConfig?.gimbalMotors;
    if (gm && gm.exists) {
      const info = isYaw ? gm.yaw : gm.pitch;
      const empty = Boolean(info?.empty);
      const type = empty ? null : (info?.type || null);
      const mcuType = telemMotor?.mcuMotorType || null;
      const mcuCode = telemMotor?.mcuMotorTypeCode ?? null;
      const mismatch = Boolean(
        telemMotor?.ready &&
        mcuType &&
        ((empty && mcuCode !== 0) || (!empty && type && mcuType !== type))
      );
      return { axis, fromCode: true, empty, emptyReason: info?.emptyReason || null, type, raw: info?.raw || "", mcuType, mismatch };
    }
    if (telemMotor && (telemMotor.motorTypeName || telemMotor.motorTypeEmpty)) {
      return {
        axis,
        fromCode: false,
        empty: Boolean(telemMotor.motorTypeEmpty),
        emptyReason: telemMotor.motorTypeEmptyReason || null,
        type: telemMotor.motorTypeEmpty ? null : telemMotor.motorTypeName,
        raw: telemMotor.motorTypeRaw || "",
        mcuType: telemMotor.mcuMotorType || null,
        mismatch: Boolean(telemMotor.motorTypeMismatch),
      };
    }
    return {
      axis,
      fromCode: false,
      empty: true,
      emptyReason: gm ? "missing_file" : "uninitialized",
      type: null,
      raw: "",
      mcuType: null,
      mismatch: false,
    };
  }

  function formatGimbalMotorLabel(motorKey, telemMotor = null) {
    const info = getGimbalAxisTypeInfo(motorKey, telemMotor);
    const axisZh = motorKey === "yawMotor" ? "Yaw 轴" : "Pitch 轴";
    const axisEn = motorKey === "yawMotor" ? "Yaw" : "Pitch";
    if (info.empty) {
      return tl(`${axisZh} (空 · 未填写)`, `${axisEn} (Empty)`);
    }
    return tl(`${axisZh} (${info.type})`, `${axisEn} (${info.type})`);
  }

  function syncGimbalMotorTypeChangeFeedback(st) {
    const gm = st?.workspaceConfig?.gimbalMotors;
    if (!gm) return;
    const sig = JSON.stringify({
      exists: Boolean(gm.exists),
      yt: gm.yaw?.type || null,
      ye: Boolean(gm.yaw?.empty),
      pt: gm.pitch?.type || null,
      pe: Boolean(gm.pitch?.empty),
    });
    if (state.prevGimbalMotorsSig === null) {
      state.prevGimbalMotorsSig = sig;
      return;
    }
    if (state.prevGimbalMotorsSig === sig) return;
    state.prevGimbalMotorsSig = sig;
    const yTxt = gm.yaw?.empty ? tl("空（未填写）", "Empty") : (gm.yaw?.type || "--");
    const pTxt = gm.pitch?.empty ? tl("空（未填写）", "Empty") : (gm.pitch?.type || "--");
    if (gm.yaw?.empty || gm.pitch?.empty) {
      appendLog(`检测到 gimbal.c motor_type 变更: Yaw=${yTxt}, Pitch=${pTxt}`, "warn");
      showToast(
        tl("云台电机类型变更 · 存在为空项", "Motor Type Changed · Empty Field"),
        `Yaw: ${yTxt} · Pitch: ${pTxt}`,
        "warn",
        4200
      );
    } else {
      appendLog(`检测到 gimbal.c motor_type 同步更新: Yaw=${yTxt}, Pitch=${pTxt}`);
      showToast(
        tl("云台电机类型已同步更新", "Gimbal Motor Types Synced"),
        `Yaw: ${yTxt} · Pitch: ${pTxt}`,
        "ok",
        3200
      );
    }
  }

  function renderDmMotorCard(m, connected) {
    const b = dmCardBadge(m, connected);
    const isGimbalAxis = m.key === "yawMotor" || m.key === "pitchMotor";
    const axisTypeInfo = isGimbalAxis ? getGimbalAxisTypeInfo(m.key, m) : null;
    const displayLabel = isGimbalAxis ? formatGimbalMotorLabel(m.key, m) : m.label;
    const busLine = m.bus && m.bus !== "--"
      ? `${m.bus} · tx=0x${Number(m.txId || 0).toString(16)} rx=0x${Number(m.rxId || 0).toString(16)}`
      : "CAN --";
    let typeTagHtml = "";
    if (axisTypeInfo) {
      if (axisTypeInfo.empty) {
        typeTagHtml = `<span class="motor-type-tag is-empty">⚠ ${tl("代码中未填 motor_type（空）", "motor_type empty in code")}</span>`;
      } else if (axisTypeInfo.mismatch) {
        typeTagHtml = `<span class="motor-type-tag is-mismatch">${tl(`片内 ${axisTypeInfo.mcuType} · 代码为 ${axisTypeInfo.type}`, `MCU ${axisTypeInfo.mcuType} · Code ${axisTypeInfo.type}`)}</span>`;
      } else {
        typeTagHtml = `<span class="motor-type-tag is-set">${escHtml(axisTypeInfo.type)}</span>`;
      }
    }
    const idAl = getModuleIdAlert(m.key);
    const idFlagHtml = renderIdConflictFlagHtml(m.key);
    const cardExtraCls = idAl?.severity === "error"
      ? "is-fault"
      : (axisTypeInfo?.empty && !b.cardCls ? "is-empty-type" : (idAl?.severity === "warn" && !b.cardCls ? "is-warn" : b.cardCls));
    const isHip = m.legName !== undefined;
    const rows = isHip ? [
      [tl("髋角 q / q*", "Hip q / q*"), `${fmtVal(m.qDeg, 1, "°")} / ${fmtVal(m.qStarDeg, 1, "°")}`],
      [tl("电机 total", "Total Deg"), fmtVal(m.totalDeg, 2, "°")],
      [tl("扭矩 tau / cmd", "Torque / Cmd"), `${fmtVal(m.torque, 2)} / ${fmtVal(m.tauCmd, 2)} Nm`],
      [tl("角速度 vel", "Vel"), fmtVal(m.vel, 3, " rad/s")],
      [tl("支撑力 / 置信", "Support / Conf"), `${fmtVal(m.nHat, 1, "N")} (${fmtVal(m.conf, 2)})`],
      [tl("转子 / MOS 温", "Rotor / MOS"), `<span class="${tempCls(m.tRotor)}">${fmtVal(m.tRotor, 0)}</span> / ${fmtVal(m.tMos, 0)} °C`],
    ] : [
      [tl("反馈 / 给定", "Fb / Cmd"), `${fmtVal(m.fbAngleDeg, 2, "°")} / ${fmtVal(m.cmdDeg, 2, "°")}`],
      [tl("电机 total / 单圈", "Total / Single"), `${fmtVal(m.totalDeg, 2, "°")} (${fmtVal(m.singleDeg, 1, "°")})`],
      [tl("速度 电机/IMU", "Vel Motor/IMU"), `${fmtVal(m.vel, 2)} / ${fmtVal(m.fbSpeedRad, 2)} r/s`],
      [tl("实测扭矩", "Torque"), `${fmtVal(m.torque, 3, " Nm")}${Number.isFinite(m.gravFf) ? ` (FF ${m.gravFf.toFixed(2)})` : ""}`],
      [tl("转子 / MOS 温", "Rotor / MOS"), `<span class="${tempCls(m.tRotor)}">${fmtVal(m.tRotor, 0)}</span> / ${fmtVal(m.tMos, 0)} °C`],
      [tl("守护计数 dmn", "Daemon"), m.daemonTemp !== undefined ? `${m.daemonTemp}/${m.daemonReload ?? "--"}` : "--"],
    ];
    return `
      <div class="motor-card ${cardExtraCls}">
        <div class="motor-card-top">
          <div>
            <div class="motor-name${axisTypeInfo?.empty ? " is-empty" : ""}">${escHtml(displayLabel)}</div>
            <div class="motor-meta-line">${escHtml(busLine)}${typeTagHtml}${idFlagHtml}</div>
          </div>
          <span class="pill ${b.cls}">${b.text}</span>
        </div>
        <div class="motor-kv">
          ${rows.map(([k, v]) => `<div class="motor-kv-item"><span>${k}</span><strong>${v}</strong></div>`).join("")}
        </div>
      </div>
    `;
  }

  function renderDjiMotorCard(m, connected) {
    const b = djiCardBadge(m, connected);
    const busLine = m.bus && m.bus !== "--"
      ? `${m.bus} · ID ${m.txId ?? "--"}${m.rxId ? ` (0x${Number(m.rxId).toString(16)})` : ""}`
      : "CAN --";
    const rows = [
      [tl("转速 / 目标", "Speed / Ref"), `${fmtVal(m.speedRpm, 0)} / ${fmtVal(m.refRpm, 0)} rpm`],
      [tl("实测电流 / 给定", "Cur / Set"), `${fmtVal(m.realCurrent, 0)} / ${fmtVal(m.setCurrent, 0)}`],
      [tl("编码器 ecd", "Encoder"), `${fmtVal(m.ecd, 0)} (${fmtVal(m.singleDeg, 1, "°")})`],
      [tl("温度 / 守护", "Temp / Dmn"), `<span class="${tempCls(m.tempC)}">${fmtVal(m.tempC, 0, "°C")}</span> · ${m.daemonTemp !== undefined ? `${m.daemonTemp}/${m.daemonReload ?? "--"}` : "--"}`],
    ];
    const idAlDji = getModuleIdAlert(m.key);
    const djiCardCls = idAlDji?.severity === "error" ? "is-fault" : (idAlDji?.severity === "warn" && !b.cardCls ? "is-warn" : b.cardCls);
    const djiIdFlag = renderIdConflictFlagHtml(m.key);
    return `
      <div class="motor-card ${djiCardCls}">
        <div class="motor-card-top">
          <div>
            <div class="motor-name">${m.label}</div>
            <div class="motor-meta-line">${busLine}${djiIdFlag}</div>
          </div>
          <span class="pill ${b.cls}">${b.text}</span>
        </div>
        <div class="motor-kv">
          ${rows.map(([k, v]) => `<div class="motor-kv-item"><span>${k}</span><strong>${v}</strong></div>`).join("")}
        </div>
      </div>
    `;
  }

  function makeStandbyMotors(board) {
    const legs = ["LF", "LB", "RB", "RF"];
    const out = { gimbal: [], shoot: [], hips: [], wheels: [] };
    if (board === "GIMBAL" || board === "ONE") {
      out.gimbal = [
        { key: "yawMotor", label: formatGimbalMotorLabel("yawMotor") },
        { key: "pitchMotor", label: formatGimbalMotorLabel("pitchMotor") },
      ];
      out.shoot = [
        { key: "frictionL", label: tl("左摩擦轮 (M3508)", "Fric L (M3508)") },
        { key: "frictionR", label: tl("右摩擦轮 (M3508)", "Fric R (M3508)") },
        { key: "loader", label: tl("拨弹盘 (M2006)", "Loader (M2006)") },
      ];
    }
    if (board === "CHASSIS" || board === "ONE") {
      out.hips = legs.map((lg, i) => ({ key: `hip${i}`, label: tl(`${lg} 髋关节 (DM4340)`, `${lg} Hip (DM4340)`), legName: lg }));
      out.wheels = legs.map((lg, i) => ({ key: `driven${i}`, label: tl(`W${i + 1} · ${lg} 行走轮 (M3508)`, `W${i + 1} · ${lg} Wheel (M3508)`), legName: lg }));
    }
    return out;
  }

  function renderDmImuCard(imu, connected) {
    const b = dmImuBadge(imu, connected);
    const hasMeta = imu && ((imu.bus && imu.bus !== "--") || Number.isInteger(imu.txId) || Number.isInteger(imu.rxId));
    const modeTag = imu?.activeMode
      ? ` · ${imu.activeMode === "active" ? tl("主动上报", "Active") : tl("问询模式", "Polling")}`
      : "";
    const busLine = hasMeta
      ? `${imu.bus && imu.bus !== "--" ? imu.bus : "CAN"} · tx=0x${Number(imu.txId ?? 0x04).toString(16)} rx=0x${Number(imu.rxId ?? 0x14).toString(16)}${modeTag}`
      : tl("CAN -- (默认 CAN2 · tx=0x4 rx=0x14)", "CAN -- (Default CAN2 · tx=0x4 rx=0x14)");
    const rateVal = (connected && imu?.ready)
      ? `${Number.isFinite(imu.eulerHz) ? `${imu.eulerHz}Hz` : "--"} / ${Number.isFinite(imu.gyroHz) ? `${imu.gyroHz}Hz` : "--"}`
      : "-- / --";
    const seqVal = (connected && imu?.ready && Number.isInteger(imu.eulerSeq))
      ? `${imu.eulerSeq} / ${imu.gyroSeq ?? "--"}`
      : "-- / --";
    const rxVal = (connected && imu?.ready && Number.isInteger(imu.lastRxMs))
      ? `${imu.lastRxMs} ms${Number.isFinite(imu.ageMs) ? ` (${imu.ageMs}ms)` : ""}`
      : "--";
    const rows = [
      [tl("欧拉角 Pitch / Roll", "Euler Pitch / Roll"), `${fmtVal(imu?.pitch, 2, "°")} / ${fmtVal(imu?.roll, 2, "°")}`],
      [tl("航向 Yaw / 累计", "Yaw / Total"), `${fmtVal(imu?.yaw, 2, "°")} / ${fmtVal(imu?.yawTotal, 1, "°")}`],
      [tl("角速度 Pitch(Y) / Yaw(Z)", "Gyro Y / Z"), `${fmtVal(imu?.gyro?.[1], 2)} / ${fmtVal(imu?.gyro?.[2], 2)} r/s`],
      [tl("闭环反馈 Yaw / Pitch", "Ctrl Fb Yaw / Pitch"), `${fmtVal(imu?.fbYawDeg, 1, "°")} / ${fmtVal(imu?.fbPitchDeg, 2, "°")}`],
      [tl("帧率 欧拉 / 角速度", "Rate Euler / Gyro"), rateVal],
      [tl("帧计数 / 最近接收", "Seq / Last Rx"), `${seqVal} · ${rxVal}`],
    ];
    const imuIdAl = getModuleIdAlert("dmImu");
    const imuCardCls = imuIdAl?.severity === "error" ? "is-fault" : (imuIdAl?.severity === "warn" && !b.cardCls ? "is-warn" : b.cardCls);
    const imuIdFlag = renderIdConflictFlagHtml("dmImu");
    return `
      <div class="motor-card ${imuCardCls}">
        <div class="motor-card-top">
          <div>
            <div class="motor-name">${tl("外置陀螺仪 (DM-IMU-L1)", "External IMU (DM-IMU-L1)")}</div>
            <div class="motor-meta-line">${escHtml(busLine)}${imuIdFlag}</div>
          </div>
          <span class="pill ${b.cls}">${b.text}</span>
        </div>
        <div class="motor-kv">
          ${rows.map(([k, v]) => `<div class="motor-kv-item"><span>${k}</span><strong>${v}</strong></div>`).join("")}
        </div>
      </div>
    `;
  }

  function renderMotorStatus(board, motors, canEsr, dmImu = state.telem?.dmImu) {
    const body = $("motorStatusBody");
    const strip = $("tunerMotorStrip");
    if (!body) return;
    const connected = Boolean(state.status?.connected && motors);
    const data = motors || makeStandbyMotors(board);

    $("motorCardTitle").textContent = board === "CHASSIS"
      ? tl("底盘板电机与关节实时状态 (4 髋关节 + 4 行走轮)", "Chassis Motors & Joints (4 Hips + 4 Wheels)")
      : board === "ONE"
      ? tl("单板全车电机与关节实时状态", "Single-Board All Motors & Joints")
      : tl("云台板电机与外置 IMU 实时状态 (Yaw / Pitch · DM-IMU-L1 · 发射机构)", "Gimbal Motors & External IMU (Yaw/Pitch · DM-IMU-L1 · Shooter)");
    $("motorCardSub").textContent = connected ? `${tl("实时遥测", "Live")} · ${board}` : `${tl("未连接", "Offline")} (${board})`;

    if ($("canBusHealthStrip")) {
      $("canBusHealthStrip").innerHTML = renderCanPill("CAN1", canEsr?.can1) + renderCanPill("CAN2", canEsr?.can2);
    }

    const parts = [];
    if (data.gimbal?.length) {
      const yawInf = getGimbalAxisTypeInfo("yawMotor", data.gimbal[0]);
      const pitchInf = getGimbalAxisTypeInfo("pitchMotor", data.gimbal[1]);
      const yTxt = yawInf.empty ? tl("空", "Empty") : yawInf.type;
      const pTxt = pitchInf.empty ? tl("空", "Empty") : pitchInf.type;
      const gimbalTypeTag = (!yawInf.empty && !pitchInf.empty && yawInf.type === pitchInf.type)
        ? yawInf.type
        : `Yaw: ${yTxt} · Pitch: ${pTxt}`;
      parts.push(`
        <div>
          <div class="motor-subhead"><span>${tl(`云台关节电机 (${gimbalTypeTag})`, `Gimbal Joint Motors (${gimbalTypeTag})`)}</span><span>${tl("实时位置 · 速度 · 力矩 · 温度 · 故障状态字", "Pos · Vel · Torque · Temp · Fault")}</span></div>
          <div class="motor-grid two-wide">${data.gimbal.map((m) => renderDmMotorCard(m, connected)).join("")}</div>
        </div>
      `);
    }
    if (board === "GIMBAL" || board === "ONE") {
      parts.push(`
        <div>
          <div class="motor-subhead"><span>${tl("云台外置姿态传感器 (DM-IMU-L1)", "Gimbal External IMU (DM-IMU-L1)")}</span><span>${tl("CAN 在线状态 · 上报模式 · 欧拉角 · 角速度 · 帧率", "CAN Online · Mode · Euler · Gyro · Hz")}</span></div>
          <div class="motor-grid one-wide">${renderDmImuCard(dmImu, connected)}</div>
        </div>
      `);
    }
    if (data.shoot?.length) {
      parts.push(`
        <div>
          <div class="motor-subhead"><span>${tl("发射机构电机 (DJI M3508 / M2006)", "Shooter Motors (DJI M3508 / M2006)")}</span><span>${tl("摩擦轮与拨盘在线/堵转状态", "Online / Stall Monitor")}</span></div>
          <div class="motor-grid three-wide">${data.shoot.map((m) => renderDjiMotorCard(m, connected)).join("")}</div>
        </div>
      `);
    }
    if (data.hips?.length) {
      parts.push(`
        <div>
          <div class="motor-subhead"><span>${tl("底盘四腿髋关节电机 (DM4340)", "Chassis 4-Leg Hip Motors (DM4340)")}</span><span>${tl("LF / LB / RB / RF 实测角 · 力矩 · 温度 · 在线态", "LF / LB / RB / RF Angle · Torque · Temp · Status")}</span></div>
          <div class="motor-grid">${data.hips.map((m) => renderDmMotorCard(m, connected)).join("")}</div>
        </div>
      `);
    }
    if (data.wheels?.length) {
      parts.push(`
        <div>
          <div class="motor-subhead"><span>${tl("底盘四轮驱动电机 (M3508 + C620)", "Chassis 4-Wheel Drive (M3508 + C620)")}</span><span>${tl("转速 · 电流 · ecd · 堵转与 CAN 离线监测", "RPM · Current · ecd · Stall / CAN")}</span></div>
          <div class="motor-grid">${data.wheels.map((m) => renderDjiMotorCard(m, connected)).join("")}</div>
        </div>
      `);
    }
    body.innerHTML = parts.join("");

    if (strip) {
      const chips = [];
      for (const m of [...(data.gimbal || []), ...(data.hips || [])]) {
        const b = dmCardBadge(m, connected);
        const isGm = m.key === "yawMotor" || m.key === "pitchMotor";
        const gmInf = isGm ? getGimbalAxisTypeInfo(m.key, m) : null;
        const axisName = isGm ? (m.key === "yawMotor" ? "Yaw" : "Pitch") : m.label.split(" ")[0];
        const info = connected && m.ready ? `${m.stateText} ${fmtVal(m.tRotor, 0, "°C")}` : b.text;
        const typeSuffix = gmInf ? `(${gmInf.empty ? tl("空", "Empty") : gmInf.type})` : "";
        const pillCls = gmInf?.empty && !connected ? "pill-warn" : b.cls;
        chips.push(`<span class="pill ${pillCls}">${axisName}${typeSuffix}: ${info}</span>`);
      }
      for (const m of [...(data.wheels || []), ...(data.shoot || [])]) {
        const b = djiCardBadge(m, connected);
        const info = connected && m.ready ? (m.stalled ? "堵转!" : `${fmtVal(m.speedRpm, 0, "rpm")} ${fmtVal(m.tempC, 0, "°C")}`) : b.text;
        chips.push(`<span class="pill ${b.cls}">${m.label.replace(/\s*\([^)]+\)/, "")}: ${info}</span>`);
      }
      if (board === "GIMBAL" || board === "ONE") {
        const ib = dmImuBadge(dmImu, connected);
        const imuInfo = connected && dmImu?.ready && dmImu.online && Number.isFinite(dmImu.eulerHz)
          ? `${ib.shortText} ${dmImu.eulerHz}Hz`
          : ib.shortText;
        chips.push(`<span class="pill ${ib.cls}">DM-IMU: ${imuInfo}</span>`);
      }
      strip.innerHTML = chips.join("");
    }
  }

function fmtYouthVal(v, d = 0) {
  if (v === null || v === undefined || v === "") return "--";
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(d) : "--";
}

function youthTempBarHtml(tempC) {
  if (tempC === null || tempC === undefined || tempC === "") {
    return `<div class="youth-temp-rail"><div class="youth-temp-fill ok" style="width:0%"></div></div>`;
  }
  const num = Number(tempC);
  if (!Number.isFinite(num)) return `<div class="youth-temp-rail"><div class="youth-temp-fill ok" style="width:0%"></div></div>`;
  const pct = Math.max(4, Math.min(100, ((num - 15) / 75) * 100));
  const cls = num >= 70 ? "err" : num >= 55 ? "warn" : "ok";
  return `<div class="youth-temp-rail"><div class="youth-temp-fill ${cls}" style="width:${pct.toFixed(0)}%"></div></div>`;
}

function summarizeCanHealth(canEsr, connected) {
  if (!connected || !canEsr) {
    return { cls: "pill-dim", cardCls: "", badge: tl("待机", "Standby"), line1: "CAN1: --", line2: "CAN2: --" };
  }
  const fmtBus = (name, e) => {
    if (!e) return `${name}: --`;
    if (e.boff) return `${name}: BUS-OFF (TEC=${e.tec})`;
    if (e.epvf || e.ewgf || e.tec > 0 || e.rec > 0) return `${name}: ${e.lecName} TEC=${e.tec} REC=${e.rec}`;
    if (e.lec && e.lec !== 0) return `${name}: 0 ${tl("错误", "Err")} (${tl("历史", "Prev")}:${e.lecName})`;
    return `${name}: 0 ${tl("错误", "Err")}`;
  };
  const boff = Boolean(canEsr.can1?.boff || canEsr.can2?.boff);
  const warn = Boolean(
    canEsr.can1?.epvf || canEsr.can1?.ewgf || (canEsr.can1?.tec || 0) > 0 || (canEsr.can1?.rec || 0) > 0 ||
    canEsr.can2?.epvf || canEsr.can2?.ewgf || (canEsr.can2?.tec || 0) > 0 || (canEsr.can2?.rec || 0) > 0
  );
  return {
    cls: boff ? "pill-err" : warn ? "pill-warn" : "pill-ok",
    cardCls: boff ? "is-err" : warn ? "is-warn" : "is-ok",
    badge: boff ? tl("BUS-OFF 故障", "BUS-OFF") : warn ? tl("存在错误计数", "Warnings") : tl("正常", "OK"),
    line1: fmtBus("CAN1", canEsr.can1),
    line2: fmtBus("CAN2", canEsr.can2),
  };
}

function renderYouthDmCard(m, connected) {
  const b = dmCardBadge(m, connected);
  const isGm = m.key === "yawMotor" || m.key === "pitchMotor";
  const axisTypeInfo = isGm ? getGimbalAxisTypeInfo(m.key, m) : null;
  const name = isGm ? formatGimbalMotorLabel(m.key, m) : m.label;
  const maxTemp = Math.max(Number(m.tRotor) || 0, Number(m.tMos) || 0);
  let cardCls = axisTypeInfo?.empty && !b.cardCls ? "is-empty-type" : b.cardCls;
  const yIdAl = getModuleIdAlert(m.key);
  if (yIdAl?.severity === "error") cardCls = "is-fault";
  else if (yIdAl?.severity === "warn" && !cardCls) cardCls = "is-warn";
  const yIdFlag = renderIdConflictFlagHtml(m.key);
  let badgeCls = b.cls;
  let badgeText = b.text;
  if (connected && m.ready && m.online && !cardCls) {
    if (maxTemp >= 70) {
      cardCls = "is-fault";
      badgeCls = "pill-err";
      badgeText = tl("过温告警", "Over-Temp");
    } else if (maxTemp >= 55) {
      cardCls = "is-warn";
      badgeCls = "pill-warn";
      badgeText = tl("▲ 温度偏高", "▲ Warm");
    }
  }
  const liveOk = Boolean(connected && m.ready && m.online);
  const angVal = liveOk ? (m.legName !== undefined ? fmtYouthVal(m.qDeg, 1) : fmtYouthVal(m.fbAngleDeg, 1)) : "--";
  const angLbl = m.legName !== undefined ? tl("髋角 q", "Angle q") : tl("反馈角", "Angle");
  const trqVal = liveOk ? fmtYouthVal(m.torque, 2) : "--";
  const tempDisp = liveOk && ((m.tRotor !== null && m.tRotor !== undefined) || (m.tMos !== null && m.tMos !== undefined))
    ? `${fmtYouthVal(m.tRotor, 0)} / ${fmtYouthVal(m.tMos, 0)}<small>°C</small>`
    : `-- / --<small>°C</small>`;
  const busLine = m.bus && m.bus !== "--"
    ? `${m.bus} · tx=0x${Number(m.txId || 0).toString(16)} rx=0x${Number(m.rxId || 0).toString(16)}`
    : "CAN --";
  const dmnLine = m.daemonTemp !== undefined ? `${tl("守护", "Dmn")} ${m.daemonTemp}/${m.daemonReload ?? "--"}` : `${tl("守护", "Dmn")} --`;
  const tempColor = maxTemp >= 70 ? "#fda4af" : maxTemp >= 55 ? "#fcd34d" : "#86efac";
  return `
    <div class="youth-motor-card ${cardCls}">
      <div class="youth-motor-top">
        <div class="youth-motor-name">${escHtml(name)}</div>
        <span class="pill ${badgeCls}">${escHtml(badgeText)}</span>
      </div>
      <div class="youth-motor-metrics">
        <div class="youth-metric">
          <span class="youth-metric-lbl">${escHtml(angLbl)}</span>
          <div class="youth-metric-val">${angVal}<small>°</small></div>
        </div>
        <div class="youth-metric">
          <span class="youth-metric-lbl">${tl("力矩", "Torque")}</span>
          <div class="youth-metric-val">${trqVal}<small>Nm</small></div>
        </div>
        <div class="youth-metric">
          <span class="youth-metric-lbl">${tl("转子/MOS 温", "Rotor/MOS")}</span>
          <div class="youth-metric-val" style="color:${connected && m.ready ? tempColor : "#94a3b8"}">${tempDisp}</div>
          ${youthTempBarHtml(connected && m.ready ? maxTemp : NaN)}
        </div>
      </div>
      <div class="youth-motor-foot"><span>${escHtml(busLine)}${yIdFlag}</span><span>${escHtml(dmnLine)}</span></div>
    </div>
  `;
}

function renderYouthDjiCard(m, connected) {
  const b = djiCardBadge(m, connected);
  const tVal = Number(m.tempC);
  let cardCls = b.cardCls;
  const ydIdAl = getModuleIdAlert(m.key);
  if (ydIdAl?.severity === "error") cardCls = "is-fault";
  else if (ydIdAl?.severity === "warn" && !cardCls) cardCls = "is-warn";
  const ydIdFlag = renderIdConflictFlagHtml(m.key);
  let badgeCls = b.cls;
  let badgeText = b.text;
  if (connected && m.ready && m.online && !cardCls && Number.isFinite(tVal)) {
    if (tVal >= 70) {
      cardCls = "is-fault";
      badgeCls = "pill-err";
      badgeText = tl("过温告警", "Over-Temp");
    } else if (tVal >= 55) {
      cardCls = "is-warn";
      badgeCls = "pill-warn";
      badgeText = tl("▲ 温度偏高", "▲ Warm");
    }
  }
  const liveOk = Boolean(connected && m.ready && m.online);
  const hasTemp = liveOk && m.tempC !== null && m.tempC !== undefined && Number.isFinite(Number(m.tempC));
  const tempColor = hasTemp ? (tVal >= 70 ? "#fda4af" : tVal >= 55 ? "#fcd34d" : "#86efac") : "#94a3b8";
  const busLine = m.bus && m.bus !== "--"
    ? `${m.bus} · 0x${Number(m.rxId || 0).toString(16) || "--"}`
    : "CAN --";
  const dmnLine = m.daemonTemp !== undefined ? `${tl("守护", "Dmn")} ${m.daemonTemp}/${m.daemonReload ?? "--"}` : `${tl("守护", "Dmn")} --`;
  return `
    <div class="youth-motor-card ${cardCls}">
      <div class="youth-motor-top">
        <div class="youth-motor-name">${escHtml(m.label)}</div>
        <span class="pill ${badgeCls}">${escHtml(badgeText)}</span>
      </div>
      <div class="youth-motor-metrics">
        <div class="youth-metric">
          <span class="youth-metric-lbl">${tl("转速", "Speed")}</span>
          <div class="youth-metric-val">${liveOk ? fmtYouthVal(m.speedRpm, 0) : "--"}<small>rpm</small></div>
        </div>
        <div class="youth-metric">
          <span class="youth-metric-lbl">${tl("电流", "Current")}</span>
          <div class="youth-metric-val">${liveOk ? fmtYouthVal(m.realCurrent, 0) : "--"}<small>mA</small></div>
        </div>
        <div class="youth-metric">
          <span class="youth-metric-lbl">${tl("温度", "Temp")}</span>
          <div class="youth-metric-val" style="color:${tempColor}">${hasTemp ? fmtYouthVal(m.tempC, 0) : "--"}<small>°C</small></div>
          ${youthTempBarHtml(hasTemp ? m.tempC : null)}
        </div>
      </div>
      <div class="youth-motor-foot"><span>${escHtml(busLine)}${ydIdFlag}</span><span>${escHtml(dmnLine)}</span></div>
    </div>
  `;
}

function renderYouthDashboard() {
  const commGrid = $("youthCommGrid");
  const motorsBody = $("youthMotorsBody");
  if (!commGrid || !motorsBody) return;

  const st = state.status;
  const telem = state.telem;
  const connected = Boolean(st?.connected);
  const board = (connected && st?.mcuIdentity?.boardName) ? st.mcuIdentity.boardName : (st?.config?.activeBoard || state.board || "CHASSIS");
  const peer = board === "CHASSIS" ? "GIMBAL" : board === "GIMBAL" ? "CHASSIS" : "LOOPBACK";
  const isGimbalCapable = board === "GIMBAL" || board === "ONE";
  if ($("youthBoardBadge")) $("youthBoardBadge").textContent = board;

  // 1) SWD Debug Link Card
  const idMatch = st?.identityMatch;
  const probeSel = $("selProbe");
  const probeLabel = probeSel && probeSel.value !== "" ? (probeSel.options[probeSel.selectedIndex]?.text || "SWD") : tl("未选择探针", "No Probe");
  const swdCls = !connected ? "pill-off" : (idMatch?.ok ? "pill-ok" : "pill-warn");
  const swdCardCls = !connected ? "" : (idMatch?.ok ? "is-ok" : "is-warn");
  const swdBadge = !connected ? tl("未连接", "Offline") : (idMatch?.ok ? tl("● 正常在线", "● Online") : tl("签名不一致", "Mismatch"));
  const swdSub = !connected
    ? tl("点击顶部「连接 SWD」开始监视", "Click Connect SWD to start")
    : (idMatch?.ok ? tl("JFT1 签名匹配", "JFT1 Verified") : tl("请切回完整版重新烧录一致固件", "Switch to Full mode to flash"));

  // 2) CAN1 / CAN2 Bus Card
  const canSum = summarizeCanHealth(telem?.canEsr, connected);

  // 3) Dual-Board CAN2 Link Card
  const pfx = board === "CHASSIS" ? "g_chassis" : "g_gimbal";
  const raw = telem?.raw || null;
  const dualOnline = raw ? raw[`${pfx}_dual_online`] : undefined;
  const dualRx = raw ? raw[`${pfx}_comm_rx_cnt`] : undefined;
  const dualLast = state.lastDualCommResult;
  const dualFails = state.commFailCount || 0;
  let dualCls = "pill-off", dualCardCls = "", dualBadge = tl("未连接", "Offline");
  let dualMain = `${board} ↔ ${peer}`;
  if (connected) {
    if (state.commAutoRunning) {
      dualCls = "pill-warn"; dualCardCls = "is-warn"; dualBadge = tl("测试中...", "Testing...");
    } else if (dualLast?.error) {
      dualCls = "pill-err"; dualCardCls = "is-err"; dualBadge = tl("✕ 通信失败", "✕ Failed");
    } else if (dualLast?.ok || dualOnline === 1) {
      dualCls = dualFails > 0 ? "pill-warn" : "pill-ok";
      dualCardCls = dualFails > 0 ? "is-warn" : "is-ok";
      dualBadge = tl("● 双向连通", "● Online");
    } else if (dualOnline === 0) {
      dualCls = "pill-err"; dualCardCls = "is-err"; dualBadge = tl("✕ 离线", "✕ Offline");
    } else {
      dualCls = "pill-dim"; dualBadge = tl("等待读取", "Waiting");
    }
    dualMain = `rx=${dualRx ?? "--"}${dualLast?.ok ? ` · RTT ${dualLast.rttMs} ms` : ""} · ${tl("失败", "Fails")} ${dualFails}`;
  }
  const canTestDisabled = Boolean($("btnTestDualComm")?.disabled);
  const resetDisabled = (dualFails + (state.pcCommFailCount || 0)) === 0;

  // 4) External Device Card (DM-IMU-L1 & Mini-PC USB on Gimbal/One)
  let extCls = "pill-dim", extCardCls = "", extBadge = tl("仅云台板检测", "Gimbal Only");
  let extMain = tl("切换云台板后显示 DM-IMU 与小电脑 USB", "Connect Gimbal C-board for IMU & Mini-PC");
  let extFoot = `<span>${tl("当前板卡", "Board")}: ${escHtml(board)}</span>`;
  if (isGimbalCapable) {
    const imu = telem?.dmImu;
    const ib = dmImuBadge(imu, connected);
    const pcOnline = raw ? raw.g_pc_comm_online : undefined;
    const pcLast = state.lastPcCommResult;
    const pcFails = state.pcCommFailCount || 0;
    const pcOk = pcLast?.ok || pcOnline === 1;
    const pcBad = Boolean(pcLast?.error || pcOnline === 0);
    if (!connected) {
      extCls = "pill-off"; extCardCls = ""; extBadge = tl("待机", "Standby");
      extMain = `DM-IMU: -- · Mini-PC: --`;
    } else {
      const imuOk = Boolean(imu?.ready && imu.online);
      extCls = (imuOk && pcOk) ? "pill-ok" : (pcBad || !imuOk ? "pill-err" : "pill-warn");
      extCardCls = (imuOk && pcOk) ? "is-ok" : (pcBad || !imuOk ? "is-err" : "is-warn");
      extBadge = (imuOk && pcOk) ? tl("● 全部在线", "● All Online") : (imuOk ? tl("IMU 在线 · PC 离线", "IMU OK · PC Off") : tl("存在异常", "Alert"));
      const hzTxt = imu?.ready && Number.isFinite(imu.eulerHz) ? ` ${imu.eulerHz}Hz` : "";
      extMain = `IMU: ${ib.shortText}${hzTxt} · PC: ${pcOk ? tl("在线", "OK") : pcBad ? tl("离线", "Off") : "--"} (${tl("失败", "Fails")} ${pcFails})`;
    }
    const pcDisabled = Boolean($("btnTestPcComm")?.disabled);
    extFoot = `<span>${tl("小电脑 USB CDC", "Mini-PC USB")}</span><button type="button" class="btn btn-sm btn-ghost" data-youth-act="pc-test" ${pcDisabled ? "disabled" : ""}>${tl("测试", "Test")}</button>`;
  }

  const nextCommHtml = `
    <div class="youth-comm-card ${swdCardCls}">
      <div class="youth-comm-head"><span class="youth-comm-title">${escHtml(t("youth.swd_title"))}</span><span class="pill ${swdCls}">${escHtml(swdBadge)}</span></div>
      <div class="youth-comm-main">${escHtml(probeLabel)}</div>
      <div class="youth-comm-sub"><span>${escHtml(swdSub)}</span></div>
    </div>
    <div class="youth-comm-card ${canSum.cardCls}">
      <div class="youth-comm-head"><span class="youth-comm-title">${escHtml(t("youth.can_title"))}</span><span class="pill ${canSum.cls}">${escHtml(canSum.badge)}</span></div>
      <div class="youth-comm-main">${escHtml(canSum.line1)}<br/>${escHtml(canSum.line2)}</div>
      <div class="youth-comm-sub"><span>${tl("硬件错误计数器 (ESR)", "Hardware ESR")}</span></div>
    </div>
    <div class="youth-comm-card ${dualCardCls}">
      <div class="youth-comm-head"><span class="youth-comm-title">${escHtml(t("youth.dual_title"))}</span><span class="pill ${dualCls}">${escHtml(dualBadge)}</span></div>
      <div class="youth-comm-main">${escHtml(dualMain)}</div>
      <div class="youth-comm-sub">
        <span>${resetDisabled ? "" : `<button type="button" class="btn btn-sm btn-ghost" data-youth-act="reset-fails">${tl("清零", "Reset")}</button>`}</span>
        <button type="button" class="btn btn-sm btn-gold" data-youth-act="dual-test" ${canTestDisabled ? "disabled" : ""}>${tl("测试", "Test")}</button>
      </div>
    </div>
    <div class="youth-comm-card ${extCardCls}">
      <div class="youth-comm-head"><span class="youth-comm-title">${escHtml(t("youth.ext_title"))}</span><span class="pill ${extCls}">${escHtml(extBadge)}</span></div>
      <div class="youth-comm-main">${escHtml(extMain)}</div>
      <div class="youth-comm-sub">${extFoot}</div>
    </div>
  `;
  const commUrgentKey = `${connected}|${board}|${swdBadge}|${canSum.badge}|${dualBadge}|${extBadge}|${canTestDisabled}|${resetDisabled}|${getUiLang()}`;
  const nowTs = Date.now();
  if (commGrid.dataset.urgentKey !== commUrgentKey || !commGrid._lastRenderAt || (nowTs - commGrid._lastRenderAt) >= 260) {
    commGrid.dataset.urgentKey = commUrgentKey;
    commGrid._lastRenderAt = nowTs;
    commGrid.innerHTML = nextCommHtml;
  }
  renderYouthIdStrip(state.idAudit);

  // Motor Groups
  const motors = (connected && telem?.motors) ? telem.motors : makeStandbyMotors(board);
  const countOnline = (list) => connected ? list.filter((m) => m.ready && m.online).length : 0;
  const groups = [];
  if (motors.gimbal?.length) {
    groups.push(`
      <div>
        <div class="youth-group-head"><h3>${tl("云台关节电机", "Gimbal Joint Motors")}</h3><span>${countOnline(motors.gimbal)} / ${motors.gimbal.length} ${tl("在线", "Online")}</span></div>
        <div class="youth-motor-grid two-wide">${motors.gimbal.map((m) => renderYouthDmCard(m, connected)).join("")}</div>
      </div>
    `);
  }
  if (motors.shoot?.length) {
    groups.push(`
      <div>
        <div class="youth-group-head"><h3>${tl("发射机构电机 (M3508 / M2006)", "Shooter Motors (M3508 / M2006)")}</h3><span>${countOnline(motors.shoot)} / ${motors.shoot.length} ${tl("在线", "Online")}</span></div>
        <div class="youth-motor-grid three-wide">${motors.shoot.map((m) => renderYouthDjiCard(m, connected)).join("")}</div>
      </div>
    `);
  }
  if (motors.hips?.length) {
    groups.push(`
      <div>
        <div class="youth-group-head"><h3>${tl("底盘四腿髋关节电机 (DM4340)", "Chassis 4-Leg Hip Motors (DM4340)")}</h3><span>${countOnline(motors.hips)} / ${motors.hips.length} ${tl("在线", "Online")}</span></div>
        <div class="youth-motor-grid">${motors.hips.map((m) => renderYouthDmCard(m, connected)).join("")}</div>
      </div>
    `);
  }
  if (motors.wheels?.length) {
    groups.push(`
      <div>
        <div class="youth-group-head"><h3>${tl("底盘四轮行走电机 (M3508 + C620)", "Chassis 4-Wheel Drive (M3508 + C620)")}</h3><span>${countOnline(motors.wheels)} / ${motors.wheels.length} ${tl("在线", "Online")}</span></div>
        <div class="youth-motor-grid">${motors.wheels.map((m) => renderYouthDjiCard(m, connected)).join("")}</div>
      </div>
    `);
  }
  motorsBody.innerHTML = groups.join("");
}

  function renderTelemetry(snap) {
  state.telem = snap;
  const r = snap.raw || {};
  const board = snap.board || state.board;
  const mText = board === "CHASSIS" ? snap.chassisModeName : snap.modeName;
  $("badgeMode").textContent = `MODE: ${mText || "--"}`;
  updateImuTopBadge(board, snap.dmImu, Boolean(state.status?.connected));
  renderMotorStatus(board, snap.motors, snap.canEsr, snap.dmImu);

  updateOrRenderDashboardGauges(board, r);
  renderDualCommStatus(state.status, snap);

  if (board === "GIMBAL" || board === "ONE") {
    const pDeg = r["gimbal_dbg_imu_pitch_deg"] ?? r["dmImu.pitch"];
    const pl = snap.pitchLimit || state.status?.pitchLimitState;
    if (pl && pl.running) {
      $("limCurImu").textContent = Number.isFinite(pDeg) ? `${pDeg.toFixed(2)} °` : "-- °";
      if (Number.isFinite(pl.minImuDeg)) $("limMinImu").textContent = `${pl.minImuDeg.toFixed(2)} °`;
      if (Number.isFinite(pl.maxImuDeg)) $("limMaxImu").textContent = `${pl.maxImuDeg.toFixed(2)} °`;
      if (Number.isFinite(pl.sampleCount)) $("limSamples").textContent = String(pl.sampleCount);
    }
  }

  // Evaluate ALL available channels for the active board so newly toggled signals immediately show history!
  const catalog = buildBoardScopeCatalog(board);
  const allVals = {};
  for (const ch of catalog) {
    const v = ch.fn(r);
    if (Number.isFinite(v)) allVals[ch.id] = v;
  }
  pushScopeSample(allVals);

  // Update live readback badges on Tuner tab inputs
  document.querySelectorAll("[data-live-sym]").forEach((el) => {
    const val = r[el.dataset.liveSym];
    el.textContent = Number.isFinite(val) ? Number(val).toFixed(4) : "--";
  });
}

// ==================== Live Tuner Parameter Descriptors ====================
function buildTunerGroups(board) {
  if (board === "CHASSIS") {
    return [
      {
        title: tl("虚拟悬挂阻抗 & 支撑前馈", "Virtual Suspension Impedance & Feedforward"),
        items: [
          { label: tl("Kv 虚拟刚度 (Nm/rad)", "Kv Virtual Stiffness (Nm/rad)"), sym: "s_Kv", macro: "KV_DEFAULT", min: 5, max: 120, step: 0.5 },
          { label: tl("Dv 虚拟阻尼", "Dv Virtual Damping"), sym: "s_Dv", macro: "DV_DEFAULT", min: 0.1, max: 15, step: 0.1 },
          { label: tl("f_sus 内力补偿系数", "f_sus Internal Comp"), sym: "s_f_sus", macro: "F_SUS", min: 0, max: 1, step: 0.02 },
          { label: tl("terrain_level (仅RAM)", "terrain_level (RAM only)"), sym: "s_terrain_level_gain", macro: null, min: 0, max: 2, step: 0.05 },
        ],
      },
      {
        title: tl("双环姿态控制 (Pitch θ / Roll φ)", "Dual-Loop Attitude Control (Pitch θ / Roll φ)"),
        items: [
          { label: tl("Pitch 姿态 Kp", "Pitch Att Kp"), sym: "s_att_kp_th", macro: "ATT_KP_TH", min: 0, max: 600, step: 5 },
          { label: tl("Pitch 姿态 Ki", "Pitch Att Ki"), sym: "s_att_ki_th", macro: "ATT_KI_TH", min: 0, max: 200, step: 2 },
          { label: tl("Pitch 姿态 Kd", "Pitch Att Kd"), sym: "s_att_kd_th", macro: "ATT_KD_TH", min: 0, max: 100, step: 1 },
          { label: tl("Roll 姿态 Kp", "Roll Att Kp"), sym: "s_att_kp_ph", macro: "ATT_KP_PH", min: 0, max: 600, step: 5 },
          { label: tl("Roll 姿态 Kd", "Roll Att Kd"), sym: "s_att_kd_ph", macro: "ATT_KD_PH", min: 0, max: 100, step: 1 },
          { label: tl("s_att_kq_th (角度通道)", "s_att_kq_th (Angle)"), sym: "s_att_kq_th", macro: "ATT_KQ_TH", min: 0, max: 5, step: 0.05 },
          { label: tl("s_att_kqd_th (角速度)", "s_att_kqd_th (Rate)"), sym: "s_att_kqd_th", macro: "ATT_KQD_TH", min: 0, max: 1, step: 0.01 },
          { label: tl("s_att_kq_ph (横滚通道)", "s_att_kq_ph (Roll)"), sym: "s_att_kq_ph", macro: "ATT_KQ_PH", min: 0, max: 5, step: 0.05 },
          { label: tl("s_att_q_trim 姿态修剪", "s_att_q_trim Trim"), sym: "s_att_q_trim", macro: "ATT_Q_TRIM", min: 0, max: 0.5, step: 0.01 },
        ],
      },
      {
        title: tl("加速度载荷转移 & 过洞对齐", "Acceleration Load Transfer & Tunnel Align"),
        items: [
          { label: tl("ff_acc_gain 加速度前馈", "ff_acc_gain Accel FF"), sym: "s_ff_acc_gain", macro: "FF_ACC_GAIN", min: 0, max: 2, step: 0.05 },
          { label: tl("com_off 质心偏置 (m)", "com_off CoM Offset (m)"), sym: "s_com_off", macro: "FF_ACC_COM_OFF", min: -0.2, max: 0.2, step: 0.005 },
          { label: tl("half_x 半轴距 (m)", "half_x Half Wheelbase (m)"), sym: "s_half_x", macro: "FF_ACC_HALF_X", min: 0.05, max: 0.4, step: 0.005 },
          { label: tl("half_y 半轮距 (m)", "half_y Half Track (m)"), sym: "s_half_y", macro: "FF_ACC_HALF_Y", min: 0.05, max: 0.4, step: 0.005 },
          { label: tl("tunnel_align_ki (仅RAM)", "tunnel_align_ki (RAM)"), sym: "s_tunnel_align_ki", macro: null, min: 0, max: 5, step: 0.05 },
          { label: tl("tunnel_align_tol (° 仅RAM)", "tunnel_align_tol (° RAM)"), sym: "s_tunnel_align_tol_deg", macro: null, min: 0.5, max: 15, step: 0.5 },
        ],
      },
    ];
  }
  const pitchTypeInf = getGimbalAxisTypeInfo("pitchMotor", state.telem?.motors?.gimbal?.[1] || null);
  const yawTypeInf = getGimbalAxisTypeInfo("yawMotor", state.telem?.motors?.gimbal?.[0] || null);
  const pitchTypeTag = pitchTypeInf.empty ? tl("空 · 未填写", "Empty") : pitchTypeInf.type;
  const yawTypeTag = yawTypeInf.empty ? tl("空 · 未填写", "Empty") : yawTypeInf.type;
  return [
    {
      title: tl("Pitch 重力补偿 & 摩擦前馈", "Pitch Gravity Comp & Friction FF"),
      items: [
        { label: tl("k_g 重力幅值 (Nm)", "k_g Gravity Gain (Nm)"), sym: "s_pitch_g_kg", macro: "GIMBAL_PITCH_GRAVITY_KG", min: 0, max: 5, step: 0.01 },
        { label: tl("cg_deg 重心偏角 (°)", "cg_deg CoG Angle (°)"), sym: "s_pitch_g_cg_deg", macro: "GIMBAL_PITCH_GRAVITY_CG_DEG", min: -90, max: 90, step: 0.2 },
        { label: tl("offset 常值偏移 (Nm)", "offset Bias (Nm)"), sym: "s_pitch_g_offset", macro: "GIMBAL_PITCH_GRAVITY_OFFSET", min: -2, max: 2, step: 0.01 },
        { label: tl("sign 极性 (+1/-1)", "sign Polarity (+1/-1)"), sym: "s_pitch_g_sign", macro: "GIMBAL_PITCH_GRAVITY_SIGN", min: -1, max: 1, step: 1 },
        { label: tl("Yaw 摩擦前馈系数", "Yaw Friction FF Scale"), sym: "gimbal_yaw_fric_scale", macro: "GIMBAL_YAW_FRIC_SCALE", min: 0, max: 1.5, step: 0.02 },
        { label: tl("Yaw 静摩擦门槛 (rad/s)", "Yaw Static Thresh (rad/s)"), sym: "gimbal_yaw_fric_w_thresh", macro: "GIMBAL_YAW_FRIC_W_THRESH", min: 0.05, max: 3, step: 0.05 },
      ],
    },
    {
      titleKey: "pitch_pid",
      title: tl(`Pitch 双环 PID (${pitchTypeTag})`, `Pitch Dual-Loop PID (${pitchTypeTag})`),
      items: [
        { label: "Angle Kp", sym: "pitchMotor.ang_kp", macro: "GIMBAL_PITCH_ANGLE_KP", min: 0, max: 4, step: 0.02 },
        { label: "Angle Ki", sym: "pitchMotor.ang_ki", macro: "GIMBAL_PITCH_ANGLE_KI", min: 0, max: 1, step: 0.005 },
        { label: "Angle Kd", sym: "pitchMotor.ang_kd", macro: "GIMBAL_PITCH_ANGLE_KD", min: 0, max: 0.5, step: 0.002 },
        { label: "Speed Kp", sym: "pitchMotor.spd_kp", macro: "GIMBAL_PITCH_SPEED_KP", min: 0, max: 5, step: 0.05 },
        { label: "Speed Ki", sym: "pitchMotor.spd_ki", macro: "GIMBAL_PITCH_SPEED_KI", min: 0, max: 2, step: 0.01 },
      ],
    },
    {
      titleKey: "yaw_pid",
      title: tl(`Yaw 双环 PID (${yawTypeTag})`, `Yaw Dual-Loop PID (${yawTypeTag})`),
      items: [
        { label: "Angle Kp", sym: "yawMotor.ang_kp", macro: "GIMBAL_YAW_ANGLE_KP", min: 0, max: 4, step: 0.02 },
        { label: "Angle Ki", sym: "yawMotor.ang_ki", macro: "GIMBAL_YAW_ANGLE_KI", min: 0, max: 1, step: 0.005 },
        { label: "Angle Kd", sym: "yawMotor.ang_kd", macro: "GIMBAL_YAW_ANGLE_KD", min: 0, max: 0.5, step: 0.002 },
        { label: "Speed Kp", sym: "yawMotor.spd_kp", macro: "GIMBAL_YAW_SPEED_KP", min: 0, max: 5, step: 0.05 },
        { label: "Speed Ki", sym: "yawMotor.spd_ki", macro: "GIMBAL_YAW_SPEED_KI", min: 0, max: 2, step: 0.01 },
      ],
    },
  ];
}

let tunerRenderedBoard = null;
function renderTunerGroups() {
  const board = state.mcuIdentity?.boardName || state.board;
  const sig = `${board}:${getUiLang()}`;
  const groups = buildTunerGroups(board);
  if (tunerRenderedBoard === sig) {
    for (const g of groups) {
      if (!g.titleKey) continue;
      const titleEl = document.querySelector(`[data-tuner-card-title="${g.titleKey}"]`);
      if (titleEl) titleEl.textContent = g.title;
    }
    return;
  }
  tunerRenderedBoard = sig;
  const defs = state.status?.workspaceConfig?.defines || {};

  $("tunerGroups").innerHTML = groups.map((g, gi) => `
    <div class="chamfer-card">
      <div class="card-head"><span class="card-title"${g.titleKey ? ` data-tuner-card-title="${g.titleKey}"` : ""}>${g.title}</span></div>
      ${g.items.map((it, ii) => {
        const initVal = it.macro && defs[it.macro] !== undefined ? defs[it.macro] : it.min;
        return `
          <div class="tuner-item">
            <label title="${it.sym}">${it.label}</label>
            <input type="range" min="${it.min}" max="${it.max}" step="${it.step}" value="${initVal}" data-tuner-range="${gi}_${ii}"/>
            <input type="number" step="${it.step}" value="${initVal}" class="rog-input sm" data-tuner-num="${gi}_${ii}" data-sym="${it.sym}" data-macro="${it.macro || ""}"/>
            <span class="live-read" data-live-sym="${it.sym}">--</span>
          </div>
        `;
      }).join("")}
    </div>
  `).join("");

  // Bind slider <-> number <-> SWD live RAM write
  document.querySelectorAll("[data-tuner-range]").forEach((slider) => {
    const id = slider.dataset.tunerRange;
    const numEl = document.querySelector(`[data-tuner-num="${id}"]`);
    slider.addEventListener("input", () => { numEl.value = slider.value; });
    slider.addEventListener("change", () => applyTunerField(numEl));
    numEl.addEventListener("change", () => {
      slider.value = numEl.value;
      applyTunerField(numEl);
    });
  });
}

async function applyTunerField(numEl) {
  const val = Number(numEl.value);
  const sym = numEl.dataset.sym;
  const macro = numEl.dataset.macro;
  if (macro) state.stagedMacros[macro] = val;
  if (state.status?.connected) {
    try {
      await rpc("ram.write", { key: sym, value: val });
      appendLog(`RAM 实时生效: ${sym} = ${val}`);
    } catch (e) { toastError(e); }
  }
}

let lastScopePickerSig = "";
function renderScopePicker(force = false) {
  const box = $("scopeChannelGroups");
  if (!box) return;
  const board = getActiveScopeBoard();
  const sel = getSelectedScopeIds(board);
  const filter = (state.scopeFilter || "").trim().toLowerCase();
  const sig = `${board}|${getUiLang()}|${sel.join(",")}|${filter}`;
  if (!force && sig === lastScopePickerSig) return;
  lastScopePickerSig = sig;

  const catalog = buildBoardScopeCatalog(board);
  if ($("scopeCountBadge")) {
    $("scopeCountBadge").textContent = tl(`已选 ${sel.length} / ${catalog.length} 路 (${board})`, `${sel.length} / ${catalog.length} Ch (${board})`);
  }

  const byCat = new Map();
  for (const ch of catalog) {
    if (filter && !ch.label.toLowerCase().includes(filter) && !ch.id.toLowerCase().includes(filter) && !ch.cat.toLowerCase().includes(filter)) {
      continue;
    }
    if (!byCat.has(ch.cat)) byCat.set(ch.cat, []);
    byCat.get(ch.cat).push(ch);
  }

  const selSet = new Set(sel);
  box.innerHTML = [...byCat.entries()].map(([catName, items]) => `
    <div class="scope-cat-row">
      <span class="scope-cat-label">${catName}</span>
      <div class="scope-chips-wrap">
        ${items.map((ch) => {
          const idx = sel.indexOf(ch.id);
          const on = selSet.has(ch.id);
          const col = on ? SCOPE_COLORS[idx % SCOPE_COLORS.length] : null;
          return `<span class="scope-ch-chip ${on ? "active" : ""}" data-scope-toggle="${ch.id}" style="${on ? `border-color:${col};box-shadow:inset 3px 0 0 ${col}` : ""}">${on ? "✓ " : "+ "}${ch.label}</span>`;
        }).join("")}
      </div>
    </div>
  `).join("") || `<div class="mini-note">${tl("没有匹配的变量名", "No matching channels")}</div>`;
}

function toggleScopeChannel(id) {
  const board = getActiveScopeBoard();
  const cur = [...getSelectedScopeIds(board)];
  const pos = cur.indexOf(id);
  if (pos >= 0) cur.splice(pos, 1);
  else cur.push(id);
  saveSelectedScopeIds(board, cur);
  renderScopePicker(true);
  drawScope();
}

// ==================== Scope & Calibration Canvas Plots ====================
function pushScopeSample(ch) {
  if (state.scopePaused) return;
  state.scopeHistory.push({ ts: Date.now(), ch });
  if (state.scopeHistory.length > 180) state.scopeHistory.shift();
  if ($("tab-tuner").classList.contains("active")) drawScope();
}

function setupCanvasHiDpi(cvs) {
  const dpr = window.devicePixelRatio || 1;
  const w = cvs.clientWidth || 500;
  const h = cvs.clientHeight || 240;
  if (cvs.width !== Math.round(w * dpr) || cvs.height !== Math.round(h * dpr)) {
    cvs.width = Math.round(w * dpr);
    cvs.height = Math.round(h * dpr);
  }
  const ctx = cvs.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function drawGrid(ctx, w, h) {
  ctx.fillStyle = "#0b0d12";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "#1c212d";
  ctx.lineWidth = 1;
  for (let i = 1; i < 6; i++) {
    const y = (h * i) / 6;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }
  for (let i = 1; i < 10; i++) {
    const x = (w * i) / 10;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
}

function plotScopeLine(ctx, hist, id, lo, hi, color, w, h) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  let started = false;
  hist.forEach((pt, idx) => {
    const v = pt.ch[id];
    if (!Number.isFinite(v)) return;
    const x = (idx / Math.max(1, hist.length - 1)) * (w - 10) + 5;
    const y = h - 10 - ((v - lo) / (hi - lo)) * (h - 20);
    if (!started) { ctx.moveTo(x, y); started = true; }
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function drawScope() {
  const cvs = $("cvsScope");
  if (!cvs) return;
  const { ctx, w, h } = setupCanvasHiDpi(cvs);
  drawGrid(ctx, w, h);

  const board = getActiveScopeBoard();
  const catalog = buildBoardScopeCatalog(board);
  const byId = Object.fromEntries(catalog.map((c) => [c.id, c]));
  const selIds = getSelectedScopeIds(board).filter((id) => byId[id]);
  const hist = state.scopeHistory;
  const lastCh = hist.length ? hist[hist.length - 1].ch : {};

  if ($("scopeLegend")) {
    $("scopeLegend").innerHTML = selIds.length
      ? selIds.map((id, idx) => {
          const v = lastCh[id];
          const col = SCOPE_COLORS[idx % SCOPE_COLORS.length];
          return `<span class="scope-legend-chip" data-scope-toggle="${id}" title="${tl("点击移除此通道", "Click to remove channel")}" style="color:${col}">■ ${byId[id].label}: ${Number.isFinite(v) ? v.toFixed(2) : "--"} ✕</span>`;
        }).join("")
      : `<span class="card-desc">${tl("未选中任何通道，请在下方变量列表中单击勾选", "No channel selected; click variables below to add")}</span>`;
  }

  if (hist.length < 2 || !selIds.length) return;

  if (state.scopeNormalize) {
    selIds.forEach((id, ki) => {
      let lo = Infinity, hi = -Infinity;
      for (const pt of hist) {
        const v = pt.ch[id];
        if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      }
      if (!Number.isFinite(lo)) return;
      const pad = Math.max(1e-3, (hi - lo) * 0.12);
      plotScopeLine(ctx, hist, id, lo - pad, hi + pad, SCOPE_COLORS[ki % SCOPE_COLORS.length], w, h);
    });
    ctx.fillStyle = "#a1adc0";
    ctx.font = getCanvasMonoFont(12);
    ctx.fillText("100% (独立归一化)", 6, 15);
    ctx.fillText("0%", 6, h - 6);
    return;
  }

  let minV = Infinity, maxV = -Infinity;
  for (const pt of hist) {
    for (const id of selIds) {
      const v = pt.ch[id];
      if (Number.isFinite(v)) { minV = Math.min(minV, v); maxV = Math.max(maxV, v); }
    }
  }
  if (!Number.isFinite(minV)) return;
  const pad = Math.max(0.5, (maxV - minV) * 0.12);
  minV -= pad; maxV += pad;

  selIds.forEach((id, ki) => {
    plotScopeLine(ctx, hist, id, minV, maxV, SCOPE_COLORS[ki % SCOPE_COLORS.length], w, h);
  });

  ctx.fillStyle = "#a1adc0";
  ctx.font = getCanvasMonoFont(12);
  ctx.fillText(maxV.toFixed(2), 6, 15);
  ctx.fillText(minV.toFixed(2), 6, h - 6);
}

function drawLegTableChart(rows) {
  const cvs = $("cvsLegTable");
  if (!cvs || !rows || rows.length < 2) return;
  const { ctx, w, h } = setupCanvasHiDpi(cvs);
  drawGrid(ctx, w, h);
  const padL = 44, padR = 16, padT = 16, padB = 26;
  const qMin = Math.min(...rows.map((r) => r.hip));
  const qMax = Math.max(...rows.map((r) => r.hip));
  const hMin = Math.min(...rows.map((r) => r.height));
  const hMax = Math.max(...rows.map((r) => r.height));
  const toX = (q) => padL + ((q - qMin) / (qMax - qMin || 1)) * (w - padL - padR);
  const toY = (z) => h - padB - ((z - hMin) / (hMax - hMin || 1)) * (h - padT - padB);

  ctx.strokeStyle = "#d6a04b";
  ctx.lineWidth = 2;
  ctx.beginPath();
  rows.forEach((r, idx) => {
    const x = toX(r.hip), y = toY(r.height);
    if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = "#38bdf8";
  rows.forEach((r) => {
    ctx.beginPath(); ctx.arc(toX(r.hip), toY(r.height), 3, 0, Math.PI * 2); ctx.fill();
  });

  ctx.fillStyle = "#a1adc0";
  ctx.font = getCanvasMonoFont(12);
  ctx.fillText(`height (m): ${hMin.toFixed(3)}..${hMax.toFixed(3)}`, padL, 14);
  ctx.fillText(`hip (rad): ${qMin.toFixed(3)} .. ${qMax.toFixed(3)}`, padL, h - 7);
}

function renderLegTableText(rows) {
  $("legTableSummary").innerHTML = `
    <table class="rog-tbl">
      <thead><tr><th>#</th><th>hip (rad)</th><th>height (m)</th><th>r_eff (m)</th></tr></thead>
      <tbody>${rows.map((r, i) => `<tr><td>${i}</td><td>${r.hip.toFixed(5)}</td><td>${r.height.toFixed(5)}</td><td>${r.r_eff.toFixed(5)}</td></tr>`).join("")}</tbody>
    </table>
  `;
}

function drawPitchGravityChart(fit) {
  const cvs = $("cvsPitchGravity");
  if (!cvs || !fit?.rawPoints?.length) return;
  const { ctx, w, h } = setupCanvasHiDpi(cvs);
  drawGrid(ctx, w, h);
  const pts = fit.rawPoints;
  const pad = 34;
  const thMin = Math.min(...pts.map((p) => p.thetaDeg)) - 2;
  const thMax = Math.max(...pts.map((p) => p.thetaDeg)) + 2;
  const ys = pts.map((p) => p.torqueNm);
  const yMin = Math.min(...ys) - 0.3;
  const yMax = Math.max(...ys) + 0.3;
  const toX = (x) => pad + ((x - thMin) / (thMax - thMin || 1)) * (w - pad * 2);
  const toY = (y) => h - pad - ((y - yMin) / (yMax - yMin || 1)) * (h - pad * 2);

  // Fitted curve
  ctx.strokeStyle = "#ff1e38";
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  for (let i = 0; i <= 80; i++) {
    const th = thMin + ((thMax - thMin) * i) / 80;
    const pred = fit.offset + fit.sign * fit.k_g * Math.cos(((th - fit.cg_deg) * Math.PI) / 180);
    const x = toX(th), y = toY(pred);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();

  // Scattered UP (cyan) & DN (gold) dots
  pts.forEach((p) => {
    ctx.fillStyle = p.dir === "up" ? "#38bdf8" : "#d6a04b";
    ctx.beginPath(); ctx.arc(toX(p.thetaDeg), toY(p.torqueNm), 4, 0, Math.PI * 2); ctx.fill();
  });

  ctx.fillStyle = "#cbd5e1";
  ctx.font = getCanvasMonoFont(12);
  ctx.fillText(`UP(cyan) / DN(gold) / Fit(red)   tau ∈ [${yMin.toFixed(2)}, ${yMax.toFixed(2)}] Nm`, pad, 15);
  ctx.fillText(`theta ∈ [${thMin.toFixed(1)}°, ${thMax.toFixed(1)}°]`, pad, h - 8);
}

function drawTauArmChart(res) {
  const cvs = $("cvsTauArm");
  const legTable = state.status?.workspaceConfig?.legTable;
  if (!cvs || !res?.tauArmTables || !legTable) return;
  const { ctx, w, h } = setupCanvasHiDpi(cvs);
  drawGrid(ctx, w, h);
  const pad = 34;
  const curveVals = res.tauArmTables.flat().filter(Number.isFinite);
  const cMin = Math.min(...curveVals);
  const cMax = Math.max(...curveVals);
  const dotVals = (res.diagnostics || [])
    .flatMap((d) => (d?.pts || []).map((p) => p.tauArm))
    .filter((v) => Number.isFinite(v) && v >= cMin - 0.8 && v <= cMax + 0.8);
  const allVals = dotVals.length ? [...curveVals, ...dotVals] : curveVals;
  const qMin = Math.min(...legTable.map((r) => r.hip));
  const qMax = Math.max(...legTable.map((r) => r.hip));
  const yMin = Math.min(...allVals) - 0.1;
  const yMax = Math.max(...allVals) + 0.1;
  const toX = (q) => pad + ((q - qMin) / (qMax - qMin || 1)) * (w - pad * 2);
  const toY = (v) => h - pad - ((v - yMin) / (yMax - yMin || 1)) * (h - pad * 2);
  const legColors = ["#ff1e38", "#38bdf8", "#4ade80", "#d6a04b"];
  const legNames = ["LF", "LB", "RB", "RF"];

  // Draw raw paired bin midpoints behind the smooth fitted curves for visual verification.
  (res.diagnostics || []).forEach((diag, li) => {
    if (!diag?.pts?.length) return;
    ctx.fillStyle = legColors[li];
    ctx.globalAlpha = 0.45;
    for (const p of diag.pts) {
      if (!Number.isFinite(p.q) || !Number.isFinite(p.tauArm)) continue;
      if (p.tauArm < yMin - 0.05 || p.tauArm > yMax + 0.05) continue;
      ctx.beginPath();
      ctx.arc(toX(p.q), toY(p.tauArm), 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  });
  ctx.globalAlpha = 1;

  ctx.font = getCanvasMonoFont(12);
  res.tauArmTables.forEach((arr, li) => {
    const diag = res.diagnostics?.[li];
    const covLo = Number.isFinite(diag?.qCoveredMin) ? diag.qCoveredMin - 1e-6 : -Infinity;
    const covHi = Number.isFinite(diag?.qCoveredMax) ? diag.qCoveredMax + 1e-6 : Infinity;
    ctx.strokeStyle = legColors[li];
    ctx.lineWidth = 2;
    for (let idx = 0; idx < arr.length - 1; idx++) {
      const q0 = legTable[idx].hip, q1 = legTable[idx + 1].hip;
      const inCov = q0 >= covLo && q0 <= covHi && q1 >= covLo && q1 <= covHi;
      ctx.setLineDash(inCov ? [] : [4, 4]);
      ctx.beginPath();
      ctx.moveTo(toX(q0), toY(arr[idx]));
      ctx.lineTo(toX(q1), toY(arr[idx + 1]));
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.fillStyle = legColors[li];
    ctx.fillText(legNames[li], pad + li * 42, 15);
  });
  ctx.fillStyle = "rgba(226,232,240,0.72)";
  ctx.fillText(`tau_arm ∈ [${yMin.toFixed(2)}, ${yMax.toFixed(2)}] Nm   (点=配对分箱 实线=拟合 虚线=外推)`, pad + 178, 15);
  ctx.fillText(`q ∈ [${qMin.toFixed(2)}, ${qMax.toFixed(2)}] rad`, pad, h - 8);
}

// ==================== Event Bindings ====================
$("btnToggleMiniLog").onclick = () => {
  $("miniLogDrawer").classList.toggle("hidden");
  $("btnToggleMiniLog").textContent = $("miniLogDrawer").classList.contains("hidden") ? t("log.toggle_up") : t("log.toggle_dn");
};
$("btnCloseMiniLog").onclick = () => {
  $("miniLogDrawer").classList.add("hidden");
  $("btnToggleMiniLog").textContent = t("log.toggle_up");
};
$("btnClearMiniLog").onclick = () => {
  $("logConsole").textContent = "";
  $("miniLogConsole").textContent = "";
  $("lastLogLine").textContent = tl("日志已清空", "Log cleared");
};

$("btnRefreshProbes").onclick = () => withBusy($("btnRefreshProbes"), "⏳", "扫描 USB 调试探针", async () => {
  const scanRes = await rpc("probes.list");
  const st = await rpc("status.get");
  renderStatus(st);
  const cnt = (st.probes || []).length;
  const scan = st.probeScan || scanRes?.probeScan || null;
  if (cnt) {
    const names = st.probes.map((p) => `${p.name}${p.serialHint ? ` (${p.serialHint})` : ""}`).join(", ");
    const bad = st.probes.filter((p) => p.problem && p.problem !== 0);
    if (bad.length) {
      showToast(tl("探针扫描完成（设备驱动异常）", "Probe Scan (Driver Issue)"),
        `${tl("发现", "Found")} ${cnt}: ${names} · ${tl("异常码", "Problem")} ${bad.map((p) => `${p.name}#${p.problem}`).join(", ")}`,
        "warn", 7000);
      appendLog(`探针扫描 (${scan?.source || "local"}): 发现 ${cnt} 个，其中 ${bad.length} 个设备状态异常 (${bad.map((p) => `${p.name}#${p.problem}`).join(", ")})；如无法连接请在设备管理器检查 WinUSB/驱动`, "warn");
    } else {
      showToast("探针扫描完成", `发现 ${cnt} 个探针: ${names}`, "ok");
      appendLog(`探针扫描完成 (${scan?.source || "local"}): 发现 ${cnt} 个探针: ${names}`);
    }
  } else {
    const detail = scan?.error ? `: ${scan.error}` : "";
    showToast("未发现调试探针", `已扫描本机 USB 端口，未发现已插入的调试探针${detail}`, "warn", 7000);
    appendLog(`探针扫描为空 (${scan?.source || "local"}${detail})`, scan?.error ? "error" : "warn");
  }
});
$("btnKillOpenocd").onclick = () => withBusy($("btnKillOpenocd"), "⏳ 清理中...", "清理残留 OpenOCD 进程", async () => {
  await rpc("openocd.killAll");
  renderStatus(await rpc("status.get"));
  appendLog("已清理外部 OpenOCD 进程");
  showToast("已清理外部 OpenOCD", "USB 探针句柄已释放", "ok");
});
$("selCar").onchange = async (e) => {
  try {
    renderStatus(await rpc("config.save", { activeCar: e.target.value }));
    showToast("已切换车型", e.target.value, "ok", 2200);
  } catch (err) { toastError(err); }
};
$("selBoard").onchange = async (e) => {
  try {
    state.telem = null;
    renderStatus(await rpc("config.save", { activeBoard: e.target.value }));
    showToast("已切换目标板视图", `${e.target.value}（仅切换界面与遥测视图；固件可用【切换宏 + 编译并烧录】自动调用 VS Code 编译，或先在 VS Code / EmberProbe 编译后再【烧录 build/Debug 当前 ELF】）`, "ok", 3600);
  } catch (err) { toastError(err); }
};
// Connect / Disconnect
$("btnConnect").onclick = () => runWithToolchainGate({
  mode: "observe",
  btn: $("btnConnect"),
  busyText: tl("⏳ 连接中...", "⏳ Connecting..."),
  title: tl("连接 DAP-Link SWD", "Connect DAP-Link SWD"),
  fn: async () => {
    const probes = state.status?.probes || [];
    const idx = Number($("selProbe").value || 0);
    const st = await rpc("connect", { probe: probes[idx] || null, speedKhz: 4000 });
    renderStatus(st);
    const msg = st.identityMatch?.ok
      ? `验证通过 (${st.mcuIdentity.carName}/${st.mcuIdentity.boardName})`
      : (st.identityMatch?.reason || "SWD 已连接");
    appendLog(`DAP-Link SWD 已连接: ${msg}`);
    showToast("SWD 连接成功", msg, st.identityMatch?.ok ? "ok" : "warn", 4500);
  },
});
$("btnDisconnect").onclick = () => withBusy($("btnDisconnect"), "⏳ 断开中...", "断开 SWD 连接", async () => {
  await rpc("disconnect");
  renderStatus(await rpc("status.get"));
  showToast("SWD 已断开", "", "info", 2200);
});

// Build & Flash (compile runs through VS Code STM32Cube cube-cmake)
function getTargetBoardMacro() {
  const car = $("selCar").value;
  const board = $("selBoard").value;
  return `${car}_${board}_BOARD`;
}
$("btnInspectElf").onclick = () => runWithToolchainGate({
  mode: "elf",
  btn: $("btnInspectElf"),
  busyText: tl("⏳ 解析中...", "⏳ Inspecting..."),
  title: tl("刷新并解析 ELF 符号表", "Refresh & Inspect ELF Symbols"),
  fn: async () => {
    await rpc("elf.inspect");
    const st = await rpc("status.get");
    renderStatus(st);
    const id = st.elfInfo?.fwIdentity;
    showToast("ELF 解析完成", id ? `${id.carName}/${id.boardName} @ ${id.time} (${st.elfInfo.symbolCount} 符号)` : "ELF 已更新", "ok");
  },
});
$("btnBuildOnly").onclick = () => runWithToolchainGate({
  mode: "build",
  btn: $("btnBuildOnly"),
  busyText: tl("⏳ 编译中...", "⏳ Building..."),
  title: `切换并编译 ${getTargetBoardMacro()}`,
  fn: async () => {
    const macro = getTargetBoardMacro();
    appendLog(`切换板型宏并调用 VS Code STM32Cube (cube-cmake) 编译 ${macro}...`);
    const res = await rpc("build.run", { car: $("selCar").value, activeBoard: macro });
    appendLog(`VS Code 编译完成 (${res.builder || "cube-cmake"})！`);
    renderStatus(await rpc("status.get"));
    showToast("编译完成", res.elfInfo ? `${res.elfInfo.carName}/${res.elfInfo.boardName} @ ${res.elfInfo.time}` : macro, "ok");
  },
});
$("btnFlashOnly").onclick = () => runWithToolchainGate({
  mode: "flash",
  btn: $("btnFlashOnly"),
  busyText: tl("⏳ 烧录中...", "⏳ Flashing..."),
  title: tl("OpenOCD 烧录当前 ELF", "Flash Current ELF via OpenOCD"),
  fn: async () => {
    const probes = state.status?.probes || [];
    const idx = Number($("selProbe").value || 0);
    appendLog("开始通过 OpenOCD 烧录 ELF...");
    const fres = await rpc("flash.run", { probe: probes[idx] || null, reconnect: true });
    if (fres?.savedElf?.path) appendLog(`已保存上次烧录的 ${fres.savedElf.meta.board} 板 ELF 到上位机目录: ${fres.savedElf.path}`);
    renderStatus(await rpc("status.get"));
    appendLog("烧录校验完成并已重连 SWD！");
    showToast("烧录成功并重连", "已核验 JFT1 固件签名", "ok", 4500);
  },
});
$("btnBuildFlash").onclick = () => runWithToolchainGate({
  mode: "build_flash",
  btn: $("btnBuildFlash"),
  busyText: tl("⏳ 自动编译并烧录中...", "⏳ Building & Flashing..."),
  title: `自动编译并烧录 ${getTargetBoardMacro()}`,
  fn: async () => {
    const macro = getTargetBoardMacro();
    appendLog(`1/2 自动调用 VS Code STM32Cube (cube-cmake) 切换宏并编译 ${macro}...`);
    await rpc("build.run", { car: $("selCar").value, activeBoard: macro });
    appendLog("2/2 烧录固件并验证 JFT1 签名...");
    const probes = state.status?.probes || [];
    const idx = Number($("selProbe").value || 0);
    const fres = await rpc("flash.run", { probe: probes[idx] || null, reconnect: true });
    if (fres?.savedElf?.path) appendLog(`已保存上次烧录的 ${fres.savedElf.meta.board} 板 ELF 到上位机目录: ${fres.savedElf.path}`);
    renderStatus(await rpc("status.get"));
    appendLog("自动编译 + 烧录 + 验签全部完成！");
    showToast("编译烧录全部完成", `${macro} 已就绪`, "ok", 4500);
  },
});
// Backups
async function refreshBackups() {
  try {
    const list = await rpc("config.backups.list");
    $("backupsList").innerHTML = list.length
      ? list.slice(0, 8).map((b) => `
          <div class="backup-item">
            <div><strong>${b.id}</strong><span>${b.files.map((f) => f.name).join(", ")}</span></div>
            <button class="btn btn-sm btn-ghost" onclick="rollbackId('${b.id}', this)">${tl("回滚到此版本", "Rollback")}</button>
          </div>
        `).join("")
      : `<div class="mini-note">${tl("暂无源码修改备份（修改配置时自动保存备份到 D:\\Jellyfish_Tuner\\backups）", "No source backups yet (auto-saved under D:\\Jellyfish_Tuner\\backups)")}</div>`;
  } catch (e) { toastError(e); }
}
$("btnRefreshBackups").onclick = () => withBusy($("btnRefreshBackups"), "⏳", "刷新历史备份", async () => {
  await refreshBackups();
  showToast("已刷新备份列表", "", "ok", 2000);
});
window.rollbackId = (id, btn) => withBusy(btn, "⏳ 回滚中...", `回滚配置备份 ${id}`, async () => {
  await rpc("config.backups.rollback", { backupId: id });
  appendLog(`已回滚备份 ${id}`);
  renderStatus(await rpc("status.get"));
  showToast("回滚完成", id, "ok");
});

// Geometry & Zeroing
$("btnStartPitchLim").onclick = () => withBusy($("btnStartPitchLim"), "⏳ 开启中...", "开启 Pitch 限位记录", async () => {
  await rpc("calib.pitchLimit.start");
  $("pitchLimStatus").textContent = "记录中 (请扳动云台)";
  renderStatus(await rpc("status.get"));
  showToast("已开始记录 Pitch 限位", "ZERO_FORCE 下轻掰云台至上下极限各停 0.5s", "ok", 4500);
});
function getPitchMarginDeg() {
  const raw = Number($("inpPitchMargin")?.value ?? state.pitchLimitMarginDeg);
  if (!Number.isFinite(raw) || raw < 0) {
    throw new Error("安全余量不能为负数，请输入 >= 0 的角度值");
  }
  return Number(raw.toFixed(2));
}

function getEffectivePitchLimits(cur, marginDeg) {
  if (!cur) return null;
  const effMin = Number((cur.recommendedMinAngle + marginDeg).toFixed(2));
  const effMax = Number((cur.recommendedMaxAngle - marginDeg).toFixed(2));
  if (effMin >= effMax) {
    throw new Error(`余量 ${marginDeg.toFixed(2)}° 过大，导致 MIN (${effMin}°) >= MAX (${effMax}°)`);
  }
  return { effMin, effMax };
}

function applyPitchMargin({ showFeedback = true } = {}) {
  const m = getPitchMarginDeg();
  state.pitchLimitMarginDeg = m;
  if ($("pitchMarginAppliedNote")) {
    $("pitchMarginAppliedNote").textContent = `${tl("生效余量", "Margin")}: ${m.toFixed(2)}°`;
    $("pitchMarginAppliedNote").className = `pill ${m === 0 ? "pill-warn" : "pill-dim"}`;
  }
  if ($("pitchMarginZeroWarn")) {
    $("pitchMarginZeroWarn").classList.toggle("hidden", m !== 0);
  }
  let eff = null;
  if (state.pitchLimitResult) {
    eff = getEffectivePitchLimits(state.pitchLimitResult, m);
  }
  renderPitchLimitCompare();
  if (showFeedback) {
    if (m === 0) {
      appendLog("Pitch 安全余量已应用为 0.00°（注意：未留防撞缓冲，仍可执行写入）", "warn");
      showToast("余量已设 0° (未留缓冲)", eff ? `拟写 [${eff.effMin}°, ${eff.effMax}°]，仍可执行` : "仍可执行写入", "warn", 3800);
    } else {
      appendLog(`Pitch 安全余量已应用: ${m.toFixed(2)}°${eff ? ` -> 拟写 [${eff.effMin}°, ${eff.effMax}°]` : ""}`);
      showToast("已应用安全余量", `${m.toFixed(2)}°${eff ? ` -> [${eff.effMin}°, ${eff.effMax}°]` : ""}`, "ok", 2800);
    }
  }
}

$("inpPitchMargin")?.addEventListener("input", () => {
  const v = Number($("inpPitchMargin").value);
  if (Number.isFinite(v) && v >= 0) applyPitchMargin({ showFeedback: false });
});
$("btnApplyPitchMargin")?.addEventListener("click", () => {
  try { applyPitchMargin({ showFeedback: true }); } catch (e) { toastError(e); }
});

function renderPitchLimitCompare() {
  const box = $("pitchLimCompare");
  if (!box) return;
  const defs = state.status?.workspaceConfig?.defines || {};
  const codeMin = defs.PITCH_MIN_ANGLE;
  const codeMax = defs.PITCH_MAX_ANGLE;
  const cur = state.pitchLimitResult;
  const prev = state.prevPitchLimitResult;
  const m = state.pitchLimitMarginDeg;
  let eff = null;
  try { eff = cur ? getEffectivePitchLimits(cur, m) : null; } catch { eff = null; }

  const fmt = (v) => Number.isFinite(Number(v)) ? `${Number(v).toFixed(2)}°` : "--";
  const fmtD = (a, b) => {
    if (!Number.isFinite(Number(a)) || !Number.isFinite(Number(b))) return "--";
    const d = Number(a) - Number(b);
    return `${d >= 0 ? "+" : ""}${d.toFixed(2)}°`;
  };
  const dMin = eff ? fmtD(eff.effMin, codeMin) : "--";
  const dMax = eff ? fmtD(eff.effMax, codeMax) : "--";

  box.innerHTML = `
    <table class="rog-tbl">
      <thead><tr><th>${tl("限位项", "Limit")}</th><th>${tl("代码原值", "Code")}</th><th>${tl("上次原始", "Prev Raw")}</th><th>${tl("本次原始", "Cur Raw")}</th><th>${tl("含余量拟写", "With Margin")} (-${m.toFixed(2)}°)</th><th>${tl("相对代码误差 Δ", "Delta Δ")}</th></tr></thead>
      <tbody>
        <tr><td>${tl("抬头 MIN", "Up MIN")}</td><td>${fmt(codeMin)}</td><td>${prev ? fmt(prev.recommendedMinAngle) : "--"}</td><td>${cur ? fmt(cur.recommendedMinAngle) : "--"}</td><td class="text-cyan">${eff ? fmt(eff.effMin) : "--"}</td><td class="text-gold">${dMin}</td></tr>
        <tr><td>${tl("低头 MAX", "Down MAX")}</td><td>${fmt(codeMax)}</td><td>${prev ? fmt(prev.recommendedMaxAngle) : "--"}</td><td>${cur ? fmt(cur.recommendedMaxAngle) : "--"}</td><td class="text-gold">${eff ? fmt(eff.effMax) : "--"}</td><td class="text-gold">${dMax}</td></tr>
      </tbody>
    </table>
  `;
}

$("btnStopPitchLim").onclick = () => withBusy($("btnStopPitchLim"), "⏳ 结算中...", "停止 Pitch 限位记录", async () => {
  const res = await rpc("calib.pitchLimit.stop");
  if (state.pitchLimitResult) state.prevPitchLimitResult = state.pitchLimitResult;
  state.pitchLimitResult = res;
  $("pitchLimStatus").textContent = "已捕获";
  $("limMinImu").textContent = `${res.recommendedMinAngle} °`;
  $("limMaxImu").textContent = `${res.recommendedMaxAngle} °`;
  $("limSamples").textContent = String(res.sampleCount);
  applyPitchMargin({ showFeedback: false });
  renderStatus(await rpc("status.get"));
  showToast("已捕获机械极限", `原始=[${res.recommendedMinAngle}°, ${res.recommendedMaxAngle}°]`, "ok");
});
$("btnSavePitchLim").onclick = () => {
  if (!state.pitchLimitResult) return;
  try {
    applyPitchMargin({ showFeedback: false });
    const m = state.pitchLimitMarginDeg;
    const eff = getEffectivePitchLimits(state.pitchLimitResult, m);
    let warnOnce = null;
    if (m === 0 && !state.zeroMarginWriteWarned) {
      state.zeroMarginWriteWarned = true;
      warnOnce = "⚠ 首次提醒：当前未设置安全余量（0°），直接写入将按原始极值更新 robot_param.h，可能含手掰形变导致顶限位。是否需要设置余量（如 0.3°~0.8°）？如确认无需余量，直接点击【确认写入并备份】即可（后续写入不再重复提醒）。";
      showToast("是否设置安全余量？(仅提示一次)", "当前余量为 0°，可在弹窗确认或返回填入余量", "warn", 5500);
    }
    openDiffModal("写入云台 Pitch 限位到 robot_param.h", {
      defines: {
        PITCH_MIN_ANGLE: eff.effMin,
        PITCH_MAX_ANGLE: eff.effMax,
      },
    }, warnOnce);
  } catch (e) { toastError(e); }
};

$("btnMeasureImuFlat").onclick = () => withBusy($("btnMeasureImuFlat"), "⏳ 采样中...", "采样底盘水平地面 IMU", async () => {
  const res = await rpc("calib.chassisImuFlat", { durationMs: 1500 });
  const text = `1.5s 水平采样 (${res.count} 帧): Pitch=${res.meanPitchDeg}° (±${res.stdPitchDeg}°), Roll=${res.meanRollDeg}° (±${res.stdRollDeg}°), Yaw=${res.meanYawDeg}°`;
  $("imuFlatResult").textContent = text;
  showToast("IMU 采样完成", `Pitch=${res.meanPitchDeg}°, Roll=${res.meanRollDeg}°`, "ok");
});

$("btnCaptureLegZero").onclick = () => withBusy($("btnCaptureLegZero"), "⏳ 采集中...", "采集四腿贴地零位", async () => {
  const res = await rpc("calib.chassisLegZero");
  state.legZeroResult = res;
  $("legZeroTable").innerHTML = `
    <table class="rog-tbl">
      <thead><tr><th>腿</th><th>total_angle</th><th>旧 zero</th><th>新 zero</th><th>差值</th></tr></thead>
      <tbody>${res.rows.map((r) => `<tr><td>${r.name}</td><td>${r.measuredTotalDeg}°</td><td>${r.oldZeroDeg}°</td><td class="text-gold">${r.newZeroDeg}°</td><td>${r.deltaDeg >= 0 ? "+" : ""}${r.deltaDeg}°</td></tr>`).join("")}</tbody>
    </table>
    ${res.warning ? `<div class="mini-note" style="margin-top:6px;color:#fcd34d">${res.warning}</div>` : ""}
  `;
  syncManagedButtons();
  showToast("已生成四腿 LEG_CALIB 预览", res.warning ? "请确认模式警告信息" : "可直接写入 chassis.c", res.warning ? "warn" : "ok");
});
$("btnSaveLegZero").onclick = () => {
  if (!state.legZeroResult) return;
  openDiffModal("写入 LEG_CALIB 到 chassis.c", {
    legCalib: state.legZeroResult.rows.map((r) => ({ zero_deg: r.newZeroDeg, hip_sign: r.hip_sign, wheel_sign: r.wheel_sign })),
  });
};

function runSwExtract(analyticalOnly, btn) {
  return withBusy(btn, "⏳ 提取中...", analyticalOnly ? "解析快速重算 LEG_TABLE" : "调用 SolidWorks COM 提取装配体", async () => {
    const res = await rpc("calib.swLegExtract", { swDir: $("inpSwDir").value, analyticalOnly });
    state.swLegTable = res.rows;
    drawLegTableChart(res.rows);
    renderLegTableText(res.rows);
    syncManagedButtons();
    appendLog(`LEG_TABLE 25 点计算完成！高度范围 ${res.rows[0].height.toFixed(4)} ~ ${res.rows[24].height.toFixed(4)} m`);
    showToast("LEG_TABLE 生成成功", `行程 ${res.rows[0].height.toFixed(4)} ~ ${res.rows[24].height.toFixed(4)} m`, "ok");
  });
}
$("btnSwExtractAna").onclick = () => runSwExtract(true, $("btnSwExtractAna"));
$("btnSwExtractLive").onclick = () => runSwExtract(false, $("btnSwExtractLive"));
$("btnSaveLegTable").onclick = () => {
  if (!state.swLegTable) return;
  openDiffModal("写入 SolidWorks LEG_TABLE[25] 到 chassis_leg.c", { legTable: state.swLegTable });
};

// Auto Calibration
["pgMin", "pgMax", "taMass", "taSpeed"].forEach((id) => $(id)?.addEventListener("input", () => { $(id).dataset.touched = "1"; }));

$("btnAbortTask").onclick = () => withBusy($("btnAbortTask"), "⏳ 中止中...", "中止当前标定任务", async () => {
  await rpc("calib.abort");
  showToast("已发送中止信号", "正在安全恢复原始状态", "warn");
});

$("btnRunPitchGravity").onclick = () => withBusy($("btnRunPitchGravity"), "⏳ 扫角中...", "Pitch 重力双向扫角标定", async () => {
  $("pitchGravityResult").textContent = "正在执行双向扫角，请保持云台周围无干涉...";
  const fit = await rpc("calib.pitchGravity.start", {
    minDeg: Number($("pgMin").value),
    maxDeg: Number($("pgMax").value),
    stepDeg: Number($("pgStep").value),
    settleMs: Number($("pgSettle").value),
    maxTorqueNm: Number($("pgMaxTau").value),
  });
  state.pitchGravityResult = fit;
  drawPitchGravityChart(fit);
  const modeNote = fit.rawStreamCount
    ? `，${fit.cycles} 轮连续慢扫 ${Number(fit.sweepSpeedDegS).toFixed(1)}°/s，原始 ${fit.rawStreamCount} 帧`
    : "";
  $("pitchGravityResult").textContent =
    `拟合完成 (${fit.totalCount} 点, ${fit.pairedCount} 组双向消迟滞配对${modeNote})\n` +
    `---------------------------------------------\n` +
    `k_g    = ${fit.k_g.toFixed(4)} Nm   (原: ${fit.origParams.k_g.toFixed(4)})\n` +
    `cg_deg = ${fit.cg_deg.toFixed(2)} °     (原: ${fit.origParams.cg_deg.toFixed(2)})\n` +
    `offset = ${fit.offset.toFixed(4)} Nm  (原: ${fit.origParams.offset.toFixed(4)})${fit.fitOffset ? "" : " [固定 0，两参数]"}\n` +
    `sign   = ${fit.sign}\n` +
    `---------------------------------------------\n` +
    `拟合优度 R²     = ${fit.r2.toFixed(5)}\n` +
    `均方根误差 RMSE = ${fit.rmse.toFixed(4)} Nm\n` +
    `平均单程库仑迟滞 = ±${fit.meanHystNm.toFixed(4)} Nm`;
  syncManagedButtons();
  showToast("Pitch 重力拟合完成", `k_g=${fit.k_g.toFixed(3)}, cg=${fit.cg_deg.toFixed(1)}°, R²=${fit.r2.toFixed(4)}`, "ok", 5000);
});

$("btnApplyPitchGravityRam").onclick = () => withBusy($("btnApplyPitchGravityRam"), "⏳ 写入中...", "写新重力参数到 RAM 试跑", async () => {
  const f = state.pitchGravityResult;
  if (!f) throw new Error("请先运行重力拟合");
  await rpc("ram.write", { key: "s_pitch_g_kg", value: Number(f.k_g.toFixed(4)) });
  await rpc("ram.write", { key: "s_pitch_g_cg_deg", value: Number(f.cg_deg.toFixed(2)) });
  await rpc("ram.write", { key: "s_pitch_g_offset", value: Number(f.offset.toFixed(4)) });
  appendLog("新重力参数已实时写入 RAM，可轻拨摇杆体感测试！");
  showToast("已热写入 RAM", "请推动摇杆体感验证重力补偿手感", "ok");
});
$("btnSavePitchGravityCode").onclick = () => {
  const f = state.pitchGravityResult;
  if (!f) return;
  openDiffModal("写入 Pitch 重力前馈参数到 robot_param.h", {
    defines: {
      GIMBAL_PITCH_GRAVITY_KG: Number(f.k_g.toFixed(4)),
      GIMBAL_PITCH_GRAVITY_CG_DEG: Number(f.cg_deg.toFixed(2)),
      GIMBAL_PITCH_GRAVITY_OFFSET: Number(f.offset.toFixed(4)),
    },
  });
};

$("btnRunTauArm").onclick = () => withBusy($("btnRunTauArm"), "⏳ 连续扫高中...", "底盘四腿连续双向扫高辨识", async () => {
  const speedMmS = Number($("taSpeed")?.value || 18);
  const cycles = Number($("taCycles")?.value || 3);
  $("tauArmResult").textContent = `正在执行底盘四腿 ${cycles} 轮连续双向扫高 (${speedMmS} mm/s)，请确保地面平整、拨轮回中...`;
  const res = await rpc("calib.chassisTauArm.start", {
    massKg: Number($("taMass").value),
    settleMs: Number($("taSettle").value),
    speedMmS,
    cycles,
  });
  state.tauArmResult = res;
  drawTauArmChart(res);
  const modeNote = res.sweepMode === "continuous"
    ? `, 连续 ${res.cycles} 轮 @ ${res.sweepSpeedMmS} mm/s, 原始 ${res.rawStreamCount} 帧${res.sampleRateHz ? ` (~${res.sampleRateHz} Hz)` : ""}`
    : `, ${res.stepRecords.length} 组采样`;
  const kvNote = (Number.isFinite(res.origKv) && Number.isFinite(res.sweepKv) && res.sweepKv > res.origKv + 0.05)
    ? `, s_Kv ${res.origKv.toFixed(1)}→${res.sweepKv.toFixed(1)}`
    : "";
  const covWarns = [];
  let totStall = 0, totRev = 0, totFast = 0, totOut = 0;
  const diagLines = res.diagnostics.map((d) => {
    const covPct = Number.isFinite(d.coveredPct) ? d.coveredPct : 100;
    const uHiS = d.uncoveredHighStance ?? d.uncoveredLow ?? 0;
    const uLoS = d.uncoveredLowStance ?? d.uncoveredHigh ?? 0;
    const gapParts = [];
    if (uHiS > 0) gapParts.push(`高位 ${uHiS} 点`);
    if (uLoS > 0) gapParts.push(`低位 ${uLoS} 点`);
    const gapNote = gapParts.length ? ` | ⚠ 覆盖 ${covPct.toFixed(0)}% (未覆盖${gapParts.join("/")}，已线性外推)` : ` | 覆盖 ${covPct.toFixed(0)}%`;
    if (covPct < 90 && gapParts.length) covWarns.push(`${d.name} 未覆盖${gapParts.join("/")}`);
    if (d.unpairedFallback) covWarns.push(`${d.name} 双向重叠不足，已退化为单向合并`);
    const hystVal = Number.isFinite(d.medHystNm) ? d.medHystNm : d.maxHystNm;
    const hystStr = d.unpairedFallback ? "n/a" : `±${hystVal.toFixed(3)} Nm`;
    const binStr = Number.isFinite(d.pairedBins) ? ` | ${d.pairedBins} 箱` : "";
    const rmseStr = Number.isFinite(d.fitRmseNm) ? ` | RMSE=${d.fitRmseNm.toFixed(3)}` : "";
    totStall += d.stalledRejected || 0;
    totRev += d.reverseRejected || 0;
    totFast += d.fastRejected || 0;
    totOut += d.outlierBinsRejected || 0;
    return `${d.name}: q=[${d.qCoveredMin.toFixed(3)}, ${d.qCoveredMax.toFixed(3)}]${binStr} | 迟滞=${hystStr}${rmseStr} | tau_arm=[${d.row[0].toFixed(3)} .. ${d.row[d.row.length - 1].toFixed(3)}]${gapNote}`;
  });
  const filterNote = (totStall + totRev + totFast + totOut > 0)
    ? `\n已自动剔除: 停滞 ${totStall} 帧 / 反向 ${totRev} 帧 / 弹跳尖峰 ${totFast} 帧 / 异常箱 ${totOut} 个`
    : "";
  const allWarns = [...(res.warnings || [])];
  if (covWarns.length) allWarns.push(`覆盖率 < 90%（${covWarns.join("；")}），写入前请确认末端虚线外推趋势合理。`);
  $("tauArmResult").textContent =
    `四腿分腿 TAU_ARM_TABLE 辨识完成 (M=${res.legMass} kg${modeNote}${kvNote})\n` +
    diagLines.join("\n") + filterNote +
    (allWarns.length ? "\n" + allWarns.map((w) => `⚠ ${w}`).join("\n") : "");
  syncManagedButtons();
  showToast("TAU_ARM_TABLE 辨识完成", allWarns.length ? "4x25 曲线已绘制（存在覆盖/零位提醒，请先核对）" : "4x25 分腿曲线已绘制，可预览写入代码", allWarns.length ? "warn" : "ok", 5500);
});
$("btnSaveTauArmCode").onclick = () => {
  if (!state.tauArmResult) return;
  const lowCov = (state.tauArmResult.diagnostics || []).some((d) => Number.isFinite(d.coveredPct) && d.coveredPct < 90);
  const title = lowCov
    ? "写入 4x25 分腿 TAU_ARM_TABLE 到 chassis_leg.c（⚠ 部分腿覆盖 < 90%，末端为线性外推）"
    : "写入 4x25 分腿 TAU_ARM_TABLE 到 chassis_leg.c";
  openDiffModal(title, { tauArmTable: state.tauArmResult.tauArmTables });
};

function getActiveCalibBoard(st = state.status) {
  return (st?.connected && st?.mcuIdentity?.boardName)
    ? st.mcuIdentity.boardName
    : (st?.config?.activeBoard || state.board || "GIMBAL");
}

function renderCalibBoardVisibility(board = getActiveCalibBoard()) {
  const cardPg = $("cardPitchGravityCalib");
  const cardTa = $("cardTauArmCalib");
  const showPg = board !== "CHASSIS";
  const showTa = board !== "GIMBAL";
  const pgWasHidden = cardPg?.classList.contains("hidden");
  const taWasHidden = cardTa?.classList.contains("hidden");
  cardPg?.classList.toggle("hidden", !showPg);
  cardTa?.classList.toggle("hidden", !showTa);

  const titleEl = $("calibHeaderTitle");
  const descEl = $("calibHeaderDesc");
  if (titleEl && descEl) {
    if (showPg && !showTa) {
      titleEl.textContent = tl("云台双向自动扫角辨识", "Gimbal Bidirectional Angle Sweep");
      descEl.textContent = tl("上行+下行成对消迟滞（库仑摩擦对消），自动拟合云台 Pitch 重力前馈参数", "Up + Down paired sweep cancels Coulomb hysteresis to fit Gimbal Pitch gravity feedforward parameters");
    } else if (showTa && !showPg) {
      titleEl.textContent = tl("底盘双向自动扫高辨识", "Chassis Bidirectional Height Sweep");
      descEl.textContent = tl("上行+下行按实测 q 消迟滞（库仑摩擦对消），自动辨识底盘四腿分腿 TAU_ARM 表", "Up + Down actual-q paired sweep cancels Coulomb hysteresis to identify Chassis 4-leg TAU_ARM tables");
    } else {
      titleEl.textContent = t("calib.title");
      descEl.textContent = t("calib.desc");
    }
  }

  if ((pgWasHidden && showPg && state.pitchGravityResult) || (taWasHidden && showTa && state.tauArmResult)) {
    requestAnimationFrame(() => {
      if (pgWasHidden && showPg && state.pitchGravityResult) drawPitchGravityChart(state.pitchGravityResult);
      if (taWasHidden && showTa && state.tauArmResult) drawTauArmChart(state.tauArmResult);
    });
  }
}

$("btnExportCalibCsv").onclick = () => withBusy($("btnExportCalibCsv"), "⏳ 导出中...", "导出标定样本 CSV", async () => {
  const board = getActiveCalibBoard();
  const allowPg = board !== "CHASSIS";
  const allowTa = board !== "GIMBAL";
  if (allowPg && state.pitchGravityResult?.rawPoints?.length) {
    const hdr = "dir,targetDeg,thetaDeg,torqueNm,stdTauNm,errDeg";
    const rows = state.pitchGravityResult.rawPoints.map((p) => `${p.dir},${p.targetDeg},${p.thetaDeg},${p.torqueNm},${p.stdTauNm},${p.errDeg}`);
    const r = await rpc("export.csv", { filename: "pitch_gravity", csv: [hdr, ...rows].join("\n") });
    appendLog(`已导出 CSV: ${r.path}`);
    showToast("CSV 导出成功", r.path, "ok");
  } else if (allowTa && state.tauArmResult?.stepRecords?.length) {
    const hdr = "dir,targetZ,zActual,theta,phi,q0,q1,q2,q3,arm0,arm1,arm2,arm3";
    const rows = state.tauArmResult.stepRecords.map((s) => `${s.dir},${s.targetZ},${s.zActual},${s.theta},${s.phi},${s.legs.map((l) => (Number.isFinite(l.q) ? l.q : "")).join(",")},${s.legs.map((l) => (Number.isFinite(l.tauArm) ? l.tauArm : "")).join(",")}`);
    const r = await rpc("export.csv", { filename: "tau_arm", csv: [hdr, ...rows].join("\n") });
    appendLog(`已导出 CSV: ${r.path}`);
    showToast("CSV 导出成功", r.path, "ok");
  } else {
    throw new Error("当前板卡没有可导出的标定采样数据");
  }
});

// Live Tuner Save & Scope
$("btnScopePause").onclick = () => {
  state.scopePaused = !state.scopePaused;
  $("btnScopePause").textContent = state.scopePaused ? t("tuner.resume") : t("tuner.pause");
  showToast(state.scopePaused ? tl("示波器已冻结", "Scope Paused") : tl("示波器已恢复实时刷新", "Scope Resumed"), "", "info", 1800);
};
$("btnScopeClear").onclick = () => {
  state.scopeHistory = [];
  drawScope();
  showToast(tl("示波器缓存已清空", "Scope Buffer Cleared"), "", "info", 1500);
};
$("chkScopeNormalize").onchange = (e) => {
  state.scopeNormalize = Boolean(e.target.checked);
  drawScope();
};
$("btnScopeResetCh").onclick = () => {
  const board = getActiveScopeBoard();
  const defs = buildBoardScopeCatalog(board).filter((c) => c.def).map((c) => c.id);
  saveSelectedScopeIds(board, defs);
  renderScopePicker(true);
  drawScope();
  showToast(tl("已恢复默认常用通道", "Default Channels Restored"), `${board}: ${defs.length}`, "ok", 2000);
};
$("btnScopeTogglePicker").onclick = () => {
  state.scopePickerOpen = !state.scopePickerOpen;
  $("scopePickerBox").classList.toggle("hidden", !state.scopePickerOpen);
  $("btnScopeTogglePicker").textContent = state.scopePickerOpen ? t("tuner.scope_hide") : t("tuner.scope_show");
  setTimeout(drawScope, 20);
};
$("inpScopeFilter").addEventListener("input", (e) => {
  state.scopeFilter = e.target.value;
  renderScopePicker(true);
});
$("tab-tuner").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-scope-toggle]");
  if (chip) toggleScopeChannel(chip.dataset.scopeToggle);
});
$("btnPreviewDiff").onclick = () => {
  if (!Object.keys(state.stagedMacros).length) {
    showToast("暂无已修改滑条参数", "可拖动下方滑条或在右侧直接点击【固化全部修改到源码】", "warn");
    return showBanner("暂无通过实时调参滑条修改的宏参数，或点击【固化全部修改到源码】预览", "warn");
  }
  openDiffModal("实时调参参数写回源码预览", { defines: { ...state.stagedMacros } });
};
$("btnWriteTunedCode").onclick = () => {
  const defines = {};
  document.querySelectorAll("[data-tuner-num]").forEach((el) => {
    if (el.dataset.macro) defines[el.dataset.macro] = Number(el.value);
  });
  openDiffModal("写回当前调参页全部参数到源码", { defines });
};

// Diff Modal
let pendingPatch = null;
async function openDiffModal(title, patch, noticeText = null) {
  try {
    setActivity("生成 Diff 预览...", true);
    const dry = await rpc("config.dryRunPatch", { car: $("selCar").value, patch });
    pendingPatch = patch;
    $("modalTitle").textContent = title;
    const noticeHtml = noticeText
      ? `<div class="mini-note" style="margin-bottom:8px;color:#fcd34d;border-color:var(--gold)">${noticeText}</div>`
      : "";
    $("modalBody").innerHTML = noticeHtml + (dry.diffs.length
      ? `<table class="rog-tbl"><thead><tr><th>${tl("文件", "File")}</th><th>${tl("对象/宏", "Symbol/Macro")}</th><th>${tl("原值 (代码当前)", "Current")}</th><th>${tl("新值预览", "New Value")}</th><th>${tl("差值 / 变化 Δ", "Delta Δ")}</th></tr></thead><tbody>${dry.diffs.map((d) => {
          const same = d.oldValue !== undefined && String(d.oldValue) === String(d.newNum ?? d.value);
          const dCls = same ? "" : (Math.abs(d.delta || 0) > 0.5 ? "text-red" : "text-gold");
          return `<tr><td>${d.file}</td><td>${d.macro || d.note || ""}</td><td>${d.oldValue ?? "--"}</td><td class="text-cyan">${d.value || ""}</td><td class="${dCls}">${d.deltaText ?? "--"}</td></tr>`;
        }).join("")}</tbody></table>`
      : `<div class="mini-note">${tl("与当前文件一致，无需修改", "Identical to current file; no changes needed")}</div>`);
    $("diffModal").classList.remove("hidden");
  } catch (e) { toastError(e); } finally { setActivity("就绪", false); }
}
$("btnCloseModal").onclick = $("btnModalCancel").onclick = () => $("diffModal").classList.add("hidden");
$("btnModalConfirm").onclick = () => withBusy($("btnModalConfirm"), "⏳ 写入中...", "备份并写回源码", async () => {
  if (!pendingPatch) return;
  const res = await rpc("config.applyPatch", { car: $("selCar").value, patch: pendingPatch });
  $("diffModal").classList.add("hidden");
  appendLog(`源码已写入并自动备份 (${res.touched.join(", ")})；请点击【切换宏 + 编译并烧录】自动调用 VS Code 编译并生效到板子（或先手动编译后再仅烧录）。`);
  await refreshBackups();
  renderStatus(await rpc("status.get"));
  showToast("源码修改已写入", res.touched.length ? "已创建自动备份，记得重新编译烧录" : "文件内容无变化", "ok", 4500);
});

// Serial & DM Tools
async function refreshComList() {
  try {
    const ports = await rpc("serial.list");
    $("selCom").innerHTML = ports.length
      ? ports.map((p) => `<option value="${p.port}">${p.port} · ${p.description || ""}</option>`).join("")
      : `<option value="">未检测到串口</option>`;
    return ports;
  } catch (e) { toastError(e); return []; }
}
$("btnRefreshCom").onclick = () => withBusy($("btnRefreshCom"), "⏳ 扫描中...", "扫描串口设备", async () => {
  const ports = await refreshComList();
  showToast("串口扫描完成", `发现 ${ports.length} 个 COM 口`, "ok", 2200);
});
$("btnOpenCom").onclick = () => withBusy($("btnOpenCom"), "⏳ 打开中...", "打开串口", async () => {
  const port = $("selCom").value;
  if (!port) throw new Error("请先选择串口");
  await rpc("serial.open", { port, baud: Number($("selBaud").value) });
  if (!state.status) state.status = {};
  state.status.serialOpen = true;
  syncManagedButtons();
  appendLog(`串口已打开: ${port}`);
  showToast("串口已连接", `${port} @ ${$("selBaud").value}`, "ok");
});
$("btnCloseCom").onclick = () => withBusy($("btnCloseCom"), "⏳ 关闭中...", "关闭串口", async () => {
  await rpc("serial.close");
  if (state.status) state.status.serialOpen = false;
  syncManagedButtons();
  showToast("串口已关闭", "", "info", 2000);
});
$("btnImuReadCfg").onclick = () => withBusy($("btnImuReadCfg"), "⏳ 读取中...", "读取 DM-IMU 配置", async () => {
  await rpc("dmImu.cmd", { action: "readConfig" });
  appendLog("已发送读 DM-IMU 配置请求");
  showToast("配置读取请求已下发", "请查看下方 DM-IMU 状态栏", "ok");
});
$("btnImuSetCan1M").onclick = () => withBusy($("btnImuSetCan1M"), "⏳ 配置中...", "配置 DM-IMU 为 CAN 1Mbps + 保存", async () => {
  await rpc("dmImu.cmd", { action: "configCan1M" });
  appendLog("DM-IMU-L1 已配置为 CAN 1Mbps + 主动输出并保存到 Flash！");
  showToast("DM-IMU 配置已保存", "CAN 1Mbps + 主动输出生效", "ok");
});
$("btnImuGyroCal").onclick = () => withBusy($("btnImuGyroCal"), "⏳ 校准中...", "执行 DM-IMU 陀螺零偏校准 (~3.5s)", async () => {
  appendLog("开始 DM-IMU-L1 静态陀螺仪零偏校准，请保持静止 3.5 秒...");
  await rpc("dmImu.cmd", { action: "gyroCal" });
  appendLog("陀螺仪零偏校准完成！");
  showToast("陀螺零偏校准完成", "模块校准数据已生效", "ok");
});
$("btnImuYawZero").onclick = () => withBusy($("btnImuYawZero"), "⏳ 置零中...", "DM-IMU Yaw 归零", async () => {
  await rpc("dmImu.cmd", { action: "yawZero" });
  appendLog("已发送 Yaw 归零");
  showToast("Yaw 已归零", "", "ok", 2200);
});
$("btnImuReboot").onclick = () => withBusy($("btnImuReboot"), "⏳ 重启中...", "重启 DM-IMU", async () => {
  await rpc("dmImu.cmd", { action: "reboot" });
  appendLog("DM-IMU 重启指令已发送");
  showToast("DM-IMU 正在复位", "", "warn");
});

document.querySelectorAll("[data-launch]").forEach((btn) => {
  btn.onclick = () => withBusy(btn, "⏳ 启动中...", `启动桌面工具 ${btn.dataset.launch}`, async () => {
    await rpc("desktopTool.launch", { tool: btn.dataset.launch });
    appendLog(`已启动桌面工具: ${btn.dataset.launch}`);
    showToast("外部工具已启动", btn.dataset.launch, "ok");
  });
});
$("btnClearLogs").onclick = () => {
  $("logConsole").textContent = "";
  $("miniLogConsole").textContent = "";
  $("lastLogLine").textContent = "日志已清空";
};

// ==================== GitHub Auth + VS Code SCM + GitLens Graph ====================
const GRAPH_COLORS = ["#38bdf8", "#ff1e38", "#d6a04b", "#4ade80", "#c084fc", "#fb923c"];
const gitState = {
  auth: null,
  repoTarget: "firmware", // "firmware" (D:\Common_Project\suspension_infantry) | "host" (D:\Jellyfish_Tuner Host_Win)
  lastFirmwareBranch: "chassis",
  overview: null,
  graph: null,
  selectedFile: null,
  selectedCommit: null,
  updateCheckSeq: 0,
  lastUpdateResult: null,
  lastHostUpdate: null,
};

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderDiffHtml(diffText) {
  const lines = String(diffText || "").split(/\r?\n/);
  return lines.map((ln) => {
    const safe = escHtml(ln);
    if (ln.startsWith("+++ ") || ln.startsWith("--- ") || ln.startsWith("diff --git") || ln.startsWith("index ")) {
      return `<span class="diff-hdr">${safe}</span>`;
    }
    if (ln.startsWith("@@")) return `<span class="diff-hunk">${safe}</span>`;
    if (ln.startsWith("+")) return `<span class="diff-add">${safe}</span>`;
    if (ln.startsWith("-")) return `<span class="diff-del">${safe}</span>`;
    return `<span>${safe}\n</span>`;
  }).join("");
}

function renderCommitSvg(row, maxCols) {
  const H = state.graphRowHeight || 28;
  const MID = H / 2;
  const Q1 = (H * 0.25).toFixed(1);
  const Q3 = (H * 0.75).toFixed(1);
  const CW = 14;
  const PX = 9;
  const w = Math.max(maxCols || 1, 2) * CW + PX * 2;
  const cx = (col) => PX + col * CW;
  const colColor = (cIdx) => GRAPH_COLORS[cIdx % GRAPH_COLORS.length];

  const paths = [];
  for (const e of row.topEdges || []) {
    const x1 = cx(e.from), x2 = cx(e.to), col = colColor(e.color);
    if (x1 === x2) {
      paths.push(`<line x1="${x1}" y1="0" x2="${x2}" y2="${MID}" stroke="${col}" stroke-width="2"/>`);
    } else {
      paths.push(`<path d="M ${x1} 0 C ${x1} ${Q1}, ${x2} ${Q1}, ${x2} ${MID}" fill="none" stroke="${col}" stroke-width="2"/>`);
    }
  }
  for (const e of row.bottomEdges || []) {
    const x1 = cx(e.from), x2 = cx(e.to), col = colColor(e.color);
    if (x1 === x2) {
      paths.push(`<line x1="${x1}" y1="${MID}" x2="${x2}" y2="${H}" stroke="${col}" stroke-width="2"/>`);
    } else {
      paths.push(`<path d="M ${x1} ${MID} C ${x1} ${Q3}, ${x2} ${Q3}, ${x2} ${H}" fill="none" stroke="${col}" stroke-width="2"/>`);
    }
  }
  const nx = cx(row.lane || 0);
  const nc = colColor(row.color || 0);
  const isHead = (row.refs || []).some((r) => r.kind === "head");
  const isMerge = (row.parents || []).length > 1;
  if (isHead) {
    paths.push(`<circle cx="${nx}" cy="${MID}" r="6.2" fill="none" stroke="#fff" stroke-width="1.5"/>`);
  }
  paths.push(`<circle cx="${nx}" cy="${MID}" r="${isMerge ? 4.3 : 3.6}" fill="${isMerge ? "#0d0f14" : nc}" stroke="${nc}" stroke-width="2"/>`);
  return `<svg class="git-graph-svg" width="${w}" height="${H}" viewBox="0 0 ${w} ${H}">${paths.join("")}</svg>`;
}

function renderGitAuthGate(auth) {
  gitState.auth = auth;
  const logged = Boolean(auth?.loggedIn && auth?.user);
  $("gitLoginGate").classList.toggle("hidden", logged);
  $("gitWorkbench").classList.toggle("hidden", !logged);
  $("gitHeaderUserBox").classList.toggle("hidden", !logged);
  if ($("sideGitUser")) {
    $("sideGitUser").textContent = logged ? `@${auth.user.login}` : tl("未登录", "Signed Out");
    $("sideGitUser").style.color = logged ? "#86efac" : "#a1adc0";
  }
  if (!logged) {
    const p = auth?.preview || {};
    $("gitPreviewMeta").textContent = p.githubRepoFullName
      ? tl(`本地仓库: ${p.workspaceDir} · 远端: ${p.githubRepoFullName}`, `Repo: ${p.workspaceDir} · Remote: ${p.githubRepoFullName}`)
      : `${tl("本地工作区", "Workspace")}: ${p.workspaceDir || "--"}`;
  } else {
    $("gitUserPill").textContent = `@${auth.user.login}${auth.user.name && auth.user.name !== auth.user.login ? ` (${auth.user.name})` : ""} · ${auth.authMethod || "GitHub"}`;
  }
}

function getActiveBranchName() {
  if (gitState.overview && gitState.overview.repoTarget === gitState.repoTarget && gitState.overview.branch) {
    return gitState.overview.branch;
  }
  return gitState.repoTarget === "host" ? "Host_Win" : (gitState.lastFirmwareBranch || "chassis");
}

function syncUpdateControlsLabel() {
  const isHost = gitState.repoTarget === "host";
  const br = getActiveBranchName();
  const fwTab = $("btnTargetFirmware");
  if (fwTab) {
    const fwBr = gitState.overview?.repoTarget === "firmware" && gitState.overview?.branch
      ? gitState.overview.branch
      : (gitState.lastFirmwareBranch || "chassis/...");
    fwTab.textContent = tl(`🔧 固件代码仓库 (${fwBr})`, `🔧 Firmware Repo (${fwBr})`);
  }
  const chkBtn = $("btnHostCheckUpdate");
  if (chkBtn && !chkBtn.classList.contains("is-busy")) {
    chkBtn.textContent = tl(`检查 ${br} 更新`, `Check ${br} Updates`);
  }
  $("lblHostAutoStash")?.classList.toggle("hidden", !isHost);
  $("btnHostPullUpdate")?.classList.toggle("hidden", !isHost);
}

function setRepoTarget(target) {
  gitState.repoTarget = target === "host" ? "host" : "firmware";
  gitState.selectedFile = null;
  gitState.selectedCommit = null;
  $("btnTargetFirmware")?.classList.toggle("active", gitState.repoTarget === "firmware");
  $("btnTargetHost")?.classList.toggle("active", gitState.repoTarget === "host");
  if ($("inpGitCommitMsg")) {
    $("inpGitCommitMsg").placeholder = gitState.repoTarget === "host"
      ? tl("输入上位机 (Host_Win) Commit 消息（仅提交上位机变更，Ctrl+Enter 提交）...", "Host_Win commit message (Ctrl+Enter to commit)...")
      : tl("输入固件代码 Commit 消息（仅提交当前固件分支变更，Ctrl+Enter 提交）...", "Firmware commit message (Ctrl+Enter to commit)...");
  }
  syncUpdateControlsLabel();
  const pill = $("hostUpdateStatusPill");
  if (pill) {
    pill.className = "pill pill-dim";
    pill.textContent = `${getActiveBranchName()}: ${tl("切换同步中...", "Syncing...")}`;
  }
}

function renderHostVersionDisplay() {
  const side = $("sideHostUpdate");
  if (!side) return;
  const version = state.status?.appVersion ? `v${state.status.appVersion}` : "";
  if (!version) return;
  const rel = state.releaseUpdate;
  if (rel && rel.ok) {
    if (rel.hasUpdate) {
      side.textContent = `${version} · ${tl(`新版 ${rel.latestTag}`, `New ${rel.latestTag}`)}`;
      side.style.color = "#fcd34d";
      side.title = tl("点击查看推荐更新方式", "Click to view recommended update options");
      return;
    }
    const u = gitState.lastHostUpdate;
    if (!u || !u.behind) {
      side.textContent = `${version} · ${tl("最新", "Latest")}`;
      side.style.color = "#86efac";
      side.title = tl("点击重新检查更新", "Click to check for updates");
      return;
    }
  }
  const u = gitState.lastHostUpdate;
  if (!u) {
    side.textContent = version;
    side.style.color = "";
    side.title = tl("点击检查最新版本", "Click to check for updates");
    return;
  }
  if (!u.remoteExists) {
    side.textContent = `${version} (${tl("本地", "Local")})`;
    side.style.color = "#fcd34d";
  } else if (u.behind > 0) {
    side.textContent = `${version} · ${tl(`有更新 ↓${u.behind}`, `Update ↓${u.behind}`)}`;
    side.style.color = "#fcd34d";
  } else {
    side.textContent = `${version} · ${tl("最新", "Latest")}`;
    side.style.color = "#86efac";
  }
}

function updateHostSidePill(u) {
  const side = $("sideHostUpdate");
  if (!side) return;
  gitState.lastHostUpdate = u || null;
  renderHostVersionDisplay();
}

function applyUpdateBadgeUI(u, { toastOnUpdate = false } = {}) {
  if (!u) return;
  if (u.repoTarget === "host") updateHostSidePill(u);
  if (u.repoTarget !== gitState.repoTarget) return;
  if (gitState.overview?.repoTarget === u.repoTarget && gitState.overview?.branch && u.branch !== gitState.overview.branch) return;

  gitState.lastUpdateResult = u;
  const pill = $("hostUpdateStatusPill");
  if (!u.remoteExists) {
    if (pill) { pill.className = "pill pill-warn"; pill.textContent = `${u.branch} (${u.headHash}) ${tl("远端未推送", "No Remote Branch")}`; }
    return;
  }
  if (u.behind > 0) {
    if (pill) { pill.className = "pill pill-warn"; pill.textContent = `${u.branch} ${tl("可更新", "Update")} ↓${u.behind} (${u.remoteHead})`; }
    if (toastOnUpdate) {
      const hint = u.repoTarget === "host"
        ? tl("可点击【下拉 Host_Win 并自动重启上位机】", "Click Pull Host_Win & Auto-Restart")
        : tl("可点击下方【Pull ↓】拉取更新", "Click Pull ↓ below to update");
      showToast(tl(`发现分支新版本 (${u.branch})`, `Update Available (${u.branch})`), `origin/${u.branch} ↑${u.behind}: ${u.latestRemoteSubject} (${hint})`, "warn", 5500);
    }
  } else {
    if (pill) { pill.className = "pill pill-ok"; pill.textContent = `${u.branch} ${tl("已最新", "Up to date")} (${u.headHash}${u.ahead > 0 ? ` ↑${u.ahead}` : ""})`; }
  }
}

function syncUpdatePillFromOverview(ov) {
  if (!ov || ov.repoTarget !== gitState.repoTarget) return;
  const pill = $("hostUpdateStatusPill");
  const hasOriginRemote = (ov.remoteBranches || []).some((b) => b.name === `origin/${ov.branch}`);
  if (!ov.upstream && !hasOriginRemote) {
    if (pill) { pill.className = "pill pill-warn"; pill.textContent = `${ov.branch} (${ov.headHash}) ${tl("远端未推送", "No Remote")}`; }
    if (ov.repoTarget === "host") updateHostSidePill({ remoteExists: false, headHash: ov.headHash });
    return;
  }
  if (ov.behind > 0) {
    if (pill) { pill.className = "pill pill-warn"; pill.textContent = `${ov.branch} ${tl("可更新", "Update")} ↓${ov.behind}`; }
    if (ov.repoTarget === "host") updateHostSidePill({ remoteExists: true, behind: ov.behind, headHash: ov.headHash });
  } else {
    if (pill) { pill.className = "pill pill-ok"; pill.textContent = `${ov.branch} ${tl("已最新", "Up to date")} (${ov.headHash}${ov.ahead > 0 ? ` ↑${ov.ahead}` : ""})`; }
    if (ov.repoTarget === "host") updateHostSidePill({ remoteExists: true, behind: 0, headHash: ov.headHash });
  }
}

async function refreshHostSideStatus() {
  if (!gitState.auth?.loggedIn) return null;
  const u = await rpc("host.checkUpdate");
  updateHostSidePill({ ...u, repoTarget: "host" });
  return u;
}

async function checkActiveUpdate({ repoTarget = gitState.repoTarget, branch = null, silent = true, toastOnUpdate = true } = {}) {
  if (!gitState.auth?.loggedIn) return null;
  const target = repoTarget === "host" ? "host" : "firmware";
  const seq = ++gitState.updateCheckSeq;
  const pill = $("hostUpdateStatusPill");
  const hintBr = branch || getActiveBranchName();
  if (pill && target === gitState.repoTarget) {
    pill.className = "pill pill-dim";
    pill.textContent = `${hintBr}: 检查更新中...`;
  }
  try {
    const u = await rpc("git.checkUpdate", { repoTarget: target, branch });
    if (u.repoTarget === "host") updateHostSidePill(u);
    if (seq !== gitState.updateCheckSeq) return u;
    applyUpdateBadgeUI(u, { toastOnUpdate });
    if (gitState.overview && gitState.overview.repoTarget === u.repoTarget && gitState.overview.branch === u.branch) {
      if (u.ahead !== gitState.overview.ahead || u.behind !== gitState.overview.behind) {
        await refreshGitWorkbench(false);
        applyUpdateBadgeUI(u, { toastOnUpdate: false });
      }
    }
    return u;
  } catch (e) {
    if (seq === gitState.updateCheckSeq && pill && target === gitState.repoTarget) {
      pill.className = "pill pill-warn";
      pill.textContent = `${hintBr}: 检查失败`;
    }
    if (!silent) toastError(e);
    return null;
  }
}

async function onGitLoggedInRefresh(forceGithubRefresh = true) {
  await refreshGitWorkbench(forceGithubRefresh);
  await checkActiveUpdate({ repoTarget: gitState.repoTarget, branch: gitState.overview?.branch, silent: true });
  if (gitState.repoTarget !== "host") {
    refreshHostSideStatus().catch(() => {});
  }
}

async function refreshGitAuth() {
  const auth = await rpc("github.status");
  renderGitAuthGate(auth);
  if (auth.loggedIn) {
    await onGitLoggedInRefresh(false);
  }
}

async function refreshGitWorkbench(forceGithubRefresh = false) {
  if (!gitState.auth?.loggedIn) return;
  const repoTarget = gitState.repoTarget;
  const [ov, graph] = await Promise.all([
    rpc("git.overview", { repoTarget, forceGithubRefresh }),
    rpc("git.graph", {
      repoTarget,
      allBranches: repoTarget === "firmware" ? $("chkGitAllBranches").checked : false,
      branch: "HEAD",
      limit: 80,
      search: $("inpGitSearch").value.trim(),
    }),
  ]);
  if (repoTarget !== gitState.repoTarget) return;
  gitState.overview = ov;
  gitState.graph = graph;
  renderGitOverview(ov);
  renderGitGraph(graph);
}

function renderGitOverview(ov) {
  if (!ov || ov.repoTarget !== gitState.repoTarget) return;
  if (ov.repoTarget === "firmware" && ov.branch) {
    gitState.lastFirmwareBranch = ov.branch;
  }
  syncUpdateControlsLabel();
  const gh = ov.githubInfo;
  const originRem = (ov.remotes || []).find((r) => r.name === "origin") || (ov.remotes || [])[0];
  const ghErrNote = ov.githubError ? `<span class="pill pill-warn" title="${escHtml(ov.githubError)}">GitHub API 离线/限流</span>` : "";
  if (gh) {
    $("gitRepoMeta").innerHTML = `
      <strong class="text-gold" style="font-size:1rem">${escHtml(gh.fullName)}</strong>
      <span class="pill ${gh.private ? "pill-warn" : "pill-ok"}">${gh.private ? tl("Private 私有", "Private") : "Public"}</span>
      <span class="pill pill-dim">★ ${gh.stars} · ⑂ ${gh.forks} · Issues/PR ${gh.openIssues}</span>
      <span class="pill pill-dim">${tl("默认分支", "Default")}: ${escHtml(gh.defaultBranch)} · PR: ${gh.openPulls?.length || 0}</span>
      <span class="card-desc">${escHtml(gh.description)}</span>
      ${ghErrNote}
    `;
    $("btnGitOpenRepo").dataset.url = gh.htmlUrl;
  } else {
    $("gitRepoMeta").innerHTML = `
      <strong class="text-gold">${escHtml(originRem?.repo?.fullName || originRem?.github?.fullName || originRem?.fetchUrl || tl("本地 Git 仓库", "Local Git Repo"))}</strong>
      <span class="pill pill-dim">HEAD @ ${escHtml(ov.headHash || "--")}</span>
      ${ghErrNote}
    `;
    $("btnGitOpenRepo").dataset.url = originRem?.webUrl || (originRem?.github ? `https://github.com/${originRem.github.fullName}` : "https://github.com/CwaysY/Jellyfish_Tuner");
  }

  // Branches select + emptiness labels
  const fmtBranchTag = (b, isCur) => {
    if (isCur) return tl("[当前]", "[Current]");
    if (b.protected) return tl("[受保护]", "[Protected]");
    if (b.empty) return tl("[空分支·可删]", "[Empty·Deletable]");
    if (typeof b.uniqueCommits === "number" && b.uniqueCommits > 0) return tl(`[含${b.uniqueCommits}提交·禁删]`, `[${b.uniqueCommits} unique·Locked]`);
    return tl("[禁删]", "[Locked]");
  };
  const localOpts = (ov.localBranches || []).map((b) =>
    `<option value="${escHtml(b.name)}" ${b.current ? "selected" : ""}>⎇ ${escHtml(b.name)} (${b.sha}) ${fmtBranchTag(b, b.current)}</option>`
  );
  const remoteOpts = (ov.remoteBranches || []).map((b) => {
    const shortName = b.name.replace(/^[^/]+\//, "");
    return `<option value="${escHtml(b.name)}">☁ ${escHtml(b.name)} (${b.sha}) ${fmtBranchTag(b, shortName === ov.branch)}</option>`;
  });
  $("selGitBranch").innerHTML = `<optgroup label="${tl("本地分支", "Local Branches")}">${localOpts.join("")}</optgroup><optgroup label="${tl("远端分支", "Remote Branches")}">${remoteOpts.join("")}</optgroup>`;
  updateDeleteBranchBtnState();

  // Sync badge
  const syncEl = $("gitSyncBadge");
  if (!ov.upstream) {
    syncEl.className = "pill pill-warn";
    syncEl.textContent = `${ov.branch} (${tl("无上游追踪", "No Upstream")})`;
  } else if (ov.ahead === 0 && ov.behind === 0) {
    syncEl.className = "pill pill-ok";
    syncEl.textContent = `✓ ${ov.upstream} ${tl("已同步", "Synced")}`;
  } else {
    syncEl.className = "pill pill-warn";
    syncEl.textContent = `${ov.upstream} ↑${ov.ahead} ↓${ov.behind}`;
  }

  // Changes lists
  const staged = ov.staged || [];
  const changed = [
    ...(ov.unstaged || []).map((f) => ({ ...f, untracked: false })),
    ...(ov.untracked || []).map((f) => ({ ...f, untracked: true })),
  ];
  const stashes = ov.stashes || [];
  $("gitStagedCnt").textContent = String(staged.length);
  $("gitChangedCnt").textContent = String(changed.length);
  $("gitStashCnt").textContent = String(stashes.length);
  $("gitDirtyBadge").textContent = `${staged.length + changed.length} ${tl("更改", "changes")}`;
  $("gitDirtyBadge").className = `pill ${staged.length + changed.length > 0 ? "pill-warn" : "pill-ok"}`;

  const codeCls = (c) => (c === "D" ? "git-code-D" : c === "A" || c === "U" ? "git-code-A" : "git-code-M");

  $("gitStagedList").innerHTML = staged.length
    ? staged.map((f) => `
        <div class="git-file-row ${gitState.selectedFile?.path === f.path && gitState.selectedFile?.staged ? "active" : ""}" data-git-file="${escHtml(f.path)}" data-staged="1" data-untracked="0">
          <span class="git-code-badge ${codeCls(f.code)}">${escHtml(f.code)}</span>
          <span class="git-file-path" title="${escHtml(f.path)}">${escHtml(f.path)}</span>
          <span class="git-row-btns">
            <button class="btn-mini" data-unstage="${escHtml(f.path)}" title="${tl("取消暂存", "Unstage")}">－</button>
          </span>
        </div>
      `).join("")
    : `<div class="mini-note" style="padding:5px 8px">${tl("暂无已暂存更改", "No staged changes")}</div>`;

  $("gitChangedList").innerHTML = changed.length
    ? changed.map((f) => `
        <div class="git-file-row ${gitState.selectedFile?.path === f.path && !gitState.selectedFile?.staged ? "active" : ""}" data-git-file="${escHtml(f.path)}" data-staged="0" data-untracked="${f.untracked ? "1" : "0"}">
          <span class="git-code-badge ${codeCls(f.code)}">${escHtml(f.code)}</span>
          <span class="git-file-path" title="${escHtml(f.path)}">${escHtml(f.path)}</span>
          <span class="git-row-btns">
            <button class="btn-mini" data-discard="${escHtml(f.path)}" data-untracked="${f.untracked ? "1" : "0"}" title="${tl("放弃此文件修改", "Discard changes")}">↺</button>
            <button class="btn-mini" data-stage="${escHtml(f.path)}" title="${tl("暂存 git add", "Stage")}">＋</button>
          </span>
        </div>
      `).join("")
    : `<div class="mini-note" style="padding:5px 8px">${tl("工作区干净", "Working tree clean")}</div>`;

  $("gitStashList").innerHTML = stashes.length
    ? stashes.map((s) => `
        <div class="git-file-row">
          <span class="git-file-path" title="${escHtml(s.message)}">${escHtml(s.ref)}: ${escHtml(s.message)}</span>
          <span class="git-row-btns">
            <button class="btn-mini" data-stash-act="pop" data-stash-idx="${s.index}">Pop</button>
            <button class="btn-mini" data-stash-act="drop" data-stash-idx="${s.index}">${tl("删", "Drop")}</button>
          </span>
        </div>
      `).join("")
    : `<div class="mini-note" style="padding:5px 8px">${tl("无储藏记录", "No stashes")}</div>`;

  $("gitCmdHistory").innerHTML = (ov.cmdLogs || []).slice(-4).reverse().map((l) =>
    `<div style="color:${l.isError ? "#fda4af" : "#94a3b8"}">&gt; ${escHtml(l.cmd)} → ${escHtml((l.out || "OK").split(/\r?\n/)[0])}</div>`
  ).join("");
}

function renderGitGraph(graph) {
  const box = $("gitGraphBody");
  if (!graph || !graph.rows?.length) {
    box.innerHTML = `<div class="mini-note" style="margin:8px">${tl("没有匹配的 Commit 记录", "No matching commits")}</div>`;
    $("gitGraphCount").textContent = tl("0 条", "0");
    return;
  }
  $("gitGraphCount").textContent = `${graph.rows.length} ${tl("条记录", "commits")}`;
  const maxCols = graph.maxCols || 2;
  const refCls = (k) => (k === "head" ? "git-ref-head" : k === "remote" ? "git-ref-remote" : k === "tag" ? "git-ref-tag" : "git-ref-branch");
  box.innerHTML = graph.rows.map((r) => `
    <div class="git-graph-row ${gitState.selectedCommit === r.hash ? "active" : ""}" data-commit-hash="${r.hash}">
      ${renderCommitSvg(r, maxCols)}
      <div class="git-commit-msg">
        ${(r.refs || []).map((rf) => `<span class="git-ref-pill ${refCls(rf.kind)}">${escHtml(rf.label)}</span>`).join("")}
        <span class="git-commit-subj" title="${escHtml(r.subject)}">${escHtml(r.subject)}</span>
      </div>
      <span class="git-commit-author">${escHtml(r.author)}</span>
      <span class="git-commit-time">${escHtml(r.relTime)}</span>
      <span class="git-commit-sha">${escHtml(r.shortHash)}</span>
    </div>
  `).join("");
}

async function openFileDiff(filePath, staged, untracked) {
  gitState.selectedFile = { path: filePath, staged };
  gitState.selectedCommit = null;
  if (gitState.overview) renderGitOverview(gitState.overview);
  if (gitState.graph) renderGitGraph(gitState.graph);
  const res = await rpc("git.diff", { repoTarget: gitState.repoTarget, filePath, staged, untracked });
  $("gitInspectorTitle").textContent = `${staged ? "[已暂存] " : untracked ? "[新文件] " : "[未暂存] "}${filePath}`;
  $("gitInspectorMeta").textContent = `${gitState.repoTarget === "host" ? "上位机" : "固件"} · 工作区 Diff`;
  $("gitInspectorFiles").classList.add("hidden");
  $("gitInspectorFiles").innerHTML = "";
  $("gitDiffView").innerHTML = renderDiffHtml(res.diff);
}

async function openCommitDetail(hash) {
  gitState.selectedCommit = hash;
  gitState.selectedFile = null;
  if (gitState.overview) renderGitOverview(gitState.overview);
  if (gitState.graph) renderGitGraph(gitState.graph);
  const det = await rpc("git.commitDetail", { repoTarget: gitState.repoTarget, hash });
  $("gitInspectorTitle").textContent = `Commit ${det.shortHash} · ${det.author}`;
  $("gitInspectorMeta").textContent = `${det.date}${det.refs ? ` · ${det.refs}` : ""}`;
  $("gitInspectorFiles").classList.remove("hidden");
  $("gitInspectorFiles").innerHTML = (det.files || []).map((f) =>
    `<span class="pill pill-dim">${escHtml(f.file)} <strong class="text-green">+${f.add}</strong> <strong class="text-red">-${f.del}</strong></span>`
  ).join("");
  const hdr = `<span class="diff-hdr">${escHtml(det.fullMessage)}\n${"-".repeat(60)}\n</span>`;
  $("gitDiffView").innerHTML = hdr + renderDiffHtml(det.patch || "(空提交)");
}

// GitHub Auth Handlers
$("btnGitOpenPatPage").onclick = () => rpc("github.openExternal", {
  url: "https://github.com/settings/tokens/new?scopes=repo,read:user&description=JellyfishTuner",
}).catch(toastError);

$("btnGitOpenRepo").onclick = () => rpc("github.openExternal", {
  url: $("btnGitOpenRepo").dataset.url || "https://github.com/CwaysY/Jellyfish_Tuner",
}).catch(toastError);
$("btnOpenGithubRepo")?.addEventListener("click", () => rpc("github.openExternal", {
  url: "https://github.com/CwaysY/Jellyfish_Tuner",
}).catch(toastError));

$("btnGitLoginPat").onclick = () => withBusy($("btnGitLoginPat"), "⏳ 验证中...", "验证 GitHub PAT 登录", async () => {
  const token = $("inpGitPat").value.trim();
  const remember = $("chkGitRemember").checked;
  const auth = await rpc("github.loginToken", { token, remember });
  $("inpGitPat").value = "";
  renderGitAuthGate(auth);
  await onGitLoggedInRefresh(true);
  showToast("GitHub 登录成功", `欢迎 @${auth.user.login}`, "ok");
});

$("btnGitLoginBrowser").onclick = () => withBusy($("btnGitLoginBrowser"), "⏳ 等待浏览器授权...", "通过 GitHub 浏览器 OAuth 登录", async () => {
  const remember = $("chkGitRemember").checked;
  const auth = await rpc("github.loginGcm", { browser: true, remember });
  renderGitAuthGate(auth);
  await onGitLoggedInRefresh(true);
  showToast("GitHub OAuth 登录成功", `@${auth.user.login}`, "ok");
});

$("btnGitLoginGcm").onclick = () => withBusy($("btnGitLoginGcm"), "⏳ 授权中...", "使用 Git Credential Manager 登录", async () => {
  const remember = $("chkGitRemember").checked;
  const auth = await rpc("github.loginGcm", { browser: false, remember });
  renderGitAuthGate(auth);
  await onGitLoggedInRefresh(true);
  showToast("GitHub 登录成功", `@${auth.user.login}`, "ok");
});

$("btnGitLogout").onclick = () => withBusy($("btnGitLogout"), "⏳ 退出中...", "退出 GitHub 登录", async () => {
  const auth = await rpc("github.logout", { eraseSystemGcm: false });
  gitState.overview = null;
  gitState.graph = null;
  renderGitAuthGate(auth);
  showToast("已退出 GitHub 登录", "仓库与 Git 视图已锁定", "info");
});

// Source Control & Dual-Repo Handlers
async function switchRepoTarget(target) {
  setRepoTarget(target);
  await refreshGitWorkbench(false);
  await checkActiveUpdate({
    repoTarget: gitState.repoTarget,
    branch: gitState.overview?.branch,
    silent: true,
    toastOnUpdate: true,
  });
}
$("btnTargetFirmware").onclick = () => switchRepoTarget("firmware").catch(toastError);
$("btnTargetHost").onclick = () => switchRepoTarget("host").catch(toastError);

$("btnHostCheckUpdate").onclick = () => withBusy($("btnHostCheckUpdate"), "⏳ 检查中...", `检查 ${getActiveBranchName()} 远端更新`, async () => {
  const target = gitState.repoTarget;
  const branch = gitState.overview?.repoTarget === target ? gitState.overview.branch : null;
  const u = await checkActiveUpdate({ repoTarget: target, branch, silent: false, toastOnUpdate: true });
  if (u && u.remoteExists && u.behind === 0) {
    showToast(
      `当前分支 ${u.branch} 已是最新`,
      `当前提交: ${u.headHash}${u.ahead > 0 ? ` (领先远端 ${u.ahead} 个提交)` : ""}`,
      "ok",
      2800
    );
  } else if (u && !u.remoteExists) {
    showToast(
      `远端尚无 ${u.branch} 分支`,
      `可点击下方【Push ↑】推送当前分支 ${u.branch} 至 origin`,
      "warn",
      4000
    );
  }
});

$("btnHostPullUpdate").onclick = () => withBusy($("btnHostPullUpdate"), "⏳ 更新重启中...", "下拉 Host_Win 并自动更新上位机", async () => {
  const res = await rpc("host.pullAndRestart", { autoStash: Boolean($("chkHostAutoStash")?.checked) });
  if (!res.updated) {
    showToast("无需更新", res.message, "ok", 2800);
    await checkActiveUpdate({ repoTarget: "host", branch: "Host_Win", silent: true, toastOnUpdate: false });
    return;
  }
  appendLog(`[Host_Win] 更新成功 (${res.prevHead} -> ${res.afterHead}): ${res.changedFiles.join(", ")}`);
  showToast("上位机已更新，正在重启加载...", `${res.prevHead} → ${res.afterHead}${res.needsExeRebuild ? "（含重编 .exe）" : ""}`, "ok", 6000);
});

$("btnGitRefreshAll").onclick = () => withBusy($("btnGitRefreshAll"), "⏳", "刷新 Git 与 GitHub 仓库信息", async () => {
  await refreshGitWorkbench(true);
  await checkActiveUpdate({ repoTarget: gitState.repoTarget, branch: gitState.overview?.branch, silent: true, toastOnUpdate: true });
  if (gitState.repoTarget !== "host") {
    refreshHostSideStatus().catch(() => {});
  }
  showToast("仓库状态已刷新", `${getActiveBranchName()} 已同步检查`, "ok", 1800);
});

$("btnGitStageAll").onclick = () => withBusy($("btnGitStageAll"), "⏳", "暂存全部更改", async () => {
  await rpc("git.stage", { repoTarget: gitState.repoTarget, all: true });
  await refreshGitWorkbench(false);
});
$("btnGitUnstageAll").onclick = () => withBusy($("btnGitUnstageAll"), "⏳", "取消全部暂存", async () => {
  await rpc("git.unstage", { repoTarget: gitState.repoTarget, all: true });
  await refreshGitWorkbench(false);
});

async function runCommit(stageAll) {
  const message = $("inpGitCommitMsg").value.trim();
  const amend = $("chkGitAmend").checked;
  await rpc("git.commit", { repoTarget: gitState.repoTarget, message, stageAll, amend });
  $("inpGitCommitMsg").value = "";
  $("chkGitAmend").checked = false;
  await refreshGitWorkbench(false);
  showToast("Commit 提交成功", `[${gitState.repoTarget === "host" ? "Host_Win" : gitState.overview?.branch}] ${message.slice(0, 50)}`, "ok");
}
$("btnGitCommit").onclick = () => withBusy($("btnGitCommit"), "⏳ 提交中...", "Git Commit (已暂存)", () => runCommit(false));
$("btnGitCommitAll").onclick = () => withBusy($("btnGitCommitAll"), "⏳ 暂存并提交...", "Git Add All + Commit", () => runCommit(true));
$("inpGitCommitMsg").addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.key === "Enter") {
    e.preventDefault();
    $("btnGitCommit").click();
  }
});

$("btnGitFetch").onclick = () => withBusy($("btnGitFetch"), "⏳ Fetching...", "Git Fetch origin", async () => {
  const r = await rpc("git.fetch", { repoTarget: gitState.repoTarget, remote: "origin", prune: true });
  await refreshGitWorkbench(true);
  await checkActiveUpdate({ repoTarget: gitState.repoTarget, branch: gitState.overview?.branch, silent: true, toastOnUpdate: false });
  showToast("Fetch 完成", r.output, "ok", 2600);
});
$("btnGitPull").onclick = () => withBusy($("btnGitPull"), "⏳ Pulling...", "Git Pull 拉取更新", async () => {
  const r = await rpc("git.pull", { repoTarget: gitState.repoTarget });
  await refreshGitWorkbench(true);
  if (gitState.overview?.upstream?.startsWith("origin/")) {
    syncUpdatePillFromOverview(gitState.overview);
  } else {
    await checkActiveUpdate({ repoTarget: gitState.repoTarget, branch: gitState.overview?.branch, silent: true, toastOnUpdate: false });
  }
  showToast("Pull 完成", r.output, "ok", 3000);
});
$("btnGitPush").onclick = () => withBusy($("btnGitPush"), "⏳ Pushing...", "Git Push 推送到 GitHub", async () => {
  const needUpstream = !gitState.overview?.upstream;
  const branch = gitState.overview?.branch;
  const r = await rpc("git.push", { repoTarget: gitState.repoTarget, remote: "origin", branch, setUpstream: needUpstream });
  if ($("inpGitCommitMsg")) $("inpGitCommitMsg").value = "";
  if ($("chkGitAmend")) $("chkGitAmend").checked = false;
  await refreshGitWorkbench(true);
  syncUpdatePillFromOverview(gitState.overview);
  showToast("Push 成功", r.output || `${branch} 已推送至 origin`, "ok", 3500);
});
function findSelectedBranchInfo(val) {
  const ov = gitState.overview;
  if (!ov || !val) return null;
  if (val.startsWith("origin/")) {
    return (ov.remoteBranches || []).find((b) => b.name === val) || null;
  }
  return (ov.localBranches || []).find((b) => b.name === val) || null;
}

function updateDeleteBranchBtnState() {
  const btn = $("btnGitDeleteBranch");
  const sel = $("selGitBranch");
  if (!btn || !sel) return;
  const val = sel.value;
  const info = findSelectedBranchInfo(val);
  const ov = gitState.overview;
  const shortName = val?.startsWith("origin/") ? val.slice(7) : val;
  if (info?.empty) {
    btn.className = "btn btn-sm btn-red";
    btn.title = `删除空分支 '${shortName}'（本地 + 远端 origin，已校验 0 独有提交）`;
  } else {
    btn.className = "btn btn-sm btn-ghost";
    if (!val || shortName === ov?.branch) {
      btn.title = `当前所在分支 '${shortName || "--"}' 不可删除，请先切换到其他分支`;
    } else if (info?.protected) {
      btn.title = `核心受保护分支 '${shortName}' 不允许删除`;
    } else if (info && info.uniqueCommits > 0) {
      btn.title = `非空分支 '${shortName}' 含 ${info.uniqueCommits} 个独有提交，禁止删除`;
    } else {
      btn.title = "仅允许删除 0 个独有未合并提交的空分支";
    }
  }
}

$("selGitBranch").onchange = updateDeleteBranchBtnState;

$("btnGitCheckout").onclick = () => withBusy($("btnGitCheckout"), "⏳ 切换中...", "切换 Git 分支", async () => {
  const rawBr = $("selGitBranch").value;
  if (!rawBr) throw new Error("请先选择要切换的分支");
  const ck = await rpc("git.checkout", { repoTarget: gitState.repoTarget, branch: rawBr, create: false });
  const switchedBr = ck.branch || (rawBr.startsWith("origin/") ? rawBr.slice(7) : rawBr);
  await refreshGitWorkbench(true);
  const u = await checkActiveUpdate({ repoTarget: gitState.repoTarget, branch: switchedBr, silent: true, toastOnUpdate: false });
  if (u && u.remoteExists && u.behind > 0) {
    showToast("已切换分支", `${switchedBr} · 远端领先 ↓${u.behind} 个提交，可点击 Pull ↓ 同步`, "warn", 4200);
  } else if (u && !u.remoteExists) {
    showToast("已切换分支", `${switchedBr} · 远端 origin 尚无该分支`, "info", 3200);
  } else {
    showToast("已切换分支", `${switchedBr}${u ? ` · 已同步检查 (${u.headHash})` : ""}`, "ok");
  }
});

$("btnGitDeleteBranch").onclick = () => {
  const val = $("selGitBranch").value;
  if (!val) return showToast("请先选择分支", "在左侧下拉列表选择要删除的空分支", "warn");
  const shortName = val.startsWith("origin/") ? val.slice(7) : val;
  const info = findSelectedBranchInfo(val);
  const ov = gitState.overview;
  if (shortName === ov?.branch) {
    return showToast("无法删除当前分支", `当前正处于 '${shortName}'，请先切换到其他分支后再删除`, "err", 4000);
  }
  if (info?.protected) {
    return showToast("禁止删除受保护分支", `'${shortName}' 为核心受保护分支，不允许删除`, "err", 4000);
  }
  if (!info?.empty) {
    const cntMsg = info && info.uniqueCommits > 0 ? `存在 ${info.uniqueCommits} 个未合并的独有提交` : "并非可确认的空分支";
    return showToast("禁止删除非空分支", `'${shortName}' ${cntMsg}，仅允许删除空分支`, "err", 4500);
  }
  if (!window.confirm(`确认删除空分支 '${shortName}' 吗？\n\n已校验该分支包含 0 个未合并的独有提交。\n确认后将同时删除本地分支与 GitHub 远端分支 origin/${shortName}。`)) {
    return;
  }
  withBusy($("btnGitDeleteBranch"), "⏳ 删除中...", `删除空分支 ${shortName}`, async () => {
    const r = await rpc("git.deleteBranch", { repoTarget: gitState.repoTarget, branch: val, deleteRemote: true });
    await refreshGitWorkbench(true);
    showToast("空分支已删除", r.output || shortName, "ok", 3500);
  });
};

$("btnGitCreateBranch").onclick = () => {
  const br = $("inpGitNewBranch").value.trim();
  if (!br) {
    $("inpGitNewBranch").focus();
    return showToast("请输入新分支名", "请先在文本框填写分支名（如 feat/test），然后再点击【+ 新建分支】", "warn", 3200);
  }
  const syncRemote = Boolean($("chkGitCreateSyncRemote")?.checked ?? true);
  withBusy($("btnGitCreateBranch"), syncRemote ? "⏳ 创建并同步远端..." : "⏳ 创建中...", "创建并切换新分支", async () => {
    const r = await rpc("git.checkout", { repoTarget: gitState.repoTarget, branch: br, create: true, syncRemote });
    $("inpGitNewBranch").value = "";
    await refreshGitWorkbench(true);
    syncUpdatePillFromOverview(gitState.overview);
    if (syncRemote && r.remoteError) {
      showToast("本地分支已创建，但同步远端失败", `${br} 已在本地检出，推送 origin 失败：${r.remoteError}`, "warn", 5500);
    } else {
      showToast(r.remoteSynced ? "新分支已同步创建" : "本地分支已创建", r.output || br, "ok", 3500);
    }
  });
};
$("btnGitStash").onclick = () => withBusy($("btnGitStash"), "⏳", "Git Stash 暂存工作区", async () => {
  await rpc("git.stash", { repoTarget: gitState.repoTarget, action: "push" });
  await refreshGitWorkbench(false);
  showToast("工作区已放入 Stash", "", "ok", 2200);
});
$("btnGitStashPop").onclick = () => withBusy($("btnGitStashPop"), "⏳", "Git Stash Pop", async () => {
  await rpc("git.stash", { repoTarget: gitState.repoTarget, action: "pop", index: 0 });
  await refreshGitWorkbench(false);
  showToast("Stash 已恢复", "", "ok", 2200);
});

$("chkGitAllBranches").onchange = () => refreshGitWorkbench(false).catch(toastError);
$("inpGitSearch").addEventListener("keydown", (e) => {
  if (e.key === "Enter") refreshGitWorkbench(false).catch(toastError);
});

// Event delegation for SCM file rows, stage/unstage/discard, stash, and GitLens graph rows
$("tab-git").addEventListener("click", async (e) => {
  const repoTarget = gitState.repoTarget;
  const stageBtn = e.target.closest("[data-stage]");
  if (stageBtn) {
    e.stopPropagation();
    return rpc("git.stage", { repoTarget, files: [stageBtn.dataset.stage] }).then(() => refreshGitWorkbench(false)).catch(toastError);
  }
  const unstageBtn = e.target.closest("[data-unstage]");
  if (unstageBtn) {
    e.stopPropagation();
    return rpc("git.unstage", { repoTarget, files: [unstageBtn.dataset.unstage] }).then(() => refreshGitWorkbench(false)).catch(toastError);
  }
  const discardBtn = e.target.closest("[data-discard]");
  if (discardBtn) {
    e.stopPropagation();
    const fp = discardBtn.dataset.discard;
    if (!window.confirm(`确定放弃文件 ${fp} 的本地修改吗？此操作不可撤回。`)) return;
    return rpc("git.discard", { repoTarget, filePath: fp, untracked: discardBtn.dataset.untracked === "1" })
      .then(() => refreshGitWorkbench(false))
      .catch(toastError);
  }
  const stashBtn = e.target.closest("[data-stash-act]");
  if (stashBtn) {
    e.stopPropagation();
    return rpc("git.stash", { repoTarget, action: stashBtn.dataset.stashAct, index: Number(stashBtn.dataset.stashIdx) })
      .then(() => refreshGitWorkbench(false))
      .catch(toastError);
  }
  const fileRow = e.target.closest("[data-git-file]");
  if (fileRow) {
    return openFileDiff(
      fileRow.dataset.gitFile,
      fileRow.dataset.staged === "1",
      fileRow.dataset.untracked === "1"
    ).catch(toastError);
  }
  const commitRow = e.target.closest("[data-commit-hash]");
  if (commitRow) {
    return openCommitDetail(commitRow.dataset.commitHash).catch(toastError);
  }
});

// Hook tab click on nav button to refresh git status cleanly when opening Git tab
document.querySelector('.nav-item[data-tab="git"]')?.addEventListener("click", () => {
  refreshGitAuth().catch(toastError);
});

// ==================== SSE Event Stream ====================
function startEvents() {
  const es = new EventSource("/api/events");
  es.addEventListener("open", async () => {
    try { renderStatus(await rpc("status.get")); } catch {}
  });
  es.addEventListener("status", (ev) => renderStatus(JSON.parse(ev.data)));
  es.addEventListener("id_audit", (ev) => handleIdAuditUpdate(JSON.parse(ev.data), { notify: true }));
  es.addEventListener("telemetry", (ev) => renderTelemetry(JSON.parse(ev.data)));
  es.addEventListener("log", (ev) => {
    const d = JSON.parse(ev.data);
    appendLog(d.text, d.level);
  });
  es.addEventListener("build_line", (ev) => {
    const d = JSON.parse(ev.data);
    appendLog(d.line, "info");
  });
  es.addEventListener("progress", (ev) => {
    const d = JSON.parse(ev.data);
    $("sideProgressBar").style.width = `${Math.round((d.index / Math.max(1, d.total)) * 100)}%`;
    updateTaskFocusHud(state.status?.activeTask || { name: d.task, phase: d.phase, progress: d.index / Math.max(1, d.total) }, d);
  });
  es.addEventListener("serial_imu", (ev) => {
    const d = JSON.parse(ev.data);
    if (d.euler) {
      $("imuRoll").textContent = `${d.euler.roll.toFixed(2)}°`;
      $("imuPitch").textContent = `${d.euler.pitch.toFixed(2)}°`;
      $("imuYaw").textContent = `${d.euler.yaw.toFixed(2)}°`;
    }
    $("imuFrames").textContent = String(d.frameCount || 0);
    if (d.config) {
      $("dmImuCfgDetail").textContent = `模式=${d.config.mode} | 通信=${d.config.comType} | CAN索引=${d.config.canBaudIndex} | SlaveID=0x${d.config.slaveId.toString(16)} | MasterID=0x${d.config.masterId.toString(16)} | 周期=${d.config.intervalMs}ms`;
    }
  });
  es.addEventListener("serial_ack", (ev) => {
    const a = JSON.parse(ev.data);
    appendLog(`[DM-IMU ACK] cmd=0x${a.cmdId.toString(16)} ack=${a.ack} data=${a.hex}`);
  });
  es.addEventListener("serial_status", (ev) => {
    const s = JSON.parse(ev.data);
    $("btnOpenCom").disabled = s.open;
    $("btnCloseCom").disabled = !s.open;
  });
  es.addEventListener("release_update_progress", (ev) => {
    renderReleaseUpdateProgress(JSON.parse(ev.data));
  });
}

// ==================== Settings Modal (Language / Font Size / Font Family) ====================
function openSettingsModal() {
  syncSettingsModalState();
  $("settingsModal")?.classList.remove("hidden");
}
function closeSettingsModal() {
  $("settingsModal")?.classList.add("hidden");
}
$("btnOpenSettings")?.addEventListener("click", openSettingsModal);
$("btnCloseSettings")?.addEventListener("click", closeSettingsModal);
$("btnDoneSettings")?.addEventListener("click", closeSettingsModal);
$("settingsModal")?.addEventListener("click", (e) => {
  if (e.target === $("settingsModal")) closeSettingsModal();
});
window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
    const tag = (document.activeElement?.tagName || "").toUpperCase();
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && state.uiMode !== "youth") {
      e.preventDefault();
      setSidebarCollapsed(!state.sidebarCollapsed, { save: true });
      return;
    }
  }
  if (e.key === "Escape") {
    if ($("settingsModal") && !$("settingsModal").classList.contains("hidden")) closeSettingsModal();
    else if ($("toolchainModal") && !$("toolchainModal").classList.contains("hidden")) closeToolchainModal();
    else if (state.taskHudOpen) closeTaskHud({ minimize: true });
  }
});

// ==================== Toolchain Detection, Directory Scanner & Auto PATH ====================
const toolchainState = {
  inspected: null,
  overridePaths: {},
  scanNote: "",
  bannerOverride: null,
  pendingMode: null,
  pendingRunner: null,
};

function isToolchainReadyForMode(inspected, mode = "all") {
  if (!inspected) return false;
  return getMissingToolsForMode(inspected, mode).length === 0;
}

function getMissingToolsForMode(inspected, mode = "all") {
  if (!inspected || !Array.isArray(inspected.tools)) return [];
  const byId = (id) => inspected.tools.find((t) => t.id === id);
  const missing = (ids) => ids.map(byId).filter((t) => t && !t.found);
  const vscodeBuildFound = Boolean(inspected.vscodeBuild && inspected.vscodeBuild.found);
  const cmakeFound = Boolean(byId("cmake") && byId("cmake").found);
  const buildChainMissing = () => {
    if (vscodeBuildFound || cmakeFound) return [];
    return [{ id: "vscodeBuild", exeName: "VS Code STM32Cube (cube-cmake/cube)", labelZh: "VS Code STM32Cube 编译链", labelEn: "VS Code STM32Cube Build" }];
  };
  const elfMissing = missing(["armGdb", "armNm"]);
  const observeMissing = missing(["openocd"]);
  const buildMissing = [...elfMissing, ...buildChainMissing()];
  const dedupe = (arr) => [...new Map(arr.map((t) => [t.id, t])).values()];
  if (mode === "observe" || mode === "flash") return observeMissing;
  if (mode === "build") return dedupe(buildMissing);
  if (mode === "build_flash") return dedupe([...buildMissing, ...observeMissing]);
  if (mode === "elf") return elfMissing;
  return dedupe([...observeMissing, ...buildMissing]);
}

function collectFoundPathsMap(inspected) {
  const out = {};
  for (const tool of inspected?.tools || []) {
    if (tool.found && tool.effectivePath && tool.source !== "bundled") out[tool.id] = tool.effectivePath;
  }
  return out;
}

function renderToolchainButton() {
  const btn = $("btnToolchainStatus");
  if (!btn) return;
  const tc = toolchainState.inspected;
  const lbl = t("tc.btn_check");
  if (!tc) {
    btn.className = "btn btn-ghost";
    btn.innerHTML = `🛠 <span>${escHtml(lbl)}</span>`;
    return;
  }
  const missingReq = getMissingToolsForMode(tc, "all");
  if (missingReq.length === 0) {
    btn.className = "btn btn-ghost toolchain-btn-ok";
    btn.innerHTML = `🛠 <span>${escHtml(lbl)}</span>`;
    btn.title = tl("所需工具链已就绪", "Required toolchain is ready");
  } else {
    btn.className = "btn btn-ghost toolchain-btn-warn";
    btn.innerHTML = `⚠ <span>${escHtml(lbl)}</span>`;
    btn.title = `${tl("缺少", "Missing")}: ${missingReq.map((x) => x.exeName).join(", ")}`;
  }
}

function renderToolchainModal() {
  const tc = toolchainState.inspected;
  if (!tc) return;
  const scanDirInput = $("inpToolchainScanDir");
  if (scanDirInput && !scanDirInput.value.trim() && tc.appRoot) scanDirInput.value = tc.appRoot;
  const mode = toolchainState.pendingMode || "all";
  const missingReq = getMissingToolsForMode(tc, mode);
  const observeMissing = getMissingToolsForMode(tc, "observe");
  const buildMissing = getMissingToolsForMode(tc, "build");

  const banner = $("toolchainBanner");
  if (banner) {
    banner.style.cssText = "";
    if (toolchainState.bannerOverride) {
      banner.className = `banner ${toolchainState.bannerOverride.level || "warn"}`;
      banner.textContent = toolchainState.bannerOverride.text;
    } else if (observeMissing.length > 0 || buildMissing.length > 0) {
      const parts = [];
      if (observeMissing.length > 0) parts.push(`${tl("观测/烧录需要", "Observe/Flash requires")}: ${observeMissing.map((x) => x.exeName).join(", ")}`);
      if (buildMissing.length > 0) parts.push(`${tl("编译需要", "Build requires")}: ${buildMissing.map((x) => x.exeName).join(", ")}`);
      banner.className = "banner warn";
      banner.textContent = tl(
        `工具链检测警告：${parts.join("；")}。未检测到时仍可继续操作，但对应功能可能失败；可在下方选择工具链目录配置。`,
        `Toolchain warning: ${parts.join("; ")}. You can still continue, but the related action may fail; configure a toolchain folder below if needed.`
      );
    } else if (toolchainState.pendingRunner) {
      banner.className = "banner ok";
      banner.textContent = tl(
        "✔ 当前操作所需工具链已就绪！可按需自动写入环境变量，或直接点击【保存并继续执行】。",
        "✔ Toolchain required for this action is ready! You can configure Windows PATH below or click Save & Continue."
      );
    } else {
      banner.className = "banner ok";
      banner.textContent = tl("✔ 观测/烧录/编译所需工具链已就绪。", "✔ Toolchain required for observe/flash/build is ready.");
    }
  }

  const scanNoteEl = $("toolchainScanNote");
  if (scanNoteEl) {
    if (toolchainState.scanNote) {
      scanNoteEl.textContent = toolchainState.scanNote;
      scanNoteEl.classList.remove("hidden");
    } else {
      scanNoteEl.classList.add("hidden");
    }
  }

  const tbody = $("toolchainTableBody");
  if (tbody) {
    const displayTools = tc.tools.filter((x) => ["openocd", "armGdb", "armNm"].includes(x.id));
    if (tc.vscodeBuild) {
      displayTools.push({
        id: "vscodeBuild",
        exeName: "cube-cmake.exe + cube.exe",
        labelZh: "VS Code STM32Cube 编译链",
        labelEn: "VS Code STM32Cube Build",
        roleLabelZh: "编译",
        roleLabelEn: "Build",
        found: Boolean(tc.vscodeBuild.found),
        source: tc.vscodeBuild.found ? "vscode" : "missing",
        effectivePath: tc.vscodeBuild.cubeCmakeExe || "",
        inUserPath: false,
        inMachinePath: false,
        inProcessPath: false,
      });
    }
    if (!(tc.vscodeBuild && tc.vscodeBuild.found)) {
      const cm = tc.tools.find((x) => x.id === "cmake");
      if (cm) displayTools.push(cm);
    }
    tbody.innerHTML = displayTools.map((item) => {
      const label = tl(item.labelZh, item.labelEn);
      const roleLbl = tl(item.roleLabelZh, item.roleLabelEn);
      const srcTag = item.source === "bundled"
        ? tl("内置组件", "Bundled")
        : item.source === "vscode"
        ? tl("VS Code 扩展", "VS Code Extension")
        : item.source === "scanned"
        ? tl("本次扫描", "Scanned")
        : item.source === "path"
          ? tl("系统 PATH", "PATH")
          : item.source === "config"
            ? tl("当前配置", "Config")
            : tl("缺失", "Missing");
      const statusHtml = item.id === "vscodeBuild" && !item.found
        ? `<span class="pill pill-warn">✕ ${tl("未找到（使用 cmake 回退）", "Not found (cmake fallback)")}</span>`
        : item.found
        ? `<span class="pill pill-ok">✓ ${escHtml(srcTag)}</span>`
        : `<span class="pill pill-err">✕ ${tl("未找到", "Not Found")}</span>`;
      let envHtml = `<span class="pill pill-dim">--</span>`;
      if (item.source === "bundled") {
        envHtml = `<span class="pill pill-ok">${tl("上位机内置", "Bundled in App")}</span>`;
      } else if (item.id === "vscodeBuild") {
        envHtml = item.found
          ? `<span class="pill pill-ok">${tl("VS Code 扩展", "VS Code Extension")}</span>`
          : `<span class="pill pill-dim">--</span>`;
      } else if (item.found) {
        if (item.inMachinePath && item.inUserPath) envHtml = `<span class="pill pill-ok">${tl("系统+用户 PATH", "Sys+User PATH")}</span>`;
        else if (item.inMachinePath) envHtml = `<span class="pill pill-ok">${tl("系统 PATH ✓", "System PATH ✓")}</span>`;
        else if (item.inUserPath) envHtml = `<span class="pill pill-ok">${tl("用户 PATH ✓", "User PATH ✓")}</span>`;
        else envHtml = `<span class="pill pill-warn">${tl("未加入 PATH", "Not in PATH")}</span>`;
      }
      const pathText = item.found ? item.effectivePath : `${item.exeName} (${tl("待选择目录", "Needs folder")})`;
      return `
        <tr>
          <td><strong>${escHtml(label)}</strong><div style="font-size:0.78rem;color:var(--text-dim);font-family:var(--mono)">${escHtml(item.exeName)}</div></td>
          <td><span class="pill pill-dim">${escHtml(roleLbl)}</span></td>
          <td>${statusHtml}</td>
          <td class="toolchain-path-cell">${escHtml(pathText)}</td>
          <td>${envHtml}</td>
        </tr>
      `;
    }).join("");
  }

  const scope = $("selToolchainPathScope")?.value || "user";
  const targetDirs = scope === "machine" ? tc.dirsMissingFromMachinePath : tc.dirsMissingFromUserPath;
  const envSum = $("toolchainEnvSummary");
  const pendBox = $("toolchainPendingDirs");
  const btnAddPath = $("btnToolchainAddPath");
  const bundledOnly = tc.tools.some((t) => t.found && t.source === "bundled") && !tc.tools.some((t) => t.found && t.source !== "bundled");

  if (tc.allFoundDirs.length === 0) {
    if (envSum) {
      envSum.className = bundledOnly ? "pill pill-ok" : "pill pill-dim";
      envSum.textContent = bundledOnly ? tl("内置组件无需 PATH", "Bundled (No PATH Needed)") : tl("未识别工具", "No Tools");
    }
    if (pendBox) {
      pendBox.textContent = bundledOnly
        ? tl(
            "已识别上位机内置 OpenOCD，可直接观测，无需写入 PATH。当前未检测到编译 / 解析新 ELF 所需的外部工具（arm-none-eabi-gdb.exe、arm-none-eabi-nm.exe、VS Code STM32Cube 扩展），因此没有可写入环境变量的目录；需要编译时请安装这些工具，或扫描包含它们的目录。",
            "Bundled OpenOCD is ready for observation and needs no PATH entry. External tools needed to compile / parse new ELFs (arm-none-eabi-gdb.exe, arm-none-eabi-nm.exe, VS Code STM32Cube extension) were not found, so there are no directories to add to PATH. Install them or scan a folder containing them if you need to compile."
          )
        : tl("尚未在本机或所选文件夹检测到工具链目录。", "No local toolchain directories detected yet.");
    }
    if (btnAddPath) {
      btnAddPath.disabled = true;
      btnAddPath.title = bundledOnly ? tl("内置组件无需写入 PATH", "Bundled tools do not need PATH") : "";
    }
  } else if (targetDirs.length === 0) {
    if (envSum) { envSum.className = "pill pill-ok"; envSum.textContent = tl("环境变量已就绪 ✓", "PATH Ready ✓"); }
    if (pendBox) {
      pendBox.textContent = tl(
        "所有已识别工具的 bin 目录均已存在于当前选定的 Windows PATH 中，无需重复添加。",
        "All detected bin directories are already present in the selected Windows PATH."
      );
    }
    if (btnAddPath) btnAddPath.disabled = true;
  } else {
    if (envSum) {
      envSum.className = "pill pill-warn";
      envSum.textContent = tl(`待写入 ${targetDirs.length} 个目录`, `${targetDirs.length} Dir(s) to Add`);
    }
    if (pendBox) {
      pendBox.innerHTML = `<strong>${tl("将自动追加以下目录：", "Directories to append:")}</strong><br>${targetDirs.map(escHtml).join("<br>")}`;
    }
    if (btnAddPath) btnAddPath.disabled = false;
  }

  const saveBtn = $("btnToolchainSaveCfg");
  if (saveBtn) saveBtn.disabled = !tc.tools.some((t) => t.found);

  const procBtn = $("btnToolchainProceed");
  if (procBtn) {
    procBtn.classList.toggle("hidden", !toolchainState.pendingRunner);
    procBtn.disabled = false;
  }
}

async function refreshToolchainStatus() {
  const inspected = await rpc("toolchain.inspect", { includeRegistryPath: true });
  toolchainState.inspected = inspected;
  renderToolchainButton();
  if (!$("toolchainModal")?.classList.contains("hidden")) renderToolchainModal();
  return inspected;
}

async function openToolchainModal({ mode = "all", pendingRunner = null, scanNote = "" } = {}) {
  toolchainState.pendingMode = mode;
  toolchainState.pendingRunner = pendingRunner;
  toolchainState.scanNote = scanNote;
  $("toolchainModal")?.classList.remove("hidden");
  try {
    await refreshToolchainStatus();
  } catch (e) {
    if (/未知 RPC 方法|toolchain\.inspect/i.test(String(e?.message || e))) {
      const banner = $("toolchainBanner");
      if (banner) {
        banner.className = "banner warn";
        banner.textContent = tl(
          "当前后台 Node 服务仍是更新前启动的旧进程，请完全关闭软件后重新打开 JellyfishTuner.exe。",
          "The running Node backend is from an older session. Please close and reopen JellyfishTuner.exe."
        );
      }
    } else {
      toastError(e);
    }
  }
}

function closeToolchainModal({ clearPending = true } = {}) {
  $("toolchainModal")?.classList.add("hidden");
  toolchainState.bannerOverride = null;
  if (clearPending) {
    toolchainState.pendingMode = null;
    toolchainState.pendingRunner = null;
  }
}

async function scanSelectedToolchainDir(dir) {
  const fallbackDir = toolchainState.inspected?.appRoot || "";
  const cleanDir = String(dir || "").trim() || fallbackDir;
  if (!cleanDir) {
    const msg = tl("路径为空，请先选择或输入非空工具链文件夹（未执行查找）。", "Folder path is empty; select a non-empty folder first.");
    toolchainState.bannerOverride = { level: "warn", text: `⚠ ${msg}` };
    toolchainState.scanNote = "";
    renderToolchainModal();
    showToast(tl("目录为空", "Empty Path"), msg, "warn", 3500);
    return { scan: { isEmptyDir: true, foundCount: 0, found: {} }, skippedEmpty: true };
  }
  $("inpToolchainScanDir").value = cleanDir;
  const res = await rpc("toolchain.scan", { dir: cleanDir, existing: toolchainState.overridePaths });
  if (res.scan.isEmptyDir && !res.scan.timedOut && !res.scan.truncated) {
    const warnMsg = tl(
      `所选文件夹为空（${res.scan.rootDir} 内没有任何文件），已跳过查找。`,
      `Selected folder is empty (${res.scan.rootDir}); scan skipped.`
    );
    toolchainState.bannerOverride = { level: "warn", text: `⚠ ${warnMsg}` };
    toolchainState.scanNote = warnMsg;
    renderToolchainButton();
    renderToolchainModal();
    showToast(tl("所选文件夹为空", "Selected Folder Is Empty"), tl("该目录不含任何文件，已跳过工具链查找", "No files in directory; scan skipped"), "warn", 4200);
    return { ...res, skippedEmpty: true };
  }
  toolchainState.bannerOverride = null;
  for (const [k, v] of Object.entries(res.scan.found || {})) {
    if (v) toolchainState.overridePaths[k] = v;
  }
  toolchainState.inspected = res.inspected;
  const scan = res.scan || {};
  if (scan.timedOut) {
    toolchainState.scanNote = tl(
      `扫描超时（已遍历 ${scan.visitedDirs} 个目录 / ${scan.elapsedMs || "?"} ms），已自动停止；请改选更具体的工具链目录。`,
      `Scan timed out (${scan.visitedDirs} folders / ${scan.elapsedMs || "?"} ms) and stopped; pick a more specific toolchain folder.`
    );
  } else if (scan.truncated) {
    toolchainState.scanNote = tl(
      `已扫描 ${scan.rootDir}（遍历 ${scan.visitedDirs} 个目录，达到上限后停止），本次识别到 ${scan.foundCount} 项工具。`,
      `Scanned ${scan.rootDir} (${scan.visitedDirs} folders, stopped at limit); detected ${scan.foundCount} tool(s).`
    );
  } else {
    toolchainState.scanNote = tl(
      `已扫描 ${scan.rootDir}（遍历 ${scan.visitedDirs} 个目录），本次识别到 ${scan.foundCount} 项工具。`,
      `Scanned ${scan.rootDir} (${scan.visitedDirs} folders); detected ${scan.foundCount} tool(s).`
    );
  }
  renderToolchainButton();
  renderToolchainModal();
  return res;
}

async function runWithToolchainGate({ mode = "all", btn, busyText, title, fn }) {
  let tc = null;
  try {
    tc = await refreshToolchainStatus();
  } catch (e) {
    if (/未知 RPC 方法|toolchain\.inspect/i.test(String(e?.message || e))) {
      appendLog(tl("检测到旧版后端进程，跳过工具链预检并直接执行操作（重启上位机可启用新后端）。", "Stale backend process detected; skipping pre-check (restart app to enable)."), "warn");
      await withBusy(btn, busyText, title, fn);
      return;
    }
    toastError(e);
    return;
  }
  try {
    const missingList = getMissingToolsForMode(tc, mode);
    if (missingList.length > 0) {
      const names = missingList.map((x) => x.exeName || x.id).join(", ");
      appendLog(`工具链检测警告 (${mode}): 缺少 ${names}，仍继续执行操作；可在【工具链检查】中配置。`, "warn");
      showToast(
        tl("工具链缺失警告", "Toolchain Warning"),
        tl(`缺少: ${names}；将继续尝试执行`, `Missing: ${names}; continuing anyway`),
        "warn",
        4500
      );
    } else if (tc.configNeedsSync) {
      try {
        const applied = await rpc("toolchain.applyConfig", { paths: tc.effectiveMap });
        toolchainState.inspected = applied.inspected;
        renderToolchainButton();
      } catch { /* non-fatal config sync */ }
    }
    await withBusy(btn, busyText, title, fn);
  } catch (e) {
    toastError(e);
  }
}

$("btnToolchainStatus")?.addEventListener("click", () => {
  openToolchainModal({ mode: "all", pendingRunner: null });
});
$("btnCloseToolchain")?.addEventListener("click", () => closeToolchainModal({ clearPending: true }));
$("toolchainModal")?.addEventListener("click", (e) => {
  if (e.target === $("toolchainModal")) closeToolchainModal({ clearPending: true });
});
$("selToolchainPathScope")?.addEventListener("change", renderToolchainModal);
$("btnRefreshToolchain")?.addEventListener("click", () => withBusy($("btnRefreshToolchain"), "⏳", tl("重新探测工具链", "Re-detect Toolchain"), async () => {
  toolchainState.overridePaths = {};
  toolchainState.scanNote = "";
  toolchainState.bannerOverride = null;
  await refreshToolchainStatus();
  showToast(tl("工具链状态已刷新", "Toolchain Refreshed"), "", "ok", 1800);
}));
$("btnBrowseToolchainDir")?.addEventListener("click", () => withBusy($("btnBrowseToolchainDir"), "⏳", tl("选择本地文件夹", "Select Local Folder"), async () => {
  const pick = await rpc("toolchain.browseFolder", { initialDir: $("inpToolchainScanDir")?.value || "" });
  if (pick.canceled || !pick.path) {
    showToast(tl("已取消选择", "Canceled"), "", "info", 1800);
    return;
  }
  const res = await scanSelectedToolchainDir(pick.path);
  if (res.skippedEmpty) return;
  showToast(
    res.scan.foundCount > 0 ? tl("文件夹扫描完成", "Folder Scan Complete") : tl("未发现匹配工具", "No Matching Tools Found"),
    res.scan.foundCount > 0
      ? tl(`已识别 ${res.scan.foundCount} 项工具`, `Found ${res.scan.foundCount} tool(s)`)
      : tl("该目录下未找到 cmake / ninja / arm-none-eabi / openocd", "No toolchain binaries found under this directory"),
    res.scan.foundCount > 0 ? "ok" : "warn",
    3600
  );
}));
$("btnScanToolchainDir")?.addEventListener("click", () => withBusy($("btnScanToolchainDir"), "⏳", tl("扫描指定文件夹", "Scan Folder"), async () => {
  const res = await scanSelectedToolchainDir($("inpToolchainScanDir")?.value);
  if (res.skippedEmpty) return;
  showToast(
    res.scan.foundCount > 0 ? tl("目录扫描完成", "Folder Scan Complete") : tl("未发现匹配工具", "No Matching Tools Found"),
    `${res.scan.rootDir} · ${res.scan.foundCount} ${tl("项", "found")}`,
    res.scan.foundCount > 0 ? "ok" : "warn",
    3200
  );
}));
$("inpToolchainScanDir")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("btnScanToolchainDir")?.click();
});
$("btnToolchainSaveCfg")?.addEventListener("click", () => withBusy($("btnToolchainSaveCfg"), "⏳", tl("保存工具链配置", "Save Toolchain Paths"), async () => {
  const paths = collectFoundPathsMap(toolchainState.inspected);
  const res = await rpc("toolchain.applyConfig", { paths });
  toolchainState.overridePaths = {};
  toolchainState.inspected = res.inspected;
  renderToolchainButton();
  renderToolchainModal();
  renderStatus(await rpc("status.get"));
  const savedCount = Object.keys(res.savedPatch || {}).length;
  showToast(
    savedCount > 0 ? tl("工具链路径已保存", "Toolchain Paths Saved") : tl("无需写入外部工具路径", "No External Tool Paths Needed"),
    savedCount > 0 ? tl("已写入 config.json 并同步生效", "Saved to config.json") : tl("上位机内置 OpenOCD 已自动生效", "Bundled OpenOCD is already active"),
    "ok",
    2800
  );
}));
$("btnToolchainAddPath")?.addEventListener("click", () => withBusy($("btnToolchainAddPath"), tl("⏳ 写入中...", "⏳ Updating..."), tl("写入 Windows 环境变量", "Configure Windows PATH"), async () => {
  const tc = toolchainState.inspected;
  if (!tc) return;
  const scope = $("selToolchainPathScope")?.value || "user";
  const paths = collectFoundPathsMap(tc);
  const dirs = scope === "machine" ? tc.dirsMissingFromMachinePath : tc.dirsMissingFromUserPath;
  await rpc("toolchain.applyConfig", { paths });
  const res = await rpc("toolchain.addToPath", { dirs, scope });
  toolchainState.overridePaths = {};
  toolchainState.inspected = res.inspected;
  renderToolchainButton();
  renderToolchainModal();
  const addedCnt = (res.added || []).length;
  showToast(
    tl("环境变量配置成功", "Windows PATH Updated"),
    addedCnt > 0
      ? tl(`已安全写入 ${addedCnt} 个目录至${scope === "machine" ? "系统" : "用户"} PATH`, `Added ${addedCnt} folder(s) to ${scope} PATH`)
      : tl("所选目录已在环境变量中", "All folders were already in PATH"),
    "ok",
    4200
  );
}));
$("btnToolchainProceed")?.addEventListener("click", async () => {
  const runner = toolchainState.pendingRunner;
  const tc = toolchainState.inspected;
  if (!runner || !tc) return;
  const paths = collectFoundPathsMap(tc);
  if (Object.keys(paths).length > 0) {
    const res = await rpc("toolchain.applyConfig", { paths });
    toolchainState.overridePaths = {};
    toolchainState.inspected = res.inspected;
    renderToolchainButton();
  }
  closeToolchainModal({ clearPending: true });
  await runner();
});
document.querySelectorAll("[data-lang-opt]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const lang = btn.dataset.langOpt;
    applyLanguageChange(lang);
    rpc("config.savePreferences", { defaultLang: lang }).catch(() => {});
    showToast(
      lang === "en" ? "Language Switched to English" : "已切换为简体中文",
      lang === "en" ? "UI labels updated & saved as default" : "界面文本已同步切换并设为默认启动语言",
      "ok",
      2200
    );
  });
});
$("rngFontSize")?.addEventListener("input", (e) => {
  state.autoFontSize = false;
  try { localStorage.setItem(FONT_AUTO_KEY, "0"); } catch {}
  syncAutoFontBtn();
  applyFontSizePx(Number(e.target.value), { save: true, redraw: true });
});
$("btnFontAuto")?.addEventListener("click", () => {
  state.autoFontSize = true;
  try { localStorage.setItem(FONT_AUTO_KEY, "1"); localStorage.removeItem(FONT_SIZE_KEY); } catch {}
  const autoPx = computeAutoFontSizePx();
  applyFontSizePx(autoPx, { save: false, redraw: true });
  syncAutoFontBtn();
  showToast(tl("已启用屏幕自适应字号", "Auto Display Scale Enabled"), `${autoPx} px`, "ok", 1800);
});
document.querySelectorAll("[data-font-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.autoFontSize = false;
    try { localStorage.setItem(FONT_AUTO_KEY, "0"); } catch {}
    syncAutoFontBtn();
    const px = Number(btn.dataset.fontPreset);
    applyFontSizePx(px, { save: true, redraw: true });
    showToast(tl("字体大小已调整", "Font Size Updated"), `${px} px`, "ok", 1800);
  });
});
document.querySelectorAll("[data-ui-mode-opt]").forEach((btn) => {
  btn.addEventListener("click", () => {
    // Topbar switch toggles the current session only; default launch edition is configured in Settings.
    setUiMode(btn.dataset.uiModeOpt, { save: false, notify: true });
  });
});
document.querySelectorAll("[data-default-mode-opt]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const nextDef = btn.dataset.defaultModeOpt === "youth" ? "youth" : "full";
    state.defaultUiMode = nextDef;
    setUiMode(nextDef, { save: true, notify: false });
    syncSettingsModalState();
    try {
      await rpc("config.savePreferences", { defaultUiMode: nextDef, startupConfigured: true });
      showToast(
        tl("默认启动版本已更新", "Default Launch Mode Saved"),
        nextDef === "youth"
          ? tl("后续启动将默认进入「青春版」，顶栏仍可临时切换", "Future launches default to Lite mode")
          : tl("后续启动将默认进入「完整版」，顶栏仍可临时切换", "Future launches default to Full mode"),
        "ok",
        2600
      );
    } catch (e) {
      toastError(e);
    }
  });
});

function syncStartupWizardUi() {
  document.querySelectorAll("[data-wiz-mode]").forEach((b) => b.classList.toggle("active", b.dataset.wizMode === state.wizDraft.mode));
  document.querySelectorAll("[data-wiz-lang]").forEach((b) => b.classList.toggle("active", b.dataset.wizLang === state.wizDraft.lang));
  document.querySelectorAll("[data-wiz-gh]").forEach((b) => b.classList.toggle("active", b.dataset.wizGh === state.wizDraft.gh));
}
function openStartupWizard(cfg = {}) {
  state.wizDraft = {
    mode: cfg.defaultUiMode === "youth" ? "youth" : (state.defaultUiMode || "full"),
    lang: cfg.defaultLang === "en" ? "en" : "zh",
    gh: cfg.skipGitHubLogin === false ? "login" : "skip",
  };
  syncStartupWizardUi();
  $("startupWizardModal")?.classList.remove("hidden");
}
document.querySelectorAll("[data-wiz-mode]").forEach((b) => {
  b.addEventListener("click", () => { state.wizDraft.mode = b.dataset.wizMode; syncStartupWizardUi(); });
});
document.querySelectorAll("[data-wiz-lang]").forEach((b) => {
  b.addEventListener("click", () => {
    state.wizDraft.lang = b.dataset.wizLang;
    applyLanguageChange(state.wizDraft.lang);
    syncStartupWizardUi();
  });
});
document.querySelectorAll("[data-wiz-gh]").forEach((b) => {
  b.addEventListener("click", () => { state.wizDraft.gh = b.dataset.wizGh; syncStartupWizardUi(); });
});
$("btnOpenStartupWizard")?.addEventListener("click", () => {
  closeSettingsModal();
  openStartupWizard(state.status?.config || {});
});
$("btnSaveStartupWizard")?.addEventListener("click", async () => {
  const { mode, lang, gh } = state.wizDraft;
  const skipGh = gh !== "login";
  state.defaultUiMode = mode;
  applyLanguageChange(lang);
  setUiMode(skipGh ? mode : "full", { save: true, notify: false });
  try {
    const st = await rpc("config.savePreferences", {
      defaultUiMode: mode,
      defaultLang: lang,
      skipGitHubLogin: skipGh,
      startupConfigured: true,
      openGitHubOnStart: false,
    });
    if (st) state.status = st;
  } catch (e) {
    toastError(e);
  }
  $("startupWizardModal")?.classList.add("hidden");
  if (!skipGh) {
    document.querySelector('.nav-item[data-tab="git"]')?.click();
    showToast(tl("启动配置已保存", "Startup Saved"), tl("已为你打开 GitHub 登录页", "Opened GitHub login page"), "ok", 2600);
  } else {
    showToast(tl("启动配置已保存", "Startup Saved"), mode === "youth" ? tl("已设为默认启动「青春版」", "Default launch: Lite Mode") : tl("已设为默认启动「完整版」", "Default launch: Full Mode"), "ok", 2600);
  }
  if (state.pendingUpdateModal && state.releaseUpdate?.hasUpdate) {
    state.pendingUpdateModal = false;
    openAppUpdateModal(state.releaseUpdate);
  }
});

// ==================== Zero-Login Release Update Checker & Global Modal ====================
function renderReleaseUpdateProgress(p) {
  const wrap = $("updProgressWrap");
  const txt = $("updProgressText");
  const pct = $("updProgressPct");
  const bar = $("updProgressBar");
  if (!wrap || !p) return;
  wrap.classList.remove("hidden");
  const percent = Math.max(0, Math.min(100, Number(p.percent) || 0));
  if (bar) bar.style.width = `${percent}%`;
  if (pct) pct.textContent = `${percent}%`;
  if (txt) {
    if (p.phase === "connecting") {
      txt.textContent = tl(`正在连接线路 ${p.route}...`, `Connecting ${p.route}...`);
    } else if (p.phase === "applying") {
      txt.textContent = tl("校验通过，正在自动覆盖并重启上位机...", "Verified! Applying update & restarting...");
    } else {
      const recMB = ((Number(p.received) || 0) / (1024 * 1024)).toFixed(1);
      const totMB = p.total > 0 ? ` / ${(p.total / (1024 * 1024)).toFixed(1)} MB` : " MB";
      const spd = p.speedMBs > 0 ? ` · ${p.speedMBs.toFixed(2)} MB/s` : "";
      txt.textContent = tl(`通过 ${p.route} 下载中: ${recMB}${totMB}${spd}`, `Downloading via ${p.route}: ${recMB}${totMB}${spd}`);
    }
  }
}

function openAppUpdateModal(rel) {
  const modal = $("appUpdateModal");
  if (!modal || !rel) return;
  state.releaseUpdate = rel;
  if ($("updModalTitle")) $("updModalTitle").textContent = tl("发现上位机新版本", "Update Available");
  if ($("updVersionPill")) $("updVersionPill").textContent = `v${rel.currentVersion} → ${rel.latestTag}`;
  if ($("updSourcePill")) $("updSourcePill").textContent = rel.source || "release";
  if ($("updPromptDesc")) {
    $("updPromptDesc").textContent = tl(
      `检测到 GitHub Releases 已发布 ${rel.latestTag}（当前 v${rel.currentVersion}），是否立即更新？以下方式均无需登录 GitHub：`,
      `Release ${rel.latestTag} is available (current v${rel.currentVersion}). Update now using a recommended option (no GitHub login required):`
    );
  }
  const chBox = $("updChangelogBox");
  if (chBox) {
    if (rel.notes && rel.notes.trim()) {
      chBox.textContent = rel.notes.trim().slice(0, 700);
      chBox.classList.remove("hidden");
    } else {
      chBox.classList.add("hidden");
    }
  }
  const canGitPull = Boolean(rel.isGitRepo && gitState.auth?.loggedIn);
  if ($("updOpt1Title")) $("updOpt1Title").textContent = tl("推荐 · 免梯子镜像一键自动更新", "Recommended · Fast Mirror Auto-Update");
  if ($("updOpt1Tag")) $("updOpt1Tag").textContent = tl("推荐 · 免梯子", "Recommended");
  if ($("updOpt1Desc")) {
    $("updOpt1Desc").textContent = tl(
      "自动通过 gh-proxy.com / ghproxy.net 加速通道（失败自动回退直连）下载最新包，保留配置与登录态，自动覆盖重启。",
      "Downloads via gh-proxy.com / ghproxy.net (fallback to direct), keeps your config & login, then auto-restarts."
    );
  }
  if ($("btnUpdMirrorZip")) $("btnUpdMirrorZip").textContent = tl("一键更新并重启", "Update & Restart");
  if ($("updOpt2Title")) {
    $("updOpt2Title").textContent = canGitPull
      ? tl("Git 源码模式增量拉取（仅下载改动文件）", "Git Fast Incremental Pull")
      : tl("GitHub 官方直连下载更新", "Direct GitHub Download Update");
  }
  if ($("updOpt2Tag")) $("updOpt2Tag").textContent = canGitPull ? tl("KB级秒更", "Delta") : tl("备选·有梯子", "Direct");
  if ($("updOpt2Desc")) {
    $("updOpt2Desc").textContent = canGitPull
      ? tl("当前是 Git 仓库且已登录 GitHub，拉取 Host_Win 分支增量更新速度最快，并自动重启。", "Current directory is a Git repo with login; pulls only changed files on Host_Win and restarts.")
      : tl("适合网络直连 GitHub 畅通或开启代理的用户，下载后自动保留配置覆盖重启。", "Best if GitHub direct access is fast on your network; keeps config and restarts automatically.");
  }
  if ($("btnUpdDirectOrGit")) $("btnUpdDirectOrGit").textContent = canGitPull ? tl("Git 增量更新", "Git Pull") : tl("直连更新", "Direct Update");
  if ($("btnUpdSetupMirror")) $("btnUpdSetupMirror").textContent = tl("下载 Setup.exe", "Download Setup.exe");
  if ($("btnUpdOpenPage")) $("btnUpdOpenPage").textContent = tl("打开发布页 ↗", "Releases Page ↗");
  if ($("btnUpdSkip")) $("btnUpdSkip").textContent = tl(`跳过 ${rel.latestTag}`, `Skip ${rel.latestTag}`);
  if ($("btnUpdLater")) $("btnUpdLater").textContent = tl("稍后提醒", "Remind Later");
  $("updProgressWrap")?.classList.add("hidden");
  modal.classList.remove("hidden");
}

function closeAppUpdateModal() {
  if (state.releaseUpdateBusy) return;
  $("appUpdateModal")?.classList.add("hidden");
}

async function checkReleaseUpdateOnStartup({ showModalIfNew = true, manual = false } = {}) {
  try {
    const rel = await rpc("release.checkUpdate");
    state.releaseUpdate = rel;
    renderHostVersionDisplay();
    if (!rel || !rel.ok) {
      if (manual) showToast(tl("检查更新失败", "Update Check Failed"), rel?.error || "", "warn", 4500);
      return rel;
    }
    if (rel.hasUpdate) {
      const skipped = state.status?.config?.skippedReleaseTag || "";
      const wizOpen = $("startupWizardModal") && !$("startupWizardModal").classList.contains("hidden");
      if (showModalIfNew && (manual || skipped !== rel.latestTag)) {
        if (wizOpen) {
          state.pendingUpdateModal = true;
        } else {
          openAppUpdateModal(rel);
        }
      }
      if (showModalIfNew && skipped !== rel.latestTag && !wizOpen) {
        showToast(
          tl(`发现新版本 ${rel.latestTag}`, `Update ${rel.latestTag} Available`),
          tl("点击左侧版本号或弹窗选择免梯子推荐更新方式", "Click sidebar version or prompt for recommended update"),
          "warn",
          5500
        );
      }
    } else if (manual) {
      showToast(tl("当前已是最新版本", "Up to Date"), `v${rel.currentVersion} (${rel.source})`, "ok", 2800);
    }
    return rel;
  } catch (e) {
    if (manual) toastError(e);
    return null;
  }
}

async function triggerReleaseZipUpdate(mode) {
  const rel = state.releaseUpdate;
  if (!rel?.latestTag || state.releaseUpdateBusy) return;
  state.releaseUpdateBusy = true;
  const setBtns = (dis) => {
    ["btnUpdMirrorZip", "btnUpdDirectOrGit", "btnUpdLater", "btnUpdSkip", "btnUpdClose"].forEach((id) => {
      if ($(id)) $(id).disabled = dis;
    });
  };
  setBtns(true);
  renderReleaseUpdateProgress({ phase: "connecting", route: mode === "direct" ? "github-direct" : "gh-proxy.com", percent: 2 });
  try {
    const res = await rpc("release.downloadAndApply", {
      tag: rel.latestTag,
      zipName: rel.zipName || "",
      mode,
    });
    renderReleaseUpdateProgress({ phase: "applying", route: res.route, received: res.bytes, total: res.bytes, percent: 100 });
    showToast(tl("下载完成，正在自动重启更新", "Update Ready — Restarting"), `${rel.latestTag} (${res.route})`, "ok", 4500);
  } catch (e) {
    state.releaseUpdateBusy = false;
    setBtns(false);
    $("updProgressWrap")?.classList.add("hidden");
    toastError(e);
  }
}

$("btnUpdClose")?.addEventListener("click", closeAppUpdateModal);
$("btnUpdLater")?.addEventListener("click", () => {
  closeAppUpdateModal();
  if (state.releaseUpdate?.hasUpdate) {
    showBanner(
      tl(`发现上位机新版本 ${state.releaseUpdate.latestTag}（当前 v${state.releaseUpdate.currentVersion}），点击左侧版本号选择推荐更新方式。`, `Update ${state.releaseUpdate.latestTag} available (current v${state.releaseUpdate.currentVersion}). Click version in sidebar to update.`),
      "warn"
    );
  }
});
$("btnUpdSkip")?.addEventListener("click", async () => {
  const tag = state.releaseUpdate?.latestTag || "";
  if (tag) {
    try {
      const st = await rpc("config.savePreferences", { skippedReleaseTag: tag });
      if (st) state.status = st;
      showToast(tl(`已跳过 ${tag}`, `Skipped ${tag}`), tl("后续有更高版本时仍会自动提醒", "You will still be notified for newer versions"), "info", 2800);
    } catch (e) { toastError(e); }
  }
  closeAppUpdateModal();
});
$("btnUpdMirrorZip")?.addEventListener("click", () => triggerReleaseZipUpdate("mirror"));
$("btnUpdDirectOrGit")?.addEventListener("click", async () => {
  const rel = state.releaseUpdate;
  if (rel?.isGitRepo && gitState.auth?.loggedIn) {
    try {
      state.releaseUpdateBusy = true;
      renderReleaseUpdateProgress({ phase: "applying", route: "git-pull", percent: 75 });
      const res = await rpc("host.pullAndRestart", { autoStash: true });
      if (!res.updated) {
        state.releaseUpdateBusy = false;
        $("updProgressWrap")?.classList.add("hidden");
        showToast(tl("本地源码已是最新", "Already Up to Date"), res.message || "", "ok", 2800);
        return;
      }
      renderReleaseUpdateProgress({ phase: "applying", route: "git-pull", percent: 100 });
      showToast(tl("Git 增量更新完成，正在重启", "Git Update Ready — Restarting"), `${res.prevHead} → ${res.afterHead}`, "ok", 4000);
    } catch (e) {
      state.releaseUpdateBusy = false;
      $("updProgressWrap")?.classList.add("hidden");
      toastError(e);
    }
    return;
  }
  return triggerReleaseZipUpdate("direct");
});
$("btnUpdSetupMirror")?.addEventListener("click", async () => {
  const u = state.releaseUpdate?.routes?.setupMirror || state.releaseUpdate?.routes?.setupDirect;
  if (!u) return;
  try { await rpc("release.openUrl", { url: u }); } catch (e) { toastError(e); }
});
$("btnUpdOpenPage")?.addEventListener("click", async () => {
  const u = state.releaseUpdate?.releaseUrl || state.releaseUpdate?.releasesPageUrl || "https://github.com/CwaysY/Jellyfish_Tuner/releases/latest";
  try { await rpc("release.openUrl", { url: u }); } catch (e) { toastError(e); }
});
$("sideHostUpdate")?.addEventListener("click", async (e) => {
  e.stopPropagation();
  if (state.releaseUpdate?.hasUpdate) {
    openAppUpdateModal(state.releaseUpdate);
    return;
  }
  showToast(tl("检查更新中...", "Checking Updates..."), tl("正在通过免梯子通道探测最新版本", "Probing latest release..."), "info", 2000);
  await checkReleaseUpdateOnStartup({ showModalIfNew: true, manual: true });
});
let brandJellyWiggleTimer = 0;
$("brandJellyLogo")?.addEventListener("dblclick", () => {
  const logo = $("brandJellyLogo");
  if (!logo) return;
  if (brandJellyWiggleTimer) {
    clearTimeout(brandJellyWiggleTimer);
    brandJellyWiggleTimer = 0;
  }
  logo.classList.remove("is-wiggling");
  void logo.offsetWidth;
  logo.classList.add("is-wiggling");
  brandJellyWiggleTimer = setTimeout(() => {
    logo.classList.remove("is-wiggling");
    brandJellyWiggleTimer = 0;
  }, 1180);
});
function initFramelessWindowControls() {
  const isFrameless = Boolean(window.__JFT_FRAMELESS_HOST__ && window.chrome?.webview?.postMessage);
  document.body.classList.toggle("is-frameless-host", isFrameless);
  if (!isFrameless) return;

  const post = (msg) => {
    try { window.chrome.webview.postMessage(msg); } catch {}
  };
  const setMaxIcon = (maximized) => {
    const icon = $("winMaxIcon");
    if (!icon) return;
    icon.innerHTML = maximized
      ? '<rect x="1.6" y="3.2" width="7.0" height="7.0" rx="0.8"/><path d="M3.4 3.2V2.2a0.8 0.8 0 0 1 0.8-0.8h5.6a0.8 0.8 0 0 1 0.8 0.8v5.6a0.8 0.8 0 0 1-0.8 0.8h-1.2"/>'
      : '<rect x="1.8" y="1.8" width="8.4" height="8.4" rx="1"/>';
  };

  window.chrome.webview.addEventListener("message", (ev) => {
    let data = ev.data;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch { return; }
    }
    if (data && data.type === "winState") {
      setMaxIcon(Boolean(data.maximized));
    }
  });
  post("win:queryState");

  $("btnWinMin")?.addEventListener("click", () => post("win:minimize"));
  $("btnWinMax")?.addEventListener("click", () => post("win:toggleMaximize"));
  $("btnWinClose")?.addEventListener("click", () => post("win:close"));

  const topbar = $("appTopbar");
  const isInteractive = (el) => Boolean(el?.closest("button, select, input, textarea, a, label, .seg-switch, .brand-logo, .pill"));
  topbar?.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || isInteractive(e.target)) return;
    post("win:drag");
  });
  topbar?.addEventListener("dblclick", (e) => {
    if (isInteractive(e.target)) return;
    post("win:toggleMaximize");
  });
}

$("btnTopSidebarToggle")?.addEventListener("click", () => {
  setSidebarCollapsed(!state.sidebarCollapsed, { save: true });
});
$("btnToggleSidebar")?.addEventListener("click", () => {
  setSidebarCollapsed(!state.sidebarCollapsed, { save: true });
});
$("btnSideMiniRing")?.addEventListener("click", (e) => {
  e.stopPropagation();
  if (state.taskHudMeta) openTaskHud();
});
$("sideTaskWidget")?.addEventListener("click", () => {
  if (state.taskHudMeta) openTaskHud();
});
$("btnTaskHudMinimize")?.addEventListener("click", () => closeTaskHud({ minimize: true }));
$("btnTaskHudAbort")?.addEventListener("click", () => withBusy($("btnTaskHudAbort"), tl("⏳ 中止中...", "⏳ Aborting..."), tl("中止当前标定任务", "Abort Active Task"), async () => {
  await rpc("calib.abort");
  showToast(tl("已发送中止信号", "Abort Sent"), tl("正在安全恢复原始状态", "Safely restoring state"), "warn");
}));
$("youthCommGrid")?.addEventListener("click", (e) => {
  const actBtn = e.target.closest("[data-youth-act]");
  if (!actBtn || actBtn.disabled) return;
  const act = actBtn.dataset.youthAct;
  if (act === "dual-test") $("btnTestDualComm")?.click();
  else if (act === "pc-test") $("btnTestPcComm")?.click();
  else if (act === "reset-fails") $("btnResetCommFails")?.click();
});
$("btnResetSettings")?.addEventListener("click", () => {
  try {
    localStorage.removeItem(FONT_STORAGE_KEY);
    localStorage.removeItem(FONT_SIZE_KEY);
    localStorage.removeItem(FONT_AUTO_KEY);
    localStorage.removeItem(UI_MODE_KEY);
    localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
  } catch {}
  state.autoFontSize = true;
  if (state.detectedFonts) applyUiFontPreference("auto", state.detectedFonts);
  applyFontSizePx(computeAutoFontSizePx(), { save: false, redraw: true });
  syncAutoFontBtn();
  setUiMode("full", { save: false, notify: false });
  setSidebarCollapsed(window.innerWidth > 0 && window.innerWidth < 1100, { save: false });
  applyLanguageChange("zh");
  showToast("已恢复默认显示设置", "简体中文 · 自动屏幕字号 · 完整版 · 自动系统字体", "ok", 2200);
});

(async function init() {
  try {
    initFramelessWindowControls();
    applyI18nToDom();
    initSystemFonts();
    initDisplayAndModeControls();
    syncSettingsModalState();
    syncUpdateControlsLabel();
    renderCalibBoardVisibility(state.board);
    renderYouthDashboard();
    const initSt = await rpc("status.get");
    const initCfg = initSt?.config || {};
    if (initCfg.defaultLang === "en" || initCfg.defaultLang === "zh") {
      applyLanguageChange(initCfg.defaultLang);
    }
    if (initCfg.defaultUiMode === "youth" || initCfg.defaultUiMode === "full") {
      state.defaultUiMode = initCfg.defaultUiMode;
      setUiMode(initCfg.defaultUiMode, { save: false, notify: false });
    }
    syncSettingsModalState();
    renderStatus(initSt);
    if (!initCfg.startupConfigured) {
      openStartupWizard(initCfg);
    } else if (initCfg.openGitHubOnStart && !initCfg.skipGitHubLogin) {
      setUiMode("full", { save: false, notify: false });
      document.querySelector('.nav-item[data-tab="git"]')?.click();
      rpc("config.savePreferences", { openGitHubOnStart: false }).catch(() => {});
    }
    refreshToolchainStatus().catch(() => {});
    // Always check latest GitHub Release on first entry, regardless of GitHub login status
    checkReleaseUpdateOnStartup({ showModalIfNew: true }).catch(() => {});
    await refreshBackups();
    await refreshComList();
    await refreshGitAuth().catch(() => {});
    startEvents();
    let focusSyncTimer = null;
    const syncOnWindowFocus = () => {
      if (document.visibilityState === "hidden") return;
      if (focusSyncTimer) clearTimeout(focusSyncTimer);
      focusSyncTimer = setTimeout(async () => {
        focusSyncTimer = null;
        try { renderStatus(await rpc("status.get")); } catch {}
      }, 150);
    };
    window.addEventListener("focus", syncOnWindowFocus);
    document.addEventListener("visibilitychange", syncOnWindowFocus);
  } catch (e) {
    appendLog(`初始化异常: ${e.message}`, "error");
  }
})();
