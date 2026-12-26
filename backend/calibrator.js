// Core calibration, live telemetry, CAD table extraction, and parameter write engine.
"use strict";

const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { inspectElf, decodeFwIdentity } = require("./elf_inspector");
const { OpenOcdSession, scanProbes, listOpenOcdProcesses, killOwnedOpenOcd } = require("./openocd_client");
const configMgr = require("./config_manager");
const toolchainMgr = require("./toolchain_manager");
const { RttReader } = require("./rtt_reader");
const canIdAudit = require("./can_id_audit");

const HOST_FIRMWARE_DIR = path.resolve(__dirname, "..", "data", "firmware");
const DEFAULT_ELF_FILENAME = "basic_framework.elf";
const LEGACY_ELF_FILENAME = "basic_framework.elf.elf";
const APP_VERSION = (() => {
  try { return fs.readFileSync(path.resolve(__dirname, "..", "VERSION"), "utf8").trim(); } catch { return ""; }
})();

function boardCacheKey(boardName) {
  const b = String(boardName || "").trim().toUpperCase();
  if (b === "GIMBAL") return "gimbal";
  if (b === "CHASSIS") return "chassis";
  if (b === "ONE") return "one";
  return b ? b.toLowerCase().replace(/[^a-z0-9_-]/g, "_") : "unknown";
}

function resolveSavedElfPath(boardName, rootDir = HOST_FIRMWARE_DIR) {
  const key = boardCacheKey(boardName);
  const dir = path.join(rootDir, key);
  const preferred = path.join(dir, DEFAULT_ELF_FILENAME);
  if (fs.existsSync(preferred)) return preferred;
  const legacy = path.join(dir, LEGACY_ELF_FILENAME);
  if (fs.existsSync(legacy)) return legacy;
  try {
    const files = fs.readdirSync(dir).filter((f) => /\.elf(?:\.elf)?$/i.test(f));
    if (files.length) {
      files.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
      return path.join(dir, files[0]);
    }
  } catch { /* ignore */ }
  return null;
}

function readFirmwareManifest(rootDir = HOST_FIRMWARE_DIR) {
  try {
    return JSON.parse(fs.readFileSync(path.join(rootDir, "manifest.json"), "utf8"));
  } catch {
    return {};
  }
}

function saveLastFlashedElf(elfPath, elfInfo, rootDir = HOST_FIRMWARE_DIR) {
  if (!elfPath || !fs.existsSync(elfPath)) throw new Error(`待保存 ELF 不存在: ${elfPath}`);
  const identity = (elfInfo && elfInfo.fwIdentity) || null;
  const board = identity && identity.boardName;
  const key = boardCacheKey(board);
  if (!board || key === "unknown") throw new Error("无法从 ELF 身份识别板型，未保存上次烧录 ELF");
  const dir = path.join(rootDir, key);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, DEFAULT_ELF_FILENAME);
  if (path.resolve(elfPath) !== path.resolve(dest)) {
    fs.copyFileSync(elfPath, dest);
  }
  const legacyDest = path.join(dir, LEGACY_ELF_FILENAME);
  if (fs.existsSync(legacyDest)) {
    try { fs.unlinkSync(legacyDest); } catch { /* ignore */ }
  }
  const manifest = readFirmwareManifest(rootDir);
  const meta = {
    board,
    car: identity.carName || null,
    sha256: (elfInfo && elfInfo.sha256) || null,
    identityDate: identity.date || null,
    identityTime: identity.time || null,
    savedAt: new Date().toISOString(),
    sourcePath: elfPath,
    file: `${key}/${DEFAULT_ELF_FILENAME}`,
    size: fs.statSync(dest).size,
  };
  manifest[key] = meta;
  fs.writeFileSync(path.join(rootDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { path: dest, meta };
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const LEG_NAMES = ["LF", "LB", "RB", "RF"];
const GIMBAL_MODES = { 0: "GIMBAL_ZERO_FORCE", 1: "GIMBAL_FREE_MODE", 2: "GIMBAL_GYRO_MODE" };
const CHASSIS_MODES = { 0: "CHASSIS_ZERO_FORCE", 1: "CHASSIS_FOLLOW_GIMBAL_YAW", 2: "CHASSIS_ROTATE", 3: "CHASSIS_NO_FOLLOW" };

// Compatible with V1 (chassis_mode / gimbal_yaw) and V2 CAN2 (mode_flags bit0..1 / gimbal_yaw_cdeg * 0.01 deg)
function extractChassisMode(raw) {
  if (!raw) return undefined;
  if (Number.isFinite(raw["chassis_cmd_recv.chassis_mode"])) {
    return raw["chassis_cmd_recv.chassis_mode"];
  }
  const mf = raw["chassis_cmd_recv.mode_flags"];
  return Number.isFinite(mf) ? (mf & 0x03) : undefined;
}

function extractChassisGimbalYawDeg(raw) {
  if (!raw) return undefined;
  if (Number.isFinite(raw["chassis_cmd_recv.gimbal_yaw"])) {
    return raw["chassis_cmd_recv.gimbal_yaw"];
  }
  const cdeg = raw["chassis_cmd_recv.gimbal_yaw_cdeg"];
  return Number.isFinite(cdeg) ? cdeg * 0.01 : undefined;
}
const DEFAULT_MOTOR_TYPE_NAMES = {
  0: "MOTOR_TYPE_NONE",
  1: "GM6020_VOLTAGE",
  2: "GM6020_CURRENT",
  3: "M3508",
  4: "M2006",
  5: "LK9025",
  6: "HT04",
  7: "DM8009",
  8: "DM4310",
  9: "DM4340",
};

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

function decodeCanEsrWord(esr) {
  if (!Number.isInteger(esr)) return null;
  const u = esr >>> 0;
  const rec = (u >>> 24) & 0xff;
  const tec = (u >>> 16) & 0xff;
  const lec = (u >>> 4) & 0x7;
  const lecNames = ["NONE", "STUFF", "FORM", "ACK", "BIT_REC", "BIT_DOM", "CRC", "SW"];
  return { raw: u, tec, rec, lec, lecName: lecNames[lec] || String(lec), boff: (u >>> 2) & 1, epvf: (u >>> 1) & 1, ewgf: u & 1 };
}

function decodeMotorTypeEnum(val, enumByValue = null) {
  if (!Number.isInteger(val)) return null;
  const tbl = enumByValue || DEFAULT_MOTOR_TYPE_NAMES;
  return tbl[val] || `#${val}`;
}

function buildDmImuSnapshot(raw, imuMeta = {}, dmImuPtr = 0, board = "GIMBAL", tracker = null, nowMs = Date.now()) {
  if (board !== "GIMBAL" && board !== "ONE") return null;
  const ready = isSramAddr(dmImuPtr);
  const meta = imuMeta || {};
  const eulerSeq = Number.isInteger(raw["s_euler_seq"]) ? raw["s_euler_seq"] : null;
  const gyroSeq = Number.isInteger(raw["s_gyro_seq"]) ? raw["s_gyro_seq"] : null;
  const lastRxMs = Number.isInteger(raw["dmImu.last_rx_ms"]) ? raw["dmImu.last_rx_ms"] : null;
  const eulerRxMs = Number.isInteger(raw["s_euler_rx_ms"]) ? raw["s_euler_rx_ms"] : null;
  const gyroRxMs = Number.isInteger(raw["s_gyro_rx_ms"]) ? raw["s_gyro_rx_ms"] : null;
  const activeModeRaw = Number.isInteger(raw["g_dm_imu_active_mode"]) ? raw["g_dm_imu_active_mode"] : null;
  const activeMode = activeModeRaw === 1 ? "active" : activeModeRaw === 0 ? "polling" : null;
  const timeoutMs = 300;

  const trackSeq = (key, seqVal) => {
    if (!Number.isInteger(seqVal)) return { known: false, initializing: false, fresh: false, ageMs: null, hz: null };
    if (!tracker) {
      return { known: true, initializing: false, fresh: seqVal > 0, ageMs: 0, hz: null };
    }
    const prev = tracker[key];
    if (!prev) {
      tracker[key] = { prevSeq: seqVal, lastAdvanceAt: nowMs, winStartAt: nowMs, winStartSeq: seqVal, hz: null, sawAdvance: false };
      return { known: true, initializing: seqVal > 0, fresh: seqVal > 0, ageMs: 0, hz: null };
    }
    if (seqVal !== prev.prevSeq) {
      if (seqVal > prev.prevSeq) {
        prev.lastAdvanceAt = nowMs;
        prev.sawAdvance = true;
        const dtMs = nowMs - prev.winStartAt;
        if (dtMs >= 250) {
          prev.hz = Number((((seqVal - prev.winStartSeq) * 1000) / dtMs).toFixed(1));
          prev.winStartAt = nowMs;
          prev.winStartSeq = seqVal;
        }
      } else {
        // MCU reset wrapped counter backwards
        prev.lastAdvanceAt = nowMs;
        prev.winStartAt = nowMs;
        prev.winStartSeq = seqVal;
        prev.hz = null;
        prev.sawAdvance = seqVal > 0;
      }
      prev.prevSeq = seqVal;
    }
    const ageMs = Math.max(0, nowMs - prev.lastAdvanceAt);
    return {
      known: true,
      initializing: !prev.sawAdvance && seqVal > 0 && ageMs <= timeoutMs,
      fresh: seqVal > 0 && ageMs <= timeoutMs,
      ageMs,
      hz: prev.hz,
    };
  };

  let online = false;
  let healthState = "uninit";
  let eulerInfo = { known: false, ageMs: null, hz: null };
  let gyroInfo = { known: false, ageMs: null, hz: null };
  let rxInfo = { known: false, ageMs: null, hz: null };

  if (ready) {
    eulerInfo = trackSeq("euler", eulerSeq);
    gyroInfo = trackSeq("gyro", gyroSeq);
    rxInfo = trackSeq("rxMs", lastRxMs);

    if ((eulerSeq === 0 && gyroSeq === 0) || (eulerSeq === null && lastRxMs === 0)) {
      healthState = "no_data";
    } else if (eulerInfo.known && gyroInfo.known) {
      if (eulerSeq === 0) healthState = "euler_lost";
      else if (gyroSeq === 0) healthState = "gyro_lost";
      else if (eulerInfo.initializing || gyroInfo.initializing) healthState = "detecting";
      else if (!eulerInfo.fresh && !gyroInfo.fresh) healthState = "timeout";
      else if (!eulerInfo.fresh) healthState = "euler_lost";
      else if (!gyroInfo.fresh) healthState = "gyro_lost";
      else if (eulerRxMs !== null && gyroRxMs !== null && Math.abs(eulerRxMs - gyroRxMs) > 150) {
        healthState = eulerRxMs < gyroRxMs ? "euler_lost" : "gyro_lost";
      } else {
        online = true;
        healthState = activeMode || "online";
      }
    } else if (rxInfo.known) {
      if (lastRxMs === 0) healthState = "no_data";
      else if (rxInfo.initializing) healthState = "detecting";
      else if (rxInfo.fresh) {
        online = true;
        healthState = activeMode || "online";
      } else {
        healthState = "timeout";
      }
    }
  }

  const ages = [eulerInfo.ageMs, gyroInfo.ageMs, rxInfo.ageMs].filter((a) => Number.isFinite(a));
  return {
    ready,
    online,
    healthState,
    bus: meta.bus || "--",
    txId: meta.txId ?? meta.canId ?? null,
    rxId: meta.rxId ?? meta.mstId ?? null,
    canId: meta.canId ?? null,
    mstId: meta.mstId ?? null,
    activeMode,
    pitch: raw["dmImu.pitch"],
    roll: raw["dmImu.roll"],
    yaw: raw["dmImu.yaw"],
    yawTotal: raw["dmImu.yaw_total"],
    gyro: [
      raw["dmImu.gyro_x"] ?? null,
      raw["dmImu.gyro_y"] ?? raw["s_pitch_imu_speed_fb"] ?? null,
      raw["dmImu.gyro_z"] ?? raw["s_yaw_speed_fb"] ?? null,
    ],
    fbYawDeg: raw["s_yaw_angle_fb"],
    fbPitchDeg: raw["s_pitch_angle_fb"],
    eulerSeq,
    gyroSeq,
    eulerHz: eulerInfo.hz,
    gyroHz: gyroInfo.hz,
    lastRxMs,
    eulerRxMs,
    gyroRxMs,
    ageMs: ages.length ? Math.min(...ages) : null,
  };
}

function buildMotorsSnapshot(raw, motorMeta = {}, ptrs = {}, board = "GIMBAL", gimbalMotors = null) {
  const enumByValue = gimbalMotors?.motorEnumByValue || DEFAULT_MOTOR_TYPE_NAMES;
  const mkDm = (key, label, ptr, extra = {}) => {
    const meta = motorMeta[key] || {};
    const ready = isSramAddr(ptr);
    const state = raw[`${key}.state`];
    const dTemp = raw[`${key}.daemon_temp`];
    const hasD = Number.isInteger(dTemp);
    const online = ready ? (hasD ? dTemp > 0 : (state !== undefined && state !== 0x0d)) : false;
    const mcuTypeCode = raw[`${key}.motor_type`] ?? meta.motorType ?? null;
    const mcuMotorType = Number.isInteger(mcuTypeCode) ? decodeMotorTypeEnum(mcuTypeCode, enumByValue) : null;
    const axisCode = (gimbalMotors && gimbalMotors.exists)
      ? (key === "yawMotor" ? gimbalMotors.yaw : key === "pitchMotor" ? gimbalMotors.pitch : null)
      : null;
    let motorTypeName = extra.motorTypeName ?? null;
    let motorTypeEmpty = Boolean(extra.motorTypeEmpty);
    let motorTypeEmptyReason = extra.motorTypeEmptyReason ?? null;
    let motorTypeRaw = extra.motorTypeRaw ?? "";
    let finalLabel = label;

    if (key === "yawMotor" || key === "pitchMotor") {
      const axisTitle = key === "yawMotor" ? "Yaw 轴" : "Pitch 轴";
      if (axisCode) {
        motorTypeEmpty = Boolean(axisCode.empty);
        motorTypeEmptyReason = axisCode.emptyReason || null;
        motorTypeRaw = axisCode.raw || "";
        motorTypeName = motorTypeEmpty ? null : axisCode.type;
        finalLabel = motorTypeEmpty ? `${axisTitle} (空 · 未填写)` : `${axisTitle} (${motorTypeName})`;
      } else if (mcuMotorType) {
        motorTypeEmpty = mcuTypeCode === 0;
        motorTypeEmptyReason = motorTypeEmpty ? "MOTOR_TYPE_NONE" : null;
        motorTypeName = motorTypeEmpty ? null : mcuMotorType;
        finalLabel = motorTypeEmpty ? `${axisTitle} (空 · 未填写)` : `${axisTitle} (${motorTypeName})`;
      } else {
        motorTypeEmpty = true;
        motorTypeEmptyReason = "uninitialized";
        motorTypeName = null;
        finalLabel = `${axisTitle} (空 · 未填写)`;
      }
    }

    const motorTypeMismatch = Boolean(
      ready &&
      mcuMotorType &&
      ((motorTypeEmpty && mcuTypeCode !== 0) || (!motorTypeEmpty && motorTypeName && mcuMotorType !== motorTypeName))
    );

    return {
      key,
      label: finalLabel,
      kind: "dm",
      ready,
      bus: meta.bus || "--",
      txId: meta.txId ?? null,
      rxId: meta.rxId ?? null,
      id: raw[`${key}.id`],
      motorTypeName,
      motorTypeEmpty,
      motorTypeEmptyReason,
      motorTypeRaw,
      mcuMotorType,
      mcuMotorTypeCode: mcuTypeCode,
      motorTypeMismatch,
      state,
      stateText: state !== undefined ? (DM_STATE_TEXT[state] || `0x${state.toString(16)}`) : "--",
      stopFlag: raw[`${key}.stop_flag`],
      online,
      daemonTemp: dTemp,
      daemonReload: meta.reloadCount ?? null,
      totalDeg: raw[`${key}.total_deg`],
      singleDeg: raw[`${key}.single_deg`],
      posRad: raw[`${key}.pos`],
      vel: raw[`${key}.vel`],
      torque: raw[`${key}.torque`],
      tMos: raw[`${key}.t_mos`],
      tRotor: raw[`${key}.t_rotor`],
      pidRef: raw[`${key}.pid_ref`],
      lastRxMs: raw[`${key}.last_rx_ms`],
      ...extra,
    };
  };

  const mkDji = (key, label, ptr, extra = {}) => {
    const meta = motorMeta[key] || {};
    const ready = isSramAddr(ptr);
    const dTemp = raw[`${key}.daemon_temp`];
    const spd = raw[`${key}.speed`];
    const setCur = raw[`${key}.set`];
    const stopFlag = raw[`${key}.stop_flag`];
    const online = ready ? (Number.isInteger(dTemp) ? dTemp > 0 : Number.isFinite(raw[`${key}.ecd`])) : false;
    const stalled = Boolean(online && stopFlag === 1 && Number.isFinite(setCur) && Number.isFinite(spd) && Math.abs(setCur) >= 800 && Math.abs(spd) <= 5);
    return {
      key,
      label,
      kind: "dji",
      ready,
      bus: meta.bus || "--",
      txId: meta.txId ?? null,
      rxId: meta.rxId ?? null,
      motorType: raw[`${key}.motor_type`] ?? meta.motorType ?? null,
      stopFlag,
      online,
      daemonTemp: dTemp,
      daemonReload: meta.reloadCount ?? null,
      ecd: raw[`${key}.ecd`],
      singleDeg: raw[`${key}.single_deg`],
      totalAngle: raw[`${key}.total_angle`],
      speedRpm: spd,
      refRpm: raw[`${key}.pid_ref`],
      realCurrent: raw[`${key}.real_current`],
      setCurrent: setCur,
      tempC: raw[`${key}.temp`],
      stalled,
      ...extra,
    };
  };

  const motors = { gimbal: [], shoot: [], hips: [], wheels: [] };
  if (board === "GIMBAL" || board === "ONE") {
    motors.gimbal.push(
      mkDm("yawMotor", "Yaw 轴 (DM4310)", ptrs.yawMotor, {
        fbAngleDeg: raw["s_yaw_angle_fb"],
        fbSpeedRad: raw["s_yaw_speed_fb"],
        cmdDeg: raw["gimbal_cmd_recv.yaw"] ?? raw["gimbal_cmd_send.yaw"],
      }),
      mkDm("pitchMotor", "Pitch 轴 (DM4310)", ptrs.pitchMotor, {
        fbAngleDeg: raw["gimbal_dbg_imu_pitch_deg"] ?? raw["s_pitch_angle_fb"] ?? raw["dmImu.pitch"],
        fbSpeedRad: raw["s_pitch_speed_fb"],
        cmdDeg: raw["gimbal_cmd_recv.pitch"] ?? raw["gimbal_cmd_send.pitch"],
        gravFf: raw["gimbal_pitch_gravity_ff"],
      }),
    );
    if (isSramAddr(ptrs.frictionL) || isSramAddr(ptrs.frictionR) || isSramAddr(ptrs.loader)) {
      motors.shoot.push(
        mkDji("frictionL", "左摩擦轮 (M3508)", ptrs.frictionL),
        mkDji("frictionR", "右摩擦轮 (M3508)", ptrs.frictionR),
        mkDji("loader", "拨弹盘 (M2006)", ptrs.loader),
      );
    }
  }
  if (board === "CHASSIS" || board === "ONE") {
    for (let i = 0; i < 4; i++) {
      const ptr = (ptrs.hip && ptrs.hip[i]) || 0;
      const qRad = raw[`s_in.q[${i}]`];
      const qStarRad = raw[`s_out.q_star[${i}]`];
      motors.hips.push(mkDm(`hip${i}`, `${LEG_NAMES[i]} 髋关节 (DM4340)`, ptr, {
        legIndex: i,
        legName: LEG_NAMES[i],
        qDeg: Number.isFinite(qRad) ? qRad * RAD2DEG : undefined,
        qStarDeg: Number.isFinite(qStarRad) ? qStarRad * RAD2DEG : undefined,
        tauCmd: raw[`s_out.tau_cmd[${i}]`],
        nHat: raw[`s_out.n_hat[${i}]`],
        conf: raw[`s_out.conf[${i}]`],
      }));
    }
    for (let i = 0; i < 4; i++) {
      const ptr = (ptrs.driven && ptrs.driven[i]) || 0;
      motors.wheels.push(mkDji(`driven${i}`, `W${i + 1} · ${LEG_NAMES[i]} 行走轮 (M3508)`, ptr, {
        legIndex: i,
        legName: LEG_NAMES[i],
      }));
    }
  }
  return motors;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isSramAddr = (a) => Number.isInteger(a) && a >= 0x20000000 && a < 0x20040000;

// ==================== Pure Math Helpers (Unit-Testable) ====================

/**
 * Piecewise-linear LEG_TABLE lookup matching application/chassis/chassis_leg.c::LegGeo(),
 * including node-interpolated ell (central difference) and mid-stroke reference ellRef.
 */
function interpLegGeo(legTable, qRad) {
  if (!Array.isArray(legTable) || legTable.length < 2) {
    throw new Error("LEG_TABLE 为空或点数不足 (<2)");
  }
  const n = legTable.length;
  const nodeEll = (k) => {
    if (k === 0) return (legTable[0].height - legTable[1].height) / (legTable[1].hip - legTable[0].hip);
    if (k >= n - 1) return (legTable[n - 2].height - legTable[n - 1].height) / (legTable[n - 1].hip - legTable[n - 2].hip);
    return (legTable[k - 1].height - legTable[k + 1].height) / (legTable[k + 1].hip - legTable[k - 1].hip);
  };
  const qMin = legTable[n - 1].hip;
  const qMax = legTable[0].hip;
  const hip = Math.max(qMin, Math.min(qMax, Number(qRad)));
  let i = 0;
  while (i < n - 2 && hip < legTable[i + 1].hip) i++;
  const dHip = legTable[i + 1].hip - legTable[i].hip;
  const t = Math.abs(dHip) > 1e-9 ? (hip - legTable[i].hip) / dHip : 0;
  const height = legTable[i].height + t * (legTable[i + 1].height - legTable[i].height);
  const r_eff = legTable[i].r_eff + t * (legTable[i + 1].r_eff - legTable[i].r_eff);
  const ell = Math.max(0.01, nodeEll(i) + t * (nodeEll(i + 1) - nodeEll(i)));
  const ellRef = Math.max(0.01, nodeEll(n >> 1));
  return { hip, height, r_eff, ell, ellRef, segIndex: i };
}

/**
 * Fit tau(theta) = offset + A*cos(theta) + B*sin(theta)
 * = offset + sign * k_g * cos(theta - cg_deg)  (matches gimbal.c)
 * Defaults to 2-parameter fit (offset = 0) to avoid ill-conditioned drift on narrow pitch arcs.
 * If paired up/down points exist at matching targets, averages them first to cancel Coulomb hysteresis.
 */
function fitCosineModel(points, preferredSign = -1, { fitOffset = false } = {}) {
  const minPts = fitOffset ? 3 : 2;
  if (!Array.isArray(points) || points.length < minPts) {
    throw new Error(`有效采样点太少 (${points ? points.length : 0} < ${minPts})，无法拟合余弦模型`);
  }

  // Group by targetDeg if available and pair UP/DOWN sweeps to cancel directional hysteresis
  const byTarget = new Map();
  for (const pt of points) {
    const key = pt.targetDeg !== undefined ? Number(pt.targetDeg).toFixed(2) : String(Math.round(pt.thetaDeg * 10));
    if (!byTarget.has(key)) byTarget.set(key, { up: [], dn: [], all: [] });
    const g = byTarget.get(key);
    g.all.push(pt);
    if (pt.dir === "up") g.up.push(pt);
    else if (pt.dir === "dn") g.dn.push(pt);
  }

  const pairedPts = [];
  const unpairedPts = [];
  const hystRows = [];
  for (const [, g] of byTarget) {
    if (g.up.length && g.dn.length) {
      const avgArr = (arr, k) => arr.reduce((s, x) => s + x[k], 0) / arr.length;
      const thUp = avgArr(g.up, "thetaDeg");
      const thDn = avgArr(g.dn, "thetaDeg");
      const tauUp = avgArr(g.up, "torqueNm");
      const tauDn = avgArr(g.dn, "torqueNm");
      const tauMid = 0.5 * (tauUp + tauDn);
      const thMid = 0.5 * (thUp + thDn);
      const fric = 0.5 * Math.abs(tauUp - tauDn);
      pairedPts.push({ thetaDeg: thMid, torqueNm: tauMid });
      hystRows.push({ thetaDeg: thMid, tauUp, tauDn, tauMid, fricNm: fric });
    } else {
      for (const pt of g.all) unpairedPts.push({ thetaDeg: pt.thetaDeg, torqueNm: pt.torqueNm });
    }
  }

  // Never mix unpaired single-direction points when enough bidirectional pairs exist (avoids +/-tau_fric bias).
  const usePairedOnly = pairedPts.length >= minPts;
  const fitPts = usePairedOnly ? pairedPts : [...pairedPts, ...unpairedPts];
  const unpairedDroppedCount = usePairedOnly ? unpairedPts.length : 0;

  if (fitPts.length < minPts) {
    throw new Error(`配对后有效角度点太少 (${fitPts.length} < ${minPts})，无法拟合余弦模型`);
  }

  // Normal equations for [offset, A, B]^T (3-param) or [A, B]^T with offset=0 (2-param default)
  let s1 = 0, sc = 0, ss = 0, scc = 0, scs = 0, sss = 0;
  let sy = 0, syc = 0, sys = 0;
  for (const p of fitPts) {
    const th = p.thetaDeg * DEG2RAD;
    const c = Math.cos(th);
    const s = Math.sin(th);
    const y = p.torqueNm;
    s1 += 1; sc += c; ss += s;
    scc += c * c; scs += c * s; sss += s * s;
    sy += y; syc += y * c; sys += y * s;
  }

  let offset = 0;
  let coefA = 0;
  let coefB = 0;
  if (fitOffset) {
    // Solve 3x3 symmetric linear system via Gaussian elimination with partial pivoting
    const A = [
      [s1, sc, ss, sy],
      [sc, scc, scs, syc],
      [ss, scs, sss, sys],
    ];
    for (let col = 0; col < 3; col++) {
      let piv = col;
      for (let r = col + 1; r < 3; r++) {
        if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
      }
      if (Math.abs(A[piv][col]) < 1e-10) {
        throw new Error("角度覆盖范围过窄导致设计矩阵病态，无法唯一辨识重力参数");
      }
      if (piv !== col) [A[col], A[piv]] = [A[piv], A[col]];
      const diag = A[col][col];
      for (let c = col; c < 4; c++) A[col][c] /= diag;
      for (let r = 0; r < 3; r++) {
        if (r === col) continue;
        const factor = A[r][col];
        for (let c = col; c < 4; c++) A[r][c] -= factor * A[col][c];
      }
    }
    offset = A[0][3];
    coefA = A[1][3];
    coefB = A[2][3];
  } else {
    const det = scc * sss - scs * scs;
    if (Math.abs(det) < 1e-10) {
      throw new Error("角度覆盖范围过窄导致设计矩阵病态，无法唯一辨识重力参数");
    }
    coefA = (sss * syc - scs * sys) / det;
    coefB = (scc * sys - scs * syc) / det;
  }

  const sign = preferredSign >= 0 ? 1 : -1;
  const k_g = Math.hypot(coefA, coefB);
  const cgDeg = Math.atan2(coefB * sign, coefA * sign) * RAD2DEG;

  const meanY = sy / fitPts.length;
  let ssTot = 0, ssRes = 0, maxAbsErr = 0;
  const fittedPoints = fitPts.map((p) => {
    const pred = offset + sign * k_g * Math.cos((p.thetaDeg - cgDeg) * DEG2RAD);
    const err = p.torqueNm - pred;
    ssRes += err * err;
    ssTot += (p.torqueNm - meanY) * (p.torqueNm - meanY);
    if (Math.abs(err) > maxAbsErr) maxAbsErr = Math.abs(err);
    return { ...p, predNm: pred, errNm: err };
  });

  const rmse = Math.sqrt(ssRes / fitPts.length);
  const r2 = ssTot > 1e-12 ? 1 - ssRes / ssTot : 1;
  const meanHystNm = hystRows.length ? hystRows.reduce((s, r) => s + r.fricNm, 0) / hystRows.length : 0;

  return {
    k_g,
    cg_deg: cgDeg,
    offset,
    sign,
    fitOffset: Boolean(fitOffset),
    r2,
    rmse,
    maxAbsErr,
    meanHystNm,
    pairedCount: hystRows.length,
    unpairedDroppedCount,
    totalCount: points.length,
    hystRows,
    fittedPoints,
  };
}

/**
 * Bin continuous bidirectional pitch sweep samples onto uniform bins whose FULL edges
 * stay strictly inside the actual recorded IMU turnaround envelope [effLo + pad, effHi - pad].
 * Uses 20% trimmed mean per bin and rejects reverse-jerk spikes plus low-count / high-std braking bins.
 */
function binPitchSweepSamples(streamSamples, { lo, hi, stepDeg = 2.5, turnPadDeg = null, maxReverseVelRadS = 0.15 } = {}) {
  const cmdSpan = hi - lo;
  if (!Number.isFinite(cmdSpan) || cmdSpan <= 2.0) {
    throw new Error(`Pitch 扫角区间非法: [${lo}, ${hi}]`);
  }

  let reverseRejected = 0;
  let upMin = Infinity, upMax = -Infinity;
  let dnMin = Infinity, dnMax = -Infinity;
  const clean = [];
  for (const s of streamSamples || []) {
    if (!s || (s.dir !== "up" && s.dir !== "dn")) continue;
    if (!Number.isFinite(s.thetaDeg) || !Number.isFinite(s.torqueNm)) continue;
    if (s.dir === "up") {
      if (s.thetaDeg < upMin) upMin = s.thetaDeg;
      if (s.thetaDeg > upMax) upMax = s.thetaDeg;
    } else {
      if (s.thetaDeg < dnMin) dnMin = s.thetaDeg;
      if (s.thetaDeg > dnMax) dnMax = s.thetaDeg;
    }
    if (Number.isFinite(s.velRadS)) {
      if (s.dir === "up" && s.velRadS < -maxReverseVelRadS) { reverseRejected++; continue; }
      if (s.dir === "dn" && s.velRadS > maxReverseVelRadS) { reverseRejected++; continue; }
    }
    clean.push(s);
  }

  // Intersect commanded envelope with actual IMU turnaround extrema (handles tracking lag at ramp end).
  const hasActual = Number.isFinite(upMin) && Number.isFinite(upMax) && Number.isFinite(dnMin) && Number.isFinite(dnMax);
  const effLo = hasActual ? Math.max(lo, upMin, dnMin) : lo;
  const effHi = hasActual ? Math.min(hi, upMax, dnMax) : hi;
  const effSpan = effHi - effLo;
  if (!Number.isFinite(effSpan) || effSpan <= 2.0) {
    throw new Error(`实测 IMU 双向重叠区间过窄 ([${effLo.toFixed(1)}°, ${effHi.toFixed(1)}°])，请检查云台是否自由运动`);
  }

  const pad = turnPadDeg !== null
    ? Math.max(0.5, Number(turnPadDeg))
    : Math.min(3.0, Math.max(2.5, stepDeg), Math.max(1.0, effSpan * 0.14));
  const innerLo = effLo + pad;
  const innerHi = effHi - pad;
  const innerSpan = innerHi - innerLo;
  if (innerSpan < Math.max(2.0, stepDeg * 2)) {
    throw new Error(`Pitch 有效扫角区间过窄 ([${innerLo.toFixed(1)}°, ${innerHi.toFixed(1)}°])，请扩大上下限或减小步进`);
  }

  // Keep FULL bin edges [firstEdge, firstEdge + nBins * stepDeg] strictly inside [innerLo, innerHi].
  const nBins = Math.max(2, Math.floor((innerSpan + 1e-6) / stepDeg));
  const firstEdge = innerLo + 0.5 * (innerSpan - nBins * stepDeg);
  const bins = Array.from({ length: nBins }, (_, i) => ({
    center: Number((firstEdge + (i + 0.5) * stepDeg).toFixed(2)),
    up: [],
    dn: [],
  }));

  for (const s of clean) {
    const idx = Math.floor((s.thetaDeg - firstEdge) / stepDeg);
    if (idx < 0 || idx > nBins) continue;
    const bIdx = idx === nBins ? (Math.abs(s.thetaDeg - (firstEdge + nBins * stepDeg)) <= 1e-6 ? nBins - 1 : -1) : idx;
    if (bIdx < 0) continue;
    bins[bIdx][s.dir].push(s);
  }

  const median = (vals) => {
    const s = [...vals].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
  };
  const trimmedMean = (vals, frac = 0.2) => {
    if (vals.length < 5) return median(vals);
    const s = [...vals].sort((a, b) => a - b);
    const k = Math.floor(s.length * frac);
    const slice = s.slice(k, s.length - k);
    return slice.reduce((acc, x) => acc + x, 0) / slice.length;
  };
  const summarize = (arr, center, dir) => {
    const avg = (k) => arr.reduce((acc, x) => acc + x[k], 0) / arr.length;
    const taus = arr.map((x) => x.torqueNm);
    const rawMean = taus.reduce((a, b) => a + b, 0) / taus.length;
    const stdTau = Math.sqrt(taus.reduce((acc, v) => acc + (v - rawMean) ** 2, 0) / taus.length);
    const robustTau = trimmedMean(taus, 0.2);
    return {
      targetDeg: center,
      dir,
      thetaDeg: Number(avg("thetaDeg").toFixed(3)),
      torqueNm: Number(robustTau.toFixed(4)),
      stdTauNm: Number(stdTau.toFixed(4)),
      errDeg: Number(avg("errDeg").toFixed(3)),
      sampleCount: arr.length,
    };
  };

  const buildPairs = (minPerBin) => {
    const pairs = [];
    for (const b of bins) {
      if (b.up.length >= minPerBin && b.dn.length >= minPerBin) {
        pairs.push({
          center: b.center,
          up: summarize(b.up, b.center, "up"),
          dn: summarize(b.dn, b.center, "dn"),
        });
      }
    }
    return pairs;
  };

  let pairs = buildPairs(3);
  if (pairs.length < 4) pairs = buildPairs(2);
  if (pairs.length < 4) pairs = buildPairs(1);

  // Drop sparse edge bins and high-variance braking/bump bins (only while preserving >= 4 pairs).
  let outlierBinsRejected = 0;
  if (pairs.length >= 6) {
    const allCounts = pairs.flatMap((p) => [p.up.sampleCount, p.dn.sampleCount]);
    const allStds = pairs.flatMap((p) => [p.up.stdTauNm, p.dn.stdTauNm]);
    const medCount = median(allCounts);
    const medStd = median(allStds);
    const minCount = Math.max(2, Math.floor(0.25 * medCount));
    const maxStd = Math.max(0.18, 2.5 * medStd);
    const kept = pairs.filter(
      (p) => p.up.sampleCount >= minCount && p.dn.sampleCount >= minCount &&
             p.up.stdTauNm <= maxStd && p.dn.stdTauNm <= maxStd
    );
    if (kept.length >= 4) {
      outlierBinsRejected = pairs.length - kept.length;
      pairs = kept;
    }
  }

  const out = [];
  for (const p of pairs) {
    out.push(p.up, p.dn);
  }
  return {
    binnedPoints: out,
    pairedBins: pairs.length,
    totalBins: nBins,
    innerLo: Number(firstEdge.toFixed(2)),
    innerHi: Number((firstEdge + nBins * stepDeg).toFixed(2)),
    effLo: Number(effLo.toFixed(2)),
    effHi: Number(effHi.toFixed(2)),
    turnPadDeg: Number(pad.toFixed(2)),
    reverseRejected,
    outlierBinsRejected,
  };
}

/**
 * Compute per-leg static-equilibrium tau_arm = tau - N_nom * ell(q).
 * Note: do NOT subtract spring = Kv * impScale * (q - q_star) or f_att * ell here!
 * In chassis_ctrl.c CtrlOutput, tau_cmd = spring + N_nom * ell + tau_arm_old + f_att * ell;
 * subtracting spring and f_att * ell cancels out into a tautology that echoes tau_arm_old
 * (both in common-mode height and in the roll/pitch attitude-integrator subspace).
 * `spring` and `fattTorque` are retained strictly as diagnostic fields.
 */
function computeTauArmSample({ q, qStar, tau, fAtt, kv, legMass, legTable, gravity = 9.81 }) {
  const nNom = (Number(legMass) * gravity) / 4.0;
  const legs = [];
  for (let i = 0; i < 4; i++) {
    const geo = interpLegGeo(legTable, q[i]);
    const rEll = geo.ell / geo.ellRef;
    const impScale = Math.max(0.25, Math.min(2.0, rEll * rEll));
    const spring = kv * impScale * (q[i] - qStar[i]);
    const fattTorque = (fAtt ? fAtt[i] : 0) * geo.ell;
    const bodyTorque = nNom * geo.ell;
    const tauArm = tau[i] - bodyTorque;
    legs.push({ leg: i, name: LEG_NAMES[i], q: q[i], qStar: qStar[i], height: geo.height, ell: geo.ell, tau: tau[i], spring, fattTorque, bodyTorque, tauArm });
  }
  return legs;
}

/**
 * Build ascending chassis height sweep targets aligned strictly to LEG_TABLE_N (legTable.length).
 */
function buildTauArmSweepHeights(legTable, hMin, hMax) {
  if (!Array.isArray(legTable) || legTable.length < 3) {
    throw new Error(`LEG_TABLE 节点数异常 (${legTable ? legTable.length : 0} < 3)，无法对齐底盘分腿高度点数`);
  }
  if (!Number.isFinite(hMin) || !Number.isFinite(hMax) || hMin >= hMax) {
    throw new Error(`TAU_ARM 扫高区间非法: [${hMin}, ${hMax}]`);
  }
  const numSteps = legTable.length;
  const upZ = [];
  for (let k = 0; k < numSteps; k++) {
    upZ.push(Number((hMin + ((hMax - hMin) * k) / (numSteps - 1)).toFixed(4)));
  }
  return upZ;
}

/**
 * Solve small dense linear system A * x = b using Gaussian elimination with partial pivoting.
 */
function solveSmallLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r][col] / diag;
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = M[r][n];
    for (let c = r + 1; c < n; c++) sum -= M[r][c] * x[c];
    x[r] = sum / M[r][r];
  }
  return x;
}

/**
 * Fit a smooth, outlier-resistant Legendre polynomial (up to degree 3) to paired (q, tauArm)
 * points using Huber IRLS + light ridge regularization on quadratic/cubic terms.
 * Returns valAt(q), slopeAt(q), and unweighted fitRmseNm over `pts`.
 */
function fitSmoothTauArmCurve(pts, { huberDelta = 0.12, maxSlope = 4.0 } = {}) {
  const n = pts.length;
  const qLo = pts[0].q;
  const qHi = pts[n - 1].q;
  const span = qHi - qLo;
  const meanY = pts.reduce((s, p) => s + p.tauArm, 0) / n;
  if (n < 2 || span < 1e-4) {
    const rmse = Math.sqrt(pts.reduce((s, p) => s + (p.tauArm - meanY) ** 2, 0) / n);
    return { degree: 0, valAt: () => meanY, slopeAt: () => 0, fitRmseNm: rmse };
  }
  const deg = n >= 5 ? 2 : 1;
  const m = deg + 1;
  const ridge = [0, 0, 0.03];
  const toU = (q) => (2 * (q - qLo)) / span - 1;
  const basis = (u) => {
    const p = [1, u];
    if (deg >= 2) p.push(0.5 * (3 * u * u - 1));
    return p;
  };
  const dBasis = (u) => {
    const dp = [0, 1];
    if (deg >= 2) dp.push(3 * u);
    return dp;
  };

  const baseW = pts.map((p) => (Number.isFinite(p.weight) && p.weight > 0 ? p.weight : 1));
  const phiRows = pts.map((p) => basis(toU(p.q)));
  let w = [...baseW];
  let coeffs = new Array(m).fill(0);
  coeffs[0] = meanY;

  for (let iter = 0; iter < 6; iter++) {
    const wSum = w.reduce((s, x) => s + x, 0);
    if (wSum <= 1e-12) break;
    const AtWA = Array.from({ length: m }, () => new Array(m).fill(0));
    const AtWy = new Array(m).fill(0);
    for (let i = 0; i < n; i++) {
      const wi = w[i];
      const row = phiRows[i];
      const yi = pts[i].tauArm;
      for (let r = 0; r < m; r++) {
        AtWy[r] += wi * row[r] * yi;
        for (let c = 0; c < m; c++) AtWA[r][c] += wi * row[r] * row[c];
      }
    }
    for (let r = 0; r < m; r++) AtWA[r][r] += wSum * ridge[r];
    const sol = solveSmallLinear(AtWA, AtWy);
    if (!sol || sol.some((v) => !Number.isFinite(v))) break;
    coeffs = sol;
    for (let i = 0; i < n; i++) {
      let yHat = 0;
      for (let c = 0; c < m; c++) yHat += coeffs[c] * phiRows[i][c];
      const err = Math.abs(pts[i].tauArm - yHat);
      w[i] = baseW[i] * (err <= huberDelta ? 1 : huberDelta / err);
    }
  }

  const valAt = (q) => {
    const p = basis(toU(q));
    let v = 0;
    for (let c = 0; c < m; c++) v += coeffs[c] * p[c];
    return v;
  };
  const slopeAt = (q) => {
    const dp = dBasis(toU(q));
    let dv = 0;
    for (let c = 0; c < m; c++) dv += coeffs[c] * dp[c];
    const s = (2 / span) * dv;
    return Math.max(-maxSlope, Math.min(maxSlope, s));
  };
  const fitRmseNm = Math.sqrt(pts.reduce((s, p) => s + (p.tauArm - valAt(p.q)) ** 2, 0) / n);
  return { degree: deg, valAt, slopeAt, fitRmseNm };
}

/**
 * Evaluate a leg's sorted covered (q, tauArm) points onto every LEG_TABLE[i].hip node
 * using Huber-IRLS smooth Legendre fitting (when smooth=true) and bounded C0-continuous
 * linear extrapolation outside [qCoveredMin, qCoveredMax].
 */
function finalizeTauArmLegRow(pts, legTable, { upQDir = -1, smooth = true, extrapPadNm = 0.5, maxSlope = 2.0 } = {}) {
  const qCoveredMin = pts[0].q;
  const qCoveredMax = pts[pts.length - 1].q;
  const interpRaw = (qx) => {
    if (qx <= qCoveredMin) return pts[0].tauArm;
    if (qx >= qCoveredMax) return pts[pts.length - 1].tauArm;
    for (let k = 0; k < pts.length - 1; k++) {
      if (qx <= pts[k + 1].q) {
        const dq = pts[k + 1].q - pts[k].q;
        const t = Math.abs(dq) > 1e-9 ? (qx - pts[k].q) / dq : 0;
        return pts[k].tauArm + t * (pts[k + 1].tauArm - pts[k].tauArm);
      }
    }
    return pts[pts.length - 1].tauArm;
  };

  let evalInterior;
  let slopeLow;
  let slopeHigh;
  let fitRmseNm = 0;
  let fitDegree = 0;
  if (smooth) {
    const fit = fitSmoothTauArmCurve(pts, { maxSlope });
    evalInterior = fit.valAt;
    // Extrapolate using the fitted curve's overall secant slope (not a noisy edge tangent)
    // so mild boundary turnaround dips cannot whip extrapolated endpoints.
    const span = qCoveredMax - qCoveredMin;
    const secant = span > 1e-4
      ? Math.max(-maxSlope, Math.min(maxSlope, (fit.valAt(qCoveredMax) - fit.valAt(qCoveredMin)) / span))
      : 0;
    slopeLow = secant;
    slopeHigh = secant;
    fitRmseNm = fit.fitRmseNm;
    fitDegree = fit.degree;
  } else {
    evalInterior = interpRaw;
    const winSpan = Math.min(0.22, Math.max(0, qCoveredMax - qCoveredMin));
    const endSlope = (qStart, qEnd) => {
      if (Math.abs(qEnd - qStart) < 1e-4) return 0;
      const samples = [];
      for (let i = 0; i < 6; i++) {
        const qx = qStart + ((qEnd - qStart) * i) / 5;
        samples.push({ q: qx, y: interpRaw(qx) });
      }
      const qm = samples.reduce((s, p) => s + p.q, 0) / 6;
      const ym = samples.reduce((s, p) => s + p.y, 0) / 6;
      let sxx = 0, sxy = 0;
      for (const p of samples) { sxx += (p.q - qm) ** 2; sxy += (p.q - qm) * (p.y - ym); }
      return sxx < 1e-8 ? 0 : Math.max(-maxSlope, Math.min(maxSlope, sxy / sxx));
    };
    slopeLow = endSlope(qCoveredMin, qCoveredMin + winSpan);
    slopeHigh = endSlope(qCoveredMax - winSpan, qCoveredMax);
  }

  const endLoVal = evalInterior(qCoveredMin);
  const endHiVal = evalInterior(qCoveredMax);
  const coveredVals = pts.map((p) => evalInterior(p.q));
  const coveredMinVal = Math.min(...coveredVals);
  const coveredMaxVal = Math.max(...coveredVals);
  const clampExtrap = (v) => Math.max(coveredMinVal - extrapPadNm, Math.min(coveredMaxVal + extrapPadNm, v));

  const evalAt = (qx) => {
    if (qx < qCoveredMin) return clampExtrap(endLoVal + slopeLow * (qx - qCoveredMin));
    if (qx > qCoveredMax) return clampExtrap(endHiVal + slopeHigh * (qx - qCoveredMax));
    return evalInterior(qx);
  };

  let uncoveredLow = 0;
  let uncoveredHigh = 0;
  const row = legTable.map((node) => {
    if (node.hip < qCoveredMin - 1e-6) uncoveredLow++;
    else if (node.hip > qCoveredMax + 1e-6) uncoveredHigh++;
    return Number(evalAt(node.hip).toFixed(4));
  });
  const coveredCount = legTable.length - uncoveredLow - uncoveredHigh;
  const coveredPct = Number(((coveredCount / legTable.length) * 100).toFixed(1));
  return {
    qCoveredMin,
    qCoveredMax,
    uncoveredLow,
    uncoveredHigh,
    uncoveredHighStance: upQDir < 0 ? uncoveredLow : uncoveredHigh,
    uncoveredLowStance: upQDir < 0 ? uncoveredHigh : uncoveredLow,
    coveredPct,
    fitRmseNm,
    fitDegree,
    row,
  };
}

/**
 * Bin continuous bidirectional chassis height-sweep stream samples by actual measured `q`
 * per leg, rejecting stalled/stuck, reverse, and snap-release frames, trimming turnaround
 * margins, summarizing each (node, dir) bin via 20% trimmed mean, canceling hysteresis on
 * paired UP/DN bins, and fitting a smooth Huber-IRLS Legendre curve onto LEG_TABLE.
 */
function binTauArmSweepSamples(streamSamples, legTable, {
  legMass,
  gravity = 9.81,
  minVelRadS = 0.04,
  maxVelRadS = 1.2,
  turnPadRad = null,
  smooth = true,
} = {}) {
  if (!Array.isArray(legTable) || legTable.length < 3) {
    throw new Error("缺少 LEG_TABLE");
  }
  const nNom = (Number(legMass) * gravity) / 4.0;
  const heightDir = Math.sign(legTable[legTable.length - 1].height - legTable[0].height) || 1;
  const hipDir = Math.sign(legTable[legTable.length - 1].hip - legTable[0].hip) || -1;
  const upQDir = hipDir * heightDir;
  const legNodes = [...legTable].sort((a, b) => a.hip - b.hip);
  const stepQ = Math.abs(legNodes[legNodes.length - 1].hip - legNodes[0].hip) / (legNodes.length - 1);

  const median = (vals) => {
    const s = [...vals].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
  };
  const trimmedMean = (vals, frac = 0.2) => {
    if (vals.length < 5) return median(vals);
    const s = [...vals].sort((a, b) => a - b);
    const k = Math.floor(s.length * frac);
    const slice = s.slice(k, s.length - k);
    return slice.reduce((acc, x) => acc + x, 0) / slice.length;
  };
  const summarizeBin = (arr) => {
    const arms = arr.map((x) => x.tauArm);
    const qMean = arr.reduce((s, x) => s + x.q, 0) / arr.length;
    const rawMean = arms.reduce((s, x) => s + x, 0) / arms.length;
    const std = Math.sqrt(arms.reduce((s, x) => s + (x - rawMean) ** 2, 0) / arr.length);
    return { qMean, arm: trimmedMean(arms, 0.2), std, n: arr.length };
  };

  const tables = [];
  const diagnostics = [];
  const perLegBinMap = [new Map(), new Map(), new Map(), new Map()];

  for (let leg = 0; leg < 4; leg++) {
    const filterFrames = (vMin) => {
      const kept = [];
      let stalledRejected = 0;
      let reverseRejected = 0;
      let fastRejected = 0;
      for (const f of streamSamples || []) {
        if (!f || (f.dir !== "up" && f.dir !== "dn")) continue;
        const q = f.q?.[leg];
        const tau = f.tau?.[leg];
        if (!Number.isFinite(q) || !Number.isFinite(tau)) continue;
        const qd = f.qd?.[leg];
        if (Number.isFinite(qd)) {
          const qMoveDir = f.dir === "up" ? upQDir : -upQDir;
          const vAlong = qd * qMoveDir;
          if (vAlong < -0.05) { reverseRejected++; continue; }
          if (vAlong < vMin) { stalledRejected++; continue; }
          if (vAlong > maxVelRadS) { fastRejected++; continue; }
        }
        const geo = interpLegGeo(legTable, q);
        kept.push({ dir: f.dir, q, tau, tauArm: tau - nNom * geo.ell });
      }
      return { kept, stalledRejected, reverseRejected, fastRejected };
    };

    let flt = filterFrames(minVelRadS);
    let velFilterRelaxed = false;
    const countDirs = (arr) => {
      let u = 0, d = 0;
      for (const x of arr) if (x.dir === "up") u++; else d++;
      return { u, d };
    };
    let dc = countDirs(flt.kept);
    if ((dc.u < 10 || dc.d < 10) && minVelRadS > 0) {
      const relaxed = filterFrames(0);
      const rdc = countDirs(relaxed.kept);
      if (rdc.u >= dc.u && rdc.d >= dc.d) {
        flt = relaxed;
        dc = rdc;
        velFilterRelaxed = true;
      }
    }
    if (dc.u < 3 || dc.d < 3) {
      throw new Error(`${LEG_NAMES[leg]} 有效运动采样帧不足 (UP=${dc.u}, DN=${dc.d})，请检查腿部是否自由运动`);
    }

    let upMin = Infinity, upMax = -Infinity, dnMin = Infinity, dnMax = -Infinity;
    for (const x of flt.kept) {
      if (x.dir === "up") { if (x.q < upMin) upMin = x.q; if (x.q > upMax) upMax = x.q; }
      else { if (x.q < dnMin) dnMin = x.q; if (x.q > dnMax) dnMax = x.q; }
    }
    const effLo = Math.max(upMin, dnMin);
    const effHi = Math.min(upMax, dnMax);
    const effSpan = effHi - effLo;
    if (!Number.isFinite(effSpan) || effSpan < stepQ * 1.8) {
      throw new Error(`${LEG_NAMES[leg]} 实测双向运动重叠区间过窄 ([${effLo.toFixed(3)}, ${effHi.toFixed(3)}] rad)`);
    }

    const pad = turnPadRad !== null
      ? Math.max(0.005, Number(turnPadRad))
      : Math.min(0.08, Math.max(0.045, effSpan * 0.08));
    const innerLo = effLo + pad;
    const innerHi = effHi - pad;
    const bins = legNodes
      .filter((nd) => nd.hip >= innerLo - 1e-6 && nd.hip <= innerHi + 1e-6)
      .map((nd) => ({ hip: nd.hip, height: nd.height, up: [], dn: [] }));
    if (bins.length < 3) {
      throw new Error(`${LEG_NAMES[leg]} 折返裁边后有效分箱不足 (${bins.length} < 3)`);
    }

    const qBase = legNodes[0].hip;
    const binByHipKey = new Map(bins.map((b) => [b.hip.toFixed(6), b]));
    for (const x of flt.kept) {
      if (x.q < innerLo - 1e-6 || x.q > innerHi + 1e-6) continue;
      const idx = Math.round((x.q - qBase) / stepQ);
      if (idx < 0 || idx >= legNodes.length) continue;
      const b = binByHipKey.get(legNodes[idx].hip.toFixed(6));
      if (!b || Math.abs(x.q - b.hip) > 0.5 * stepQ + 1e-6) continue;
      b[x.dir].push(x);
    }

    const buildPairs = (minPerBin) => {
      const res = [];
      for (const b of bins) {
        if (b.up.length >= minPerBin && b.dn.length >= minPerBin) {
          res.push({ hip: b.hip, height: b.height, up: summarizeBin(b.up), dn: summarizeBin(b.dn) });
        }
      }
      return res;
    };
    let pairs = buildPairs(4);
    if (pairs.length < 5) pairs = buildPairs(3);
    if (pairs.length < 5) pairs = buildPairs(2);
    if (pairs.length < 5) pairs = buildPairs(1);

    let outlierBinsRejected = 0;
    if (pairs.length >= 7) {
      const medCount = median(pairs.flatMap((p) => [p.up.n, p.dn.n]));
      const medStd = median(pairs.flatMap((p) => [p.up.std, p.dn.std]));
      const pairHysts = pairs.map((p) => 0.5 * Math.abs(p.up.arm - p.dn.arm));
      const medPairHyst = median(pairHysts);
      const maxHystDev = Math.max(0.22, 0.25 * medPairHyst);
      const minCount = Math.max(2, Math.floor(0.2 * medCount));
      const maxStd = Math.max(0.40, 2.8 * medStd);
      const kept = pairs.filter((p, i) =>
        p.up.n >= minCount && p.dn.n >= minCount &&
        p.up.std <= maxStd && p.dn.std <= maxStd &&
        Math.abs(pairHysts[i] - medPairHyst) <= maxHystDev
      );
      if (kept.length >= 5) {
        outlierBinsRejected = pairs.length - kept.length;
        pairs = kept;
      }
    }
    if (pairs.length < 3) {
      throw new Error(`${LEG_NAMES[leg]} 有效双向配对分箱不足 (${pairs.length} < 3)`);
    }

    let maxHyst = 0;
    const hysts = [];
    const pts = pairs.map((p) => {
      const qMid = 0.5 * (p.up.qMean + p.dn.qMean);
      const armMid = 0.5 * (p.up.arm + p.dn.arm);
      const hyst = 0.5 * Math.abs(p.up.arm - p.dn.arm);
      if (hyst > maxHyst) maxHyst = hyst;
      hysts.push(hyst);
      perLegBinMap[leg].set(p.hip.toFixed(6), p);
      return {
        q: qMid,
        tauArm: armMid,
        armUp: p.up.arm,
        armDn: p.dn.arm,
        stdUp: p.up.std,
        stdDn: p.dn.std,
        nUp: p.up.n,
        nDn: p.dn.n,
        hyst,
        weight: 1 / (0.04 + p.up.std * p.up.std + p.dn.std * p.dn.std),
      };
    });
    pts.sort((a, b) => a.q - b.q);

    const fin = finalizeTauArmLegRow(pts, legTable, { upQDir, smooth });
    tables.push(fin.row);
    diagnostics.push({
      leg,
      name: LEG_NAMES[leg],
      ...fin,
      pairedBins: pairs.length,
      totalInnerBins: bins.length,
      effLo,
      effHi,
      turnPadRad: pad,
      stalledRejected: flt.stalledRejected,
      reverseRejected: flt.reverseRejected,
      fastRejected: flt.fastRejected,
      outlierBinsRejected,
      velFilterRelaxed,
      unpairedFallback: false,
      medHystNm: median(hysts),
      maxHystNm: maxHyst,
      pts,
    });
  }

  // Emit compact per-node binned UP/DN stepRecords for CSV export compatibility.
  const orderedNodes = [...legTable].sort((a, b) => a.height - b.height);
  const stepRecords = [];
  for (const dir of ["up", "dn"]) {
    const seq = dir === "up" ? orderedNodes : [...orderedNodes].reverse();
    for (const nd of seq) {
      const key = nd.hip.toFixed(6);
      if (!perLegBinMap.some((m) => m.has(key))) continue;
      const legs = [0, 1, 2, 3].map((l) => {
        const p = perLegBinMap[l].get(key);
        const side = p ? p[dir] : null;
        return { leg: l, name: LEG_NAMES[l], q: side ? Number(side.qMean.toFixed(4)) : null, tauArm: side ? Number(side.arm.toFixed(4)) : null };
      });
      stepRecords.push({ targetZ: Number(nd.height.toFixed(4)), dir, zActual: Number(nd.height.toFixed(4)), theta: 0, phi: 0, legs });
    }
  }

  return { tables, diagnostics, stepRecords };
}

/**
 * Pair UP and DN sweeps by actual measured `q` per leg (not by `targetZ`) to cancel
 * joint Coulomb hysteresis accurately even when UP/DN lag at different angles or stick
 * near turnaround, then interpolate/smooth onto all LEG_TABLE[i].hip nodes with bounded
 * C0 linear extrapolation outside the covered overlap.
 */
function buildTauArmTables(stepRecords, legTable, { smooth = true } = {}) {
  if (!Array.isArray(legTable) || legTable.length < 2) {
    throw new Error("缺少 LEG_TABLE");
  }
  const heightDir = Math.sign(legTable[legTable.length - 1].height - legTable[0].height) || 1;
  const hipDir = Math.sign(legTable[legTable.length - 1].hip - legTable[0].hip) || -1;
  // Direction q moves when chassis height increases (for current cars: -1, taller => more negative q)
  const upQDir = hipDir * heightDir;
  const MIN_STEP_DQ = 0.005;
  const MERGE_DQ = 0.002;

  const mergeSortedByQ = (arr) => {
    const sorted = [...arr].sort((a, b) => a.q - b.q);
    const out = [];
    for (const pt of sorted) {
      const prev = out[out.length - 1];
      if (prev && Math.abs(pt.q - prev.q) < MERGE_DQ) {
        const n = prev._n + 1;
        prev.q = (prev.q * prev._n + pt.q) / n;
        prev.tauArm = (prev.tauArm * prev._n + pt.tauArm) / n;
        prev._n = n;
      } else {
        out.push({ q: pt.q, tauArm: pt.tauArm, _n: 1 });
      }
    }
    return out.map(({ q, tauArm }) => ({ q, tauArm }));
  };

  const buildDirectedCurve = (raw, zOrder, qMoveDir) => {
    if (!raw.length) return { curve: [], stuckDropped: 0 };
    const seq = [...raw].sort((a, b) => {
      const dz = (Number.isFinite(a.targetZ) && Number.isFinite(b.targetZ)) ? (a.targetZ - b.targetZ) * zOrder : 0;
      return dz !== 0 ? dz : a.idx - b.idx;
    });
    const clusters = [];
    for (const pt of seq) {
      const cur = clusters[clusters.length - 1];
      if (!cur || (pt.q - cur.anchorQ) * qMoveDir >= MIN_STEP_DQ) {
        clusters.push({ anchorQ: pt.q, items: [pt] });
      } else {
        cur.items.push(pt);
      }
    }
    const kept = [];
    let stuckDropped = 0;
    for (let ci = 0; ci < clusters.length; ci++) {
      const items = clusters[ci].items;
      // Drop leading multi-sample stuck plateau (un-reversed friction right after turnaround).
      if (ci === 0 && items.length > 1) {
        stuckDropped += items.length;
        continue;
      }
      // For mid-sweep/end stick-slip, keep only the first sample that arrived via actual motion.
      kept.push(items[0]);
      stuckDropped += items.length - 1;
    }
    const filtered = mergeSortedByQ(kept);
    if (filtered.length >= 2) return { curve: filtered, stuckDropped };
    return { curve: mergeSortedByQ(raw), stuckDropped: 0 };
  };

  const interpCurve = (curve, qx) => {
    if (qx <= curve[0].q) return curve[0].tauArm;
    const last = curve[curve.length - 1];
    if (qx >= last.q) return last.tauArm;
    for (let k = 0; k < curve.length - 1; k++) {
      if (qx <= curve[k + 1].q) {
        const dq = curve[k + 1].q - curve[k].q;
        const t = Math.abs(dq) > 1e-9 ? (qx - curve[k].q) / dq : 0;
        return curve[k].tauArm + t * (curve[k + 1].tauArm - curve[k].tauArm);
      }
    }
    return last.tauArm;
  };

  const tables = [];
  const diagnostics = [];

  for (let leg = 0; leg < 4; leg++) {
    const upRaw = [];
    const dnRaw = [];
    const allRaw = [];
    for (let idx = 0; idx < stepRecords.length; idx++) {
      const rec = stepRecords[idx];
      const legData = rec.legs && rec.legs[leg];
      if (!legData || !Number.isFinite(legData.q) || !Number.isFinite(legData.tauArm)) continue;
      const item = { idx, targetZ: Number(rec.targetZ), q: legData.q, tauArm: legData.tauArm, dir: rec.dir };
      allRaw.push(item);
      if (rec.dir === "up") upRaw.push(item);
      else if (rec.dir === "dn") dnRaw.push(item);
    }

    const upBuilt = buildDirectedCurve(upRaw, +1, upQDir);
    const dnBuilt = buildDirectedCurve(dnRaw, -1, -upQDir);
    const upCurve = upBuilt.curve;
    const dnCurve = dnBuilt.curve;
    const stuckDropped = upBuilt.stuckDropped + dnBuilt.stuckDropped;

    const pts = [];
    let maxHyst = 0;
    let unpairedFallback = false;

    if (upCurve.length >= 2 && dnCurve.length >= 2) {
      const qOvLo = Math.max(upCurve[0].q, dnCurve[0].q);
      const qOvHi = Math.min(upCurve[upCurve.length - 1].q, dnCurve[dnCurve.length - 1].q);
      if (qOvHi > qOvLo + 1e-4) {
        const rawGrid = [qOvLo, qOvHi];
        for (const node of legTable) {
          if (node.hip > qOvLo + 1e-6 && node.hip < qOvHi - 1e-6) rawGrid.push(node.hip);
        }
        if (rawGrid.length < 3) {
          for (const p of upCurve) if (p.q > qOvLo + 1e-6 && p.q < qOvHi - 1e-6) rawGrid.push(p.q);
          for (const p of dnCurve) if (p.q > qOvLo + 1e-6 && p.q < qOvHi - 1e-6) rawGrid.push(p.q);
        }
        rawGrid.sort((a, b) => a - b);
        const qGrid = [];
        for (const qx of rawGrid) {
          if (!qGrid.length || qx - qGrid[qGrid.length - 1] > 1e-4) qGrid.push(qx);
        }
        if (qGrid.length === 2) {
          qGrid.splice(1, 0, 0.5 * (qOvLo + qOvHi));
        }
        for (const qx of qGrid) {
          const armUp = interpCurve(upCurve, qx);
          const armDn = interpCurve(dnCurve, qx);
          const hyst = 0.5 * Math.abs(armUp - armDn);
          if (hyst > maxHyst) maxHyst = hyst;
          pts.push({ q: qx, tauArm: 0.5 * (armUp + armDn), armUp, armDn, hyst });
        }
      }
    }

    if (pts.length < 3) {
      unpairedFallback = true;
      pts.length = 0;
      for (const p of mergeSortedByQ(allRaw)) {
        pts.push({ q: p.q, tauArm: p.tauArm, hyst: 0 });
      }
    }
    if (pts.length < 3) {
      throw new Error(`${LEG_NAMES[leg]} 有效采样点不足 (${pts.length} < 3)`);
    }

    const fin = finalizeTauArmLegRow(pts, legTable, { upQDir, smooth });
    tables.push(fin.row);
    diagnostics.push({
      leg,
      name: LEG_NAMES[leg],
      ...fin,
      stuckDropped,
      unpairedFallback,
      maxHystNm: maxHyst,
      pts,
    });
  }
  return { tables, diagnostics };
}

/**
 * Computes new LEG_CALIB[4].zero_deg so current mechanical resting stop equals targetHipRad (e.g. LEG_TABLE[0].hip).
 * Formula in chassis.c: q[i] = (total_angle - zero_deg) * hip_sign * DEG2RAD
 * => zero_deg = total_angle - (targetHipDeg / hip_sign)
 */
function computeLegCalibFromAngles(currentTotalDegs, existingCalib, targetHipRad = 0) {
  const targetHipDeg = targetHipRad * RAD2DEG;
  const updated = [];
  for (let i = 0; i < 4; i++) {
    const old = existingCalib[i] || { zero_deg: 0, hip_sign: i === 0 || i === 1 ? -1 : 1, wheel_sign: 1 };
    const tot = Number(currentTotalDegs[i]);
    if (!Number.isFinite(tot)) throw new Error(`${LEG_NAMES[i]} 读取角度非法: ${currentTotalDegs[i]}`);
    const newZero = tot - targetHipDeg / old.hip_sign;
    updated.push({
      leg: i,
      name: LEG_NAMES[i],
      oldZeroDeg: old.zero_deg,
      newZeroDeg: Number(newZero.toFixed(2)),
      deltaDeg: Number((newZero - old.zero_deg).toFixed(2)),
      measuredTotalDeg: Number(tot.toFixed(2)),
      hip_sign: old.hip_sign,
      wheel_sign: old.wheel_sign,
    });
  }
  return updated;
}

// ==================== Hardware Live Tuner & Calibration Engine ====================

class TunerEngine extends EventEmitter {
  constructor(configPath) {
    super();
    this.configPath = configPath;
    this.config = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
    this.session = new OpenOcdSession(this.config.openocdExe);
    this.session.onLog = (line) => this.emit("log", { src: "openocd", text: line });
    this.session.onDisconnect = (err) => {
      const wasConn = this.connected;
      this.connected = false;
      killOwnedOpenOcd();
      this.stopPolling();
      this._clearRuntimeState();
      this.disconnectReason = err.message || "OpenOCD 意外断开";
      this.linkHealth = { state: "disconnected", errStreak: 0, lastOkAt: this.linkHealth?.lastOkAt || 0, lastError: this.disconnectReason };
      if (wasConn) {
        this.emit("log", { src: "system", level: "error", text: this.disconnectReason });
      }
      this.emit("status", this.getStatus());
    };

    this.connected = false;
    this.elfInfo = null;
    this.rttReader = new RttReader();
    this._rttLastPollAt = 0;
    this._lastRttAlertKeySet = new Set();
    this._runtimeCanRegistry = { ok: false, slots: [], count: 0 };
    this._cachedStaticIdScan = null;
    this._cachedStaticIdScanAt = 0;
    this._idAuditTimer = null;
    this.lastIdAudit = null;
    this._clearRuntimeState();
    this.disconnectReason = null;
    this.linkHealth = { state: "disconnected", errStreak: 0, lastOkAt: 0, lastError: null };
    this.pollErrorDisconnectThreshold = 4;
    this._autoDisconnecting = false;
    this._resolvingMeta = new Set();
    this.pollTimer = null;
    this.pollBusy = false;
    this.activeTask = null;
    this.probeScan = null;
    this.cachedProbes = [];
    this.cachedOpenOcdProcs = [];
    this.refreshHardwareInventory();
    this._connChain = Promise.resolve();
    this._wsWatchers = [];
    this._wsStatTimer = null;
    this._wsDebounceTimer = null;
    this._elfDebounceTimer = null;
    this._elfRetryTimer = null;
    this._lastGimbalMotorsSig = "";
    this._lastGimbalSourceMtimes = "";
    this._lastElfStatSig = "";
    this._cachedGimbalMotors = null;
    this._flashing = false;
    this._setupWorkspaceWatch();
  }

  _getGimbalMotorConfig(force = false) {
    if (!force && this._cachedGimbalMotors) return this._cachedGimbalMotors;
    try {
      const gm = configMgr.readGimbalMotorTypes(this.config.workspaceDir, this.config.activeCar || "SENTRY");
      this._cachedGimbalMotors = gm;
      return gm;
    } catch {
      return null;
    }
  }

  _gimbalWatchMtimes() {
    const ws = this.config.workspaceDir;
    if (!ws) return "";
    const targets = [
      path.join(ws, "application", "gimbal", "gimbal.c"),
      path.join(ws, "modules", "motor", "motor_def.h"),
      path.join(ws, "application", "robot_param.h"),
    ];
    return targets.map((p) => {
      try {
        const st = fs.statSync(p);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "missing";
      }
    }).join("|");
  }

  _checkGimbalSourceChanged(emitOnChange = true) {
    const gm = this._getGimbalMotorConfig(true);
    const sig = gm ? JSON.stringify({
      exists: gm.exists,
      yaw: gm.yaw,
      pitch: gm.pitch,
      enumByValue: gm.motorEnumByValue,
    }) : "null";
    this._lastGimbalSourceMtimes = this._gimbalWatchMtimes();
    if (sig !== this._lastGimbalMotorsSig) {
      const hadPrev = this._lastGimbalMotorsSig !== "";
      this._lastGimbalMotorsSig = sig;
      if (emitOnChange && hadPrev) {
        this.emit("status", this.getStatus());
      }
      return true;
    }
    return false;
  }

  _elfStatSig() {
    const resolved = this._resolveElfPath();
    if (!resolved.path) return "none";
    try {
      const st = fs.statSync(resolved.path);
      return `${resolved.source}|${resolved.path}|${st.mtimeMs}:${st.size}`;
    } catch {
      return `${resolved.source}|${resolved.path}|missing`;
    }
  }

  checkElfFileChanged(emitOnChange = true) {
    if (this.activeTask || this._flashing) return false;
    const curSig = this._elfStatSig();
    if (curSig === this._lastElfStatSig) return false;
    const prevSha = this.elfInfo ? this.elfInfo.sha256 : null;
    const prevPath = this.elfResolvedPath || null;
    const prevOk = Boolean(this.identityMatch && this.identityMatch.ok);
    try {
      this.refreshElf();
    } catch {
      // Linker may still be writing the ELF; keep previous elfInfo and retry once shortly.
      if (!this._elfRetryTimer) {
        this._elfRetryTimer = setTimeout(() => {
          this._elfRetryTimer = null;
          this.checkElfFileChanged(true);
        }, 400);
        if (typeof this._elfRetryTimer.unref === "function") this._elfRetryTimer.unref();
      }
      return false;
    }
    const newSha = this.elfInfo ? this.elfInfo.sha256 : null;
    const newPath = this.elfResolvedPath || null;
    const changed = newSha !== prevSha || newPath !== prevPath;
    if (changed) {
      if (this.connected && prevOk && (!this.identityMatch || !this.identityMatch.ok)) {
        this._log(this.identityMatch ? this.identityMatch.reason : "检测到本地 ELF 已更新，与当前板载固件不一致，请重新烧录。", "warn");
      } else if (!this.connected && newSha) {
        const fsSt = this._computeElfFlashStatus();
        if (fsSt && fsSt.stale && fsSt.reason) this._log(fsSt.reason, "warn");
      }
      if (emitOnChange) this.emit("status", this.getStatus());
    }
    return changed;
  }

  _setupWorkspaceWatch() {
    this._closeWorkspaceWatch();
    const ws = this.config.workspaceDir;
    this._lastElfStatSig = this._elfStatSig();

    const scheduleElfCheck = () => {
      if (this._elfDebounceTimer) clearTimeout(this._elfDebounceTimer);
      this._elfDebounceTimer = setTimeout(() => {
        this._elfDebounceTimer = null;
        this.checkElfFileChanged(true);
      }, 200);
      if (typeof this._elfDebounceTimer.unref === "function") this._elfDebounceTimer.unref();
    };

    const addDirWatch = (dir, files, onHit) => {
      try {
        if (!dir || !fs.existsSync(dir)) return;
        const w = fs.watch(dir, { persistent: false }, (_ev, filename) => {
          const fname = filename ? String(filename).toLowerCase() : "";
          if (!fname || files.has(fname)) onHit();
        });
        w.on("error", () => {});
        this._wsWatchers.push(w);
      } catch { /* ignore watch errors */ }
    };

    if (ws) {
      this._checkGimbalSourceChanged(false);
      const scheduleCheck = () => {
        if (this._wsDebounceTimer) clearTimeout(this._wsDebounceTimer);
        this._wsDebounceTimer = setTimeout(() => {
          this._wsDebounceTimer = null;
          this._checkGimbalSourceChanged(true);
        }, 75);
        if (typeof this._wsDebounceTimer.unref === "function") this._wsDebounceTimer.unref();
      };
      addDirWatch(path.join(ws, "application", "gimbal"), new Set(["gimbal.c"]), scheduleCheck);
      addDirWatch(path.join(ws, "modules", "motor"), new Set(["motor_def.h"]), scheduleCheck);
      addDirWatch(path.join(ws, "application"), new Set(["robot_param.h"]), scheduleCheck);

      const scheduleIdAudit = () => {
        if (this._idAuditTimer) clearTimeout(this._idAuditTimer);
        this._idAuditTimer = setTimeout(() => {
          this._idAuditTimer = null;
          this._cachedStaticIdScan = null;
          const audit = this._computeStaticIdAudit();
          this.emit("id_audit", audit);
        }, 160);
        if (typeof this._idAuditTimer.unref === "function") this._idAuditTimer.unref();
      };
      addDirWatch(path.join(ws, "application", "chassis"), new Set(["chassis.c", "chassis.h"]), scheduleIdAudit);
      addDirWatch(path.join(ws, "application", "shoot"), new Set(["shoot.c"]), scheduleIdAudit);
      addDirWatch(path.join(ws, "application", "cmd"), new Set(["robot_cmd.c"]), scheduleIdAudit);
      addDirWatch(path.join(ws, "modules", "DM-IMU-L1"), new Set(["dm_imu.h"]), scheduleIdAudit);
      addDirWatch(path.join(ws, "application", "gimbal"), new Set(["gimbal.c"]), scheduleIdAudit);
      addDirWatch(path.join(ws, "application"), new Set(["robot_param.h"]), scheduleIdAudit);
    }

    const cfgElf = this.config.elfPath || "";
    if (cfgElf) {
      const base = path.basename(cfgElf).toLowerCase();
      const elfFiles = new Set([base, base.replace(/\.elf\.elf$/, ".elf"), `${base}.elf`]);
      addDirWatch(path.dirname(cfgElf), elfFiles, scheduleElfCheck);
    }

    // Fallback mtime stat check in case an editor/linker atomic-swap bypasses ReadDirectoryChangesW
    this._wsStatTimer = setInterval(() => {
      if (ws) {
        const curMtimes = this._gimbalWatchMtimes();
        if (curMtimes !== this._lastGimbalSourceMtimes) {
          this._checkGimbalSourceChanged(true);
        }
      }
      if (this._elfStatSig() !== this._lastElfStatSig) {
        this.checkElfFileChanged(true);
      }
    }, 650);
    if (typeof this._wsStatTimer.unref === "function") this._wsStatTimer.unref();
  }

  _closeWorkspaceWatch() {
    for (const w of this._wsWatchers || []) {
      try { w.close(); } catch {}
    }
    this._wsWatchers = [];
    if (this._wsStatTimer) {
      clearInterval(this._wsStatTimer);
      this._wsStatTimer = null;
    }
    if (this._wsDebounceTimer) {
      clearTimeout(this._wsDebounceTimer);
      this._wsDebounceTimer = null;
    }
    if (this._elfDebounceTimer) {
      clearTimeout(this._elfDebounceTimer);
      this._elfDebounceTimer = null;
    }
    if (this._elfRetryTimer) {
      clearTimeout(this._elfRetryTimer);
      this._elfRetryTimer = null;
    }
    if (this._idAuditTimer) {
      clearTimeout(this._idAuditTimer);
      this._idAuditTimer = null;
    }
  }

  dispose() {
    this._closeWorkspaceWatch();
    this.stopPolling();
  }

  _clearRuntimeState() {
    this.ptrs = {
      yawMotor: 0,
      pitchMotor: 0,
      dmImu: 0,
      chassisImu: 0,
      frictionL: 0,
      frictionR: 0,
      loader: 0,
      hip: [0, 0, 0, 0],
      driven: [0, 0, 0, 0],
    };
    this.motorMeta = {};
    this._dmImuTracker = {};
    this._resolvingMeta = new Set();
    this.mcuIdentity = null;
    this.identityMatch = null;
    this.verifiedElfSha256 = null;
    this.verifiedElfInfo = null;
    this.pitchLimitState = null;
    this.lastTelemetry = null;
    if (this.rttReader) this.rttReader.reset();
    this._rttLastPollAt = 0;
    if (this._lastRttAlertKeySet) this._lastRttAlertKeySet.clear();
    this._runtimeCanRegistry = { ok: false, slots: [], count: 0 };
    this._lastIdAudit = null;
    this.lastIdAudit = null;
  }

  _getStaticIdScan(force = false) {
    const now = Date.now();
    if (!force && this._cachedStaticIdScan && now - this._cachedStaticIdScanAt < 2500) {
      return this._cachedStaticIdScan;
    }
    const scan = canIdAudit.scanWorkspaceCanIds(this.config.workspaceDir);
    this._cachedStaticIdScan = scan;
    this._cachedStaticIdScanAt = now;
    return scan;
  }

  _computeStaticIdAudit() {
    const board = (this.connected && this.mcuIdentity?.boardName) ? this.mcuIdentity.boardName : (this.config.activeBoard || "CHASSIS");
    const audit = canIdAudit.buildFullIdAudit({
      workspaceDir: this.config.workspaceDir,
      activeBoard: board,
      connected: this.connected,
      runtimeSlots: this._runtimeCanRegistry?.slots || [],
      runtimeOk: Boolean(this._runtimeCanRegistry?.ok),
      runtimeMeta: this.motorMeta,
      telemetry: this.lastTelemetry,
      rttSnapshot: this.rttReader ? this.rttReader.getSnapshot() : null,
      staticScan: this._getStaticIdScan(false),
    });
    this.lastIdAudit = audit;
    return audit;
  }

  clearRttLogs() {
    if (this.rttReader) this.rttReader.clearLogs();
    if (this._lastRttAlertKeySet) this._lastRttAlertKeySet.clear();
    const audit = this._computeStaticIdAudit();
    this.emit("id_audit", audit);
    return audit;
  }

  async refreshCanIdAudit({ forceStatic = false, forceRuntime = false, pollRtt = false } = {}) {
    const pollElf = this.verifiedElfInfo || this.elfInfo;
    if (this.connected && this.session && pollElf) {
      if (pollRtt) {
        this._rttLastPollAt = Date.now();
        try {
          const rttAddr = pollElf.symbols?.["_SEGGER_RTT"]?.addr || 0;
          const res = await this.rttReader.poll(this.session, rttAddr);
          for (const a of res.newAlerts || []) {
            if (!this._lastRttAlertKeySet.has(a.key)) {
              this._lastRttAlertKeySet.add(a.key);
              const lvl = a.severity === "error" ? "error" : "warn";
              this._log(a.message, lvl, "rtt");
            }
          }
        } catch (err) {
          this.rttReader.state = "error";
          this.rttReader.lastError = err.message;
        }
      }
      if (forceRuntime || !this._runtimeCanRegistry?.ok) {
        try {
          const board = this.mcuIdentity?.boardName || this.config.activeBoard || "CHASSIS";
          this._runtimeCanRegistry = await canIdAudit.readRuntimeCanRegistry(
            this.session, pollElf, this.ptrs, this.motorMeta, board
          );
        } catch {
          // leave previous registry state
        }
      }
    }
    const board = (this.connected && this.mcuIdentity?.boardName) ? this.mcuIdentity.boardName : (this.config.activeBoard || "CHASSIS");
    const audit = canIdAudit.buildFullIdAudit({
      workspaceDir: this.config.workspaceDir,
      activeBoard: board,
      connected: this.connected,
      runtimeSlots: this._runtimeCanRegistry?.slots || [],
      runtimeOk: Boolean(this._runtimeCanRegistry?.ok),
      runtimeMeta: this.motorMeta,
      telemetry: this.lastTelemetry,
      rttSnapshot: this.rttReader ? this.rttReader.getSnapshot() : null,
      staticScan: this._getStaticIdScan(forceStatic),
    });
    this.lastIdAudit = audit;
    this.emit("id_audit", audit);
    return audit;
  }

  _serializeConn(fn) {
    const p = this._connChain.then(fn, fn);
    this._connChain = p.catch(() => {});
    return p;
  }

  refreshHardwareInventory() {
    this.probeScan = scanProbes();
    this.cachedProbes = this.probeScan.probes;
    this.cachedOpenOcdProcs = listOpenOcdProcesses();
    return { probes: this.cachedProbes, openocdProcesses: this.cachedOpenOcdProcs, probeScan: this.probeScan };
  }

  saveConfig(next) {
    const prevWs = this.config.workspaceDir;
    const prevCar = this.config.activeCar;
    const prevElf = this.config.elfPath;
    this.config = { ...this.config, ...next };
    if (this.session && this.config.openocdExe) {
      this.session.openocdExe = this.config.openocdExe;
    }
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), "utf8");
    if (this.config.workspaceDir !== prevWs || this.config.activeCar !== prevCar || this.config.elfPath !== prevElf) {
      this._lastGimbalMotorsSig = "";
      this._cachedStaticIdScan = null;
      this._cachedStaticIdScanAt = 0;
      this.lastIdAudit = null;
      this._setupWorkspaceWatch();
    } else if (next && next.activeBoard) {
      this.lastIdAudit = null;
    }
  }

  _log(text, level = "info", src = "tuner") {
    this.emit("log", { src, level, text });
  }

  _resolvedToolsConfig() {
    const tc = toolchainMgr.inspectToolchain(this.config, { includeRegistryPath: false });
    return {
      ...this.config,
      openocdExe: tc.effectiveMap.openocd || this.config.openocdExe,
      armGdbExe: tc.effectiveMap.armGdb || this.config.armGdbExe,
      armNmExe: tc.effectiveMap.armNm || this.config.armNmExe,
      armReadelfExe: tc.effectiveMap.armReadelf || this.config.armReadelfExe,
      cmakeExe: tc.effectiveMap.cmake || this.config.cmakeExe,
      ninjaDir: tc.effectiveMap.ninja ? path.dirname(tc.effectiveMap.ninja) : this.config.ninjaDir,
    };
  }

  _resolveElfPath() {
    const configured = this.config.elfPath || "";
    if (configured) {
      if (/\.elf\.elf$/i.test(configured)) {
        const normalized = configured.replace(/\.elf\.elf$/i, ".elf");
        if (fs.existsSync(normalized)) return { path: normalized, source: "workspace" };
        if (fs.existsSync(configured)) return { path: configured, source: "workspace" };
      } else if (/\.elf$/i.test(configured)) {
        if (fs.existsSync(configured)) return { path: configured, source: "workspace" };
        const legacy = `${configured}.elf`;
        if (fs.existsSync(legacy)) return { path: legacy, source: "workspace" };
      } else if (fs.existsSync(configured)) {
        return { path: configured, source: "workspace" };
      }
    }
    const board = this.config.activeBoard || "GIMBAL";
    const saved = resolveSavedElfPath(board, this.config.firmwareCacheDir || HOST_FIRMWARE_DIR);
    if (saved) return { path: saved, source: "saved" };
    return { path: configured.replace(/\.elf\.elf$/i, ".elf"), source: "missing" };
  }

  _getManifestEntryForBoard(boardName) {
    if (!boardName) return null;
    const manifest = readFirmwareManifest(this.config.firmwareCacheDir || HOST_FIRMWARE_DIR);
    return manifest[boardCacheKey(boardName)] || null;
  }

  _computeElfFlashStatus() {
    if (!this.elfInfo || !this.elfInfo.sha256) return null;
    const elfId = this.elfInfo.fwIdentity;
    const board = (elfId && elfId.boardName) || this.config.activeBoard || null;
    const entry = this._getManifestEntryForBoard(board);
    if (!entry || !entry.sha256) {
      return { board, hasRecord: false, stale: false, sameIdTime: false, reason: null, lastFlashedSha256: null, lastFlashedAt: null };
    }
    const stale = entry.sha256 !== this.elfInfo.sha256;
    const sameIdTime = Boolean(
      elfId && entry.identityDate && entry.identityTime &&
      entry.identityDate === elfId.date && entry.identityTime === elfId.time &&
      entry.board === elfId.boardName && entry.car === elfId.carName
    );
    const reason = stale
      ? `检测到本地 ${board} ELF 已更新 (SHA256 ${this.elfInfo.sha256.slice(0, 8)} ≠ 上次烧录 ${entry.sha256.slice(0, 8)}${sameIdTime ? "，增量编译未刷新编译时间" : ""})，请重新烧录。`
      : null;
    return {
      board,
      hasRecord: true,
      stale,
      sameIdTime,
      reason,
      lastFlashedSha256: entry.sha256,
      lastFlashedAt: entry.savedAt || null,
    };
  }

  _recomputeIdentityMatch({ fromFreshMcuRead = false } = {}) {
    if (!this.connected) return null;
    if (!this.elfInfo) {
      this.identityMatch = { ok: false, reason: "当前工作区 ELF 文件不存在或已删除，请重新编译后再烧录。" };
      return this.identityMatch;
    }
    if (!this.elfInfo.symbols || !this.elfInfo.symbols["g_fw_identity"]) {
      this.identityMatch = { ok: false, reason: "ELF 中未找到 g_fw_identity 符号，请重新编译当前仓库固件。" };
      return this.identityMatch;
    }
    const elfId = this.elfInfo.fwIdentity;
    if (!this.mcuIdentity) {
      this.identityMatch = {
        ok: false,
        reason: "MCU RAM 中未读取到 JFT1 签名（板子可能是旧固件或与当前 ELF 错配，请先一键编译+烧录）。",
      };
      return this.identityMatch;
    }
    if (!elfId || this.mcuIdentity.rawHex !== elfId.rawHex) {
      this.identityMatch = {
        ok: false,
        boardMatch: Boolean(elfId && this.mcuIdentity.boardName === elfId.boardName),
        carMatch: Boolean(elfId && this.mcuIdentity.carName === elfId.carName),
        timestampMatch: false,
        shaMatch: false,
        reason: `ELF (${elfId?.carName}/${elfId?.boardName} ${elfId?.time}) 与 MCU (${this.mcuIdentity.carName}/${this.mcuIdentity.boardName} ${this.mcuIdentity.time}) 不一致！禁止盲写调参，请先烧录一致固件。`,
      };
      return this.identityMatch;
    }
    // Same JFT1 identity bytes: guard against incremental builds where robot.c (__DATE__/__TIME__) was not recompiled.
    let refSha = null;
    let refLabel = "";
    if (!fromFreshMcuRead && this.elfInfo.sha256 && this.verifiedElfSha256 && this.elfInfo.sha256 !== this.verifiedElfSha256) {
      refSha = this.verifiedElfSha256;
      refLabel = "当前已连接固件";
    } else if (this.elfSource !== "saved" && this.elfInfo.sha256) {
      const entry = this._getManifestEntryForBoard(this.mcuIdentity.boardName);
      if (
        entry && entry.sha256 && entry.sha256 !== this.elfInfo.sha256 &&
        entry.board === this.mcuIdentity.boardName && entry.car === this.mcuIdentity.carName &&
        entry.identityDate === this.mcuIdentity.date && entry.identityTime === this.mcuIdentity.time
      ) {
        refSha = entry.sha256;
        refLabel = "上次烧录固件";
      }
    }
    if (refSha) {
      this.identityMatch = {
        ok: false,
        boardMatch: true,
        carMatch: true,
        timestampMatch: true,
        shaMatch: false,
        reason: `ELF 已重新编译 (SHA256 ${this.elfInfo.sha256.slice(0, 8)} ≠ ${refLabel} ${refSha.slice(0, 8)}，增量编译未刷新 robot.c 时间 ${elfId.time})！禁止盲写调参，请先重新烧录。`,
      };
      return this.identityMatch;
    }
    this.identityMatch = {
      ok: true,
      boardMatch: true,
      carMatch: true,
      timestampMatch: true,
      shaMatch: true,
      reason: `验证通过 (${this.mcuIdentity.carName}/${this.mcuIdentity.boardName} @ ${this.mcuIdentity.date} ${this.mcuIdentity.time})`,
    };
    return this.identityMatch;
  }

  refreshElf() {
    const resolved = this._resolveElfPath();
    this.elfResolvedPath = resolved.path;
    this.elfSource = resolved.source;
    if (!resolved.path || !fs.existsSync(resolved.path)) {
      this.elfInfo = null;
      this._lastElfStatSig = this._elfStatSig();
      if (this.connected) this._recomputeIdentityMatch();
      return null;
    }
    const tools = this._resolvedToolsConfig();
    try {
      this.elfInfo = inspectElf(resolved.path, tools);
      this._lastElfStatSig = this._elfStatSig();
      if (this.connected) this._recomputeIdentityMatch();
      return this.elfInfo;
    } catch (e) {
      if (!fs.existsSync(tools.armNmExe) || !fs.existsSync(tools.armGdbExe)) {
        throw new Error("缺少 ARM ELF 解析工具 (arm-none-eabi-nm / arm-none-eabi-gdb)，且该 ELF 没有预解析缓存；请在【工具链检测与配置】中选择工具链文件夹。");
      }
      throw e;
    }
  }

  getStatus() {
    let parsedCfg = null;
    const gimbalMotors = this._getGimbalMotorConfig(true);
    try {
      parsedCfg = configMgr.readAllConfig(this.config.workspaceDir, this.config.activeCar || "SENTRY");
      if (parsedCfg && !parsedCfg.gimbalMotors && gimbalMotors) parsedCfg.gimbalMotors = gimbalMotors;
    } catch {
      if (gimbalMotors) parsedCfg = { gimbalMotors };
    }
    if (gimbalMotors) {
      this._lastGimbalMotorsSig = JSON.stringify({
        exists: gimbalMotors.exists,
        yaw: gimbalMotors.yaw,
        pitch: gimbalMotors.pitch,
        enumByValue: gimbalMotors.motorEnumByValue,
      });
    }
    return {
      appVersion: APP_VERSION,
      connected: this.connected,
      config: this.config,
      elfSource: this.elfSource || null,
      elfInfo: this.elfInfo ? {
        elfPath: this.elfInfo.elfPath,
        sha256: this.elfInfo.sha256,
        mtimeMs: this.elfInfo.mtimeMs,
        fwIdentity: this.elfInfo.fwIdentity,
        symbolCount: Object.keys(this.elfInfo.symbols).length,
        hasDualComm: Boolean(this.elfInfo.symbols["g_chassis_comm_test_req"] || this.elfInfo.symbols["g_gimbal_comm_test_req"]),
        hasPcComm: Boolean(this.elfInfo.symbols["g_pc_comm_test_req"]),
      } : null,
      mcuIdentity: this.mcuIdentity,
      identityMatch: this.identityMatch,
      elfFlashStatus: this._computeElfFlashStatus(),
      ptrs: this.ptrs,
      disconnectReason: this.disconnectReason,
      linkHealth: this.linkHealth,
      activeTask: this.activeTask ? { name: this.activeTask.name, phase: this.activeTask.phase, progress: this.activeTask.progress } : null,
      pitchLimitState: this.pitchLimitState,
      workspaceConfig: parsedCfg,
      probes: this.cachedProbes,
      probeScan: this.probeScan ? {
        source: this.probeScan.source,
        error: this.probeScan.error,
        attempts: this.probeScan.attempts,
        elapsedMs: this.probeScan.elapsedMs,
        scannedAt: this.probeScan.scannedAt,
      } : null,
      openocdProcesses: this.cachedOpenOcdProcs,
      idAudit: this.lastIdAudit || this._computeStaticIdAudit(),
    };
  }

  connect(opts = {}) {
    return this._serializeConn(() => this._connectImpl(opts));
  }

  async _connectImpl({ probe = null, speedKhz = 4000, transport = "swd", quirk = false } = {}) {
    if (this.connected || this.session.proc || this.session.socket) {
      await this._disconnectImpl();
    }
    const effTools = this._resolvedToolsConfig();
    this.session.openocdExe = effTools.openocdExe;
    if (!fs.existsSync(this.session.openocdExe)) {
      throw new Error("未找到 OpenOCD (openocd.exe)，请先在【工具链检测与配置】中选择工具链文件夹。");
    }
    this.refreshElf();
    if (!this.elfInfo) throw new Error(`找不到 ELF 文件: ${this.elfResolvedPath || this.config.elfPath}（也未在上位机 data/firmware 中找到上次烧录缓存）`);

    this.refreshHardwareInventory();
    const procs = this.cachedOpenOcdProcs;
    if (procs.length > 0) {
      this._log(`检测到其他 openocd 进程 (${procs.map((p) => p.Id).join(",")})，它们可能是 EmberProbe/Ozone 等工具占用的，本程序不会自动结束；如连接失败请先断开其他工具，或点击【清理残留 OpenOCD】手动清理。`, "warn");
    }

    const useProbe = probe || (this.cachedProbes.length === 1 ? this.cachedProbes[0] : null);
    try {
      await this.session.connect({ probe: useProbe, speedKhz, transport, quirk });
    } catch (firstErr) {
      this._log(`首次连接未成功 (${firstErr.message.split("\n")[0]})，降速 1000 kHz 并重试...`, "warn");
      await this.session.disconnect().catch(() => {});
      await sleep(500);
      const fallbackProbe = (useProbe && this.cachedProbes.length <= 1) ? { ...useProbe, serialHint: "" } : useProbe;
      await this.session.connect({ probe: fallbackProbe, speedKhz: 1000, transport, quirk });
    }
    this.disconnectReason = null;
    this._autoDisconnecting = false;
    this.connected = true;
    this.linkHealth = { state: "ok", errStreak: 0, lastOkAt: Date.now(), lastError: null };
    try {
      try {
        await this.verifyIdentityAndPointers();
      } catch (e1) {
        this._log(`初次验签读取重试中 (${e1.message})...`, "warn");
        await sleep(350);
        await this.verifyIdentityAndPointers();
      }
    } catch (fatalErr) {
      await this._disconnectImpl().catch(() => {});
      throw fatalErr;
    }
    // Capture boot RTT logs + live can_instance[] registry immediately after SWD attach
    try {
      await this.refreshCanIdAudit({ forceStatic: true, forceRuntime: true, pollRtt: true });
    } catch {}
    this.startPolling();
    this.emit("status", this.getStatus());
    return this.getStatus();
  }

  disconnect(opts = {}) {
    return this._serializeConn(() => this._disconnectImpl(opts));
  }

  async _disconnectImpl({ reason = null } = {}) {
    this.stopPolling();
    if (this.activeTask) this.activeTask.abort = true;
    // Let any in-flight SWD poll finish cleanly before tearing down OpenOCD Tcl socket
    for (let i = 0; i < 20 && this.pollBusy; i++) {
      await sleep(25);
    }
    try {
      await this.session.disconnect();
    } finally {
      killOwnedOpenOcd();
    }
    this.connected = false;
    this._clearRuntimeState();
    this.disconnectReason = reason;
    this.linkHealth = { state: "disconnected", errStreak: 0, lastOkAt: this.linkHealth?.lastOkAt || 0, lastError: reason };
    this._autoDisconnecting = false;
    this.emit("status", this.getStatus());
  }

  handlePowerLossDisconnect(reason) {
    if (this._autoDisconnecting || !this.connected) return Promise.resolve();
    this._autoDisconnecting = true;
    this.stopPolling();
    return this.disconnect({ reason }).catch((err) => {
      this.connected = false;
      this._clearRuntimeState();
      this.disconnectReason = reason || err.message;
      this.linkHealth = { state: "disconnected", errStreak: 0, lastOkAt: this.linkHealth?.lastOkAt || 0, lastError: this.disconnectReason };
      this._autoDisconnecting = false;
      this.emit("status", this.getStatus());
    });
  }

  flashAndReconnect({ probe = null, speedKhz = 4000, transport = "swd", quirk = false, reconnect = true, onProgress = null } = {}) {
    return this._serializeConn(async () => {
      this._flashing = true;
      try {
      if (this.connected || this.session.proc || this.session.socket) {
        await this._disconnectImpl();
      } else {
        const leftover = listOpenOcdProcesses();
        if (leftover.length > 0) {
          this._log(`检测到其他 openocd 进程 (${leftover.map((p) => p.Id).join(",")})，不会自动结束；如烧录失败请先关闭占用探针的工具，或点击【清理残留 OpenOCD】手动清理。`, "warn");
        }
      }
      const effTools = this._resolvedToolsConfig();
      this.session.openocdExe = effTools.openocdExe;
      if (!fs.existsSync(this.session.openocdExe)) {
        throw new Error("未找到 OpenOCD (openocd.exe)，请先在【工具链检测与配置】中选择本地工具链目录。");
      }
      this.refreshElf();
      this.refreshHardwareInventory();
      const useProbe = probe || (this.cachedProbes.length === 1 ? this.cachedProbes[0] : null);
      const flashPath = (this.elfInfo && this.elfInfo.elfPath) || this._resolveElfPath().path;
      let res;
      try {
        res = await this.session.flashElf(flashPath, {
          probe: useProbe,
          speedKhz,
          transport,
          onProgress,
        });
      } catch (firstFlashErr) {
        this._log(`首次烧录未成功 (${firstFlashErr.message.split("\n")[0]})，去序列号并降速 1000 kHz 重试...`, "warn");
        await sleep(450);
        const fallbackProbe = (useProbe && this.cachedProbes.length <= 1) ? { ...useProbe, serialHint: "", vid: "", pid: "" } : (useProbe ? { ...useProbe, serialHint: "" } : null);
        res = await this.session.flashElf(flashPath, {
          probe: fallbackProbe,
          speedKhz: Math.min(speedKhz || 1000, 1000),
          transport,
          onProgress,
        });
      }
      let savedElf = null;
      try {
        savedElf = saveLastFlashedElf(flashPath, this.elfInfo, this.config.firmwareCacheDir || HOST_FIRMWARE_DIR);
        this._log(`已保存上次烧录的 ${savedElf.meta.board} 板 ELF 到上位机目录: ${savedElf.path}`);
      } catch (saveErr) {
        this._log(`保存上次烧录 ELF 失败: ${saveErr.message}`, "warn");
      }
      if (reconnect) {
        await sleep(600); // give STM32 RobotInit time before SWD reconnect
        await this._connectImpl({ probe: useProbe, speedKhz, transport, quirk });
      }
      return { ...res, savedElf };
      } finally {
        this._flashing = false;
      }
    });
  }

  async verifyIdentityAndPointers() {
    if (!this.connected || !this.elfInfo) return;
    const symId = this.elfInfo.symbols["g_fw_identity"];
    if (!symId) {
      this.mcuIdentity = null;
      this.identityMatch = { ok: false, reason: "ELF 中未找到 g_fw_identity 符号，请重新编译当前仓库固件。" };
      return;
    }

    const buf = await this.session.readBytes(symId.addr, 56);
    this.mcuIdentity = decodeFwIdentity(buf);
    this._recomputeIdentityMatch({ fromFreshMcuRead: true });

    if (this.identityMatch && this.identityMatch.ok) {
      this.verifiedElfSha256 = this.elfInfo.sha256;
      this.verifiedElfInfo = this.elfInfo;
      // Auto-sync UI active board/car with verified MCU firmware
      this.config.activeBoard = this.mcuIdentity.boardName === "ONE" ? "GIMBAL" : this.mcuIdentity.boardName;
      if (["SENTRY", "FIRST", "EIGHTH"].includes(this.mcuIdentity.carName)) {
        this.config.activeCar = this.mcuIdentity.carName;
      }
    }

    // Resolve motor/IMU struct pointers dynamically
    const syms = this.elfInfo.symbols;
    const readPtr = async (name) => (syms[name] ? this.session.readTyped(syms[name].addr, "u32") : 0);
    const ym = await readPtr("yaw_motor");
    const pm = await readPtr("pitch_motor");
    const dm = await readPtr("dm_imu_data");
    const ci = await readPtr("Chassis_IMU_data");
    const fl = await readPtr("friction_l");
    const fr = await readPtr("friction_r");
    const ld = await readPtr("loader");
    const hips = [];
    const drivens = [];
    for (let i = 0; i < 4; i++) {
      hips.push(await readPtr(`hip[${i}]`));
      drivens.push(await readPtr(`driven[${i}]`));
    }
    this.ptrs = {
      yawMotor: isSramAddr(ym) ? ym : 0,
      pitchMotor: isSramAddr(pm) ? pm : 0,
      dmImu: isSramAddr(dm) ? dm : 0,
      chassisImu: isSramAddr(ci) ? ci : 0,
      frictionL: isSramAddr(fl) ? fl : 0,
      frictionR: isSramAddr(fr) ? fr : 0,
      loader: isSramAddr(ld) ? ld : 0,
      hip: hips.map((p) => (isSramAddr(p) ? p : 0)),
      driven: drivens.map((p) => (isSramAddr(p) ? p : 0)),
    };
    await this._resolveAllMotorMeta();
  }

  async _readCanInstanceMeta(canPtr, extraReqs = []) {
    const off = this.elfInfo.offsets;
    const syms = this.elfInfo.symbols;
    const subReqs = [...extraReqs];
    if (isSramAddr(canPtr)) {
      if (off.CAN_HANDLE !== undefined) subReqs.push({ key: "canHandle", addr: canPtr + off.CAN_HANDLE, type: "u32" });
      if (off.CAN_TX_ID !== undefined) subReqs.push({ key: "txId", addr: canPtr + off.CAN_TX_ID, type: "u32" });
      if (off.CAN_RX_ID !== undefined) subReqs.push({ key: "rxId", addr: canPtr + off.CAN_RX_ID, type: "u32" });
    }
    const sub = subReqs.length ? await this.session.readMany(subReqs) : {};
    const h1 = syms.hcan1?.addr;
    const h2 = syms.hcan2?.addr;
    const bus = sub.canHandle && sub.canHandle === h1 ? "CAN1" : sub.canHandle && sub.canHandle === h2 ? "CAN2" : "--";
    return { bus, sub };
  }

  async _resolveDmImuMeta() {
    const basePtr = this.ptrs.dmImu;
    if (!this.connected || !this.elfInfo || !isSramAddr(basePtr) || this.motorMeta.dmImu || this._resolvingMeta.has("dmImu")) return;
    this._resolvingMeta.add("dmImu");
    try {
      const off = this.elfInfo.offsets;
      const ptrReqs = [];
      if (off.DM_IMU_CAN_ID !== undefined) ptrReqs.push({ key: "canId", addr: basePtr + off.DM_IMU_CAN_ID, type: "u8" });
      if (off.DM_IMU_MST_ID !== undefined) ptrReqs.push({ key: "mstId", addr: basePtr + off.DM_IMU_MST_ID, type: "u8" });
      if (off.DM_IMU_CAN_INS !== undefined) ptrReqs.push({ key: "canPtr", addr: basePtr + off.DM_IMU_CAN_INS, type: "u32" });
      const first = ptrReqs.length ? await this.session.readMany(ptrReqs) : {};
      const canPtr = isSramAddr(first.canPtr) ? first.canPtr : 0;
      const { bus, sub } = await this._readCanInstanceMeta(canPtr);
      this.motorMeta.dmImu = {
        kind: "dmImu",
        ptr: basePtr,
        canPtr,
        bus,
        canId: first.canId ?? null,
        mstId: first.mstId ?? null,
        txId: sub.txId ?? first.canId ?? null,
        rxId: sub.rxId ?? first.mstId ?? null,
      };
    } catch {
      // ignore transient resolution errors; will retry when pointers heal
    } finally {
      this._resolvingMeta.delete("dmImu");
    }
  }

  async _resolveMotorMeta(key, basePtr, kind) {
    if (!this.connected || !this.elfInfo || !isSramAddr(basePtr) || this.motorMeta[key] || this._resolvingMeta.has(key)) return;
    this._resolvingMeta.add(key);
    try {
      const off = this.elfInfo.offsets;
      const canPtrOff = kind === "dm" ? off.DM_CAN_INS : off.DJI_CAN_INS;
      const daemonPtrOff = kind === "dm" ? off.DM_COMM_DAEMON : off.DJI_DAEMON;
      const ptrReqs = [];
      if (canPtrOff !== undefined) ptrReqs.push({ key: "canPtr", addr: basePtr + canPtrOff, type: "u32" });
      if (daemonPtrOff !== undefined) ptrReqs.push({ key: "daemonPtr", addr: basePtr + daemonPtrOff, type: "u32" });
      if (kind === "dji" && off.DJI_MOTOR_TYPE !== undefined) ptrReqs.push({ key: "motorType", addr: basePtr + off.DJI_MOTOR_TYPE, type: "u8" });
      if (kind === "dm" && off.DM_MOTOR_TYPE !== undefined) ptrReqs.push({ key: "motorType", addr: basePtr + off.DM_MOTOR_TYPE, type: "u8" });
      const first = await this.session.readMany(ptrReqs);
      const canPtr = isSramAddr(first.canPtr) ? first.canPtr : 0;
      const daemonPtr = isSramAddr(first.daemonPtr) ? first.daemonPtr : 0;

      const extraReqs = [];
      if (daemonPtr && off.DAEMON_RELOAD !== undefined) {
        extraReqs.push({ key: "reloadCount", addr: daemonPtr + off.DAEMON_RELOAD, type: "u16" });
      }
      const { bus, sub } = await this._readCanInstanceMeta(canPtr, extraReqs);
      this.motorMeta[key] = {
        kind,
        ptr: basePtr,
        canPtr,
        daemonPtr,
        bus,
        txId: sub.txId ?? null,
        rxId: sub.rxId ?? null,
        reloadCount: sub.reloadCount ?? null,
        motorType: first.motorType ?? null,
      };
    } catch {
      // ignore transient resolution errors; will retry when pointers heal
    } finally {
      this._resolvingMeta.delete(key);
    }
  }

  async _resolveAllMotorMeta() {
    const jobs = [
      ["yawMotor", this.ptrs.yawMotor, "dm"],
      ["pitchMotor", this.ptrs.pitchMotor, "dm"],
      ["frictionL", this.ptrs.frictionL, "dji"],
      ["frictionR", this.ptrs.frictionR, "dji"],
      ["loader", this.ptrs.loader, "dji"],
    ];
    for (let i = 0; i < 4; i++) {
      jobs.push([`hip${i}`, this.ptrs.hip[i], "dm"]);
      jobs.push([`driven${i}`, this.ptrs.driven[i], "dji"]);
    }
    for (const [key, ptr, kind] of jobs) {
      if (isSramAddr(ptr)) await this._resolveMotorMeta(key, ptr, kind);
    }
    if (isSramAddr(this.ptrs.dmImu)) {
      await this._resolveDmImuMeta();
    }
  }

  _requireReady({ write = false, board = null } = {}) {
    if (!this.connected) throw new Error("尚未连接 DAP-Link / OpenOCD");
    if (!this.elfInfo) throw new Error("ELF 未加载");
    if (write && (!this.identityMatch || !this.identityMatch.ok)) {
      throw new Error(this.identityMatch ? this.identityMatch.reason : "ELF 与板载固件身份校验未通过，禁止写入 RAM");
    }
    if (board && this.mcuIdentity && this.mcuIdentity.boardName !== "ONE" && this.mcuIdentity.boardName !== board) {
      throw new Error(`当前连接的是 ${this.mcuIdentity.boardName} 板，无法执行 ${board} 板操作`);
    }
  }

  async _writeSym(symExpr, val, verify = true) {
    const sym = this.elfInfo.symbols[symExpr];
    if (!sym || !sym.writable) throw new Error(`符号不可写或不存在: ${symExpr}`);
    return this.session.writeTyped(sym.addr, sym.type, val, verify);
  }

  async _readSym(symExpr) {
    const sym = this.elfInfo.symbols[symExpr];
    if (!sym) throw new Error(`ELF 中不存在符号: ${symExpr}`);
    return this.session.readTyped(sym.addr, sym.type);
  }

  async _writePtrField(basePtr, offsetKey, type, val, verify = true) {
    if (!isSramAddr(basePtr)) throw new Error("外设指针尚未就绪（MCU 可能尚未初始化完成）");
    const off = this.elfInfo.offsets[offsetKey];
    if (off === undefined) throw new Error(`DWARF 偏移缺失: ${offsetKey}`);
    return this.session.writeTyped(basePtr + off, type, val, verify);
  }

  startPolling(intervalMs = 45) {
    this.stopPolling();
    this.pollActive = true;
    let errStreak = 0;
    const tick = async () => {
      if (!this.pollActive || !this.connected) return;
      if (!this.pollBusy) {
        try {
          await this.pollOnce();
          if (errStreak > 0 && this.connected) {
            if (errStreak >= 2) this._log("SWD 目标通讯已恢复正常", "info");
            this.linkHealth = { state: "ok", errStreak: 0, lastOkAt: Date.now(), lastError: null };
            this.emit("status", this.getStatus());
          } else {
            this.linkHealth.lastOkAt = Date.now();
          }
          errStreak = 0;
        } catch (e) {
          errStreak++;
          if (this.connected && this.pollActive && !this._autoDisconnecting) {
            this.linkHealth = {
              state: errStreak >= 2 ? "lost" : "degraded",
              errStreak,
              lastOkAt: this.linkHealth?.lastOkAt || 0,
              lastError: e.message,
            };
            if (errStreak === 1) {
              this._log(`SWD 遥测异常 (x1): ${e.message} — 正在重试...`, "warn");
            } else if (errStreak === 2) {
              this._log(`SWD 链路疑似断开 (x2): ${e.message}`, "warn");
              this.emit("status", this.getStatus());
            }
            if (errStreak >= (this.pollErrorDisconnectThreshold || 4)) {
              const msg = `检测到目标 MCU 已断电或 SWD 链路断开（连续 ${errStreak} 次读取失败），已自动断开连接并释放探针`;
              this._log(msg, "error");
              this.handlePowerLossDisconnect(msg);
              return;
            }
          }
        }
      }
      if (this.pollActive && this.connected && !this._autoDisconnecting) {
        const delay = errStreak > 0 ? 120 : intervalMs;
        this.pollTimer = setTimeout(tick, delay);
      }
    };
    this.pollTimer = setTimeout(tick, 10);
  }

  stopPolling() {
    this.pollActive = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  pollOnce() {
    if (!this.connected || !this.elfInfo) return Promise.resolve(null);
    if (this._pollPromise) return this._pollPromise;
    this.pollBusy = true;
    const p = this._doPollOnce().finally(() => {
      this.pollBusy = false;
      if (this._pollPromise === p) this._pollPromise = null;
    });
    this._pollPromise = p;
    return p;
  }

  async freshPoll() {
    if (!this.connected || !this.elfInfo) throw new Error("尚未连接 DAP-Link / OpenOCD");
    if (this._pollPromise) await this._pollPromise.catch(() => {});
    const snap = await this.pollOnce();
    if (!snap) throw new Error("SWD 采集快照为空（连接已断开）");
    return snap;
  }

  async _doPollOnce() {
    // Keep reading with the verified MCU ELF symbol table if disk ELF changed mid-session (avoids shifted-address reads).
    const pollElf = this.verifiedElfInfo || this.elfInfo;
    const syms = pollElf.symbols;
      const off = pollElf.offsets;
      const reqs = [];
      for (const [expr, meta] of Object.entries(syms)) {
        if (meta.type !== "blob") reqs.push({ key: expr, addr: meta.addr, type: meta.type });
      }
      const addDmMotorReqs = (prefix, basePtr, includePidCfg = false) => {
        if (!isSramAddr(basePtr)) return;
        const map = {
          id: ["DM_ID", "u8"],
          state: ["DM_STATE", "u8"],
          vel: ["DM_VEL", "f32"],
          pos: ["DM_POS", "f32"],
          single_deg: ["DM_SINGLE_DEG", "f32"],
          total_deg: ["DM_TOTAL_DEG", "f32"],
          torque: ["DM_TORQUE", "f32"],
          t_mos: ["DM_T_MOS", "f32"],
          t_rotor: ["DM_T_ROTOR", "f32"],
          last_rx_ms: ["DM_LAST_RX_MS", "u32"],
          stop_flag: ["DM_STOP_FLAG", "u8"],
          motor_type: ["DM_MOTOR_TYPE", "u8"],
          pid_ref: ["DM_PID_REF", "f32"],
        };
        if (includePidCfg) {
          Object.assign(map, {
            ang_kp: ["DM_ANG_KP", "f32"],
            ang_ki: ["DM_ANG_KI", "f32"],
            ang_kd: ["DM_ANG_KD", "f32"],
            ang_ilim: ["DM_ANG_ILIM", "f32"],
            ang_maxout: ["DM_ANG_MAXOUT", "f32"],
            ang_coefa: ["DM_ANG_COEFA", "f32"],
            ang_coefb: ["DM_ANG_COEFB", "f32"],
            ang_lpf: ["DM_ANG_LPF", "f32"],
            ang_dead: ["DM_ANG_DEAD", "f32"],
            spd_kp: ["DM_SPD_KP", "f32"],
            spd_ki: ["DM_SPD_KI", "f32"],
            spd_maxout: ["DM_SPD_MAXOUT", "f32"],
            spd_lpf: ["DM_SPD_LPF", "f32"],
          });
        }
        for (const [k, [offKey, typ]] of Object.entries(map)) {
          if (off[offKey] !== undefined) reqs.push({ key: `${prefix}.${k}`, addr: basePtr + off[offKey], type: typ });
        }
        const meta = this.motorMeta[prefix];
        if (meta && isSramAddr(meta.daemonPtr) && off.DAEMON_TEMP !== undefined) {
          reqs.push({ key: `${prefix}.daemon_temp`, addr: meta.daemonPtr + off.DAEMON_TEMP, type: "u16" });
        }
      };

      const addDjiMotorReqs = (prefix, basePtr) => {
        if (!isSramAddr(basePtr)) return;
        const map = {
          ecd: ["DJI_ECD", "u16"],
          single_deg: ["DJI_SINGLE_DEG", "f32"],
          speed: ["DJI_SPEED", "i16"],
          real_current: ["DJI_CURRENT", "i16"],
          temp: ["DJI_TEMP", "u8"],
          total_angle: ["DJI_TOTAL_ANGLE", "f32"],
          set: ["DJI_SET", "i16"],
          motor_type: ["DJI_MOTOR_TYPE", "u8"],
          stop_flag: ["DJI_STOP_FLAG", "u8"],
          pid_ref: ["DJI_PID_REF", "f32"],
        };
        for (const [k, [offKey, typ]] of Object.entries(map)) {
          if (off[offKey] !== undefined) reqs.push({ key: `${prefix}.${k}`, addr: basePtr + off[offKey], type: typ });
        }
        const meta = this.motorMeta[prefix];
        if (meta && isSramAddr(meta.daemonPtr) && off.DAEMON_TEMP !== undefined) {
          reqs.push({ key: `${prefix}.daemon_temp`, addr: meta.daemonPtr + off.DAEMON_TEMP, type: "u16" });
        }
      };

      addDmMotorReqs("yawMotor", this.ptrs.yawMotor, true);
      addDmMotorReqs("pitchMotor", this.ptrs.pitchMotor, true);
      addDjiMotorReqs("frictionL", this.ptrs.frictionL);
      addDjiMotorReqs("frictionR", this.ptrs.frictionR);
      addDjiMotorReqs("loader", this.ptrs.loader);
      for (let i = 0; i < 4; i++) {
        addDmMotorReqs(`hip${i}`, this.ptrs.hip?.[i] || 0, false);
        addDjiMotorReqs(`driven${i}`, this.ptrs.driven?.[i] || 0);
      }

      if (isSramAddr(this.ptrs.dmImu)) {
        if (off.DM_IMU_YAW !== undefined) reqs.push({ key: "dmImu.yaw", addr: this.ptrs.dmImu + off.DM_IMU_YAW, type: "f32" });
        if (off.DM_IMU_YAW_TOTAL !== undefined) reqs.push({ key: "dmImu.yaw_total", addr: this.ptrs.dmImu + off.DM_IMU_YAW_TOTAL, type: "f32" });
        if (off.DM_IMU_PITCH !== undefined) reqs.push({ key: "dmImu.pitch", addr: this.ptrs.dmImu + off.DM_IMU_PITCH, type: "f32" });
        if (off.DM_IMU_ROLL !== undefined) reqs.push({ key: "dmImu.roll", addr: this.ptrs.dmImu + off.DM_IMU_ROLL, type: "f32" });
        if (off.DM_IMU_GYRO_X !== undefined) reqs.push({ key: "dmImu.gyro_x", addr: this.ptrs.dmImu + off.DM_IMU_GYRO_X, type: "f32" });
        if (off.DM_IMU_GYRO_Y !== undefined) reqs.push({ key: "dmImu.gyro_y", addr: this.ptrs.dmImu + off.DM_IMU_GYRO_Y, type: "f32" });
        if (off.DM_IMU_GYRO_Z !== undefined) reqs.push({ key: "dmImu.gyro_z", addr: this.ptrs.dmImu + off.DM_IMU_GYRO_Z, type: "f32" });
        if (off.DM_IMU_LAST_RX_MS !== undefined) reqs.push({ key: "dmImu.last_rx_ms", addr: this.ptrs.dmImu + off.DM_IMU_LAST_RX_MS, type: "u32" });
      }
      if (isSramAddr(this.ptrs.chassisImu)) {
        if (off.INS_ROLL !== undefined) reqs.push({ key: "chassisImu.roll", addr: this.ptrs.chassisImu + off.INS_ROLL, type: "f32" });
        if (off.INS_PITCH !== undefined) reqs.push({ key: "chassisImu.pitch", addr: this.ptrs.chassisImu + off.INS_PITCH, type: "f32" });
        if (off.INS_YAW !== undefined) reqs.push({ key: "chassisImu.yaw", addr: this.ptrs.chassisImu + off.INS_YAW, type: "f32" });
      }

      // Live CAN1 / CAN2 ESR registers (TEC/REC/LEC/BOFF)
      reqs.push({ key: "canEsr1", addr: 0x40006418, type: "u32" });
      reqs.push({ key: "canEsr2", addr: 0x40006818, type: "u32" });

      const raw = await this.session.readMany(reqs);
      // Auto-heal pointers if MCU finished RobotInit() after initial SWD attach
      let ptrUpdated = false;
      const newMetaJobs = [];
      const healPtr = (symKey, ptrField, metaKey = null, kind = null) => {
        if (!this.ptrs[ptrField] && isSramAddr(raw[symKey])) {
          this.ptrs[ptrField] = raw[symKey];
          ptrUpdated = true;
          if (metaKey && kind) newMetaJobs.push([metaKey, raw[symKey], kind]);
        }
      };
      healPtr("yaw_motor", "yawMotor", "yawMotor", "dm");
      healPtr("pitch_motor", "pitchMotor", "pitchMotor", "dm");
      healPtr("dm_imu_data", "dmImu");
      healPtr("Chassis_IMU_data", "chassisImu");
      healPtr("friction_l", "frictionL", "frictionL", "dji");
      healPtr("friction_r", "frictionR", "frictionR", "dji");
      healPtr("loader", "loader", "loader", "dji");
      for (let i = 0; i < 4; i++) {
        if (this.ptrs.hip && !this.ptrs.hip[i] && isSramAddr(raw[`hip[${i}]`])) {
          this.ptrs.hip[i] = raw[`hip[${i}]`];
          ptrUpdated = true;
          newMetaJobs.push([`hip${i}`, raw[`hip[${i}]`], "dm"]);
        }
        if (this.ptrs.driven && !this.ptrs.driven[i] && isSramAddr(raw[`driven[${i}]`])) {
          this.ptrs.driven[i] = raw[`driven[${i}]`];
          ptrUpdated = true;
          newMetaJobs.push([`driven${i}`, raw[`driven[${i}]`], "dji"]);
        }
      }
      for (const [mKey, mPtr, mKind] of newMetaJobs) {
        this._resolveMotorMeta(mKey, mPtr, mKind).catch(() => {});
      }
      if (isSramAddr(this.ptrs.dmImu) && !this.motorMeta.dmImu) {
        this._resolveDmImuMeta().catch(() => {});
      }
      if (ptrUpdated) this.emit("status", this.getStatus());

      const board = this.mcuIdentity ? this.mcuIdentity.boardName : this.config.activeBoard;
      const snap = {
        ts: Date.now(),
        board,
        raw,
        motors: buildMotorsSnapshot(raw, this.motorMeta, this.ptrs, board, this._getGimbalMotorConfig()),
        dmImu: buildDmImuSnapshot(raw, this.motorMeta.dmImu, this.ptrs.dmImu, board, this._dmImuTracker),
        canEsr: {
          can1: decodeCanEsrWord(raw.canEsr1),
          can2: decodeCanEsrWord(raw.canEsr2),
        },
      };

      if (board === "GIMBAL" || board === "ONE") {
        snap.mode = raw["gimbal_cmd_send.gimbal_mode"];
        snap.modeName = GIMBAL_MODES[snap.mode] || String(snap.mode);
      }
      if (board === "CHASSIS" || board === "ONE") {
        snap.chassisMode = extractChassisMode(raw);
        snap.chassisModeName = CHASSIS_MODES[snap.chassisMode] || String(snap.chassisMode);
      }

      // Live pitch limit manual push capture hook
      if (this.pitchLimitState && this.pitchLimitState.running) {
        const imuP = raw["gimbal_dbg_imu_pitch_deg"] ?? raw["dmImu.pitch"];
        const motP = raw["pitchMotor.total_deg"];
        if (Number.isFinite(imuP)) {
          this.pitchLimitState.currentImuDeg = imuP;
          this.pitchLimitState.currentMotorDeg = motP;
          if (imuP < this.pitchLimitState.minImuDeg) this.pitchLimitState.minImuDeg = imuP;
          if (imuP > this.pitchLimitState.maxImuDeg) this.pitchLimitState.maxImuDeg = imuP;
          if (Number.isFinite(motP)) {
            if (motP < this.pitchLimitState.minMotorDeg) this.pitchLimitState.minMotorDeg = motP;
            if (motP > this.pitchLimitState.maxMotorDeg) this.pitchLimitState.maxMotorDeg = motP;
          }
          this.pitchLimitState.sampleCount++;
        }
        snap.pitchLimit = { ...this.pitchLimitState };
      }

      this.lastTelemetry = snap;
      this.emit("telemetry", snap);

      // Periodic non-invasive RTT drain & runtime CAN ID registry refresh (~350ms cadence)
      const nowAudit = Date.now();
      if (nowAudit - this._rttLastPollAt >= 350 && !this._autoDisconnecting) {
        const hadRtOk = Boolean(this._runtimeCanRegistry?.ok);
        this._rttLastPollAt = nowAudit;
        try {
          const rttAddr = pollElf.symbols?.["_SEGGER_RTT"]?.addr || 0;
          const res = await this.rttReader.poll(this.session, rttAddr);
          for (const a of res.newAlerts || []) {
            if (!this._lastRttAlertKeySet.has(a.key)) {
              this._lastRttAlertKeySet.add(a.key);
              this._log(a.message, a.severity === "error" ? "error" : "warn", "rtt");
            }
          }
          if (!hadRtOk && pollElf.symbols?.["can_instance"]) {
            this._runtimeCanRegistry = await canIdAudit.readRuntimeCanRegistry(
              this.session, pollElf, this.ptrs, this.motorMeta, board
            );
          }
          const rtChanged = Boolean(this._runtimeCanRegistry?.ok) !== hadRtOk;
          const echoChanged = !this._lastEchoCheckAt || (nowAudit - this._lastEchoCheckAt >= 1500);
          if ((res.readBytes || 0) > 0 || (res.newAlerts || []).length > 0 || rtChanged || echoChanged || !this.lastIdAudit) {
            this._lastEchoCheckAt = nowAudit;
            const audit = canIdAudit.buildFullIdAudit({
              workspaceDir: this.config.workspaceDir,
              activeBoard: board,
              connected: this.connected,
              runtimeSlots: this._runtimeCanRegistry?.slots || [],
              runtimeOk: Boolean(this._runtimeCanRegistry?.ok),
              runtimeMeta: this.motorMeta,
              telemetry: snap,
              rttSnapshot: this.rttReader.getSnapshot(),
              staticScan: this._getStaticIdScan(false),
            });
            this.lastIdAudit = audit;
            this.emit("id_audit", audit);
          }
        } catch {
          // RTT errors must never break telemetry polling
        }
      }
      return snap;
  }

  // ==================== DM CAN Commands ====================

  async sendDmCalibCmd(board, cmd) {
    this._requireReady({ write: true, board });
    const snap = await this.freshPoll();
    if (board === "GIMBAL") {
      const m = snap.raw["gimbal_cmd_recv.gimbal_mode"] ?? snap.raw["gimbal_cmd_send.gimbal_mode"];
      if (m !== 0) throw new Error(`安全联锁：当前云台模式为 ${GIMBAL_MODES[m] || m}，必须处于 GIMBAL_ZERO_FORCE(0) 才允许 DM CAN 写零/清错`);
      const res = await this._writeSym("g_gimbal_calib_cmd", cmd, false);
      await sleep(250);
      const after = await this._readSym("g_gimbal_calib_cmd");
      this._log(`云台 DM CAN 命令 cmd=${cmd} 执行完成 (回读=${after})`);
      return { ok: true, res, pending: after };
    }
    if (board === "CHASSIS") {
      const m = extractChassisMode(snap.raw);
      if (m !== 0) throw new Error(`安全联锁：当前底盘模式为 ${CHASSIS_MODES[m] || m}，必须处于 CHASSIS_ZERO_FORCE(0) 才允许 DM CAN 写零/清错`);
      const res = await this._writeSym("g_chassis_calib_cmd", cmd, false);
      await sleep(250);
      const after = await this._readSym("g_chassis_calib_cmd");
      this._log(`底盘 DM CAN 命令 cmd=${cmd} 执行完成 (回读=${after})`);
      return { ok: true, res, pending: after };
    }
    throw new Error(`不支持的板型: ${board}`);
  }

  async testDualBoardComm({ timeoutMs = 1200 } = {}) {
    this._requireReady({ write: true });
    const board = this.mcuIdentity?.boardName || this.config.activeBoard || "CHASSIS";
    const pfx = board === "CHASSIS" ? "g_chassis" : "g_gimbal";
    const reqSym = `${pfx}_comm_test_req`;
    const ackSym = `${pfx}_comm_test_ack`;
    const okSym = `${pfx}_comm_test_ok`;
    const onlineSym = `${pfx}_dual_online`;
    const rxCntSym = `${pfx}_comm_rx_cnt`;

    const syms = this.elfInfo?.symbols || {};
    if (!syms[reqSym] || !syms[ackSym] || !syms[okSym]) {
      throw new Error(`当前 ELF/MCU 固件尚未包含双板通信检测字段 (${reqSym})，请先重新编译并同时烧录底盘与云台 C 板。`);
    }

    const curReq = Number(await this._readSym(reqSym)) || 0;
    const token = (curReq % 255) + 1; // guaranteed 1..255 and != curReq
    const rxBefore = syms[rxCntSym] ? Number(await this._readSym(rxCntSym)) : null;

    const readState = async () => {
      const reqs = [
        { key: "ack", addr: syms[ackSym].addr, type: syms[ackSym].type },
        { key: "ok", addr: syms[okSym].addr, type: syms[okSym].type },
      ];
      if (syms[onlineSym]) reqs.push({ key: "dualOnline", addr: syms[onlineSym].addr, type: syms[onlineSym].type });
      if (syms[rxCntSym]) reqs.push({ key: "rxCnt", addr: syms[rxCntSym].addr, type: syms[rxCntSym].type });
      return this.session.readMany(reqs);
    };

    const t0 = Date.now();
    await this._writeSym(reqSym, token, true);
    try {
      while (Date.now() - t0 <= timeoutMs) {
        await sleep(25);
        const st = await readState();
        if (Number(st.ok) === 1 && Number(st.ack) === token) {
          const rttMs = Date.now() - t0;
          const rxAfter = Number.isFinite(Number(st.rxCnt)) ? Number(st.rxCnt) : null;
          return {
            ok: true,
            board,
            mode: board === "ONE" ? "loopback" : "dual_can",
            token,
            ack: Number(st.ack),
            okFlag: 1,
            dualOnline: Boolean(st.dualOnline),
            rxCnt: rxAfter,
            rxDelta: rxBefore !== null && rxAfter !== null ? Math.max(0, rxAfter - rxBefore) : null,
            rttMs,
          };
        }
      }
      const last = await readState();
      const online = Boolean(last.dualOnline);
      if (!online) {
        throw new Error(`未检测到对端板 CAN 通信 (${onlineSym}=0)：请确认对端 C 板已上电、已烧录对应新版固件，且 CAN2 板间线束连接正常。`);
      }
      throw new Error(`对端板 CAN 在线，但未收到匹配应答 (发送令牌=${token}, ack=${last.ack}, ok=${last.ok})；请确认底盘和云台双板都已烧录含 comm_test 字段的最新固件。`);
    } finally {
      await this._writeSym(reqSym, 0, false).catch(() => {});
    }
  }

  async testPcComm({ timeoutMs = 1500 } = {}) {
    this._requireReady({ write: true, board: "GIMBAL" });
    const board = this.mcuIdentity?.boardName || this.config.activeBoard || "GIMBAL";
    const reqSym = "g_pc_comm_test_req";
    const ackSym = "g_pc_comm_test_ack";
    const okSym = "g_pc_comm_test_ok";
    const onlineSym = "g_pc_comm_online";
    const rxSym = "g_pc_comm_rx_cnt";
    const txSym = "g_pc_comm_tx_cnt";

    const syms = this.elfInfo?.symbols || {};
    if (!syms[reqSym] || !syms[okSym] || !syms[onlineSym]) {
      throw new Error(`当前云台 ELF/MCU 固件尚未包含小电脑通信检测字段 (${reqSym})，请先编译并烧录新版云台固件。`);
    }

    const curReq = Number(await this._readSym(reqSym)) || 0;
    const token = (curReq % 255) + 1; // non-zero & != curReq so firmware captures fresh s_pc_test_base_rx_cnt
    const rxBefore = syms[rxSym] ? Number(await this._readSym(rxSym)) : null;
    const txBefore = syms[txSym] ? Number(await this._readSym(txSym)) : null;

    const readPcState = async () => {
      const reqs = [
        { key: "ok", addr: syms[okSym].addr, type: syms[okSym].type },
        { key: "pcOnline", addr: syms[onlineSym].addr, type: syms[onlineSym].type },
      ];
      if (syms[ackSym]) reqs.push({ key: "ack", addr: syms[ackSym].addr, type: syms[ackSym].type });
      if (syms[rxSym]) reqs.push({ key: "rxCnt", addr: syms[rxSym].addr, type: syms[rxSym].type });
      if (syms[txSym]) reqs.push({ key: "txCnt", addr: syms[txSym].addr, type: syms[txSym].type });
      return this.session.readMany(reqs);
    };

    const t0 = Date.now();
    await this._writeSym(reqSym, token, true);
    try {
      while (Date.now() - t0 <= timeoutMs) {
        await sleep(30);
        const st = await readPcState();
        if (Number(st.ok) === 1 && Number(st.pcOnline) === 1) {
          const rttMs = Date.now() - t0;
          const rxAfter = Number.isFinite(Number(st.rxCnt)) ? Number(st.rxCnt) : null;
          const txAfter = Number.isFinite(Number(st.txCnt)) ? Number(st.txCnt) : null;
          return {
            ok: true,
            board,
            token,
            ack: Number(st.ack ?? 0),
            okFlag: 1,
            pcOnline: true,
            rxCnt: rxAfter,
            txCnt: txAfter,
            rxDelta: rxBefore !== null && rxAfter !== null ? Math.max(0, rxAfter - rxBefore) : null,
            txDelta: txBefore !== null && txAfter !== null ? Math.max(0, txAfter - txBefore) : null,
            rttMs,
          };
        }
      }
      const last = await readPcState();
      if (Number(last.pcOnline) !== 1) {
        throw new Error(`未检测到小电脑 USB CDC 下行帧 (${onlineSym}=0, 200ms 内无合法 52B 帧, tx=${last.txCnt ?? "--"}, rx=${last.rxCnt ?? "--"})：请检查云台 MicroUSB 线连接及小电脑视觉/通信程序是否正在发送。`);
      }
      throw new Error(`小电脑链路曾在线，但本轮触发后未收到新的 52B 确认帧 (rx=${last.rxCnt ?? "--"}, ack_seq=${last.ack ?? "--"}, ok=${last.ok})。`);
    } finally {
      await this._writeSym(reqSym, 0, false).catch(() => {});
    }
  }

  // ==================== RAM Parameter Tuning ====================

  async writeParamRam(key, value) {
    this._requireReady({ write: true });
    const v = Number(value);
    if (!Number.isFinite(v)) throw new Error(`非法数值: ${value}`);

    // Guardrail: reject DeadBand > 0 on DM PIDs
    if (/dead/i.test(key) && v > 0) {
      throw new Error("安全校验拒绝：严禁在高速位置/速度环上设置 DeadBand > 0（会导致临界极限环震荡）");
    }

    if (key.startsWith("yawMotor.") || key.startsWith("pitchMotor.")) {
      const [mPrefix, field] = key.split(".");
      const basePtr = mPrefix === "yawMotor" ? this.ptrs.yawMotor : this.ptrs.pitchMotor;
      const map = {
        ang_kp: "DM_ANG_KP", ang_ki: "DM_ANG_KI", ang_kd: "DM_ANG_KD",
        ang_ilim: "DM_ANG_ILIM", ang_maxout: "DM_ANG_MAXOUT",
        ang_coefa: "DM_ANG_COEFA", ang_coefb: "DM_ANG_COEFB", ang_lpf: "DM_ANG_LPF",
        spd_kp: "DM_SPD_KP", spd_ki: "DM_SPD_KI", spd_maxout: "DM_SPD_MAXOUT", spd_lpf: "DM_SPD_LPF",
      };
      const offKey = map[field];
      if (!offKey) throw new Error(`不允许或未知的电机 RAM 字段: ${key}`);
      return this._writePtrField(basePtr, offKey, "f32", v, true);
    }

    if (key === "gimbal_cmd_send.pitch") {
      const cfg = configMgr.readAllConfig(this.config.workspaceDir, this.config.activeCar || "SENTRY");
      const pMin = cfg.defines.PITCH_MIN_ANGLE ?? -40;
      const pMax = cfg.defines.PITCH_MAX_ANGLE ?? 10;
      const clamped = Math.max(pMin, Math.min(pMax, v));
      return this._writeSym(key, clamped, true);
    }

    return this._writeSym(key, v, true);
  }

  // ==================== Calibration Wizards ====================

  async startPitchLimitCapture() {
    this._requireReady({ write: false, board: "GIMBAL" });
    const snap = await this.freshPoll();
    const m = snap.raw["gimbal_cmd_recv.gimbal_mode"] ?? snap.raw["gimbal_cmd_send.gimbal_mode"];
    if (m !== 0) {
      throw new Error(`请先将遥控器拨至 GIMBAL_ZERO_FORCE(0) 再手动掰动云台测限位（当前模式: ${GIMBAL_MODES[m] || snap.modeName || m}）`);
    }
    const imuP = snap.raw["gimbal_dbg_imu_pitch_deg"] ?? snap.raw["dmImu.pitch"] ?? 0;
    const motP = snap.raw["pitchMotor.total_deg"] ?? 0;
    this.pitchLimitState = {
      running: true,
      startedAt: Date.now(),
      minImuDeg: imuP,
      maxImuDeg: imuP,
      minMotorDeg: motP,
      maxMotorDeg: motP,
      currentImuDeg: imuP,
      currentMotorDeg: motP,
      sampleCount: 1,
    };
    this._log("已开启 Pitch 机械极限记录（GIMBAL_ZERO_FORCE）：请轻手分别压至最抬头和最底头极限停住 0.5s");
    this.emit("status", this.getStatus());
    return this.pitchLimitState;
  }

  stopPitchLimitCapture() {
    if (!this.pitchLimitState) return null;
    this.pitchLimitState.running = false;
    const res = {
      ...this.pitchLimitState,
      recommendedMinAngle: Number(this.pitchLimitState.minImuDeg.toFixed(2)),
      recommendedMaxAngle: Number(this.pitchLimitState.maxImuDeg.toFixed(2)),
    };
    this._log(`Pitch 极限捕捉完成: 抬头 MIN=${res.recommendedMinAngle}° / 低头 MAX=${res.recommendedMaxAngle}° (${res.sampleCount} 样本)`);
    this.emit("status", this.getStatus());
    return res;
  }

  abortActiveTask() {
    if (this.activeTask) {
      this.activeTask.abort = true;
      this._log(`正在中止当前标定任务 (${this.activeTask.name})...`, "warn");
    }
  }

  async runPitchGravitySweep(opts = {}) {
    this._requireReady({ write: true, board: "GIMBAL" });
    if (this.activeTask) throw new Error(`已有任务运行中: ${this.activeTask.name}`);

    const cfg = configMgr.readAllConfig(this.config.workspaceDir, this.config.activeCar || "SENTRY");
    const hwMin = Number(cfg.defines.PITCH_MIN_ANGLE ?? -35);
    const hwMax = Number(cfg.defines.PITCH_MAX_ANGLE ?? 8);
    const defaultMargin = hwMax - hwMin > 12 ? 4.0 : 2.0;
    const lo = Math.max(hwMin + 1.0, Number(opts.minDeg ?? hwMin + defaultMargin));
    const hi = Math.min(hwMax - 1.0, Number(opts.maxDeg ?? hwMax - defaultMargin));
    const stepDeg = Math.max(1.0, Math.min(10.0, Number(opts.stepDeg ?? 2.5)));
    const turnPauseMs = Math.max(300, Math.min(2500, Number(opts.settleMs ?? 800)));
    const speedDegPerSec = Math.max(3.0, Math.min(15.0, Number(opts.speedDegPerSec ?? 7.0)));
    const cycles = Math.max(1, Math.min(4, Math.round(Number(opts.cycles ?? 2))));
    const maxTorqueNm = Math.min(6.8, Number(opts.maxTorqueNm ?? 5.5));
    const restoreOrig = opts.restoreAfterSweep !== false;
    const fitOffset = opts.fitOffset === true;

    if (lo >= hi) throw new Error(`Pitch 扫角区间非法: [${lo}, ${hi}]`);
    const turnPadDeg = Math.min(3.0, Math.max(2.0, stepDeg), Math.max(1.0, (hi - lo) * 0.15));
    if (hi - lo - 2 * turnPadDeg < Math.max(2.0, stepDeg)) {
      throw new Error(`Pitch 扫角区间 [${lo.toFixed(1)}°, ${hi.toFixed(1)}°] 过窄，无法留出折返消迟滞余量`);
    }

    const syms = this.elfInfo.symbols;
    const fastKeys = [
      "gimbal_cmd_recv.gimbal_mode",
      "gimbal_dbg_imu_pitch_deg",
      "gimbal_dbg_pitch_torque",
      "gimbal_dbg_pitch_err_deg",
    ];
    const hasFastSyms = fastKeys.every((k) => Boolean(syms[k]));
    if (hasFastSyms && syms["s_pitch_speed_fb"]) fastKeys.push("s_pitch_speed_fb");
    const fastItems = hasFastSyms ? fastKeys.map((k) => ({ key: k, addr: syms[k].addr, type: syms[k].type })) : null;
    const cmdSym = syms["gimbal_cmd_send.pitch"];
    if (!cmdSym || !cmdSym.writable) throw new Error("符号不可写或不存在: gimbal_cmd_send.pitch");

    this.activeTask = { name: "pitch_gravity_sweep", abort: false, phase: "初始化", progress: 0 };
    this.emit("status", this.getStatus());

    // Pause background full telemetry polling so coalesced fast SWD reads run at ~40 Hz with no queue contention.
    const wasPolling = this.pollActive;
    this.stopPolling();
    if (this._pollPromise) await this._pollPromise.catch(() => {});

    const origKg = await this._readSym("s_pitch_g_kg");
    const origCg = await this._readSym("s_pitch_g_cg_deg");
    const origOff = await this._readSym("s_pitch_g_offset");
    const origSign = await this._readSym("s_pitch_g_sign");
    const origCmdPitch = await this._readSym("gimbal_cmd_send.pitch");
    let lastCmd = origCmdPitch;
    let emergencyStop = false;
    let readCounter = 0;

    const writeCmdFast = async (val) => {
      const clamped = Math.max(hwMin + 0.5, Math.min(hwMax - 0.5, val));
      await this.session.writeTyped(cmdSym.addr, cmdSym.type, clamped, false);
      lastCmd = clamped;
    };

    const checkTemp = async () => {
      const ptr = this.ptrs?.pitchMotor;
      const tOff = this.elfInfo?.offsets?.DM_T_ROTOR;
      if (!isSramAddr(ptr) || tOff === undefined) return;
      const temp = await this.session.readTyped(ptr + tOff, "f32");
      if (temp > 85) {
        emergencyStop = true;
        this.activeTask.abort = true;
        throw new Error(`Pitch 转子温度 (${temp.toFixed(1)} °C) 过热 > 85 °C，已中止标定，请立即使用遥控器失能！`);
      }
    };

    const readFastSample = async (checkThermal = false) => {
      let curMode, trq, theta, errDeg, velRadS = null;
      if (fastItems) {
        const r = await this.session.readMany(fastItems);
        curMode = r["gimbal_cmd_recv.gimbal_mode"];
        theta = r["gimbal_dbg_imu_pitch_deg"];
        trq = r["gimbal_dbg_pitch_torque"];
        errDeg = r["gimbal_dbg_pitch_err_deg"] ?? 0;
        velRadS = r["s_pitch_speed_fb"] !== undefined ? r["s_pitch_speed_fb"] : null;
      } else {
        const snap = await this.freshPoll();
        curMode = snap.raw["gimbal_cmd_recv.gimbal_mode"];
        trq = snap.raw["pitchMotor.torque"] ?? snap.raw["gimbal_dbg_pitch_torque"];
        theta = snap.raw["gimbal_dbg_imu_pitch_deg"] ?? snap.raw["dmImu.pitch"];
        errDeg = snap.raw["gimbal_dbg_pitch_err_deg"] ?? 0;
        velRadS = snap.raw["s_pitch_speed_fb"] ?? null;
        if ((snap.raw["pitchMotor.t_rotor"] ?? 0) > 85) {
          emergencyStop = true;
          this.activeTask.abort = true;
          throw new Error(`Pitch 转子温度过热 > 85 °C，已中止标定，请立即使用遥控器失能！`);
        }
      }
      if (curMode === 0) {
        emergencyStop = true;
        throw new Error("扫角中途遥控器掉入 ZERO_FORCE，中止标定");
      }
      if (Math.abs(trq) > maxTorqueNm) {
        emergencyStop = true;
        this.activeTask.abort = true;
        throw new Error(`Pitch 力矩 (${trq.toFixed(2)} Nm) 超过安全限值 ${maxTorqueNm} Nm，已中止标定，请立即使用遥控器失能！`);
      }
      readCounter++;
      if (fastItems && (checkThermal || readCounter % 16 === 0)) await checkTemp();
      return { thetaDeg: theta, torqueNm: trq, errDeg, velRadS };
    };

    const totalLegs = cycles * 2;
    const sweepStartMs = Date.now();
    let lastProgEmit = 0;
    const emitProg = (frac, force = false, metric = null) => {
      const now = Date.now();
      if (!force && now - lastProgEmit < 200) return;
      lastProgEmit = now;
      const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
      this.activeTask.progress = pct / 100;
      this.emit("progress", {
        task: "pitch_gravity_sweep",
        index: pct,
        total: 100,
        phase: this.activeTask.phase,
        elapsedMs: now - sweepStartMs,
        metric,
      });
    };

    const rampTo = async (target, spdDegS, { recordDir = null, out = null, legIndex = 0 } = {}) => {
      const start = lastCmd;
      const dist = target - start;
      if (Math.abs(dist) < 0.05) return;
      const durMs = Math.max(100, (Math.abs(dist) / spdDegS) * 1000);
      const t0 = Date.now();
      while (true) {
        if (this.activeTask.abort) throw new Error("扫角已被用户取消");
        const frac = Math.min(1, (Date.now() - t0) / durMs);
        await writeCmdFast(start + dist * frac);
        const s = await readFastSample(false);
        if (recordDir && out) {
          out.push({ dir: recordDir, thetaDeg: s.thetaDeg, torqueNm: s.torqueNm, errDeg: s.errDeg, velRadS: s.velRadS });
          emitProg((legIndex + frac) / totalLegs, false, {
            thetaDeg: Number.isFinite(s.thetaDeg) ? Number(s.thetaDeg.toFixed(1)) : null,
            torqueNm: Number.isFinite(s.torqueNm) ? Number(s.torqueNm.toFixed(2)) : null,
            frames: out.length,
          });
        }
        if (frac >= 1) break;
      }
    };

    const holdAndWatch = async (ms) => {
      const t0 = Date.now();
      await checkTemp();
      while (Date.now() - t0 < ms) {
        if (this.activeTask.abort) throw new Error("扫角已被用户取消");
        await readFastSample(false);
        await sleep(Math.min(40, Math.max(10, ms - (Date.now() - t0))));
      }
    };

    const streamSamples = [];
    try {
      const m = await this._readSym("gimbal_cmd_recv.gimbal_mode");
      if (m === 0) {
        emergencyStop = true;
        throw new Error("云台当前处于 ZERO_FORCE 状态。请先拨动遥控器使云台进入 GYRO/FREE 上电稳定状态后再开始！");
      }

      // Disable runtime gravity feedforward in RAM without changing flash!
      this._log(`暂停云台重力前馈 (原 k_g=${origKg.toFixed(3)}, cg=${origCg.toFixed(2)}°, off=${origOff.toFixed(3)})，开始 ${cycles} 轮连续双向慢扫 [${lo.toFixed(1)}°, ${hi.toFixed(1)}°] @ ${speedDegPerSec.toFixed(1)}°/s (折返剔除 ±${turnPadDeg.toFixed(1)}°)...`);
      await this._writeSym("s_pitch_g_kg", 0.0, true);
      await this._writeSym("s_pitch_g_offset", 0.0, true);

      // Unrecorded pre-approach to lo turnaround boundary
      this.activeTask.phase = `预定位至 ${lo.toFixed(1)}°`;
      this.emit("status", this.getStatus());
      await rampTo(lo, Math.max(12.0, speedDegPerSec * 1.5));
      await holdAndWatch(turnPauseMs);

      for (let c = 0; c < cycles; c++) {
        const upIdx = c * 2;
        this.activeTask.phase = `第 ${c + 1}/${cycles} 轮 去程 ${lo.toFixed(1)}°→${hi.toFixed(1)}°`;
        this.emit("status", this.getStatus());
        await rampTo(hi, speedDegPerSec, { recordDir: "up", out: streamSamples, legIndex: upIdx });
        await holdAndWatch(turnPauseMs);

        const dnIdx = c * 2 + 1;
        this.activeTask.phase = `第 ${c + 1}/${cycles} 轮 回程 ${hi.toFixed(1)}°→${lo.toFixed(1)}°`;
        this.emit("status", this.getStatus());
        await rampTo(lo, speedDegPerSec, { recordDir: "dn", out: streamSamples, legIndex: dnIdx });
        if (c < cycles - 1) await holdAndWatch(turnPauseMs);
      }
      emitProg(1, true);

      const binned = binPitchSweepSamples(streamSamples, { lo, hi, stepDeg });
      if (binned.pairedBins < (fitOffset ? 3 : 2)) {
        throw new Error(`有效双向配对分箱不足 (${binned.pairedBins}/${binned.totalBins})，请检查云台是否自由运动无卡滞`);
      }
      if (binned.outlierBinsRejected > 0 || binned.reverseRejected > 0) {
        this._log(`分箱过滤: 有效 IMU 重叠 [${binned.effLo}°, ${binned.effHi}°] → 内区 [${binned.innerLo}°, ${binned.innerHi}°]，剔除反向尖峰 ${binned.reverseRejected} 帧、高方差/稀疏异常箱 ${binned.outlierBinsRejected} 个`, "info");
      }
      const rawPoints = binned.binnedPoints;
      for (const pt of rawPoints) {
        this._log(`[Pitch ${pt.dir.toUpperCase()}] bin=${pt.targetDeg.toFixed(1)}° -> imu=${pt.thetaDeg.toFixed(2)}°, tau=${pt.torqueNm.toFixed(4)} Nm (±${pt.stdTauNm.toFixed(3)}, n=${pt.sampleCount})`);
      }

      const fit = fitCosineModel(rawPoints, origSign || -1, { fitOffset });
      fit.rawPoints = rawPoints;
      fit.rawStreamCount = streamSamples.length;
      fit.reverseRejected = binned.reverseRejected;
      fit.outlierBinsRejected = binned.outlierBinsRejected;
      fit.sweepMode = "continuous";
      fit.sweepSpeedDegS = speedDegPerSec;
      fit.cycles = cycles;
      fit.innerRange = [binned.innerLo, binned.innerHi];
      fit.origParams = { k_g: origKg, cg_deg: origCg, offset: origOff, sign: origSign };
      this._log(`余弦拟合成功 (${fit.fitOffset ? "3参数" : "2参数"}, ${cycles}轮 ${speedDegPerSec.toFixed(1)}°/s, 原始${streamSamples.length}帧→${binned.pairedBins}箱): k_g=${fit.k_g.toFixed(4)} Nm, cg=${fit.cg_deg.toFixed(2)}°, off=${fit.offset.toFixed(4)} Nm, sign=${fit.sign}, R²=${fit.r2.toFixed(5)}, RMSE=${fit.rmse.toFixed(4)} Nm`);
      return fit;
    } finally {
      if (this.connected) {
        if (!emergencyStop && !this.activeTask?.abort) {
          const safeBack = Math.max(lo, Math.min(hi, origCmdPitch || 0));
          const start = lastCmd;
          const dist = safeBack - start;
          if (Math.abs(dist) >= 0.05) {
            const durMs = Math.max(100, (Math.abs(dist) / 14.0) * 1000);
            const t0 = Date.now();
            try {
              while (true) {
                const frac = Math.min(1, (Date.now() - t0) / durMs);
                await writeCmdFast(start + dist * frac);
                if (frac >= 1) break;
                await sleep(15);
              }
            } catch {
              await this._writeSym("gimbal_cmd_send.pitch", safeBack, false).catch(() => {});
            }
          }
        }
        if (restoreOrig) {
          await this._writeSym("s_pitch_g_kg", origKg, false).catch(() => {});
          await this._writeSym("s_pitch_g_offset", origOff, false).catch(() => {});
        }
      }
      this.activeTask = null;
      if (wasPolling && this.connected) this.startPolling();
      this.emit("status", this.getStatus());
    }
  }

  async measureChassisImuFlat(durationMs = 1500) {
    this._requireReady({ write: false, board: "CHASSIS" });
    if (!isSramAddr(this.ptrs.chassisImu)) throw new Error("Chassis_IMU_data 指针未就绪");
    const samples = [];
    const t0 = Date.now();
    while (Date.now() - t0 < durationMs) {
      const snap = await this.freshPoll();
      const pitch = snap.raw["chassisImu.pitch"];
      const roll = snap.raw["chassisImu.roll"];
      const yaw = snap.raw["chassisImu.yaw"];
      if (Number.isFinite(pitch) && Number.isFinite(roll)) {
        samples.push({ pitch, roll, yaw });
      }
      await sleep(40);
    }
    if (!samples.length) throw new Error("未能采样到底盘 IMU 欧拉角");
    const mean = (k) => samples.reduce((s, x) => s + x[k], 0) / samples.length;
    const std = (k, m) => Math.sqrt(samples.reduce((s, x) => s + (x[k] - m) ** 2, 0) / samples.length);
    const meanPitch = mean("pitch");
    const meanRoll = mean("roll");
    return {
      count: samples.length,
      meanPitchDeg: Number(meanPitch.toFixed(3)),
      meanRollDeg: Number(meanRoll.toFixed(3)),
      meanYawDeg: Number(mean("yaw").toFixed(3)),
      stdPitchDeg: Number(std("pitch", meanPitch).toFixed(4)),
      stdRollDeg: Number(std("roll", meanRoll).toFixed(4)),
    };
  }

  async captureChassisLegZero() {
    this._requireReady({ write: false, board: "CHASSIS" });
    const snap = await this.freshPoll();
    const cfg = configMgr.readAllConfig(this.config.workspaceDir, this.config.activeCar || "SENTRY");
    const targetHipRad = cfg.legTable[0]?.hip ?? 0;

    const mode = snap.chassisMode;
    const oldZero = [0, 1, 2, 3].map((i) => snap.raw[`LEG_CALIB[${i}].zero_deg`]);
    const signs = cfg.legCalib.map((c) => c.hip_sign);
    const directTotals = [0, 1, 2, 3].map((i) => snap.raw[`hip${i}.total_deg`]);
    const hasDirect = directTotals.every((v) => Number.isFinite(v));
    const qRad = [0, 1, 2, 3].map((i) => snap.raw[`s_in.q[${i}]`]);
    const totalDegs = hasDirect
      ? directTotals
      : [0, 1, 2, 3].map((i) => oldZero[i] + (qRad[i] * RAD2DEG) / signs[i]);
    const result = computeLegCalibFromAngles(totalDegs, cfg.legCalib, targetHipRad);
    return {
      chassisMode: mode,
      chassisModeName: snap.chassisModeName,
      targetHipRad,
      directHipRead: hasDirect,
      rows: result,
      warning: (!hasDirect && mode === 0)
        ? "注意：当前回退使用 s_in.q 反推零位（ZERO_FORCE 下 s_in.q 不更新），请先上电进站立停稳后再采集。"
        : null,
    };
  }

  async runChassisTauArmSweep(opts = {}) {
    this._requireReady({ write: true, board: "CHASSIS" });
    if (this.activeTask) throw new Error(`已有任务运行中: ${this.activeTask.name}`);

    const cfg = configMgr.readAllConfig(this.config.workspaceDir, this.config.activeCar || "SENTRY");
    if (!Array.isArray(cfg.legTable) || cfg.legTable.length < 3) {
      throw new Error(`LEG_TABLE 节点数异常 (${cfg.legTable ? cfg.legTable.length : 0} < 3)`);
    }
    const hwMinZ = Number(cfg.defines.CHASSIS_H_MIN ?? 0.062);
    const hwMaxZ = Number(cfg.defines.CHASSIS_H_HIGH ?? 0.158);
    // Drive full usable stroke; CtrlHeightManage clamps to [hwMinZ+0.004, hwMaxZ-0.004] once s_half_x/y=0.
    const loZ = hwMinZ + 0.003;
    const hiZ = hwMaxZ - 0.003;
    if (!Number.isFinite(loZ) || !Number.isFinite(hiZ) || hiZ - loZ < 0.02) {
      throw new Error(`TAU_ARM 扫高区间非法: [${loZ}, ${hiZ}]`);
    }
    // Always align output node count to LEG_TABLE_N in firmware (non-adjustable)
    const numSteps = cfg.legTable.length;
    const defaultSpeedMmS = Math.round(Math.max(14, Math.min(28, (hiZ - loZ) * 200)));
    const speedMmS = Math.max(6, Math.min(35, Number(opts.speedMmS ?? defaultSpeedMmS)));
    const speedMS = speedMmS / 1000.0;
    const turnPauseMs = Math.max(200, Math.min(2500, Number(opts.settleMs ?? 600)));
    const cycles = Math.max(1, Math.min(5, Math.round(Number(opts.cycles ?? 3))));
    const legMass = Number(opts.massKg ?? cfg.defines.LEG_MASS ?? 6.05);
    const maxTorqueNm = Math.min(18.0, Number(opts.maxTorqueNm ?? 15.0));

    const syms = this.elfInfo.symbols;
    const zCmdSym = syms["s_z_t"];
    const stateSym = syms["s_state"];
    const reqFloatKeys = [
      "s_in.theta", "s_in.phi",
      "s_in.q[0]", "s_in.q[1]", "s_in.q[2]", "s_in.q[3]",
      "s_in.qd[0]", "s_in.qd[1]", "s_in.qd[2]", "s_in.qd[3]",
      "s_in.tau[0]", "s_in.tau[1]", "s_in.tau[2]", "s_in.tau[3]",
      "s_in.t_rotor[0]", "s_in.t_rotor[1]", "s_in.t_rotor[2]", "s_in.t_rotor[3]",
    ];
    const hasFastSyms = Boolean(stateSym) && reqFloatKeys.every((k) => Boolean(syms[k]));
    // Keep f32 s_in burst strictly separate from u8 s_state so Cortex-M4 32-bit reads stay atomic.
    const fastFloatItems = hasFastSyms
      ? reqFloatKeys.map((k) => ({ key: k, addr: syms[k].addr, type: syms[k].type }))
      : null;
    if (fastFloatItems) {
      for (let l = 0; l < 4; l++) {
        const fk = `s_out.dbg.f_att[${l}]`;
        if (syms[fk] && syms[fk].type === "f32") {
          fastFloatItems.push({ key: fk, addr: syms[fk].addr, type: "f32" });
        }
      }
    }

    this.activeTask = { name: "chassis_tau_arm_sweep", abort: false, phase: "初始化", progress: 0 };
    this.emit("status", this.getStatus());

    // Pause background full telemetry polling so coalesced SWD reads run smoothly at ~35-50 Hz.
    const wasPolling = this.pollActive;
    this.stopPolling();
    if (this._pollPromise) await this._pollPromise.catch(() => {});

    const origZt = await this._readSym("s_z_t");
    let lastCmdZ = origZt;
    const writeZFast = async (val) => {
      const clamped = Math.max(hwMinZ + 0.001, Math.min(hwMaxZ - 0.001, val));
      if (zCmdSym && zCmdSym.writable) {
        await this.session.writeTyped(zCmdSym.addr, zCmdSym.type, clamped, false);
      } else {
        await this._writeSym("s_z_t", clamped, false);
      }
      lastCmdZ = clamped;
    };

    const streamSamples = [];
    const warnings = [];
    let emergencyStop = false;
    let origKv = NaN;
    let origDv = NaN;
    let sweepKv = NaN;
    let sweepDv = NaN;
    let curKv = NaN;
    let curDv = NaN;
    let origTerrainGain = NaN;
    let origHalfX = NaN;
    let origHalfY = NaN;
    let modifiedImp = false;
    let modifiedTerrain = false;
    let modifiedHalf = false;
    let qSpreadRad = 0;
    let recordElapsedMs = 0;

    const rampImpedance = async (fromKv, toKv, fromDv, toDv, steps = 8) => {
      for (let r = 1; r <= steps; r++) {
        const t = r / steps;
        if (Number.isFinite(fromKv) && Number.isFinite(toKv)) {
          curKv = fromKv + (toKv - fromKv) * t;
          await this._writeSym("s_Kv", curKv, false);
        }
        if (Number.isFinite(fromDv) && Number.isFinite(toDv)) {
          curDv = fromDv + (toDv - fromDv) * t;
          await this._writeSym("s_Dv", curDv, false);
        }
        await sleep(25);
      }
    };

    const readFastSample = async () => {
      let r;
      let stVal;
      if (fastFloatItems) {
        r = await this.session.readMany(fastFloatItems);
        stVal = await this.session.readTyped(stateSym.addr, stateSym.type);
      } else {
        const snap = await this.freshPoll();
        r = snap.raw;
        stVal = r["s_state"];
      }
      if (stVal !== 1) {
        emergencyStop = true;
        throw new Error(`扫高途中 s_state=${stVal} 退出 ACTIVE，中止！`);
      }
      const theta = r["s_in.theta"];
      const phi = r["s_in.phi"];
      if (Math.abs(theta) > 0.35 || Math.abs(phi) > 0.35) {
        emergencyStop = true;
        this.activeTask.abort = true;
        throw new Error(`姿态倾斜过大 (theta=${theta.toFixed(2)}, phi=${phi.toFixed(2)} rad)，已中止标定，请立即使用遥控器失能！`);
      }
      const q = [0, 1, 2, 3].map((l) => r[`s_in.q[${l}]`]);
      const qd = [0, 1, 2, 3].map((l) => r[`s_in.qd[${l}]`]);
      const tau = [0, 1, 2, 3].map((l) => r[`s_in.tau[${l}]`]);
      const fAtt = [0, 1, 2, 3].map((l) => r[`s_out.dbg.f_att[${l}]`] ?? 0);
      for (let l = 0; l < 4; l++) {
        const temp = r[`s_in.t_rotor[${l}]`] || 0;
        if (temp > 85) {
          emergencyStop = true;
          this.activeTask.abort = true;
          throw new Error(`${LEG_NAMES[l]} 电机温度过高 (${temp.toFixed(1)} °C > 85 °C)，已中止标定，请立即使用遥控器失能！`);
        }
        if (Math.abs(tau[l]) > maxTorqueNm) {
          emergencyStop = true;
          this.activeTask.abort = true;
          throw new Error(`${LEG_NAMES[l]} 关节力矩 (${tau[l].toFixed(2)} Nm) 超过安全限值 ${maxTorqueNm} Nm，已中止标定，请立即使用遥控器失能！`);
        }
      }
      return { theta, phi, q, qd, tau, fAtt };
    };

    const totalPasses = cycles * 2;
    const sweepStartMs = Date.now();
    let lastProgEmit = 0;
    const emitProg = (frac, force = false, metric = null) => {
      const now = Date.now();
      if (!force && now - lastProgEmit < 200) return;
      lastProgEmit = now;
      const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
      this.activeTask.progress = pct / 100;
      this.emit("progress", {
        task: "chassis_tau_arm_sweep",
        index: pct,
        total: 100,
        phase: this.activeTask.phase,
        elapsedMs: now - sweepStartMs,
        metric,
      });
    };

    const rampToZ = async (targetZ, spdMS, { recordDir = null, passIndex = 0, ignoreAbort = false } = {}) => {
      const startZ = lastCmdZ;
      const dist = targetZ - startZ;
      if (Math.abs(dist) < 0.0005) return;
      const durMs = Math.max(120, (Math.abs(dist) / spdMS) * 1000);
      const t0 = Date.now();
      while (true) {
        if (!ignoreAbort && this.activeTask?.abort) throw new Error("TAU_ARM 扫高被中止");
        const frac = Math.min(1, (Date.now() - t0) / durMs);
        const cmdZ = startZ + dist * frac;
        await writeZFast(cmdZ);
        if (!ignoreAbort) {
          const s = await readFastSample();
          if (recordDir) {
            streamSamples.push({ dir: recordDir, targetZ: cmdZ, ...s });
            const maxTau = Array.isArray(s.tau) ? Math.max(...s.tau.map((v) => Math.abs(v || 0))) : null;
            const elapsedRec = recordElapsedMs + (Date.now() - t0);
            const hz = elapsedRec > 200 ? Number(((streamSamples.length * 1000) / elapsedRec).toFixed(1)) : null;
            emitProg((passIndex + frac) / totalPasses, false, {
              targetZ: Number(cmdZ.toFixed(3)),
              maxTorqueNm: Number.isFinite(maxTau) ? Number(maxTau.toFixed(2)) : null,
              frames: streamSamples.length,
              hz,
            });
          }
        } else {
          await sleep(25);
        }
        if (frac >= 1) break;
      }
      if (recordDir) recordElapsedMs += Date.now() - t0;
    };

    const holdAndWatch = async (ms) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (this.activeTask?.abort) throw new Error("TAU_ARM 扫高被中止");
        await readFastSample();
        await sleep(Math.min(35, Math.max(10, ms - (Date.now() - t0))));
      }
    };

    try {
      const snap0 = await this.freshPoll();
      if (snap0.raw["s_state"] !== 1 || snap0.chassisMode === 0) {
        emergencyStop = true;
        throw new Error(`请先放稳车体使底盘进入 LEG_ACTIVE(s_state=1) 且遥控拨轮回中（当前 s_state=${snap0.raw["s_state"]}, mode=${snap0.chassisModeName}）`);
      }
      if (Math.abs(snap0.raw["chassis_cmd_recv.delta_leglen"] || 0) > 0) {
        emergencyStop = true;
        throw new Error("请将左拨轮置于中位（delta_leglen != 0 会持续覆盖 s_z_t 目标高度）");
      }

      const q0 = [0, 1, 2, 3].map((l) => snap0.raw[`s_in.q[${l}]`]);
      if (q0.every(Number.isFinite)) {
        qSpreadRad = Math.max(...q0) - Math.min(...q0);
        if (qSpreadRad > 0.06) {
          const w = `当前四腿静态髋角散布 ${(qSpreadRad * RAD2DEG).toFixed(1)}° (${qSpreadRad.toFixed(3)} rad) > 3.4°，建议先在平地重标 LEG_CALIB.zero_deg 再做 TAU_ARM`;
          warnings.push(w);
          this._log(`[TAU_ARM WARN] ${w}`);
        }
      }

      // Force hardware sweep flag off so host drives exact bidirectional heights smoothly
      await this._writeSym("g_tau_arm_sweep_en", 0, false).catch(() => {});

      // Temporarily disable terrain leveling & slope height-margin clamping on flat ground
      // (CtrlHeightManage subtracts s_half_x*|sin(slope_p)| + s_half_y*|sin(slope_r)| directly),
      // and raise s_Kv/s_Dv smoothly to stay in the kinetic-friction regime at high stance.
      origKv = Number(snap0.raw["s_Kv"]);
      origDv = Number(snap0.raw["s_Dv"]);
      origTerrainGain = Number(snap0.raw["s_terrain_level_gain"]);
      origHalfX = Number(snap0.raw["s_half_x"]);
      origHalfY = Number(snap0.raw["s_half_y"]);
      curKv = origKv;
      curDv = origDv;

      if (Number.isFinite(origTerrainGain) && origTerrainGain !== 0) {
        await this._writeSym("s_terrain_level_gain", 0, false);
        modifiedTerrain = true;
      }
      if (Number.isFinite(origHalfX) && Number.isFinite(origHalfY) && (origHalfX !== 0 || origHalfY !== 0)) {
        await this._writeSym("s_half_x", 0, false);
        await this._writeSym("s_half_y", 0, false);
        modifiedHalf = true;
      }
      if (modifiedTerrain || modifiedHalf) {
        await sleep(250);
      }

      const hasKv = Number.isFinite(origKv) && origKv > 0.5;
      const hasDv = Number.isFinite(origDv) && origDv >= 0;
      const kvTargetCap = qSpreadRad > 0.06 ? Math.min(32, origKv * 2.0) : Math.min(48, origKv * 3.0);
      sweepKv = hasKv ? Math.max(origKv, kvTargetCap) : origKv;
      sweepDv = (hasKv && hasDv) ? origDv * Math.sqrt(sweepKv / origKv) : origDv;
      if (hasKv && sweepKv > origKv + 0.05) {
        modifiedImp = true;
        await rampImpedance(origKv, sweepKv, hasDv ? origDv : NaN, hasDv ? sweepDv : NaN);
        await sleep(250);
      }
      this._log(`[TAU_ARM] 连续双向扫高 ${cycles} 轮 [${loZ.toFixed(3)}, ${hiZ.toFixed(3)}] m @ ${speedMmS} mm/s (折返 ${turnPauseMs} ms, fastSWD=${Boolean(fastFloatItems)}, s_Kv=${hasKv ? `${origKv.toFixed(1)}->${sweepKv.toFixed(1)}` : "n/a"}, s_Dv=${hasDv ? `${origDv.toFixed(2)}->${sweepDv.toFixed(2)}` : "n/a"})`);

      // Unrecorded pre-approach to bottom turnaround
      this.activeTask.phase = `预定位至 ${loZ.toFixed(3)} m`;
      this.emit("status", this.getStatus());
      await rampToZ(loZ, Math.max(0.025, speedMS * 1.4));
      await holdAndWatch(turnPauseMs);

      for (let c = 0; c < cycles; c++) {
        this.activeTask.phase = `第 ${c + 1}/${cycles} 轮 上行 ${loZ.toFixed(3)}→${hiZ.toFixed(3)} m`;
        this.emit("status", this.getStatus());
        await rampToZ(hiZ, speedMS, { recordDir: "up", passIndex: c * 2 });
        await holdAndWatch(turnPauseMs);

        this.activeTask.phase = `第 ${c + 1}/${cycles} 轮 下行 ${hiZ.toFixed(3)}→${loZ.toFixed(3)} m`;
        this.emit("status", this.getStatus());
        await rampToZ(loZ, speedMS, { recordDir: "dn", passIndex: c * 2 + 1 });
        if (c < cycles - 1) await holdAndWatch(turnPauseMs);
      }
      emitProg(1, true);

      const midGeo = cfg.legTable[Math.floor(cfg.legTable.length / 2)];
      const ellRef = interpLegGeo(cfg.legTable, midGeo.hip).ellRef;
      const expQd = speedMS / Math.max(0.02, ellRef);
      const minVelRadS = Math.min(0.09, Math.max(0.04, 0.40 * expQd));
      const maxVelRadS = Math.max(1.0, 4.5 * expQd);

      const built = binTauArmSweepSamples(streamSamples, cfg.legTable, {
        legMass,
        minVelRadS,
        maxVelRadS,
      });
      const sampleRateHz = recordElapsedMs > 0 ? (streamSamples.length * 1000) / recordElapsedMs : 0;
      for (const d of built.diagnostics) {
        if (d.velFilterRelaxed) {
          warnings.push(`${d.name} 运动速度偏慢，已自动放宽停滞帧过滤阈值（建议适当提高扫高速度）`);
        }
        this._log(`[TAU_ARM ${d.name}] bins=${d.pairedBins}, q=[${d.qCoveredMin.toFixed(3)},${d.qCoveredMax.toFixed(3)}], hyst=±${d.medHystNm.toFixed(3)} (max ±${d.maxHystNm.toFixed(3)}) Nm, RMSE=${d.fitRmseNm.toFixed(3)} Nm, cov=${d.coveredPct}%, drop(stall=${d.stalledRejected},rev=${d.reverseRejected},fast=${d.fastRejected},out=${d.outlierBinsRejected})`);
        const binSummary = d.pts.map((p) => `${p.q.toFixed(2)}:${p.armUp.toFixed(2)}/${p.armDn.toFixed(2)}`).join(" ");
        this._log(`[TAU_ARM ${d.name} bins] ${binSummary}`);
      }

      return {
        legMass,
        numSteps,
        sweepMode: "continuous",
        sweepSpeedMmS: speedMmS,
        cycles,
        rawStreamCount: streamSamples.length,
        sampleRateHz: Number(sampleRateHz.toFixed(1)),
        origKv: Number.isFinite(origKv) ? origKv : null,
        sweepKv: Number.isFinite(sweepKv) ? sweepKv : null,
        qSpreadRad,
        warnings,
        stepRecords: built.stepRecords,
        tauArmTables: built.tables,
        diagnostics: built.diagnostics,
      };
    } finally {
      if (this.connected && !emergencyStop && !this.activeTask?.abort) {
        const safeZ = Math.max(hwMinZ + 0.002, Math.min(hwMaxZ - 0.002, origZt));
        await rampToZ(safeZ, 0.030, { ignoreAbort: true }).catch(() => this._writeSym("s_z_t", safeZ, false).catch(() => {}));
      }
      if (this.connected) {
        if (modifiedImp) {
          await rampImpedance(curKv, origKv, curDv, origDv).catch(async () => {
            if (Number.isFinite(origKv)) await this._writeSym("s_Kv", origKv, false).catch(() => {});
            if (Number.isFinite(origDv)) await this._writeSym("s_Dv", origDv, false).catch(() => {});
          });
        }
        if (modifiedHalf) {
          if (Number.isFinite(origHalfX)) await this._writeSym("s_half_x", origHalfX, false).catch(() => {});
          if (Number.isFinite(origHalfY)) await this._writeSym("s_half_y", origHalfY, false).catch(() => {});
        }
        if (modifiedTerrain && Number.isFinite(origTerrainGain)) {
          await this._writeSym("s_terrain_level_gain", origTerrainGain, false).catch(() => {});
        }
      }
      this.activeTask = null;
      if (wasPolling && this.connected) this.startPolling();
      this.emit("status", this.getStatus());
    }
  }

  runSwLegTableExtract({ swDir, analyticalOnly = false } = {}) {
    const script = path.join(this.config.workspaceDir, "sim", "tools", "leg_table_sw.ps1");
    if (!fs.existsSync(script)) throw new Error(`找不到脚本: ${script}`);
    const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script];
    if (swDir) args.push("-SwDir", swDir);
    if (analyticalOnly) args.push("-AnalyticalOnly");

    return new Promise((resolve, reject) => {
      execFile("powershell.exe", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(`SW 运动学提取失败: ${stderr || err.message}`));
        }
        const m = /static\s+const\s+LegPoint\s+LEG_TABLE\[LEG_TABLE_N\]\s*=\s*\{([\s\S]*?)\};/.exec(stdout);
        if (!m) return reject(new Error(`未能从脚本输出解析 LEG_TABLE:\n${stdout}`));
        const rows = [];
        const reRow = /\{\s*([-+\d.eE]+)f?\s*,\s*([-+\d.eE]+)f?\s*,\s*([-+\d.eE]+)f?\s*\}/g;
        let r;
        while ((r = reRow.exec(m[1])) !== null) {
          rows.push({ hip: Number(r[1]), height: Number(r[2]), r_eff: Number(r[3]) });
        }
        resolve({ rows, rawOutput: stdout.trim() });
      });
    });
  }
}

module.exports = {
  TunerEngine,
  HOST_FIRMWARE_DIR,
  boardCacheKey,
  resolveSavedElfPath,
  readFirmwareManifest,
  saveLastFlashedElf,
  fitCosineModel,
  binPitchSweepSamples,
  binTauArmSweepSamples,
  interpLegGeo,
  computeTauArmSample,
  buildTauArmSweepHeights,
  buildTauArmTables,
  computeLegCalibFromAngles,
  buildDmImuSnapshot,
  buildMotorsSnapshot,
  decodeCanEsrWord,
  extractChassisMode,
  extractChassisGimbalYawDeg,
  DM_STATE_TEXT,
};
