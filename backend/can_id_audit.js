// Firmware CAN ID static source scanner, runtime can_instance[] verifier,
// and unified physical wire ID conflict detector (motors, DM-IMU-L1, CANComm, SuperCap, PowerMeter).
"use strict";

const fs = require("fs");
const path = require("path");

function isSramAddr(addr) {
  return (addr >= 0x20000000 && addr < 0x20040000) || (addr >= 0x10000000 && addr < 0x10010000);
}

function stripCComments(src) {
  return String(src || "")
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

function readSafe(filePath) {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  } catch {
    return "";
  }
}

function parseDefines(src) {
  const map = {};
  const clean = stripCComments(src);
  const re = /^\s*#\s*define\s+([A-Za-z_]\w*)\s+(.+?)\s*$/gm;
  let m;
  while ((m = re.exec(clean))) {
    const name = m[1];
    const val = m[2].replace(/\\\s*$/, "").trim();
    if (!val || val.includes("(") && !/^\(\s*(&?\s*hcan[12]|0x[0-9a-fA-F]+|\d+u?)\s*\)$/.test(val)) continue;
    map[name] = val;
  }
  return map;
}

function evalBusToken(token, defs = {}, depth = 0) {
  if (!token || depth > 5) return null;
  let t = String(token).trim().replace(/^\(|\)$/g, "").trim();
  if (/^&?\s*hcan1$/i.test(t) || t === "CAN1") return "CAN1";
  if (/^&?\s*hcan2$/i.test(t) || t === "CAN2") return "CAN2";
  if (defs[t]) return evalBusToken(defs[t], defs, depth + 1);
  return null;
}

function evalIntToken(token, defs = {}, vars = {}, depth = 0) {
  if (token === null || token === undefined || depth > 6) return null;
  let t = String(token).trim();
  t = t.replace(/^\(\s*(uint8_t|uint16_t|uint32_t|int|unsigned)\s*\)\s*/i, "");
  t = t.replace(/^\(|\)$/g, "").trim();
  if (/^0x[0-9a-fA-F]+u?l?$/i.test(t)) return parseInt(t.replace(/[uUlL]+$/g, ""), 16);
  if (/^\d+u?l?$/i.test(t)) return parseInt(t.replace(/[uUlL]+$/g, ""), 10);
  if (vars[t] !== undefined) return Number(vars[t]);
  if (defs[t] !== undefined) return evalIntToken(defs[t], defs, vars, depth + 1);
  // Simple addition: a + b
  const add = /^([A-Za-z0-9_]+)\s*\+\s*([A-Za-z0-9_]+)$/.exec(t);
  if (add) {
    const a = evalIntToken(add[1], defs, vars, depth + 1);
    const b = evalIntToken(add[2], defs, vars, depth + 1);
    if (a !== null && b !== null) return a + b;
  }
  return null;
}

// Mirrors dji_motor.c MotorSenderGrouping() exactly.
function computeDjiCanIds(motorType, txId) {
  if (!Number.isInteger(txId) || txId < 1 || txId > 8) {
    return { rxId: null, groupTxId: null, valid: false };
  }
  const t = String(motorType || "").toUpperCase();
  if (t === "GM6020_CURRENT") {
    return { rxId: 0x204 + txId, groupTxId: txId <= 4 ? 0x1fe : 0x2fe, valid: true };
  }
  if (t === "GM6020_VOLTAGE" || t === "GM6020") {
    return { rxId: 0x204 + txId, groupTxId: txId <= 4 ? 0x1ff : 0x2ff, valid: true };
  }
  // M2006 / M3508
  return { rxId: 0x200 + txId, groupTxId: txId <= 4 ? 0x200 : 0x1ff, valid: true };
}

function fmtHex(id) {
  return Number.isInteger(id) ? "0x" + id.toString(16).toUpperCase().padStart(id > 0xff ? 3 : 2, "0") : "--";
}

// Extract balanced initializer block after a variable declaration name.
function extractBlockAfter(cleanSrc, anchorRe) {
  const m = anchorRe.exec(cleanSrc);
  if (!m) return null;
  const start = cleanSrc.indexOf("{", m.index);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < cleanSrc.length; i++) {
    if (cleanSrc[i] === "{") depth++;
    else if (cleanSrc[i] === "}") {
      depth--;
      if (depth === 0) return { block: cleanSrc.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

function parseCfgEntry({ key, label, board, kind, required = true, sourceFile, block, defs = {}, overrides = {} }) {
  const handleM = /can_handle\s*=\s*([^,;\n}]+)/.exec(block || "");
  const txM = /\btx_id\s*=\s*([^,;\n}]+)/.exec(block || "");
  const rxM = /\brx_id\s*=\s*([^,;\n}]+)/.exec(block || "");
  const mtM = /\bmotor_type\s*=\s*([A-Za-z0-9_]+)/.exec(block || "");
  const bus = overrides.bus ?? (handleM ? evalBusToken(handleM[1], defs) : null);
  const txId = overrides.txId !== undefined ? overrides.txId : (txM ? evalIntToken(txM[1], defs) : null);
  let rxId = overrides.rxId !== undefined ? overrides.rxId : (rxM ? evalIntToken(rxM[1], defs) : null);
  const motorType = overrides.motorType || (mtM ? mtM[1].trim() : null);
  let groupTxId = null;
  let wireTxId = txId;
  if (kind === "dji") {
    const dji = computeDjiCanIds(motorType || "M3508", txId);
    rxId = dji.rxId;
    groupTxId = dji.groupTxId;
    wireTxId = dji.groupTxId;
  }
  return {
    key,
    label,
    board,
    kind, // dji | dm | dmImu | canComm | superCap | powerMeter | unknown
    motorType: motorType || (kind === "dmImu" ? "DM-IMU-L1" : kind === "canComm" ? "CANComm" : kind === "superCap" ? "SuperCap" : kind === "powerMeter" ? "PowerMeter" : null),
    required,
    bus: bus || "--",
    txId: Number.isInteger(txId) ? txId : null,
    rxId: Number.isInteger(rxId) ? rxId : null,
    groupTxId: Number.isInteger(groupTxId) ? groupTxId : null,
    wireTxId: Number.isInteger(wireTxId) ? wireTxId : null,
    sourceFile,
  };
}

function scanWorkspaceCanIds(workspaceDir) {
  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return { ok: false, error: "工作区目录不存在", boards: { GIMBAL: [], CHASSIS: [] }, defs: {} };
  }

  const dmImuH = readSafe(path.join(workspaceDir, "modules/DM-IMU-L1/dm_imu.h"));
  const chassisH = readSafe(path.join(workspaceDir, "application/chassis/chassis.h"));
  const robotParamH = readSafe(path.join(workspaceDir, "application/robot_param.h"));
  const gimbalC = stripCComments(readSafe(path.join(workspaceDir, "application/gimbal/gimbal.c")));
  const shootC = stripCComments(readSafe(path.join(workspaceDir, "application/shoot/shoot.c")));
  const cmdC = stripCComments(readSafe(path.join(workspaceDir, "application/cmd/robot_cmd.c")));
  const chassisC = stripCComments(readSafe(path.join(workspaceDir, "application/chassis/chassis.c")));

  const defs = {
    ...parseDefines(robotParamH),
    ...parseDefines(dmImuH),
    ...parseDefines(chassisH),
  };

  const gimbal = [];
  const chassis = [];

  // --- GIMBAL ---
  const imuCall = /DMIMUInit\s*\(\s*([^,]+),\s*([^,]+),\s*([^,]+)/.exec(gimbalC);
  if (imuCall) {
    const canId = evalIntToken(imuCall[1], defs);
    const mstId = evalIntToken(imuCall[2], defs);
    const bus = evalBusToken(imuCall[3], defs);
    gimbal.push({
      key: "dmImu",
      label: "外置 IMU (DM-IMU-L1)",
      board: "GIMBAL",
      kind: "dmImu",
      motorType: "DM-IMU-L1",
      required: true,
      bus: bus || "--",
      txId: canId,
      rxId: mstId,
      groupTxId: null,
      wireTxId: canId,
      sourceFile: "modules/DM-IMU-L1/dm_imu.h",
    });
  }

  const yawBlk = extractBlockAfter(gimbalC, /\byaw_config\s*=/);
  if (yawBlk) {
    gimbal.push(parseCfgEntry({
      key: "yawMotor", label: "Yaw 轴电机", board: "GIMBAL", kind: "dm",
      sourceFile: "application/gimbal/gimbal.c", block: yawBlk.block, defs,
    }));
  }
  const pitchBlk = extractBlockAfter(gimbalC, /\bpitch_config\s*=/);
  if (pitchBlk) {
    gimbal.push(parseCfgEntry({
      key: "pitchMotor", label: "Pitch 轴电机", board: "GIMBAL", kind: "dm",
      sourceFile: "application/gimbal/gimbal.c", block: pitchBlk.block, defs,
    }));
  }
  const fricLBlk = extractBlockAfter(shootC, /\bfriction_l_config\s*=/);
  if (fricLBlk) {
    gimbal.push(parseCfgEntry({
      key: "frictionL", label: "左摩擦轮", board: "GIMBAL", kind: "dji",
      sourceFile: "application/shoot/shoot.c", block: fricLBlk.block, defs,
    }));
  }
  const fricRBlk = extractBlockAfter(shootC, /\bfriction_r_config\s*=/);
  if (fricRBlk) {
    gimbal.push(parseCfgEntry({
      key: "frictionR", label: "右摩擦轮", board: "GIMBAL", kind: "dji",
      sourceFile: "application/shoot/shoot.c", block: fricRBlk.block, defs,
    }));
  }
  const loaderBlk = extractBlockAfter(shootC, /\bloader_config\s*=/);
  if (loaderBlk) {
    gimbal.push(parseCfgEntry({
      key: "loader", label: "拨盘电机", board: "GIMBAL", kind: "dji",
      sourceFile: "application/shoot/shoot.c", block: loaderBlk.block, defs,
    }));
  }
  const cmdCommBlk = extractBlockAfter(cmdC, /\bcomm_conf\s*=/);
  if (cmdCommBlk) {
    gimbal.push(parseCfgEntry({
      key: "cmdCanComm", label: "云台→底盘 CANComm", board: "GIMBAL", kind: "canComm",
      required: false, sourceFile: "application/cmd/robot_cmd.c", block: cmdCommBlk.block, defs,
    }));
  }

  // --- CHASSIS ---
  const legN = evalIntToken("LEG_N", defs) || 4;
  const legNames = ["LF", "LB", "RB", "RF"];
  const wheelBlk = extractBlockAfter(chassisC, /\bdriven_motor_config\s*=/);
  const wheelTxLoop = /driven_motor_config\.can_init_config\.tx_id\s*=\s*([^;]+);/.exec(chassisC);
  const wheelMtM = wheelBlk ? /\bmotor_type\s*=\s*([A-Za-z0-9_]+)/.exec(wheelBlk.block) : null;
  if (wheelBlk) {
    for (let i = 0; i < legN; i++) {
      const txExpr = wheelTxLoop ? wheelTxLoop[1] : `${i + 1}`;
      const txId = evalIntToken(txExpr, defs, { i });
      chassis.push(parseCfgEntry({
        key: `driven${i}`,
        label: `W${i + 1}·${legNames[i] || i} 行走轮`,
        board: "CHASSIS",
        kind: "dji",
        sourceFile: "application/chassis/chassis.c",
        block: wheelBlk.block,
        defs,
        overrides: { txId, motorType: wheelMtM ? wheelMtM[1] : "M3508" },
      }));
    }
  }

  const hipBlk = extractBlockAfter(chassisC, /\bhip_motor_config\s*=/);
  const hipTxLoop = /hip_motor_config\.can_init_config\.tx_id\s*=\s*([^;]+);/.exec(chassisC);
  const hipRxLoop = /hip_motor_config\.can_init_config\.rx_id\s*=\s*([^;]+);/.exec(chassisC);
  const hipMtM = hipBlk ? /\bmotor_type\s*=\s*([A-Za-z0-9_]+)/.exec(hipBlk.block) : null;
  if (hipBlk) {
    for (let i = 0; i < legN; i++) {
      const txId = evalIntToken(hipTxLoop ? hipTxLoop[1] : `${i + 1}`, defs, { i });
      const rxId = evalIntToken(hipRxLoop ? hipRxLoop[1] : `0x11 + i`, defs, { i });
      chassis.push(parseCfgEntry({
        key: `hip${i}`,
        label: `${legNames[i] || i} 髋关节`,
        board: "CHASSIS",
        kind: "dm",
        sourceFile: "application/chassis/chassis.c",
        block: hipBlk.block,
        defs,
        overrides: { txId, rxId, motorType: hipMtM ? hipMtM[1] : "DM4340" },
      }));
    }
  }

  const chCommBlk = extractBlockAfter(chassisC, /\bchassis_can_comm_conf\s*=/);
  if (chCommBlk) {
    chassis.push(parseCfgEntry({
      key: "chassisCanComm", label: "底盘→云台 CANComm", board: "CHASSIS", kind: "canComm",
      required: false, sourceFile: "application/chassis/chassis.c", block: chCommBlk.block, defs,
    }));
  }

  const useCap = evalIntToken("CHASSIS_USE_SUPERCAP", defs);
  const capBlk = extractBlockAfter(chassisC, /\bcap_conf\s*=/);
  if (capBlk && useCap === 1) {
    chassis.push(parseCfgEntry({
      key: "superCap", label: "超级电容 SuperCap", board: "CHASSIS", kind: "superCap",
      required: false, sourceFile: "application/chassis/chassis.c", block: capBlk.block, defs,
    }));
  }

  const pmBlk = extractBlockAfter(chassisC, /\bpm_can_cfg\s*=/);
  if (pmBlk) {
    chassis.push(parseCfgEntry({
      key: "powerMeter", label: "功率计 PowerMeter", board: "CHASSIS", kind: "powerMeter",
      required: false, sourceFile: "application/chassis/chassis.c", block: pmBlk.block, defs,
    }));
  }

  return {
    ok: true,
    scannedAt: Date.now(),
    boards: { GIMBAL: gimbal, CHASSIS: chassis },
    superCapEnabled: useCap === 1,
    defs: {
      IMU_CAN_HANDLE: defs.IMU_CAN_HANDLE || null,
      IMU_CAN_ID: evalIntToken("IMU_CAN_ID", defs),
      IMU_MASTER_ID: evalIntToken("IMU_MASTER_ID", defs),
      CHASSIS_USE_SUPERCAP: useCap,
    },
  };
}

function detectCanIdConflicts(entries, { scope = "board", checkCrossBoardCan2 = false } = {}) {
  const list = (entries || []).filter(Boolean);
  const conflicts = [];
  const statusByKey = {};

  const touch = (key, sev, reason) => {
    if (!key) return;
    if (!statusByKey[key]) statusByKey[key] = { severity: "ok", reasons: [] };
    const rank = { ok: 0, warn: 1, error: 2 };
    if (rank[sev] > rank[statusByKey[key].severity]) statusByKey[key].severity = sev;
    if (reason && !statusByKey[key].reasons.includes(reason)) statusByKey[key].reasons.push(reason);
  };

  for (const e of list) touch(e.key, "ok", null);

  // 1) Missing / out-of-range ID checks (mandatory for motors & IMU)
  for (const e of list) {
    const validBus = e.bus === "CAN1" || e.bus === "CAN2";
    const missing = [];
    if (!validBus) missing.push("总线(CAN1/CAN2)");
    if (!Number.isInteger(e.txId) || e.txId <= 0) missing.push("tx_id");
    if (!Number.isInteger(e.rxId) || e.rxId <= 0) missing.push("rx_id");
    if (missing.length && e.required !== false) {
      const msg = `${e.label} 缺少或非法 ${missing.join("/")}`;
      conflicts.push({
        severity: "error",
        code: "missing_id",
        scope,
        bus: validBus ? e.bus : "--",
        ids: [],
        modules: [e.key],
        labels: [e.label],
        message: msg,
        hint: "请检查对应电机/IMU 的 CAN 总线与 tx_id / rx_id 配置",
      });
      touch(e.key, "error", msg);
      continue;
    }
    if (e.kind === "dji" && Number.isInteger(e.txId) && (e.txId < 1 || e.txId > 8)) {
      const msg = `${e.label} DJI 电调 ID 越界: ${e.txId} (有效范围 1..8)`;
      conflicts.push({
        severity: "error", code: "invalid_id", scope, bus: e.bus, ids: [e.txId],
        modules: [e.key], labels: [e.label], message: msg,
        hint: "DJI 电机拨码/闪灯 ID 必须为 1~8",
      });
      touch(e.key, "error", msg);
    }
    for (const [idName, val] of [["tx_id", e.txId], ["rx_id", e.rxId], ["wireTx", e.wireTxId]]) {
      if (Number.isInteger(val) && (val < 0 || val > 0x7ff)) {
        const msg = `${e.label} ${idName}=${fmtHex(val)} 超出标准 11-bit CAN ID 范围 (0..0x7FF)`;
        conflicts.push({
          severity: "error", code: "invalid_id", scope, bus: e.bus, ids: [val],
          modules: [e.key], labels: [e.label], message: msg,
          hint: "经典 bxCAN 标准帧 ID 必须在 0x001~0x7FF 内",
        });
        touch(e.key, "error", msg);
      }
    }
    // Check DM motor feedback slave ID echo when live telemetry present
    if (e.kind === "dm" && e.online && Number.isInteger(e.echoId) && Number.isInteger(e.txId)) {
      const echoLow = e.echoId & 0x0f;
      const expectLow = e.txId & 0x0f;
      if (e.txId <= 0x0f && echoLow !== expectLow) {
        const msg = `${e.label} 实板回传 ID 不符 (配置 tx=${fmtHex(e.txId)}, 反馈帧低4位=${fmtHex(echoLow)})`;
        conflicts.push({
          severity: "error", code: "dm_echo_mismatch", scope, bus: e.bus, ids: [e.txId, echoLow],
          modules: [e.key], labels: [e.label], message: msg,
          hint: "请核对电调内烧录的 CAN ID / Master ID 与代码是否一致（可用 DMTool 改 ID）",
        });
        touch(e.key, "error", msg);
      }
    }
  }

  // 2) Pairwise collision checks (same bus, real wire IDs!)
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if ((a.bus !== "CAN1" && a.bus !== "CAN2") || a.bus !== b.bus) continue;

      const crossBoard = a.board && b.board && a.board !== b.board;
      if (checkCrossBoardCan2 && !crossBoard) continue;
      if (crossBoard && a.bus !== "CAN2") continue;
      // Intended CANComm bidirectional pair (0x311 <-> 0x312)
      if (crossBoard && a.kind === "canComm" && b.kind === "canComm" && a.wireTxId === b.rxId && a.rxId === b.wireTxId) {
        continue;
      }

      const tagScope = crossBoard ? "cross_board_can2" : scope;
      const aWireTx = Number.isInteger(a.wireTxId) ? a.wireTxId : (a.kind === "dji" ? a.groupTxId : a.txId);
      const bWireTx = Number.isInteger(b.wireTxId) ? b.wireTxId : (b.kind === "dji" ? b.groupTxId : b.txId);

      // 2a) Same RX ID (bsp_can.c hard crash!)
      if (Number.isInteger(a.rxId) && Number.isInteger(b.rxId) && a.rxId === b.rxId) {
        const isDji6020Clash = a.kind === "dji" && b.kind === "dji" && a.rxId >= 0x205 && a.rxId <= 0x208;
        const msg = `${a.bus} 接收 ID 冲突 (${fmtHex(a.rxId)}): ${a.label} ↔ ${b.label}`;
        conflicts.push({
          severity: "error",
          code: crossBoard ? "cross_board_can2" : "rx_conflict",
          scope: tagScope,
          bus: a.bus,
          ids: [a.rxId],
          modules: [a.key, b.key],
          labels: [a.label, b.label],
          message: msg,
          hint: isDji6020Clash
            ? "GM6020 ID 1-4 与 M3508/M2006 ID 5-8 都会占用 0x205-0x208，请错开 ID 或分总线"
            : crossBoard
              ? "云台与底盘共享物理 CAN2 总线，请修改其中一侧模块 ID 避开撞帧"
              : "bsp_can.c 会在启动时触发 CAN id crash 死循环，请立即修改 rx_id",
        });
        touch(a.key, "error", msg);
        touch(b.key, "error", msg);
        continue;
      }

      // 2b) Same real wire TX ID (exclude two DJI motors intentionally sharing a 4-motor group frame like 0x200 / 0x1FF!)
      const bothSameDjiGroup = a.kind === "dji" && b.kind === "dji" && aWireTx === bWireTx;
      if (!bothSameDjiGroup && Number.isInteger(aWireTx) && Number.isInteger(bWireTx) && aWireTx === bWireTx) {
        const msg = `${a.bus} 发送帧 ID 冲突 (${fmtHex(aWireTx)}): ${a.label} ↔ ${b.label}`;
        conflicts.push({
          severity: "error",
          code: crossBoard ? "cross_board_can2" : "tx_conflict",
          scope: tagScope,
          bus: a.bus,
          ids: [aWireTx],
          modules: [a.key, b.key],
          labels: [a.label, b.label],
          message: msg,
          hint: "两模块指令帧使用相同 StdId（bsp_can 不拦截 tx_id 冲突，会导致误控/乱动！）",
        });
        touch(a.key, "error", msg);
        touch(b.key, "error", msg);
        continue;
      }

      // 2c) A's wire TX ID collides with B's RX ID (or vice versa)
      if (Number.isInteger(aWireTx) && Number.isInteger(b.rxId) && aWireTx === b.rxId) {
        const msg = `${a.bus} 收发交叉冲突 (${fmtHex(aWireTx)}): ${a.label}(TX) ↔ ${b.label}(RX)`;
        conflicts.push({
          severity: "error",
          code: crossBoard ? "cross_board_can2" : "tx_rx_conflict",
          scope: tagScope,
          bus: a.bus,
          ids: [aWireTx],
          modules: [a.key, b.key],
          labels: [a.label, b.label],
          message: msg,
          hint: "指令帧与反馈帧 StdId 重合，会导致误解析或总线仲裁冲突",
        });
        touch(a.key, "error", msg);
        touch(b.key, "error", msg);
      } else if (Number.isInteger(bWireTx) && Number.isInteger(a.rxId) && bWireTx === a.rxId) {
        const msg = `${a.bus} 收发交叉冲突 (${fmtHex(bWireTx)}): ${b.label}(TX) ↔ ${a.label}(RX)`;
        conflicts.push({
          severity: "error",
          code: crossBoard ? "cross_board_can2" : "tx_rx_conflict",
          scope: tagScope,
          bus: a.bus,
          ids: [bWireTx],
          modules: [a.key, b.key],
          labels: [a.label, b.label],
          message: msg,
          hint: "指令帧与反馈帧 StdId 重合，会导致误解析或总线仲裁冲突",
        });
        touch(a.key, "error", msg);
        touch(b.key, "error", msg);
      }
    }
  }

  return { conflicts, statusByKey };
}

// Read live bsp_can.c can_instance[16] registry directly from MCU SRAM over SWD.
async function readRuntimeCanRegistry(session, elfInfo, ptrs = {}, motorMeta = {}, board = "GIMBAL") {
  if (!session || !session.connected || !elfInfo) return { ok: false, slots: [], count: 0 };
  const syms = elfInfo.symbols || {};
  const off = elfInfo.offsets || {};
  const regSym = syms["can_instance"];
  if (!regSym) return { ok: false, slots: [], count: 0, reason: "no_can_instance_sym" };

  const h1 = syms.hcan1?.addr || 0;
  const h2 = syms.hcan2?.addr || 0;
  const maxSlots = Math.min(16, Math.floor((regSym.size || 64) / 4));
  const ptrBuf = await session.readBytes(regSym.addr, maxSlots * 4);
  const canPtrs = [];
  for (let i = 0; i < maxSlots; i++) {
    const p = ptrBuf.readUInt32LE(i * 4);
    if (isSramAddr(p)) canPtrs.push({ slot: i, canPtr: p });
  }

  // Resolve known optional module pointers (s_cap, s_pm, chassis_can_comm, cmd_can_comm)
  const extraOwners = {};
  for (const [symName, meta] of [
    ["s_cap", { key: "superCap", label: "超级电容 SuperCap", kind: "superCap", required: false }],
    ["s_pm", { key: "powerMeter", label: "功率计 PowerMeter", kind: "powerMeter", required: false }],
    ["chassis_can_comm", { key: "chassisCanComm", label: "底盘→云台 CANComm", kind: "canComm", required: false }],
    ["cmd_can_comm", { key: "cmdCanComm", label: "云台→底盘 CANComm", kind: "canComm", required: false }],
  ]) {
    if (syms[symName]) {
      try {
        const val = await session.readTyped(syms[symName].addr, "u32");
        if (isSramAddr(val)) extraOwners[val] = meta;
      } catch {}
    }
  }

  // Build owner pointer -> logical module mapping
  const ownerMap = new Map();
  const labelMap = {
    yawMotor: "Yaw 轴电机",
    pitchMotor: "Pitch 轴电机",
    dmImu: "外置 IMU (DM-IMU-L1)",
    frictionL: "左摩擦轮",
    frictionR: "右摩擦轮",
    loader: "拨盘电机",
    hip0: "LF 髋关节", hip1: "LB 髋关节", hip2: "RB 髋关节", hip3: "RF 髋关节",
    driven0: "W1·LF 行走轮", driven1: "W2·LB 行走轮", driven2: "W3·RB 行走轮", driven3: "W4·RF 行走轮",
  };
  for (const [key, m] of Object.entries(motorMeta || {})) {
    if (m && isSramAddr(m.ptr)) {
      ownerMap.set(m.ptr, { key, label: labelMap[key] || key, kind: m.kind, required: true, motorType: m.motorType ?? null });
    }
  }
  if (isSramAddr(ptrs.dmImu) && !ownerMap.has(ptrs.dmImu)) {
    ownerMap.set(ptrs.dmImu, { key: "dmImu", label: labelMap.dmImu, kind: "dmImu", required: true });
  }
  for (const [ptrStr, meta] of Object.entries(extraOwners)) {
    ownerMap.set(Number(ptrStr), meta);
  }

  const hOff = off.CAN_HANDLE;
  const txOff = off.CAN_TX_ID;
  const rxOff = off.CAN_RX_ID;
  const idOff = off.CAN_OWNER;
  const slots = [];
  for (const { slot, canPtr } of canPtrs) {
    const reqs = [];
    if (hOff !== undefined) reqs.push({ key: "h", addr: canPtr + hOff, type: "u32" });
    if (txOff !== undefined) reqs.push({ key: "tx", addr: canPtr + txOff, type: "u32" });
    if (rxOff !== undefined) reqs.push({ key: "rx", addr: canPtr + rxOff, type: "u32" });
    if (idOff !== undefined) reqs.push({ key: "owner", addr: canPtr + idOff, type: "u32" });
    if (!reqs.length) continue;
    try {
      const r = await session.readMany(reqs);
      const bus = r.h === h1 ? "CAN1" : r.h === h2 ? "CAN2" : "--";
      const owner = ownerMap.get(r.owner) || null;
      const key = owner ? owner.key : `canSlot${slot}`;
      const kind = owner ? owner.kind : "unknown";
      const txId = Number.isInteger(r.tx) ? r.tx : null;
      const rxId = Number.isInteger(r.rx) ? r.rx : null;
      let groupTxId = null;
      let wireTxId = txId;
      if (kind === "dji") {
        // Compute effective group frame from rx_id when motor_type enum isn't resolved
        if (rxId >= 0x201 && rxId <= 0x204) groupTxId = 0x200;
        else if (rxId >= 0x205 && rxId <= 0x208) groupTxId = 0x1ff;
        else if (rxId >= 0x209 && rxId <= 0x20c) groupTxId = 0x2ff;
        wireTxId = groupTxId;
      }
      slots.push({
        slot,
        canPtr: "0x" + canPtr.toString(16).padStart(8, "0"),
        key,
        label: owner ? owner.label : `CAN 实例 #${slot}`,
        board,
        kind,
        required: owner ? owner.required : false,
        bus,
        txId,
        rxId,
        groupTxId,
        wireTxId,
        source: "runtime",
      });
    } catch {}
  }

  return { ok: true, count: slots.length, maxSlots, slots };
}

function buildFullIdAudit({
  workspaceDir,
  activeBoard = "CHASSIS",
  connected = false,
  runtimeSlots = [],
  runtimeMeta = {},
  runtimeOk = false,
  telemetry = null,
  rttSnapshot = null,
  staticScan = null,
}) {
  const scan = staticScan || scanWorkspaceCanIds(workspaceDir);
  const gimbalSrc = scan.boards?.GIMBAL || [];
  const chassisSrc = scan.boards?.CHASSIS || [];
  const srcForBoard = activeBoard === "GIMBAL" ? gimbalSrc : activeBoard === "CHASSIS" ? chassisSrc : [...gimbalSrc, ...chassisSrc];

  const gimbalCheck = detectCanIdConflicts(gimbalSrc, { scope: "source_gimbal" });
  const chassisCheck = detectCanIdConflicts(chassisSrc, { scope: "source_chassis" });
  const crossCheck = detectCanIdConflicts([...gimbalSrc, ...chassisSrc], { scope: "cross_board_can2", checkCrossBoardCan2: true });

  // Merge runtime echoId/online into runtimeSlots for DM feedback ID echo verification
  const liveMotorsMap = new Map();
  const mSnap = telemetry?.motors;
  if (mSnap) {
    for (const grp of ["gimbal", "shoot", "hips", "wheels"]) {
      for (const m of mSnap[grp] || []) liveMotorsMap.set(m.key, m);
    }
  }
  const enrichedRuntime = (runtimeSlots || []).map((s) => {
    const lm = liveMotorsMap.get(s.key);
    if (s.kind === "dm" && lm) {
      const echo = Number.isInteger(lm.id) ? lm.id : (Number.isInteger(lm.motorId) ? lm.motorId : null);
      return { ...s, online: Boolean(lm.online), echoId: echo };
    }
    if (s.kind === "dmImu" && telemetry?.dmImu) {
      return { ...s, online: Boolean(telemetry.dmImu.online) };
    }
    if (s.kind === "dji" && lm) {
      return { ...s, online: Boolean(lm.online) };
    }
    return s;
  });

  // Fallback: if runtime can_instance[] symbol wasn't available, construct runtime entries from motorMeta
  let rtEntries = enrichedRuntime;
  if (connected && !runtimeOk && runtimeMeta) {
    const fallback = [];
    for (const s of srcForBoard) {
      const meta = runtimeMeta[s.key];
      if (!meta) continue;
      const lm = liveMotorsMap.get(s.key);
      fallback.push({
        ...s,
        bus: meta.bus && meta.bus !== "--" ? meta.bus : "--",
        txId: meta.txId ?? meta.canId ?? null,
        rxId: meta.rxId ?? meta.mstId ?? null,
        wireTxId: s.kind === "dji" ? computeDjiCanIds(s.motorType, meta.txId).groupTxId : (meta.txId ?? meta.canId ?? null),
        online: lm ? Boolean(lm.online) : (s.key === "dmImu" ? Boolean(telemetry?.dmImu?.online) : false),
        echoId: lm ? (Number.isInteger(lm.id) ? lm.id : (Number.isInteger(lm.motorId) ? lm.motorId : null)) : null,
        source: "runtime_meta",
      });
    }
    rtEntries = fallback;
  }

  const runtimeCheck = connected ? detectCanIdConflicts(rtEntries, { scope: "runtime" }) : { conflicts: [], statusByKey: {} };

  // Compare static source vs live runtime IDs on active board
  const mismatchConflicts = [];
  const rtByKey = new Map(rtEntries.map((r) => [r.key, r]));
  if (connected && rtEntries.length) {
    for (const s of srcForBoard) {
      const r = rtByKey.get(s.key);
      if (!r) continue;
      if (s.bus !== r.bus || s.txId !== r.txId || s.rxId !== r.rxId) {
        mismatchConflicts.push({
          severity: "warn",
          code: "source_runtime_mismatch",
          scope: "sync",
          bus: r.bus || s.bus,
          ids: [],
          modules: [s.key],
          labels: [s.label],
          message: `${s.label} 源码与实板 ID 不一致（源码 ${s.bus} ${fmtHex(s.txId)}/${fmtHex(s.rxId)} ≠ 实板 ${r.bus} ${fmtHex(r.txId)}/${fmtHex(r.rxId)}）`,
          hint: "您可能修改了 ID 宏或代码但尚未重新编译烧录",
        });
      }
    }
  }

  // Merge RTT crash/fatal alerts directly into conflicts list
  const rttConflicts = [];
  for (const a of (rttSnapshot?.alerts || [])) {
    if (a.kind === "id_crash" || a.kind === "can_fatal") {
      rttConflicts.push({
        severity: "error",
        code: a.kind === "id_crash" ? "rtt_id_crash" : "rtt_can_fatal",
        scope: "rtt",
        bus: a.bus || "--",
        ids: [a.txId, a.rxId].filter(Number.isInteger),
        modules: [],
        labels: [],
        message: `${a.message}${a.count > 1 ? ` (×${a.count})` : ""}`,
        hint: "MCU 在 CANRegister/MotorSenderGrouping 检测到 ID 冲突并进入死循环，请立即修改冲突 ID 并重烧！",
        raw: a.raw,
        count: a.count,
      });
    }
  }

  // Warn if approaching CAN_MX_REGISTER_CNT (16)
  const canSlotWarn = [];
  if (connected && runtimeOk && rtEntries.length >= 14) {
    canSlotWarn.push({
      severity: rtEntries.length >= 16 ? "error" : "warn",
      code: "can_slot_limit",
      scope: "runtime",
      bus: "--",
      ids: [],
      modules: [],
      labels: [],
      message: `实板已注册 CAN 实例 ${rtEntries.length}/16，${rtEntries.length >= 16 ? "已达上限！" : "接近上限"}`,
      hint: "bsp_can.h 中 CAN_MX_REGISTER_CNT 默认为 16",
    });
  }

  // Combine unique rows for active board + full board lists
  const combineStatusMap = (...maps) => {
    const out = {};
    const rank = { ok: 0, warn: 1, error: 2 };
    for (const mp of maps) {
      for (const [k, v] of Object.entries(mp || {})) {
        if (!out[k]) out[k] = { severity: v.severity, reasons: [...(v.reasons || [])] };
        else {
          if (rank[v.severity] > rank[out[k].severity]) out[k].severity = v.severity;
          for (const r of v.reasons || []) {
            if (!out[k].reasons.includes(r)) out[k].reasons.push(r);
          }
        }
      }
    }
    return out;
  };

  const activeStatusByKey = combineStatusMap(
    activeBoard === "GIMBAL" ? gimbalCheck.statusByKey : chassisCheck.statusByKey,
    crossCheck.statusByKey,
    runtimeCheck.statusByKey
  );
  for (const mc of mismatchConflicts) {
    for (const k of mc.modules) {
      if (!activeStatusByKey[k]) activeStatusByKey[k] = { severity: "warn", reasons: [mc.message] };
      else {
        if (activeStatusByKey[k].severity === "ok") activeStatusByKey[k].severity = "warn";
        if (!activeStatusByKey[k].reasons.includes(mc.message)) activeStatusByKey[k].reasons.push(mc.message);
      }
    }
  }

  // Merge active board table rows (union of source entries + any extra unknown runtime slots)
  const buildBoardRows = (srcList, boardName, isLiveBoard) => {
    const usedKeys = new Set();
    const rows = srcList.map((s) => {
      usedKeys.add(s.key);
      const rt = isLiveBoard ? (rtByKey.get(s.key) || null) : null;
      const st = activeStatusByKey[s.key] || (boardName === "GIMBAL" ? gimbalCheck.statusByKey[s.key] : chassisCheck.statusByKey[s.key]) || { severity: "ok", reasons: [] };
      const crossSt = crossCheck.statusByKey[s.key];
      const rank = { ok: 0, warn: 1, error: 2 };
      const sev = (crossSt && rank[crossSt.severity] > rank[st.severity]) ? crossSt.severity : st.severity;
      const reasons = [...new Set([...(st.reasons || []), ...(crossSt?.reasons || [])])];
      return {
        ...s,
        live: rt ? {
          bus: rt.bus,
          txId: rt.txId,
          rxId: rt.rxId,
          wireTxId: rt.wireTxId,
          echoId: rt.echoId ?? null,
          online: rt.online ?? null,
          slot: rt.slot ?? null,
          source: rt.source,
        } : null,
        status: sev,
        reasons,
      };
    });
    if (isLiveBoard) {
      for (const r of rtEntries) {
        if (usedKeys.has(r.key)) continue;
        const st = activeStatusByKey[r.key] || { severity: "ok", reasons: [] };
        rows.push({
          ...r,
          live: { bus: r.bus, txId: r.txId, rxId: r.rxId, wireTxId: r.wireTxId, echoId: r.echoId ?? null, online: r.online ?? null, slot: r.slot ?? null, source: r.source },
          status: st.severity,
          reasons: st.reasons || [],
        });
      }
    }
    return rows;
  };

  const allConflicts = [
    ...rttConflicts,
    ...runtimeCheck.conflicts,
    ...gimbalCheck.conflicts,
    ...chassisCheck.conflicts,
    ...crossCheck.conflicts,
    ...mismatchConflicts,
    ...canSlotWarn,
  ];
  const errorCount = allConflicts.filter((c) => c.severity === "error").length;
  const warnCount = allConflicts.filter((c) => c.severity === "warn").length;

  return {
    ok: errorCount === 0,
    checkedAt: Date.now(),
    activeBoard,
    connected,
    runtimeOk,
    runtimeCount: rtEntries.length,
    sourceOk: Boolean(scan.ok),
    sourceError: scan.error || null,
    errorCount,
    warnCount,
    conflicts: allConflicts,
    statusByKey: activeStatusByKey,
    boards: {
      GIMBAL: buildBoardRows(gimbalSrc, "GIMBAL", connected && (activeBoard === "GIMBAL" || activeBoard === "ONE")),
      CHASSIS: buildBoardRows(chassisSrc, "CHASSIS", connected && (activeBoard === "CHASSIS" || activeBoard === "ONE")),
    },
    rtt: rttSnapshot,
  };
}

module.exports = {
  scanWorkspaceCanIds,
  computeDjiCanIds,
  detectCanIdConflicts,
  readRuntimeCanRegistry,
  buildFullIdAudit,
  fmtHex,
};
