// Core calibration, live telemetry, safety E-Stop, CAD table extraction, and parameter write engine.
"use strict";

const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { inspectElf, decodeFwIdentity } = require("./elf_inspector");
const { OpenOcdSession, scanProbes, listOpenOcdProcesses, killOwnedOpenOcd } = require("./openocd_client");
const configMgr = require("./config_manager");
const toolchainMgr = require("./toolchain_manager");

const HOST_FIRMWARE_DIR = path.resolve(__dirname, "..", "data", "firmware");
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
  const preferred = path.join(dir, "basic_framework.elf.elf");
  if (fs.existsSync(preferred)) return preferred;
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
  const dest = path.join(dir, "basic_framework.elf.elf");
  fs.copyFileSync(elfPath, dest);
  const manifest = readFirmwareManifest(rootDir);
  const meta = {
    board,
    car: identity.carName || null,
    sha256: (elfInfo && elfInfo.sha256) || null,
    identityDate: identity.date || null,
    identityTime: identity.time || null,
    savedAt: new Date().toISOString(),
    sourcePath: elfPath,
    file: `${key}/basic_framework.elf.elf`,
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
 * Piecewise-linear LEG_TABLE lookup matching application/chassis/chassis_leg.c::LegGeo().
 */
function interpLegGeo(legTable, qRad) {
  if (!Array.isArray(legTable) || legTable.length < 2) {
    throw new Error("LEG_TABLE 为空或点数不足 (<2)");
  }
  const n = legTable.length;
  const qMin = legTable[n - 1].hip;
  const qMax = legTable[0].hip;
  const hip = Math.max(qMin, Math.min(qMax, Number(qRad)));
  let i = 0;
  while (i < n - 2 && hip < legTable[i + 1].hip) i++;
  const dHip = legTable[i + 1].hip - legTable[i].hip;
  const t = Math.abs(dHip) > 1e-9 ? (hip - legTable[i].hip) / dHip : 0;
  const height = legTable[i].height + t * (legTable[i + 1].height - legTable[i].height);
  const r_eff = legTable[i].r_eff + t * (legTable[i + 1].r_eff - legTable[i].r_eff);
  const ell = (legTable[i].height - legTable[i + 1].height) / dHip; // > 0, matches chassis_leg.c
  return { hip, height, r_eff, ell, segIndex: i };
}

/**
 * Fit tau(theta) = offset + A*cos(theta) + B*sin(theta)
 * = offset + sign * k_g * cos(theta + cg_deg)
 * If paired up/down points exist at matching targets, averages them first to cancel Coulomb hysteresis.
 */
function fitCosineModel(points, preferredSign = -1) {
  if (!Array.isArray(points) || points.length < 3) {
    throw new Error(`有效采样点太少 (${points ? points.length : 0} < 3)，无法拟合余弦模型`);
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

  const fitPts = [];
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
      fitPts.push({ thetaDeg: thMid, torqueNm: tauMid });
      hystRows.push({ thetaDeg: thMid, tauUp, tauDn, tauMid, fricNm: fric });
    } else {
      for (const pt of g.all) fitPts.push({ thetaDeg: pt.thetaDeg, torqueNm: pt.torqueNm });
    }
  }

  // Normal equations M * [offset, A, B]^T = v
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

  const offset = A[0][3];
  const coefA = A[1][3];
  const coefB = A[2][3];
  const sign = preferredSign >= 0 ? 1 : -1;
  const k_g = Math.hypot(coefA, coefB);
  const cgDeg = Math.atan2(-coefB * sign, coefA * sign) * RAD2DEG;

  const meanY = sy / fitPts.length;
  let ssTot = 0, ssRes = 0, maxAbsErr = 0;
  const fittedPoints = fitPts.map((p) => {
    const pred = offset + sign * k_g * Math.cos((p.thetaDeg + cgDeg) * DEG2RAD);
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
    r2,
    rmse,
    maxAbsErr,
    meanHystNm,
    pairedCount: hystRows.length,
    totalCount: points.length,
    hystRows,
    fittedPoints,
  };
}

/**
 * Compute per-leg tau_arm = tau - N_nom * ell - Kv * (q - q_star) - f_att * ell
 * Strictly follows tools/tau_arm_ground.ps1 and dynamically uses active LEG_TABLE.
 */
function computeTauArmSample({ q, qStar, tau, fAtt, kv, legMass, legTable, gravity = 9.81 }) {
  const nNom = (Number(legMass) * gravity) / 4.0;
  const legs = [];
  for (let i = 0; i < 4; i++) {
    const geo = interpLegGeo(legTable, q[i]);
    const spring = kv * (q[i] - qStar[i]);
    const fattTorque = (fAtt ? fAtt[i] : 0) * geo.ell;
    const bodyTorque = nNom * geo.ell;
    const tauArm = tau[i] - bodyTorque - spring - fattTorque;
    legs.push({ leg: i, name: LEG_NAMES[i], q: q[i], qStar: qStar[i], height: geo.height, ell: geo.ell, tau: tau[i], spring, fattTorque, bodyTorque, tauArm });
  }
  return legs;
}

/**
 * Interpolate & clamp measured per-leg (q, tau_arm) samples onto all LEG_TABLE[i].hip nodes!
 * Uses exact LEG_TABLE node coordinates (never hardcoded -0.04 rad!).
 * Pairs UP and DOWN sweeps if dir tags are present to cancel joint hysteresis.
 */
function buildTauArmTables(stepRecords, legTable) {
  if (!Array.isArray(legTable) || legTable.length < 2) {
    throw new Error("缺少 LEG_TABLE");
  }
  const tables = [];
  const diagnostics = [];

  for (let leg = 0; leg < 4; leg++) {
    // Pair by targetHeight if bidirectional records present
    const byZ = new Map();
    for (const rec of stepRecords) {
      const zKey = Number(rec.targetZ).toFixed(4);
      if (!byZ.has(zKey)) byZ.set(zKey, { up: [], dn: [], all: [] });
      const g = byZ.get(zKey);
      const item = { q: rec.legs[leg].q, tauArm: rec.legs[leg].tauArm, tau: rec.legs[leg].tau, dir: rec.dir };
      g.all.push(item);
      if (rec.dir === "up") g.up.push(item);
      else if (rec.dir === "dn") g.dn.push(item);
    }

    const pts = [];
    let maxHyst = 0;
    for (const [, g] of byZ) {
      if (g.up.length && g.dn.length) {
        const qMid = 0.5 * (g.up[0].q + g.dn[0].q);
        const armUp = g.up.reduce((s, x) => s + x.tauArm, 0) / g.up.length;
        const armDn = g.dn.reduce((s, x) => s + x.tauArm, 0) / g.dn.length;
        const armMid = 0.5 * (armUp + armDn);
        const hyst = 0.5 * Math.abs(armUp - armDn);
        if (hyst > maxHyst) maxHyst = hyst;
        pts.push({ q: qMid, tauArm: armMid, armUp, armDn, hyst });
      } else {
        for (const it of g.all) pts.push({ q: it.q, tauArm: it.tauArm, hyst: 0 });
      }
    }
    if (pts.length < 3) {
      throw new Error(`${LEG_NAMES[leg]} 有效采样点不足 (${pts.length} < 3)`);
    }
    pts.sort((a, b) => a.q - b.q); // ascending q (most negative -> 0)

    const evalAt = (qx) => {
      if (qx <= pts[0].q) return pts[0].tauArm;
      if (qx >= pts[pts.length - 1].q) return pts[pts.length - 1].tauArm;
      for (let k = 0; k < pts.length - 1; k++) {
        if (qx <= pts[k + 1].q) {
          const dq = pts[k + 1].q - pts[k].q;
          const t = Math.abs(dq) > 1e-9 ? (qx - pts[k].q) / dq : 0;
          return pts[k].tauArm + t * (pts[k + 1].tauArm - pts[k].tauArm);
        }
      }
      return pts[pts.length - 1].tauArm;
    };

    const row = legTable.map((node) => Number(evalAt(node.hip).toFixed(4)));
    tables.push(row);
    diagnostics.push({
      leg,
      name: LEG_NAMES[leg],
      qCoveredMin: pts[0].q,
      qCoveredMax: pts[pts.length - 1].q,
      maxHystNm: maxHyst,
      pts,
      row,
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
    this.config = JSON.parse(fs.readFileSync(configPath, "utf8"));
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
    this._clearRuntimeState();
    this.disconnectReason = null;
    this.linkHealth = { state: "disconnected", errStreak: 0, lastOkAt: 0, lastError: null };
    this.pollErrorDisconnectThreshold = 4;
    this._autoDisconnecting = false;
    this._resolvingMeta = new Set();
    this.pollTimer = null;
    this.pollBusy = false;
    this.estopActive = false;
    this.activeTask = null;
    this.probeScan = null;
    this.cachedProbes = [];
    this.cachedOpenOcdProcs = [];
    this.refreshHardwareInventory();
    this._connChain = Promise.resolve();
    this._wsWatchers = [];
    this._wsStatTimer = null;
    this._wsDebounceTimer = null;
    this._lastGimbalMotorsSig = "";
    this._lastGimbalSourceMtimes = "";
    this._cachedGimbalMotors = null;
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

  _setupWorkspaceWatch() {
    this._closeWorkspaceWatch();
    const ws = this.config.workspaceDir;
    if (!ws) return;
    this._checkGimbalSourceChanged(false);

    const scheduleCheck = () => {
      if (this._wsDebounceTimer) clearTimeout(this._wsDebounceTimer);
      this._wsDebounceTimer = setTimeout(() => {
        this._wsDebounceTimer = null;
        this._checkGimbalSourceChanged(true);
      }, 75);
      if (typeof this._wsDebounceTimer.unref === "function") this._wsDebounceTimer.unref();
    };

    const watchDirs = [
      { dir: path.join(ws, "application", "gimbal"), files: new Set(["gimbal.c"]) },
      { dir: path.join(ws, "modules", "motor"), files: new Set(["motor_def.h"]) },
      { dir: path.join(ws, "application"), files: new Set(["robot_param.h"]) },
    ];
    for (const entry of watchDirs) {
      try {
        if (!fs.existsSync(entry.dir)) continue;
        const w = fs.watch(entry.dir, { persistent: false }, (_ev, filename) => {
          const fname = filename ? String(filename).toLowerCase() : "";
          if (!fname || entry.files.has(fname)) scheduleCheck();
        });
        w.on("error", () => {});
        this._wsWatchers.push(w);
      } catch { /* ignore watch errors */ }
    }

    // Fallback mtime stat check in case an editor atomic-swap bypasses ReadDirectoryChangesW
    this._wsStatTimer = setInterval(() => {
      const curMtimes = this._gimbalWatchMtimes();
      if (curMtimes !== this._lastGimbalSourceMtimes) {
        this._checkGimbalSourceChanged(true);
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
    this._resolvingMeta = new Set();
    this.mcuIdentity = null;
    this.identityMatch = null;
    this.pitchLimitState = null;
    this.lastTelemetry = null;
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
    this.config = { ...this.config, ...next };
    if (this.session && this.config.openocdExe) {
      this.session.openocdExe = this.config.openocdExe;
    }
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), "utf8");
    if (this.config.workspaceDir !== prevWs || this.config.activeCar !== prevCar) {
      this._lastGimbalMotorsSig = "";
      this._setupWorkspaceWatch();
    }
  }

  _log(text, level = "info") {
    this.emit("log", { src: "tuner", level, text });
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
    if (configured && fs.existsSync(configured)) return { path: configured, source: "workspace" };
    const board = this.config.activeBoard || "GIMBAL";
    const saved = resolveSavedElfPath(board, this.config.firmwareCacheDir || HOST_FIRMWARE_DIR);
    if (saved) return { path: saved, source: "saved" };
    return { path: configured, source: "missing" };
  }

  refreshElf() {
    const resolved = this._resolveElfPath();
    this.elfResolvedPath = resolved.path;
    this.elfSource = resolved.source;
    if (!resolved.path || !fs.existsSync(resolved.path)) {
      this.elfInfo = null;
      return null;
    }
    const tools = this._resolvedToolsConfig();
    try {
      this.elfInfo = inspectElf(resolved.path, tools);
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
      ptrs: this.ptrs,
      disconnectReason: this.disconnectReason,
      linkHealth: this.linkHealth,
      estopActive: this.estopActive,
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
      const res = await this.session.flashElf(flashPath, {
        probe: useProbe,
        speedKhz,
        transport,
        onProgress,
      });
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
    const elfId = this.elfInfo.fwIdentity;

    if (!this.mcuIdentity) {
      this.identityMatch = {
        ok: false,
        reason: "MCU RAM 中未读取到 JFT1 签名（板子可能是旧固件或与当前 ELF 错配，请先一键编译+烧录）。",
      };
    } else if (!elfId || this.mcuIdentity.rawHex !== elfId.rawHex) {
      this.identityMatch = {
        ok: false,
        boardMatch: elfId && this.mcuIdentity.boardName === elfId.boardName,
        carMatch: elfId && this.mcuIdentity.carName === elfId.carName,
        timestampMatch: false,
        reason: `ELF (${elfId?.carName}/${elfId?.boardName} ${elfId?.time}) 与 MCU (${this.mcuIdentity.carName}/${this.mcuIdentity.boardName} ${this.mcuIdentity.time}) 不一致！禁止盲写调参，请先烧录一致固件。`,
      };
    } else {
      this.identityMatch = {
        ok: true,
        boardMatch: true,
        carMatch: true,
        timestampMatch: true,
        reason: `验证通过 (${this.mcuIdentity.carName}/${this.mcuIdentity.boardName} @ ${this.mcuIdentity.date} ${this.mcuIdentity.time})`,
      };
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

  async _resolveMotorMeta(key, basePtr, kind) {
    if (!this.connected || !this.elfInfo || !isSramAddr(basePtr) || this.motorMeta[key] || this._resolvingMeta.has(key)) return;
    this._resolvingMeta.add(key);
    try {
      const off = this.elfInfo.offsets;
      const syms = this.elfInfo.symbols;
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

      const subReqs = [];
      if (canPtr) {
        if (off.CAN_HANDLE !== undefined) subReqs.push({ key: "canHandle", addr: canPtr + off.CAN_HANDLE, type: "u32" });
        if (off.CAN_TX_ID !== undefined) subReqs.push({ key: "txId", addr: canPtr + off.CAN_TX_ID, type: "u32" });
        if (off.CAN_RX_ID !== undefined) subReqs.push({ key: "rxId", addr: canPtr + off.CAN_RX_ID, type: "u32" });
      }
      if (daemonPtr && off.DAEMON_RELOAD !== undefined) {
        subReqs.push({ key: "reloadCount", addr: daemonPtr + off.DAEMON_RELOAD, type: "u16" });
      }
      const sub = subReqs.length ? await this.session.readMany(subReqs) : {};
      const h1 = syms.hcan1?.addr;
      const h2 = syms.hcan2?.addr;
      const bus = sub.canHandle && sub.canHandle === h1 ? "CAN1" : sub.canHandle && sub.canHandle === h2 ? "CAN2" : "--";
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
    const syms = this.elfInfo.symbols;
      const off = this.elfInfo.offsets;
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
      if (ptrUpdated) this.emit("status", this.getStatus());

      const board = this.mcuIdentity ? this.mcuIdentity.boardName : this.config.activeBoard;
      const snap = {
        ts: Date.now(),
        board,
        raw,
        motors: buildMotorsSnapshot(raw, this.motorMeta, this.ptrs, board, this._getGimbalMotorConfig()),
        canEsr: {
          can1: decodeCanEsrWord(raw.canEsr1),
          can2: decodeCanEsrWord(raw.canEsr2),
        },
      };

      if (board === "GIMBAL" || board === "ONE") {
        snap.estop = raw["g_gimbal_tuner_estop"] === 1;
        snap.mode = raw["gimbal_cmd_send.gimbal_mode"];
        snap.modeName = GIMBAL_MODES[snap.mode] || String(snap.mode);
        this.estopActive = snap.estop;
      }
      if (board === "CHASSIS" || board === "ONE") {
        snap.estop = raw["g_chassis_tuner_estop"] === 1;
        snap.chassisMode = raw["chassis_cmd_recv.chassis_mode"];
        snap.chassisModeName = CHASSIS_MODES[snap.chassisMode] || String(snap.chassisMode);
        this.estopActive = snap.estop;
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
      return snap;
  }

  // ==================== Safety / E-Stop & DM CAN Commands ====================

  async setEstop(enable) {
    this.estopActive = Boolean(enable);
    if (this.estopActive && this.activeTask) this.activeTask.abort = true;
    const val = this.estopActive ? 1 : 0;
    const results = [];
    if (this.connected && this.elfInfo) {
      if (this.elfInfo.symbols["g_gimbal_tuner_estop"]) {
        results.push(await this._writeSym("g_gimbal_tuner_estop", val, true));
      }
      if (this.elfInfo.symbols["g_chassis_tuner_estop"]) {
        if (val === 1 && this.elfInfo.symbols["g_tau_arm_sweep_en"]) {
          await this._writeSym("g_tau_arm_sweep_en", 0, false).catch(() => {});
        }
        results.push(await this._writeSym("g_chassis_tuner_estop", val, true));
      }
    }
    this._log(this.estopActive ? "触发全局软件急停！目标已切入 ZERO_FORCE" : "已解除软件急停", this.estopActive ? "error" : "info");
    this.emit("estop", { active: this.estopActive });
    this.emit("status", this.getStatus());
    return { active: this.estopActive, results };
  }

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
      const m = snap.raw["chassis_cmd_recv.chassis_mode"];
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
    const lo = Math.max(hwMin + 1.0, Number(opts.minDeg ?? hwMin + 2.0));
    const hi = Math.min(hwMax - 1.0, Number(opts.maxDeg ?? hwMax - 2.0));
    const stepDeg = Math.max(1.0, Math.min(10.0, Number(opts.stepDeg ?? 3.0)));
    const settleMs = Math.max(400, Number(opts.settleMs ?? 900));
    const sampleMs = Math.max(200, Number(opts.sampleMs ?? 450));
    const maxTorqueNm = Math.min(6.8, Number(opts.maxTorqueNm ?? 5.5));
    const restoreOrig = opts.restoreAfterSweep !== false;

    if (lo >= hi) throw new Error(`Pitch 扫角区间非法: [${lo}, ${hi}]`);

    // Generate bidirectional grid (UP: hi -> lo? or lo -> hi -> lo)
    const upTargets = [];
    for (let d = lo; d <= hi + 1e-4; d += stepDeg) upTargets.push(Number(d.toFixed(2)));
    if (Math.abs(upTargets[upTargets.length - 1] - hi) > 0.4) upTargets.push(Number(hi.toFixed(2)));
    const dnTargets = [...upTargets].reverse();
    const plan = [
      ...upTargets.map((deg) => ({ deg, dir: "up" })),
      ...dnTargets.map((deg) => ({ deg, dir: "dn" })),
    ];

    this.activeTask = { name: "pitch_gravity_sweep", abort: false, phase: "init", progress: 0 };
    this.emit("status", this.getStatus());

    const origKg = await this._readSym("s_pitch_g_kg");
    const origCg = await this._readSym("s_pitch_g_cg_deg");
    const origOff = await this._readSym("s_pitch_g_offset");
    const origSign = await this._readSym("s_pitch_g_sign");
    const origCmdPitch = await this._readSym("gimbal_cmd_send.pitch");

    const rawPoints = [];
    try {
      const m = await this._readSym("gimbal_cmd_recv.gimbal_mode");
      if (m === 0 || this.estopActive) {
        throw new Error("云台当前处于 ZERO_FORCE 或急停状态。请先拨动遥控器使云台进入 GYRO/FREE 上电稳定状态后再开始！");
      }

      // Disable runtime gravity feedforward in RAM without changing flash!
      this._log(`暂停云台重力前馈 (原 k_g=${origKg.toFixed(3)}, cg=${origCg.toFixed(2)}°, off=${origOff.toFixed(3)})，开始 ${plan.length} 点双向扫角...`);
      await this._writeSym("s_pitch_g_kg", 0.0, true);
      await this._writeSym("s_pitch_g_offset", 0.0, true);

      for (let i = 0; i < plan.length; i++) {
        if (this.estopActive || this.activeTask.abort) throw new Error("扫角被急停或用户取消");
        const step = plan[i];
        this.activeTask.phase = `${step.dir.toUpperCase()} ${step.deg.toFixed(1)}° (${i + 1}/${plan.length})`;
        this.activeTask.progress = (i + 0.5) / plan.length;

        // Smooth ramp in 0.8 deg microsteps so motor never jerks
        const curCmd = await this._readSym("gimbal_cmd_send.pitch");
        const nRamp = Math.max(1, Math.ceil(Math.abs(step.deg - curCmd) / 0.8));
        for (let r = 1; r <= nRamp; r++) {
          if (this.estopActive || this.activeTask.abort) throw new Error("扫角被中止");
          const p = curCmd + ((step.deg - curCmd) * r) / nRamp;
          await this._writeSym("gimbal_cmd_send.pitch", p, false);
          await sleep(25);
        }
        await sleep(settleMs);

        // Multi-sample window
        const samples = [];
        const t0 = Date.now();
        while (Date.now() - t0 < sampleMs) {
          if (this.estopActive || this.activeTask.abort) throw new Error("扫角被中止");
          const snap = await this.freshPoll();
          const curMode = snap.raw["gimbal_cmd_recv.gimbal_mode"];
          if (curMode === 0) throw new Error("扫角中途遥控器掉入 ZERO_FORCE，中止标定");
          const trq = snap.raw["pitchMotor.torque"] ?? snap.raw["gimbal_dbg_pitch_torque"];
          const temp = snap.raw["pitchMotor.t_rotor"] ?? 0;
          const theta = snap.raw["gimbal_dbg_imu_pitch_deg"] ?? snap.raw["dmImu.pitch"];
          if (Math.abs(trq) > maxTorqueNm) {
            await this.setEstop(true);
            throw new Error(`Pitch 力矩 (${trq.toFixed(2)} Nm) 超过安全限值 ${maxTorqueNm} Nm，已触发急停！`);
          }
          if (temp > 85) {
            await this.setEstop(true);
            throw new Error(`Pitch 转子温度 (${temp.toFixed(1)} °C) 过热 > 85 °C，已触发急停！`);
          }
          samples.push({ thetaDeg: theta, torqueNm: trq, errDeg: snap.raw["gimbal_dbg_pitch_err_deg"] ?? 0 });
          await sleep(30);
        }

        const avg = (k) => samples.reduce((s, x) => s + x[k], 0) / samples.length;
        const stdTau = Math.sqrt(samples.reduce((s, x) => s + Math.pow(x.torqueNm - avg("torqueNm"), 2), 0) / samples.length);
        const pt = {
          targetDeg: step.deg,
          dir: step.dir,
          thetaDeg: Number(avg("thetaDeg").toFixed(3)),
          torqueNm: Number(avg("torqueNm").toFixed(4)),
          stdTauNm: Number(stdTau.toFixed(4)),
          errDeg: Number(avg("errDeg").toFixed(3)),
        };
        rawPoints.push(pt);
        this.emit("progress", { task: "pitch_gravity_sweep", index: i + 1, total: plan.length, point: pt });
        this._log(`[Pitch ${step.dir.toUpperCase()}] cmd=${step.deg.toFixed(1)}° -> imu=${pt.thetaDeg.toFixed(2)}°, tau=${pt.torqueNm.toFixed(4)} Nm (±${pt.stdTauNm.toFixed(3)})`);
      }

      const fit = fitCosineModel(rawPoints, origSign || -1);
      fit.rawPoints = rawPoints;
      fit.origParams = { k_g: origKg, cg_deg: origCg, offset: origOff, sign: origSign };
      this._log(`余弦拟合成功: k_g=${fit.k_g.toFixed(4)} Nm, cg=${fit.cg_deg.toFixed(2)}°, off=${fit.offset.toFixed(4)} Nm, sign=${fit.sign}, R²=${fit.r2.toFixed(5)}, RMSE=${fit.rmse.toFixed(4)} Nm`);
      return fit;
    } finally {
      if (this.connected) {
        if (restoreOrig) {
          await this._writeSym("s_pitch_g_kg", origKg, false).catch(() => {});
          await this._writeSym("s_pitch_g_offset", origOff, false).catch(() => {});
        }
        await this._writeSym("gimbal_cmd_send.pitch", Math.max(lo, Math.min(hi, origCmdPitch || 0)), false).catch(() => {});
      }
      this.activeTask = null;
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
    const hMin = Number(cfg.defines.CHASSIS_H_MIN ?? 0.062) + 0.004;
    const hMax = Number(cfg.defines.CHASSIS_H_HIGH ?? 0.158) - 0.004;
    const numSteps = Math.max(4, Math.min(16, Number(opts.numSteps ?? 9)));
    const settleMs = Math.max(800, Number(opts.settleMs ?? 1800));
    const sampleMs = Math.max(300, Number(opts.sampleMs ?? 600));
    const legMass = Number(opts.massKg ?? cfg.defines.LEG_MASS ?? 6.05);

    const upZ = [];
    for (let k = 0; k < numSteps; k++) {
      upZ.push(Number((hMin + ((hMax - hMin) * k) / (numSteps - 1)).toFixed(4)));
    }
    const dnZ = [...upZ].reverse();
    const plan = [
      ...upZ.map((z) => ({ z, dir: "up" })),
      ...dnZ.map((z) => ({ z, dir: "dn" })),
    ];

    this.activeTask = { name: "chassis_tau_arm_sweep", abort: false, phase: "init", progress: 0 };
    this.emit("status", this.getStatus());

    const origZt = await this._readSym("s_z_t");
    const stepRecords = [];
    try {
      const snap0 = await this.freshPoll();
      if (snap0.raw["s_state"] !== 1 || snap0.chassisMode === 0) {
        throw new Error(`请先放稳车体使底盘进入 LEG_ACTIVE(s_state=1) 且遥控拨轮回中（当前 s_state=${snap0.raw["s_state"]}, mode=${snap0.chassisModeName}）`);
      }
      if (Math.abs(snap0.raw["chassis_cmd_recv.delta_leglen"] || 0) > 0) {
        throw new Error("请将左拨轮置于中位（delta_leglen != 0 会持续覆盖 s_z_t 目标高度）");
      }

      // Force hardware sweep flag off so host drives exact bidirectional heights smoothly
      await this._writeSym("g_tau_arm_sweep_en", 0, false).catch(() => {});

      for (let i = 0; i < plan.length; i++) {
        if (this.estopActive || this.activeTask.abort) throw new Error("TAU_ARM 扫高被中止");
        const step = plan[i];
        this.activeTask.phase = `${step.dir.toUpperCase()} z=${step.z.toFixed(3)} m (${i + 1}/${plan.length})`;
        this.activeTask.progress = (i + 0.5) / plan.length;

        // Smooth ramp at 1.5 mm per 25ms tick
        let curZ = await this._readSym("s_z_t");
        const nRamp = Math.max(1, Math.ceil(Math.abs(step.z - curZ) / 0.0015));
        for (let r = 1; r <= nRamp; r++) {
          if (this.estopActive || this.activeTask.abort) throw new Error("TAU_ARM 扫高被中止");
          await this._writeSym("s_z_t", curZ + ((step.z - curZ) * r) / nRamp, false);
          await sleep(25);
        }
        await sleep(settleMs);

        const win = [];
        const t0 = Date.now();
        while (Date.now() - t0 < sampleMs) {
          if (this.estopActive || this.activeTask.abort) throw new Error("TAU_ARM 扫高被中止");
          const snap = await this.freshPoll();
          const r = snap.raw;
          if (r["s_state"] !== 1) throw new Error(`扫高途中 s_state=${r["s_state"]} 退出 ACTIVE，中止！`);
          if (Math.abs(r["s_in.theta"]) > 0.35 || Math.abs(r["s_in.phi"]) > 0.35) {
            await this.setEstop(true);
            throw new Error(`姿态倾斜过大 (theta=${r["s_in.theta"].toFixed(2)}, phi=${r["s_in.phi"].toFixed(2)} rad)，已急停！`);
          }
          for (let l = 0; l < 4; l++) {
            if ((r[`s_in.t_rotor[${l}]`] || 0) > 85) {
              await this.setEstop(true);
              throw new Error(`${LEG_NAMES[l]} 电机温度过高 > 85°C，已急停！`);
            }
          }
          win.push(r);
          await sleep(45);
        }

        const avgKey = (k) => win.reduce((s, r) => s + (r[k] ?? 0), 0) / win.length;
        const q = [0, 1, 2, 3].map((l) => avgKey(`s_in.q[${l}]`));
        const qStar = [0, 1, 2, 3].map((l) => avgKey(`s_out.q_star[${l}]`));
        const tau = [0, 1, 2, 3].map((l) => avgKey(`s_in.tau[${l}]`));
        const fAtt = [0, 1, 2, 3].map((l) => avgKey(`s_out.dbg.f_att[${l}]`));
        const kv = avgKey("s_Kv");
        const legs = computeTauArmSample({ q, qStar, tau, fAtt, kv, legMass, legTable: cfg.legTable });
        const rec = {
          targetZ: step.z,
          dir: step.dir,
          zActual: avgKey("s_out.z"),
          theta: avgKey("s_in.theta"),
          phi: avgKey("s_in.phi"),
          nsum: avgKey("s_out.dbg.nsum"),
          kv,
          legs,
        };
        stepRecords.push(rec);
        this.emit("progress", { task: "chassis_tau_arm_sweep", index: i + 1, total: plan.length, record: rec });
        this._log(`[TAU_ARM ${step.dir.toUpperCase()}] z=${step.z.toFixed(3)}m -> q=[${q.map((x) => x.toFixed(2)).join(",")}] arm=[${legs.map((l) => l.tauArm.toFixed(2)).join(",")}]`);
      }

      const built = buildTauArmTables(stepRecords, cfg.legTable);
      return {
        legMass,
        stepRecords,
        tauArmTables: built.tables,
        diagnostics: built.diagnostics,
      };
    } finally {
      if (this.connected) {
        await this._writeSym("s_z_t", origZt, false).catch(() => {});
      }
      this.activeTask = null;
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
  interpLegGeo,
  computeTauArmSample,
  buildTauArmTables,
  computeLegCalibFromAngles,
  buildMotorsSnapshot,
  decodeCanEsrWord,
  DM_STATE_TEXT,
};
