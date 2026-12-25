// JellyCore: ultra-portable, profile-driven Youth/Lite Edition SWD monitoring engine.
// Monitors ANY robot's actual motors (DM / DJI / custom structs, pointers or direct instances),
// external IMUs, CAN bus ESR counters, and custom communication links purely from robot.profile.json.
"use strict";

const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const { OpenOcdSession, scanProbes, listOpenOcdProcesses, killOwnedOpenOcd } = require("./openocd_client");
const toolchainMgr = require("./toolchain_manager");
const { decodeFwIdentity } = require("./elf_inspector");
const {
  isRamAddr,
  resolveProfileExpressions,
  validateProfile,
  TARGET_PRESETS,
} = require("./profile_scanner");

const ROOT_DIR = path.resolve(__dirname, "..");
const PROFILES_DIR = path.join(ROOT_DIR, "profiles");
const CORE_VERSION = (() => {
  try { return fs.readFileSync(path.join(ROOT_DIR, "VERSION"), "utf8").trim(); } catch { return "0.1.0"; }
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DM_STATE_TEXT = {
  0x00: "失能",
  0x01: "使能",
  0x08: "超压",
  0x09: "欠压",
  0x0a: "过流",
  0x0b: "MOS过温",
  0x0c: "线圈过温",
  0x0d: "通讯丢失",
  0x0e: "过载",
};

const DEFAULT_MOTOR_TYPE_NAMES = {
  0: "NONE",
  1: "GM6020_V",
  2: "GM6020_C",
  3: "M3508",
  4: "M2006",
  5: "LK9025",
  6: "HT04",
  7: "DM8009",
  8: "DM4310",
  9: "DM4340",
};

function decodeCanEsrWord(esr) {
  if (!Number.isInteger(esr)) return null;
  const u = esr >>> 0;
  const rec = (u >>> 24) & 0xff;
  const tec = (u >>> 16) & 0xff;
  const lec = (u >>> 4) & 0x7;
  const lecNames = ["NONE", "STUFF", "FORM", "ACK", "BIT_REC", "BIT_DOM", "CRC", "SW"];
  return { raw: u, tec, rec, lec, lecName: lecNames[lec] || String(lec), boff: (u >>> 2) & 1, epvf: (u >>> 1) & 1, ewgf: u & 1 };
}

function resolveProfileElfPath(profile) {
  if (!profile || !profile.elfPath) return "";
  if (path.isAbsolute(profile.elfPath)) return profile.elfPath;
  return path.resolve(ROOT_DIR, profile.elfPath);
}

function loadProfileFromDisk(profileId) {
  const safe = String(profileId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safe) throw new Error("无效的 Profile ID");
  const fp = path.join(PROFILES_DIR, `${safe}.profile.json`);
  if (!fs.existsSync(fp)) throw new Error(`找不到 Profile: ${fp}`);
  const raw = fs.readFileSync(fp, "utf8").replace(/^\uFEFF/, "");
  const p = JSON.parse(raw);
  return { ...p, id: p.id || safe, _filePath: fp };
}

function listProfiles() {
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
  const files = fs.readdirSync(PROFILES_DIR).filter((f) => f.endsWith(".profile.json"));
  const out = [];
  for (const f of files.sort()) {
    try {
      const raw = fs.readFileSync(path.join(PROFILES_DIR, f), "utf8").replace(/^\uFEFF/, "");
      const p = JSON.parse(raw);
      const id = p.id || f.replace(/\.profile\.json$/i, "");
      const absElf = resolveProfileElfPath(p);
      out.push({
        id,
        name: p.name || id,
        description: p.description || "",
        board: p.board || "",
        targetCfg: p.targetCfg || "target/stm32f4x.cfg",
        elfPath: p.elfPath || "",
        elfExists: Boolean(absElf && fs.existsSync(absElf)),
        motorCount: (p.motors || []).length,
        imuCount: (p.imus || []).length,
        commCount: (p.commChecks || []).length,
      });
    } catch {}
  }
  return out;
}

function saveProfileToDisk(profile) {
  if (!profile || typeof profile !== "object") throw new Error("Profile 对象无效");
  const id = String(profile.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!id) throw new Error("请填写有效的 Profile ID（字母/数字/下划线）");
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
  const clean = {
    schemaVersion: 1,
    id,
    name: String(profile.name || id).trim(),
    description: String(profile.description || "").trim(),
    board: String(profile.board || "").trim().toUpperCase(),
    targetCfg: /^target\/[a-zA-Z0-9_.-]+\.cfg$/.test(String(profile.targetCfg || "")) ? profile.targetCfg : "target/stm32f4x.cfg",
    elfPath: String(profile.elfPath || "").trim(),
    identityExpr: String(profile.identityExpr || "").trim() || null,
    canEsr: profile.canEsr && typeof profile.canEsr === "object" ? profile.canEsr : {},
    canBuses: Array.isArray(profile.canBuses) ? profile.canBuses : [],
    groups: Array.isArray(profile.groups) ? profile.groups : [],
    motors: Array.isArray(profile.motors) ? profile.motors : [],
    imus: Array.isArray(profile.imus) ? profile.imus : [],
    commChecks: Array.isArray(profile.commChecks) ? profile.commChecks : [],
    structAdapters: profile.structAdapters && typeof profile.structAdapters === "object" ? profile.structAdapters : {},
    updatedAt: new Date().toISOString(),
  };
  const fp = path.join(PROFILES_DIR, `${id}.profile.json`);
  fs.writeFileSync(fp, JSON.stringify(clean, null, 2), "utf8");
  return clean;
}

function deleteProfileFromDisk(profileId) {
  const safe = String(profileId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safe) throw new Error("无效的 Profile ID");
  const fp = path.join(PROFILES_DIR, `${safe}.profile.json`);
  if (!fs.existsSync(fp)) throw new Error(`找不到 Profile: ${safe}`);
  fs.unlinkSync(fp);
  return { ok: true, id: safe };
}

function buildCoreMotorsSnapshot(profile, raw, motorMeta, motorPtrs, connected) {
  const motors = [];
  for (const m of profile.motors || []) {
    const key = m.id || m.expr;
    const ptr = motorPtrs[key] || 0;
    const ready = isRamAddr(ptr);
    const meta = motorMeta[key] || {};
    const dTemp = raw[`m.${key}.daemon_temp`];
    const hasD = Number.isInteger(dTemp);
    const kind = m.kind || "generic";

    if (kind === "dm") {
      const state = raw[`m.${key}.state`];
      const online = connected && ready ? (hasD ? dTemp > 0 : (state !== undefined && state !== 0x0d)) : false;
      const mcuTypeCode = raw[`m.${key}.motor_type`] ?? meta.motorType ?? null;
      motors.push({
        id: key,
        expr: m.expr,
        label: m.label || m.expr,
        group: m.group || "motors",
        kind: "dm",
        ready,
        online,
        bus: meta.bus || "--",
        txId: meta.txId ?? null,
        rxId: meta.rxId ?? null,
        motorType: Number.isInteger(mcuTypeCode) ? (DEFAULT_MOTOR_TYPE_NAMES[mcuTypeCode] || `#${mcuTypeCode}`) : (m.structType || "DM"),
        state,
        stateText: state !== undefined ? (DM_STATE_TEXT[state] || `0x${state.toString(16)}`) : "--",
        stopFlag: raw[`m.${key}.stop_flag`],
        angleDeg: raw[`m.${key}.total_deg`] ?? raw[`m.${key}.single_deg`] ?? (Number.isFinite(raw[`m.${key}.pos`]) ? raw[`m.${key}.pos`] * 180 / Math.PI : null),
        singleDeg: raw[`m.${key}.single_deg`] ?? null,
        vel: raw[`m.${key}.vel`] ?? null,
        torque: raw[`m.${key}.torque`] ?? null,
        tRotor: raw[`m.${key}.t_rotor`] ?? null,
        tMos: raw[`m.${key}.t_mos`] ?? null,
        daemonTemp: dTemp ?? null,
        daemonReload: meta.reloadCount ?? null,
      });
    } else if (kind === "dji") {
      const spd = raw[`m.${key}.speed`];
      const setCur = raw[`m.${key}.set`];
      const stopFlag = raw[`m.${key}.stop_flag`];
      const online = connected && ready ? (hasD ? dTemp > 0 : Number.isFinite(raw[`m.${key}.ecd`])) : false;
      const stalled = Boolean(online && stopFlag === 1 && Number.isFinite(setCur) && Number.isFinite(spd) && Math.abs(setCur) >= 800 && Math.abs(spd) <= 5);
      const mcuTypeCode = raw[`m.${key}.motor_type`] ?? meta.motorType ?? null;
      motors.push({
        id: key,
        expr: m.expr,
        label: m.label || m.expr,
        group: m.group || "motors",
        kind: "dji",
        ready,
        online,
        stalled,
        bus: meta.bus || "--",
        txId: meta.txId ?? null,
        rxId: meta.rxId ?? null,
        motorType: Number.isInteger(mcuTypeCode) ? (DEFAULT_MOTOR_TYPE_NAMES[mcuTypeCode] || `#${mcuTypeCode}`) : (m.structType || "DJI"),
        stopFlag,
        speedRpm: spd ?? null,
        realCurrent: raw[`m.${key}.real_current`] ?? null,
        setCurrent: setCur ?? null,
        ecd: raw[`m.${key}.ecd`] ?? null,
        singleDeg: raw[`m.${key}.single_deg`] ?? null,
        tempC: raw[`m.${key}.temp`] ?? null,
        daemonTemp: dTemp ?? null,
        daemonReload: meta.reloadCount ?? null,
      });
    } else {
      const online = connected && ready ? (hasD ? dTemp > 0 : true) : false;
      motors.push({
        id: key,
        expr: m.expr,
        label: m.label || m.expr,
        group: m.group || "motors",
        kind: "generic",
        ready,
        online,
        bus: meta.bus || "--",
        txId: meta.txId ?? null,
        rxId: meta.rxId ?? null,
        motorType: m.structType || "Custom",
        angleDeg: raw[`m.${key}.total_deg`] ?? raw[`m.${key}.single_deg`] ?? null,
        vel: raw[`m.${key}.vel`] ?? raw[`m.${key}.speed`] ?? null,
        torque: raw[`m.${key}.torque`] ?? raw[`m.${key}.real_current`] ?? null,
        tempC: raw[`m.${key}.t_rotor`] ?? raw[`m.${key}.temp`] ?? null,
        daemonTemp: dTemp ?? null,
        daemonReload: meta.reloadCount ?? null,
      });
    }
  }
  return motors;
}

function buildCoreImuSnapshots(profile, raw, imuMeta, imuPtrs, trackers, connected, nowMs = Date.now()) {
  const out = [];
  for (const imu of profile.imus || []) {
    const key = imu.id || imu.expr;
    const ptr = imuPtrs[key] || 0;
    const ready = connected && isRamAddr(ptr);
    const meta = imuMeta[key] || {};
    const eulerSeq = imu.eulerSeqSym && Number.isInteger(raw[`imu.${key}.euler_seq`]) ? raw[`imu.${key}.euler_seq`] : null;
    const gyroSeq = imu.gyroSeqSym && Number.isInteger(raw[`imu.${key}.gyro_seq`]) ? raw[`imu.${key}.gyro_seq`] : null;
    const lastRxMs = Number.isInteger(raw[`imu.${key}.last_rx_ms`]) ? raw[`imu.${key}.last_rx_ms`] : null;
    const activeRaw = imu.activeModeSym && Number.isInteger(raw[`imu.${key}.active_mode`]) ? raw[`imu.${key}.active_mode`] : null;
    const activeMode = activeRaw === 1 ? "active" : activeRaw === 0 ? "polling" : null;

    if (!trackers[key]) trackers[key] = {};
    const tr = trackers[key];
    const trackSeq = (sKey, val) => {
      if (!Number.isInteger(val)) return { known: false, fresh: false, hz: null, initializing: false };
      const prev = tr[sKey];
      if (!prev) {
        tr[sKey] = { prev: val, lastAt: nowMs, winAt: nowMs, winVal: val, hz: null, advanced: false };
        return { known: true, fresh: val > 0, hz: null, initializing: val > 0 };
      }
      if (val !== prev.prev) {
        if (val > prev.prev) {
          prev.lastAt = nowMs;
          prev.advanced = true;
          const dt = nowMs - prev.winAt;
          if (dt >= 250) {
            prev.hz = Number((((val - prev.winVal) * 1000) / dt).toFixed(1));
            prev.winAt = nowMs;
            prev.winVal = val;
          }
        } else {
          prev.lastAt = nowMs; prev.winAt = nowMs; prev.winVal = val; prev.hz = null; prev.advanced = val > 0;
        }
        prev.prev = val;
      }
      const age = nowMs - prev.lastAt;
      return { known: true, fresh: val > 0 && age <= 350, hz: prev.hz, initializing: !prev.advanced && val > 0 && age <= 350 };
    };

    let online = false;
    let healthState = ready ? "online" : "standby";
    let eulerHz = null;
    let gyroHz = null;
    if (ready) {
      const ei = trackSeq("euler", eulerSeq);
      const gi = trackSeq("gyro", gyroSeq);
      const ri = trackSeq("rxMs", lastRxMs);
      eulerHz = ei.hz;
      gyroHz = gi.hz;
      if ((eulerSeq === 0 && gyroSeq === 0) || (eulerSeq === null && lastRxMs === 0)) {
        healthState = "no_data";
      } else if (ei.known && gi.known) {
        if (eulerSeq === 0) healthState = "euler_lost";
        else if (gyroSeq === 0) healthState = "gyro_lost";
        else if (ei.initializing || gi.initializing) healthState = "detecting";
        else if (!ei.fresh && !gi.fresh) healthState = "timeout";
        else if (!ei.fresh) healthState = "euler_lost";
        else if (!gi.fresh) healthState = "gyro_lost";
        else { online = true; healthState = activeMode || "online"; }
      } else if (ri.known) {
        if (lastRxMs === 0) healthState = "no_data";
        else if (ri.initializing) healthState = "detecting";
        else if (ri.fresh) { online = true; healthState = activeMode || "online"; }
        else healthState = "timeout";
      } else {
        // Basic INS_t without sequence counters — online if values are finite
        const hasVal = Number.isFinite(raw[`imu.${key}.pitch`]) || Number.isFinite(raw[`imu.${key}.yaw`]);
        online = hasVal;
        healthState = hasVal ? "online" : "no_data";
      }
    }

    out.push({
      id: key,
      expr: imu.expr,
      label: imu.label || imu.expr,
      kind: imu.kind || "ins_imu",
      ready,
      online,
      healthState,
      activeMode,
      bus: meta.bus || "--",
      txId: meta.txId ?? meta.canId ?? null,
      rxId: meta.rxId ?? meta.mstId ?? null,
      pitch: raw[`imu.${key}.pitch`] ?? null,
      roll: raw[`imu.${key}.roll`] ?? null,
      yaw: raw[`imu.${key}.yaw`] ?? null,
      yawTotal: raw[`imu.${key}.yaw_total`] ?? null,
      gyro: [
        raw[`imu.${key}.gyro_x`] ?? null,
        raw[`imu.${key}.gyro_y`] ?? null,
        raw[`imu.${key}.gyro_z`] ?? null,
      ],
      eulerHz,
      gyroHz,
      eulerSeq,
      gyroSeq,
      lastRxMs,
    });
  }
  return out;
}

class CoreEngine extends EventEmitter {
  constructor(configPath) {
    super();
    this.configPath = configPath;
    this.config = this._loadConfig();
    this.profile = null;
    this.resolved = null;
    this.session = null;
    this.connected = false;
    this.pollActive = false;
    this.pollBusy = false;
    this.pollTimer = null;
    this.motorPtrs = {};
    this.motorMeta = {};
    this.imuPtrs = {};
    this.imuMeta = {};
    this._imuTrackers = {};
    this._resolvingMeta = new Set();
    this.mcuIdentity = null;
    this.identityMatch = null;
    this.linkHealth = { state: "idle", errStreak: 0, lastOkAt: 0, lastError: null };
    this.cachedProbes = [];
    this.cachedOpenOcdProcs = [];
    this.lastTelemetry = null;
    this._autoDisconnecting = false;

    this._initActiveProfile();
    this.refreshHardwareInventory();
  }

  _loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        return JSON.parse(fs.readFileSync(this.configPath, "utf8").replace(/^\uFEFF/, ""));
      }
    } catch {}
    return {};
  }

  saveConfig(patch) {
    this.config = { ...this.config, ...patch };
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), "utf8");
    return this.config;
  }

  getTools() {
    const insp = toolchainMgr.inspectToolchain(this.config, { includeRegistryPath: true });
    return {
      openocdExe: insp.effectiveMap.openocd || this.config.openocdExe,
      armGdbExe: insp.effectiveMap.armGdb || this.config.armGdbExe,
      armNmExe: insp.effectiveMap.armNm || this.config.armNmExe,
    };
  }

  _initActiveProfile() {
    const list = listProfiles();
    const desired = this.config.activeProfileId;
    const pick = (desired && list.some((p) => p.id === desired)) ? desired : (list[0]?.id || null);
    if (pick) {
      try {
        this.selectProfile(pick, { save: false });
      } catch (e) {
        this._log(`加载 Profile ${pick} 失败: ${e.message}`, "warn");
      }
    }
  }

  _log(text, level = "info", src = "core") {
    this.emit("log", { text, level, src });
  }

  refreshHardwareInventory() {
    try { this.cachedProbes = scanProbes().probes || []; } catch { this.cachedProbes = []; }
    try { this.cachedOpenOcdProcs = listOpenOcdProcesses(); } catch { this.cachedOpenOcdProcs = []; }
    return { probes: this.cachedProbes, openocdProcesses: this.cachedOpenOcdProcs };
  }

  selectProfile(profileId, { save = true } = {}) {
    const p = loadProfileFromDisk(profileId);
    const absElf = resolveProfileElfPath(p);
    this.profile = { ...p, _absElfPath: absElf };
    this.resolved = null;
    this.motorPtrs = {};
    this.motorMeta = {};
    this.imuPtrs = {};
    this.imuMeta = {};
    this._imuTrackers = {};
    this.lastTelemetry = null;
    if (save) this.saveConfig({ activeProfileId: p.id });

    if (absElf && fs.existsSync(absElf)) {
      try {
        this.resolved = resolveProfileExpressions({ ...p, elfPath: absElf }, this.getTools());
        this._log(`已加载兵种配置「${p.name}」(${Object.keys(this.resolved.symbols).length} 个符号${this.resolved.fromLegacyCache ? "，缓存" : ""})`);
      } catch (e) {
        this._log(`解析 ELF 失败（可打开配置向导检查）: ${e.message}`, "warn");
      }
    } else {
      this._log(`Profile「${p.name}」指定的 ELF 文件不存在: ${absElf || "未配置"}`, "warn");
    }
    this.emit("status", this.getStatus());
    return this.getStatus();
  }

  getStatus() {
    return {
      engineMode: "jellycore",
      coreVersion: CORE_VERSION,
      connected: this.connected,
      linkHealth: this.linkHealth,
      probes: this.cachedProbes,
      openocdProcesses: this.cachedOpenOcdProcs,
      config: this.config,
      targetPresets: TARGET_PRESETS,
      profiles: listProfiles(),
      activeProfile: this.profile ? {
        ...this.profile,
        elfExists: Boolean(this.profile._absElfPath && fs.existsSync(this.profile._absElfPath)),
      } : null,
      resolvedInfo: this.resolved ? {
        sha256: this.resolved.sha256,
        symbolCount: Object.keys(this.resolved.symbols || {}).length,
        fwIdentity: this.resolved.fwIdentity,
        fromLegacyCache: Boolean(this.resolved.fromLegacyCache),
      } : null,
      mcuIdentity: this.mcuIdentity,
      identityMatch: this.identityMatch,
    };
  }

  async connect({ probe = null, speedKhz = 4000, quirk = false } = {}) {
    if (!this.profile) throw new Error("请先在右上角「配置向导」中创建或选择一个兵种 Profile");
    const tools = this.getTools();
    if (!tools.openocdExe || !fs.existsSync(tools.openocdExe)) {
      throw new Error("未找到 OpenOCD，请点击「工具链检查」确认 OpenOCD 路径。");
    }
    const absElf = resolveProfileElfPath(this.profile);
    if (!absElf || !fs.existsSync(absElf)) {
      throw new Error(`找不到 ELF 文件: ${absElf || "未设置"}，请在「配置向导」中重新选择。`);
    }
    if (!this.resolved) {
      this.resolved = resolveProfileExpressions({ ...this.profile, elfPath: absElf }, tools);
    }

    if (this.connected) await this.disconnect();
    this._autoDisconnecting = false;

    const sess = new OpenOcdSession(tools.openocdExe);
    sess.onLog = (line) => this._log(line, "info", "openocd");
    sess.onDisconnect = (err) => {
      if (this.connected && !this._autoDisconnecting) {
        this._handlePowerLoss(err.message);
      }
    };
    this.session = sess;

    await sess.connect({
      probe: probe || null,
      speedKhz: Number(speedKhz || 4000),
      quirk: Boolean(quirk),
      targetCfg: this.profile.targetCfg || "target/stm32f4x.cfg",
    });

    this.connected = true;
    this.motorPtrs = {};
    this.motorMeta = {};
    this.imuPtrs = {};
    this.imuMeta = {};
    this._imuTrackers = {};
    this.linkHealth = { state: "ok", errStreak: 0, lastOkAt: Date.now(), lastError: null };

    // Optional JFT1 identity verification (non-blocking for other teams that don't have g_fw_identity)
    this.mcuIdentity = null;
    this.identityMatch = { ok: true, skipped: true, reason: "固件未包含 g_fw_identity（已跳过验签，正常只读监视）" };
    if (this.profile.identityExpr && this.resolved.symbols[this.profile.identityExpr]) {
      try {
        const idSym = this.resolved.symbols[this.profile.identityExpr];
        const rawHex = await sess.tcl(`mdb ${idSym.hex} 56`);
        const bytes = Buffer.from(
          rawHex.split(/\r?\n/).flatMap((ln) => {
            const parts = ln.split(":");
            if (parts.length < 2) return [];
            return parts[1].trim().split(/\s+/).filter((x) => /^[0-9a-fA-F]{2}$/.test(x)).map((x) => parseInt(x, 16));
          }).slice(0, 56)
        );
        this.mcuIdentity = decodeFwIdentity(bytes);
        if (this.mcuIdentity && this.resolved.fwIdentity) {
          const same = this.mcuIdentity.date === this.resolved.fwIdentity.date && this.mcuIdentity.time === this.resolved.fwIdentity.time && this.mcuIdentity.boardName === this.resolved.fwIdentity.boardName;
          this.identityMatch = same
            ? { ok: true, skipped: false, reason: "JFT1 签名匹配" }
            : { ok: false, skipped: false, reason: `ELF (${this.resolved.fwIdentity.boardName} ${this.resolved.fwIdentity.time}) 与板内固件 (${this.mcuIdentity.boardName} ${this.mcuIdentity.time}) 不一致` };
        }
      } catch (e) {
        this._log(`读取 JFT1 签名失败（已继续只读监视）: ${e.message}`, "warn");
      }
    }

    await this._resolveDynamicPointers();
    this.emit("status", this.getStatus());
    this.startPolling(50);
    return this.getStatus();
  }

  async _resolveDynamicPointers() {
    if (!this.connected || !this.resolved) return;
    const syms = this.resolved.symbols;
    const resolveAddr = async (expr) => {
      const s = syms[expr];
      if (!s) return 0;
      // Direct struct instance -> base address IS symbol address; pointer -> read u32 value at symbol address
      if (!s.isPointer) return isRamAddr(s.addr) ? s.addr : 0;
      try {
        const val = await this.session.readTyped(s.addr, "u32");
        return isRamAddr(val) ? val : 0;
      } catch { return 0; }
    };

    for (const m of this.profile.motors || []) {
      const key = m.id || m.expr;
      this.motorPtrs[key] = await resolveAddr(m.expr);
    }
    for (const imu of this.profile.imus || []) {
      const key = imu.id || imu.expr;
      this.imuPtrs[key] = await resolveAddr(imu.expr);
    }
    await this._resolveAllMeta();
  }

  async _readCanMeta(canPtr, extraReqs = []) {
    const canOff = this.resolved.offsets.can || {};
    const reqs = [...extraReqs];
    if (isRamAddr(canPtr)) {
      if (canOff.handle !== undefined) reqs.push({ key: "canHandle", addr: canPtr + canOff.handle, type: "u32" });
      if (canOff.txId !== undefined) reqs.push({ key: "txId", addr: canPtr + canOff.txId, type: "u32" });
      if (canOff.rxId !== undefined) reqs.push({ key: "rxId", addr: canPtr + canOff.rxId, type: "u32" });
    }
    const sub = reqs.length ? await this.session.readMany(reqs) : {};
    let bus = "--";
    if (sub.canHandle) {
      for (const cb of this.profile.canBuses || []) {
        const s = this.resolved.symbols[cb.name];
        if (s && s.addr === sub.canHandle) { bus = cb.bus || cb.name.toUpperCase(); break; }
      }
    }
    return { bus, sub };
  }

  async _resolveAllMeta() {
    for (const m of this.profile.motors || []) {
      const key = m.id || m.expr;
      const ptr = this.motorPtrs[key];
      if (!isRamAddr(ptr) || this.motorMeta[key] || this._resolvingMeta.has(`m:${key}`)) continue;
      this._resolvingMeta.add(`m:${key}`);
      try {
        const off = this.resolved.offsets[m.structType] || this.resolved.offsets[m.kind] || {};
        const dOff = this.resolved.offsets.daemon || {};
        const reqs = [];
        if (off.canInstance !== undefined) reqs.push({ key: "canPtr", addr: ptr + off.canInstance, type: "u32" });
        if (off.daemon !== undefined) reqs.push({ key: "daemonPtr", addr: ptr + off.daemon, type: "u32" });
        if (off.motorType !== undefined) reqs.push({ key: "motorType", addr: ptr + off.motorType, type: "u8" });
        const first = reqs.length ? await this.session.readMany(reqs) : {};
        const canPtr = isRamAddr(first.canPtr) ? first.canPtr : 0;
        const daemonPtr = isRamAddr(first.daemonPtr) ? first.daemonPtr : 0;
        const extra = [];
        if (daemonPtr && dOff.reloadCount !== undefined) extra.push({ key: "reloadCount", addr: daemonPtr + dOff.reloadCount, type: "u16" });
        const { bus, sub } = await this._readCanMeta(canPtr, extra);
        this.motorMeta[key] = { canPtr, daemonPtr, bus, txId: sub.txId ?? null, rxId: sub.rxId ?? null, reloadCount: sub.reloadCount ?? null, motorType: first.motorType ?? null };
      } catch {}
      finally { this._resolvingMeta.delete(`m:${key}`); }
    }

    for (const imu of this.profile.imus || []) {
      const key = imu.id || imu.expr;
      const ptr = this.imuPtrs[key];
      if (!isRamAddr(ptr) || this.imuMeta[key] || this._resolvingMeta.has(`i:${key}`)) continue;
      this._resolvingMeta.add(`i:${key}`);
      try {
        const off = this.resolved.offsets[imu.structType] || this.resolved.offsets[imu.kind] || {};
        const reqs = [];
        if (off.canId !== undefined) reqs.push({ key: "canId", addr: ptr + off.canId, type: "u8" });
        if (off.mstId !== undefined) reqs.push({ key: "mstId", addr: ptr + off.mstId, type: "u8" });
        if (off.canInstance !== undefined) reqs.push({ key: "canPtr", addr: ptr + off.canInstance, type: "u32" });
        const first = reqs.length ? await this.session.readMany(reqs) : {};
        const { bus, sub } = await this._readCanMeta(isRamAddr(first.canPtr) ? first.canPtr : 0);
        this.imuMeta[key] = { bus, canId: first.canId ?? null, mstId: first.mstId ?? null, txId: sub.txId ?? first.canId ?? null, rxId: sub.rxId ?? first.mstId ?? null };
      } catch {}
      finally { this._resolvingMeta.delete(`i:${key}`); }
    }
  }

  startPolling(intervalMs = 50) {
    this.stopPolling();
    this.pollActive = true;
    let errStreak = 0;
    const tick = async () => {
      if (!this.pollActive || !this.connected) return;
      if (!this.pollBusy) {
        try {
          await this.pollOnce();
          if (errStreak > 0) {
            this.linkHealth = { state: "ok", errStreak: 0, lastOkAt: Date.now(), lastError: null };
            this.emit("status", this.getStatus());
          } else {
            this.linkHealth.lastOkAt = Date.now();
          }
          errStreak = 0;
        } catch (e) {
          errStreak++;
          this.linkHealth = { state: errStreak >= 2 ? "lost" : "degraded", errStreak, lastOkAt: this.linkHealth.lastOkAt, lastError: e.message };
          if (errStreak === 1) this._log(`SWD 遥测异常 (x1): ${e.message}`, "warn");
          if (errStreak >= 4) {
            this._handlePowerLoss(`连续 ${errStreak} 次 SWD 读取失败，已自动断开并释放探针`);
            return;
          }
        }
      }
      if (this.pollActive && this.connected && !this._autoDisconnecting) {
        this.pollTimer = setTimeout(tick, errStreak > 0 ? 150 : intervalMs);
      }
    };
    this.pollTimer = setTimeout(tick, 10);
  }

  stopPolling() {
    this.pollActive = false;
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
  }

  async _handlePowerLoss(reason) {
    if (this._autoDisconnecting) return;
    this._autoDisconnecting = true;
    this._log(reason, "error");
    await this.disconnect();
    this.emit("status", { ...this.getStatus(), disconnectReason: reason });
    this._autoDisconnecting = false;
  }

  async pollOnce() {
    if (!this.connected || !this.resolved || !this.profile) return null;
    this.pollBusy = true;
    try {
      const syms = this.resolved.symbols;
      const dOff = this.resolved.offsets.daemon || {};
      const reqs = [];

      // 1) Configured motors
      const fieldTypes = {
        id: "u8", state: "u8", vel: "f32", pos: "f32", singleDeg: "f32", totalDeg: "f32",
        torque: "f32", tMos: "f32", tRotor: "f32", lastRxMs: "u32", stopFlag: "u8", motorType: "u8",
        ecd: "u16", speed: "i16", realCurrent: "i16", setCurrent: "i16", temp: "u8",
      };
      const fieldKeys = {
        singleDeg: "single_deg", totalDeg: "total_deg", tMos: "t_mos", tRotor: "t_rotor",
        lastRxMs: "last_rx_ms", stopFlag: "stop_flag", motorType: "motor_type",
        realCurrent: "real_current", setCurrent: "set",
      };
      for (const m of this.profile.motors || []) {
        const key = m.id || m.expr;
        const ptr = this.motorPtrs[key] || 0;
        if (!isRamAddr(ptr)) {
          if (syms[m.expr]?.isPointer) reqs.push({ key: `ptr.m.${key}`, addr: syms[m.expr].addr, type: "u32" });
          continue;
        }
        const off = this.resolved.offsets[m.structType] || this.resolved.offsets[m.kind] || {};
        for (const [f, typ] of Object.entries(fieldTypes)) {
          if (off[f] !== undefined) reqs.push({ key: `m.${key}.${fieldKeys[f] || f}`, addr: ptr + off[f], type: typ });
        }
        const meta = this.motorMeta[key];
        if (meta && isRamAddr(meta.daemonPtr) && dOff.tempCount !== undefined) {
          reqs.push({ key: `m.${key}.daemon_temp`, addr: meta.daemonPtr + dOff.tempCount, type: "u16" });
        }
      }

      // 2) Configured IMUs
      for (const imu of this.profile.imus || []) {
        const key = imu.id || imu.expr;
        const ptr = this.imuPtrs[key] || 0;
        if (!isRamAddr(ptr)) {
          if (syms[imu.expr]?.isPointer) reqs.push({ key: `ptr.i.${key}`, addr: syms[imu.expr].addr, type: "u32" });
          continue;
        }
        const off = this.resolved.offsets[imu.structType] || this.resolved.offsets[imu.kind] || {};
        for (const [f, outKey] of [["yaw", "yaw"], ["yawTotal", "yaw_total"], ["pitch", "pitch"], ["roll", "roll"], ["gyroX", "gyro_x"], ["gyroY", "gyro_y"], ["gyroZ", "gyro_z"]]) {
          if (off[f] !== undefined) reqs.push({ key: `imu.${key}.${outKey}`, addr: ptr + off[f], type: "f32" });
        }
        if (off.lastRxMs !== undefined) reqs.push({ key: `imu.${key}.last_rx_ms`, addr: ptr + off.lastRxMs, type: "u32" });
        if (imu.activeModeSym && syms[imu.activeModeSym]) reqs.push({ key: `imu.${key}.active_mode`, addr: syms[imu.activeModeSym].addr, type: syms[imu.activeModeSym].type });
        if (imu.eulerSeqSym && syms[imu.eulerSeqSym]) reqs.push({ key: `imu.${key}.euler_seq`, addr: syms[imu.eulerSeqSym].addr, type: syms[imu.eulerSeqSym].type });
        if (imu.gyroSeqSym && syms[imu.gyroSeqSym]) reqs.push({ key: `imu.${key}.gyro_seq`, addr: syms[imu.gyroSeqSym].addr, type: syms[imu.gyroSeqSym].type });
      }

      // 3) Configured comm check symbols
      for (const cc of this.profile.commChecks || []) {
        for (const sName of [cc.online, cc.ack, cc.ok, cc.rxCnt, cc.txCnt]) {
          if (sName && syms[sName]) reqs.push({ key: `comm.${sName}`, addr: syms[sName].addr, type: syms[sName].type });
        }
      }

      // 4) Optional CAN ESR registers (e.g. STM32F4 CAN1=0x40006418, CAN2=0x40006818)
      const esrCfg = this.profile.canEsr || {};
      for (const [busName, regAddr] of Object.entries(esrCfg)) {
        const numAddr = Number(regAddr);
        if (Number.isInteger(numAddr) && numAddr > 0) {
          reqs.push({ key: `canEsr.${busName}`, addr: numAddr, type: "u32" });
        }
      }

      const raw = reqs.length ? await this.session.readMany(reqs) : {};

      // Auto-heal pointers initialized after SWD attach
      let healed = false;
      for (const m of this.profile.motors || []) {
        const key = m.id || m.expr;
        if (!isRamAddr(this.motorPtrs[key]) && isRamAddr(raw[`ptr.m.${key}`])) {
          this.motorPtrs[key] = raw[`ptr.m.${key}`];
          healed = true;
        }
      }
      for (const imu of this.profile.imus || []) {
        const key = imu.id || imu.expr;
        if (!isRamAddr(this.imuPtrs[key]) && isRamAddr(raw[`ptr.i.${key}`])) {
          this.imuPtrs[key] = raw[`ptr.i.${key}`];
          healed = true;
        }
      }
      if (healed) this._resolveAllMeta().catch(() => {});

      const canEsr = {};
      for (const busName of Object.keys(esrCfg)) {
        canEsr[busName] = decodeCanEsrWord(raw[`canEsr.${busName}`]);
      }

      const comm = {};
      for (const cc of this.profile.commChecks || []) {
        comm[cc.id] = {
          id: cc.id,
          type: cc.type,
          online: cc.online ? raw[`comm.${cc.online}`] : undefined,
          ack: cc.ack ? raw[`comm.${cc.ack}`] : undefined,
          ok: cc.ok ? raw[`comm.${cc.ok}`] : undefined,
          rxCnt: cc.rxCnt ? raw[`comm.${cc.rxCnt}`] : undefined,
          txCnt: cc.txCnt ? raw[`comm.${cc.txCnt}`] : undefined,
        };
      }

      const snap = {
        ts: Date.now(),
        profileId: this.profile.id,
        profileName: this.profile.name,
        motors: buildCoreMotorsSnapshot(this.profile, raw, this.motorMeta, this.motorPtrs, this.connected),
        imus: buildCoreImuSnapshots(this.profile, raw, this.imuMeta, this.imuPtrs, this._imuTrackers, this.connected),
        canEsr,
        comm,
      };
      this.lastTelemetry = snap;
      this.emit("telemetry", snap);
      return snap;
    } finally {
      this.pollBusy = false;
    }
  }

  async runCommTest(commId, { timeoutMs = 1500 } = {}) {
    if (!this.connected || !this.resolved || !this.profile) throw new Error("尚未连接 SWD");
    const cc = (this.profile.commChecks || []).find((c) => c.id === commId);
    if (!cc) throw new Error(`Profile 中不存在通信链路: ${commId}`);
    const syms = this.resolved.symbols;
    if (!cc.req || !syms[cc.req]) {
      // Passive read-only check
      const snap = await this.pollOnce();
      const st = snap?.comm?.[commId] || {};
      if (st.online === 1) return { ok: true, id: commId, mode: "passive", online: true, rxCnt: st.rxCnt ?? null, txCnt: st.txCnt ?? null, rttMs: 0 };
      throw new Error(`通信链路「${cc.labelZh || commId}」离线（${cc.online || "online"}=${st.online ?? "--"}）`);
    }

    const reqSym = syms[cc.req];
    const okSym = cc.ok ? syms[cc.ok] : null;
    const ackSym = cc.ack ? syms[cc.ack] : null;
    const onlineSym = cc.online ? syms[cc.online] : null;
    const rxSym = cc.rxCnt ? syms[cc.rxCnt] : null;
    const txSym = cc.txCnt ? syms[cc.txCnt] : null;
    if (!reqSym.writable) throw new Error(`测试触发变量 ${cc.req} 不可写`);

    const curReq = Number(await this.session.readTyped(reqSym.addr, reqSym.type)) || 0;
    const token = (curReq % 255) + 1;
    const rxBefore = rxSym ? Number(await this.session.readTyped(rxSym.addr, rxSym.type)) : null;
    const t0 = Date.now();
    await this.session.writeTyped(reqSym.addr, reqSym.type, token, true);
    try {
      while (Date.now() - t0 <= timeoutMs) {
        await sleep(25);
        const reqs = [];
        if (okSym) reqs.push({ key: "ok", addr: okSym.addr, type: okSym.type });
        if (ackSym) reqs.push({ key: "ack", addr: ackSym.addr, type: ackSym.type });
        if (onlineSym) reqs.push({ key: "online", addr: onlineSym.addr, type: onlineSym.type });
        if (rxSym) reqs.push({ key: "rxCnt", addr: rxSym.addr, type: rxSym.type });
        if (txSym) reqs.push({ key: "txCnt", addr: txSym.addr, type: txSym.type });
        const st = await this.session.readMany(reqs);
        const matched = cc.type === "token_echo"
          ? (Number(st.ok) === 1 && (!ackSym || Number(st.ack) === token))
          : (Number(st.ok) === 1 && (!onlineSym || Number(st.online) === 1));
        if (matched) {
          return {
            ok: true,
            id: commId,
            mode: cc.type,
            token,
            ack: st.ack ?? null,
            online: Boolean(st.online),
            rxCnt: st.rxCnt ?? null,
            rxDelta: rxBefore !== null && Number.isFinite(Number(st.rxCnt)) ? Math.max(0, Number(st.rxCnt) - rxBefore) : null,
            txCnt: st.txCnt ?? null,
            rttMs: Date.now() - t0,
          };
        }
      }
      throw new Error(`通信链路「${cc.labelZh || commId}」超时未收到有效应答，请检查对端设备供电、线束及固件。`);
    } finally {
      await this.session.writeTyped(reqSym.addr, reqSym.type, 0, false).catch(() => {});
    }
  }

  async disconnect() {
    this.stopPolling();
    const sess = this.session;
    this.session = null;
    this.connected = false;
    if (sess) await sess.disconnect().catch(() => {});
    this.linkHealth = { state: "idle", errStreak: 0, lastOkAt: 0, lastError: null };
    this.emit("status", this.getStatus());
  }

  dispose() {
    this.stopPolling();
    killOwnedOpenOcd();
  }
}

module.exports = {
  CoreEngine,
  PROFILES_DIR,
  listProfiles,
  loadProfileFromDisk,
  saveProfileToDisk,
  deleteProfileFromDisk,
  buildCoreMotorsSnapshot,
  buildCoreImuSnapshots,
  decodeCanEsrWord,
};
