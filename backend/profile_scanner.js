// Portable ELF / DWARF scanner, Profile generator, and validator for JellyCore (Youth/Lite Edition).
// Discovers actual motors (DM / DJI / custom structs & pointers & arrays), external IMUs, CAN handles,
// and communication check variable groups directly from any STM32 ELF compiled with -g.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, execFileSync } = require("child_process");
const { decodeFwIdentity } = require("./elf_inspector");

const SCAN_CACHE_DIR = path.resolve(__dirname, "../data/profile_scan_cache");
const LEGACY_CACHE_DIR = path.resolve(__dirname, "../data/elf_cache");

const DEFAULT_ADAPTERS = {
  dm: {
    id: "measure.id",
    state: "measure.state",
    pos: "measure.position",
    singleDeg: "measure.angle_single_round",
    totalDeg: "measure.total_angle",
    vel: "measure.velocity",
    torque: "measure.torque",
    tMos: "measure.T_Mos",
    tRotor: "measure.T_Rotor",
    lastRxMs: "measure.last_rx_ms",
    stopFlag: "stop_flag",
    motorType: "motor_type",
    canInstance: "motor_can_instace",
    daemon: "motor_comm_daemon",
    pidRef: "motor_controller.pid_ref",
  },
  dji: {
    ecd: "measure.ecd",
    singleDeg: "measure.angle_single_round",
    totalDeg: "measure.total_angle",
    speed: "measure.speed",
    realCurrent: "measure.real_current",
    setCurrent: "set",
    temp: "measure.temperature",
    stopFlag: "stop_flag",
    motorType: "motor_type",
    canInstance: "motor_can_instance",
    daemon: "daemon",
    pidRef: "motor_controller.pid_ref",
  },
  dm_imu: {
    yaw: "yaw",
    yawTotal: "yaw_total",
    pitch: "pitch",
    roll: "roll",
    gyroX: "gyro[0]",
    gyroY: "gyro[1]",
    gyroZ: "gyro[2]",
    canId: "can_id",
    mstId: "mst_id",
    canInstance: "can_instance",
    lastRxMs: "last_rx_ms",
  },
  ins_imu: {
    yaw: "Yaw",
    pitch: "Pitch",
    roll: "Roll",
    gyroX: "Gyro[0]",
    gyroY: "Gyro[1]",
    gyroZ: "Gyro[2]",
  },
  daemon: {
    reloadCount: "reload_count",
    tempCount: "temp_count",
  },
  can: {
    handle: "can_handle",
    txId: "tx_id",
    rxId: "rx_id",
  },
};

const TARGET_PRESETS = [
  { id: "stm32f4x", label: "STM32F4 (C板 / F407 / F405)", targetCfg: "target/stm32f4x.cfg", canEsr: { CAN1: 0x40006418, CAN2: 0x40006818 } },
  { id: "stm32h7x", label: "STM32H7 (达妙 H723 / H743)", targetCfg: "target/stm32h7x.cfg", canEsr: {} },
  { id: "stm32g4x", label: "STM32G4 (FDCAN)", targetCfg: "target/stm32g4x.cfg", canEsr: {} },
  { id: "stm32f1x", label: "STM32F1 (F103)", targetCfg: "target/stm32f1x.cfg", canEsr: { CAN1: 0x40006418 } },
];

function isRamAddr(addr) {
  return Number.isInteger(addr) && (
    (addr >= 0x20000000 && addr < 0x20080000) ||
    (addr >= 0x24000000 && addr < 0x24100000)
  );
}

function computeSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.alloc(65536);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function readElfVirtualBytes(elfBuf, vaddr, size) {
  if (elfBuf.length < 52 || elfBuf.readUInt32BE(0) !== 0x7f454c46 || elfBuf[4] !== 1 || elfBuf[5] !== 1) {
    return null;
  }
  const e_phoff = elfBuf.readUInt32LE(28);
  const e_phentsize = elfBuf.readUInt16LE(42);
  const e_phnum = elfBuf.readUInt16LE(44);
  for (let i = 0; i < e_phnum; i++) {
    const off = e_phoff + i * e_phentsize;
    if (elfBuf.readUInt32LE(off) !== 1) continue;
    const p_offset = elfBuf.readUInt32LE(off + 4);
    const p_vaddr = elfBuf.readUInt32LE(off + 8);
    const p_filesz = elfBuf.readUInt32LE(off + 16);
    if (vaddr >= p_vaddr && vaddr + size <= p_vaddr + p_filesz) {
      return elfBuf.subarray(p_offset + (vaddr - p_vaddr), p_offset + (vaddr - p_vaddr) + size);
    }
  }
  return null;
}

function inferScalarType(gdbTypeText, byteSize) {
  let t = String(gdbTypeText || "").toLowerCase().trim();
  if (t.endsWith("*")) t = t.slice(0, -1).trim();
  else if (/\(\*\)\[\d+\]$/.test(t)) t = t.replace(/\(\*\)\[\d+\]$/, "").trim();
  t = t.replace(/\b(volatile|const|static)\b/g, "").trim();
  if (t.endsWith("*")) return "u32";
  const isUnsigned = t.includes("uint") || t.includes("unsigned");
  if (byteSize === 1) return (!isUnsigned && (t.includes("int8") || t.includes("signed char"))) ? "i8" : "u8";
  if (byteSize === 2) return (!isUnsigned && (t.includes("int16") || t.includes("short"))) ? "i16" : "u16";
  if (byteSize === 4) {
    if (t.includes("float")) return "f32";
    if (!isUnsigned && (t.includes("int32") || t === "int" || t.startsWith("int "))) return "i32";
    return "u32";
  }
  if (byteSize === 8 && t.includes("double")) return "f64";
  return byteSize > 4 ? "blob" : "u32";
}

function stripPointerAndArray(rawType) {
  let t = String(rawType || "").replace(/\b(volatile|const|struct)\b/g, "").trim();
  let arrLen = 0;
  const am = /\[\s*(\d+)\s*\]\s*$/.exec(t);
  if (am) {
    arrLen = Number(am[1]) || 0;
    t = t.slice(0, am.index).trim();
  }
  const isPointer = t.endsWith("*");
  if (isPointer) t = t.replace(/\*+$/, "").trim();
  const ptrDepth = (String(rawType || "").match(/\*/g) || []).length;
  return { baseType: t, arrLen, isPointer: isPointer || ptrDepth > 0, ptrDepth };
}

function runGdbBatch(armGdbExe, elfPath, exArgs, timeoutMs = 20000) {
  try {
    return execFileSync(armGdbExe, ["--batch", "-nx", ...exArgs, elfPath], {
      encoding: "utf8",
      maxBuffer: 24 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      windowsHide: true,
    });
  } catch (e) {
    return (e.stdout || "") + "\n" + (e.stderr || "");
  }
}

function isInterestingNmSymbol(name, addr, size) {
  if (!name || !isRamAddr(addr)) return false;
  if (name.startsWith("_") || name.includes(".")) return false;
  if (/^(ucHeap|px|x[A-Z]|ux|ul|pv|vTask|uwTick|SystemCoreClock|errno|impure|_impure)/.test(name)) return false;
  if (size > 4096) return false;
  return /^[a-zA-Z][a-zA-Z0-9_]*$/.test(name);
}

const SCALAR_TYPE_RE = /^(u?int(8|16|32|64)_t|unsigned\s+(char|short|int|long)|signed\s+char|char|short|int|long|float|double|bool|_bool|size_t)$/i;

function isPoolSymbolName(name) {
  return /(^|_)(dji|dm|lk|ht|rm)_?motor_?instances?$/i.test(name) || /_pool$/i.test(name);
}

function classifyDiscoveredSymbol(name, typeInfo) {
  const bt = typeInfo.baseType;
  const btLow = bt.toLowerCase();
  if (/^(can_handletypedef|fdcan_handletypedef)$/i.test(bt) || /^h(fd)?can\d+$/i.test(name)) {
    return { category: "can", kind: "can" };
  }
  if (/comm_test|comm_rx_cnt|comm_tx_cnt|dual_online|comm_online/i.test(name)) {
    return { category: "comm", kind: "comm_var" };
  }
  if (name === "g_fw_identity") {
    return { category: "identity", kind: "jft1" };
  }
  // Never classify scalar flags (like g_dm_imu_active_mode: uint8_t) as motor or IMU structs
  if (SCALAR_TYPE_RE.test(bt)) {
    if (/mode$/i.test(name) || /active_mode$/i.test(name) || /seq$/i.test(name) || /rx_ms$/i.test(name)) {
      return { category: "aux", kind: "scalar" };
    }
    return null;
  }
  if (/dmmotor|dm_motor|damiao/i.test(bt) || (/motor/i.test(bt) && /(dm4310|dm4340|dm8009|dm)/i.test(bt))) {
    return { category: "motor", kind: "dm", isPool: isPoolSymbolName(name) };
  }
  if (/djimotor|dji_motor|rm_motor|m3508|m2006|gm6020/i.test(bt)) {
    return { category: "motor", kind: "dji", isPool: isPoolSymbolName(name) };
  }
  if (/\bmotor\b|motorinstance|motor_t|motor_s/i.test(btLow) && typeInfo.ptrDepth <= 1) {
    if (/hip|yaw|pitch|joint|arm|dm/i.test(name)) return { category: "motor", kind: "dm", isPool: isPoolSymbolName(name) };
    if (/wheel|driven|fric|shoot|loader|trigger|m3508|m2006|6020/i.test(name)) return { category: "motor", kind: "dji", isPool: isPoolSymbolName(name) };
    return { category: "motor", kind: "generic", isPool: isPoolSymbolName(name) };
  }
  if (/^imu_t$/i.test(bt) || /dm_imu/i.test(name)) {
    return { category: "imu", kind: "dm_imu" };
  }
  if (/^ins_t$/i.test(bt) || /_imu_data$|^imu$/i.test(name)) {
    return { category: "imu", kind: "ins_imu" };
  }
  return null;
}

function defaultGroupName(expr, kind) {
  const low = expr.toLowerCase();
  if (/yaw|pitch|gimbal/.test(low)) return { id: "gimbal", zh: "云台关节电机", en: "Gimbal Motors" };
  if (/fric|loader|shoot|trigger|ammo|rammer/.test(low)) return { id: "shoot", zh: "发射机构电机", en: "Shooter Motors" };
  if (/hip|leg|joint|arm/.test(low)) return { id: "hips", zh: "关节电机", en: "Joint Motors" };
  if (/driven|wheel|chassis|steer/.test(low)) return { id: "wheels", zh: "底盘驱动电机", en: "Drive Wheels" };
  if (kind === "dm") return { id: "dm_motors", zh: "达妙关节电机", en: "DM Motors" };
  if (kind === "dji") return { id: "dji_motors", zh: "大疆驱动电机", en: "DJI Motors" };
  return { id: "motors", zh: "其他电机", en: "Motors" };
}

function defaultMotorLabel(expr, idx, total, kind) {
  const legNames = ["LF", "LB", "RB", "RF"];
  const low = expr.toLowerCase();
  const base = expr.replace(/\[\d+\]$/, "");
  if (base === "yaw_motor") return "Yaw 轴";
  if (base === "pitch_motor") return "Pitch 轴";
  if (base === "friction_l") return "左摩擦轮";
  if (base === "friction_r") return "右摩擦轮";
  if (base === "loader") return "拨弹盘";
  if (base === "hip" && total === 4 && idx >= 0 && idx < 4) return `${legNames[idx]} 髋关节`;
  if (base === "driven" && total === 4 && idx >= 0 && idx < 4) return `W${idx + 1} · ${legNames[idx]} 行走轮`;
  if (idx >= 0) return `${base}[${idx}]${kind === "dm" ? " (DM)" : kind === "dji" ? " (DJI)" : ""}`;
  return base;
}

function buildCommPairsFromVars(commVarNames) {
  const set = new Set(commVarNames);
  const pairs = [];
  const used = new Set();

  // 1) Active bidirectional token-echo links: <pfx>_comm_test_req
  for (const name of commVarNames) {
    const m = /^(.+)_comm_test_req$/.exec(name);
    if (!m) continue;
    const pfx = m[1];
    const ack = set.has(`${pfx}_comm_test_ack`) ? `${pfx}_comm_test_ack` : null;
    const ok = set.has(`${pfx}_comm_test_ok`) ? `${pfx}_comm_test_ok` : null;
    const online = set.has(`${pfx}_dual_online`)
      ? `${pfx}_dual_online`
      : set.has(`${pfx}_comm_online`) ? `${pfx}_comm_online` : null;
    const rxCnt = set.has(`${pfx}_comm_rx_cnt`) ? `${pfx}_comm_rx_cnt` : null;
    const txCnt = set.has(`${pfx}_comm_tx_cnt`) ? `${pfx}_comm_tx_cnt` : null;
    [name, ack, ok, online, rxCnt, txCnt].filter(Boolean).forEach((s) => used.add(s));

    const short = pfx.replace(/^g_/, "");
    const isPc = short === "pc" || /vision|minipc|usb/.test(short);
    pairs.push({
      id: short,
      type: isPc ? "passive_link" : "token_echo",
      labelZh: isPc ? "上位机 / 小电脑链路" : short === "chassis" ? "底盘 ↔ 云台 CAN 链路" : short === "gimbal" ? "云台 ↔ 底盘 CAN 链路" : `${short} 通信链路`,
      labelEn: isPc ? "Mini-PC USB Link" : `${short.toUpperCase()} Comm Link`,
      req: name,
      ack,
      ok,
      online,
      rxCnt,
      txCnt,
      autoTestOnConnect: true,
    });
  }

  // 2) Remaining standalone *_online flags
  for (const name of commVarNames) {
    if (used.has(name)) continue;
    const m = /^(.+)_(?:dual_|comm_)?online$/.exec(name);
    if (!m) continue;
    const pfx = m[1];
    const rxCnt = set.has(`${pfx}_comm_rx_cnt`) ? `${pfx}_comm_rx_cnt` : set.has(`${pfx}_rx_cnt`) ? `${pfx}_rx_cnt` : null;
    const txCnt = set.has(`${pfx}_comm_tx_cnt`) ? `${pfx}_comm_tx_cnt` : set.has(`${pfx}_tx_cnt`) ? `${pfx}_tx_cnt` : null;
    [name, rxCnt, txCnt].filter(Boolean).forEach((s) => used.add(s));
    const short = pfx.replace(/^g_/, "");
    pairs.push({
      id: short,
      type: "passive_link",
      labelZh: `${short} 在线监测`,
      labelEn: `${short} Link`,
      req: null,
      ack: null,
      ok: null,
      online: name,
      rxCnt,
      txCnt,
      autoTestOnConnect: false,
    });
  }
  return pairs;
}

function queryStructOffsets(armGdbExe, elfPath, structType, adapterMap) {
  const entries = Object.entries(adapterMap || {}).filter(([, f]) => f && String(f).trim());
  if (!structType || !entries.length) return {};
  const args = [];
  for (const [k, field] of entries) {
    args.push("-ex", `printf "\\nOFF|%s|%zu\\n", "${k}", (size_t)&((${structType} *)0)->${field}`);
  }
  const out = runGdbBatch(armGdbExe, elfPath, args);
  const offsets = {};
  for (const ln of out.split(/\r?\n/)) {
    const m = /^OFF\|([^|]+)\|(\d+)/.exec(ln.trim());
    if (m) offsets[m[1]] = Number(m[2]);
  }
  return offsets;
}

function detectTargetFromElf(elfPath) {
  try {
    const nmText = path.basename(elfPath).toLowerCase();
    if (nmText.includes("h7")) return TARGET_PRESETS[1];
    if (nmText.includes("g4")) return TARGET_PRESETS[2];
    if (nmText.includes("f1")) return TARGET_PRESETS[3];
  } catch {}
  return TARGET_PRESETS[0];
}

function scanElfForProfile(elfPath, tools = {}, { force = false } = {}) {
  if (!elfPath || !fs.existsSync(elfPath)) {
    throw new Error(`找不到 ELF 文件: ${elfPath}`);
  }
  if (!tools.armNmExe || !fs.existsSync(tools.armNmExe)) {
    throw new Error("未检测到 arm-none-eabi-nm.exe，请先点击「工具链检查」配置 ARM 工具链目录。");
  }
  if (!tools.armGdbExe || !fs.existsSync(tools.armGdbExe)) {
    throw new Error("未检测到 arm-none-eabi-gdb.exe，请先点击「工具链检查」配置 ARM 工具链目录。");
  }

  const stat = fs.statSync(elfPath);
  const sha256 = computeSha256(elfPath);
  fs.mkdirSync(SCAN_CACHE_DIR, { recursive: true });
  const cacheFile = path.join(SCAN_CACHE_DIR, `${sha256.slice(0, 16)}.json`);
  if (!force && fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (cached.schema === 2 && cached.sha256 === sha256) {
        return { ...cached, elfPath, fromCache: true };
      }
    } catch {}
  }

  // 1) Symbol table via nm
  const nmOut = execFileSync(tools.armNmExe, ["-n", "-S", elfPath], {
    encoding: "utf8",
    maxBuffer: 24 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
    windowsHide: true,
  });

  const candidates = [];
  const canHintNames = new Set();
  for (const rawLn of nmOut.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]+)\s+([0-9a-fA-F]+)?\s*([a-zA-Z])\s+(\S+)/.exec(rawLn.trim());
    if (!m) continue;
    const addr = parseInt(m[1], 16);
    const size = m[2] ? parseInt(m[2], 16) : 0;
    const sec = m[3];
    const name = m[4];
    if (/^h(fd)?can\d+$/i.test(name)) canHintNames.add(name);
    if (!["B", "b", "D", "d", "C", "S", "s", "G", "g"].includes(sec)) continue;
    if (!isInterestingNmSymbol(name, addr, size)) continue;
    // Prioritize likely motor, imu, can, comm, identity symbols if ELF is huge
    const score = /motor|hip|driven|wheel|yaw|pitch|fric|loader|shoot|imu|ins_|can\d|comm_|fw_identity|active_mode|euler_seq|gyro_seq|rx_ms/i.test(name) ? 0 : 1;
    candidates.push({ name, addr, size, sec, score });
  }
  candidates.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  // Keep all high-priority symbols + up to 90 general RAM symbols so cold scan stays fast (~4-5s)
  const highPrio = candidates.filter((c) => c.score === 0);
  const lowPrio = candidates.filter((c) => c.score === 1).slice(0, 90);
  const probeList = [...highPrio, ...lowPrio];

  // 2) Batch GDB type discovery
  const typesByName = {};
  for (let i = 0; i < probeList.length; i += 45) {
    const chunk = probeList.slice(i, i + 45);
    const args = [];
    for (const c of chunk) {
      args.push("-ex", `printf "\\nSYMI|%s|SZ=%zu|", "${c.name}", sizeof(${c.name})`);
      args.push("-ex", `whatis ${c.name}`);
    }
    const out = runGdbBatch(tools.armGdbExe, elfPath, args);
    let cur = null;
    for (const ln of out.split(/\r?\n/)) {
      const hm = /^SYMI\|([^|]+)\|SZ=(\d+)\|/.exec(ln.trim());
      if (hm) {
        cur = { name: hm[1], size: Number(hm[2]) };
        // whatis may be on the same line after '|'
        const rest = ln.slice(ln.indexOf("|SZ=") + hm[0].length - ln.indexOf("|SZ="));
        const wmInline = /type\s*=\s*(.+)$/.exec(rest);
        if (wmInline) {
          typesByName[cur.name] = { size: cur.size, rawType: wmInline[1].trim() };
          cur = null;
        }
        continue;
      }
      if (cur) {
        const wm = /^type\s*=\s*(.+)$/.exec(ln.trim());
        if (wm) {
          typesByName[cur.name] = { size: cur.size, rawType: wm[1].trim() };
          cur = null;
        }
      }
    }
  }

  // 3) Check JFT1 firmware identity if present
  const nmByName = new Map(candidates.map((c) => [c.name, c]));
  let fwIdentity = null;
  if (nmByName.has("g_fw_identity")) {
    const elfBuf = fs.readFileSync(elfPath);
    const idBytes = readElfVirtualBytes(elfBuf, nmByName.get("g_fw_identity").addr, 56);
    fwIdentity = decodeFwIdentity(idBytes);
  }

  // 4) Classify discovered items
  const motors = [];
  const imus = [];
  const canBuses = [];
  const commVars = [];
  const auxScalars = [];

  for (const c of probeList) {
    const tMeta = typesByName[c.name];
    if (!tMeta) continue;
    const tInfo = stripPointerAndArray(tMeta.rawType);
    const cls = classifyDiscoveredSymbol(c.name, tInfo);
    if (!cls) continue;

    if (cls.category === "can") {
      canBuses.push({ name: c.name, bus: c.name.replace(/^h(fd)?/i, "").toUpperCase(), addr: c.addr, rawType: tMeta.rawType });
    } else if (cls.category === "motor") {
      const grp = defaultGroupName(c.name, cls.kind);
      if (tInfo.arrLen > 0 && tInfo.arrLen <= 16) {
        for (let i = 0; i < tInfo.arrLen; i++) {
          const expr = `${c.name}[${i}]`;
          motors.push({
            id: `${c.name}_${i}`,
            expr,
            label: defaultMotorLabel(c.name, i, tInfo.arrLen, cls.kind),
            kind: cls.kind,
            group: grp.id,
            groupLabelZh: grp.zh,
            groupLabelEn: grp.en,
            structType: tInfo.baseType,
            isPointer: tInfo.isPointer,
            isPool: Boolean(cls.isPool),
            arrayParent: c.name,
            arrayIndex: i,
            selected: !cls.isPool,
          });
        }
      } else {
        motors.push({
          id: c.name,
          expr: c.name,
          label: defaultMotorLabel(c.name, -1, 1, cls.kind),
          kind: cls.kind,
          group: grp.id,
          groupLabelZh: grp.zh,
          groupLabelEn: grp.en,
          structType: tInfo.baseType,
          isPointer: tInfo.isPointer,
          isPool: Boolean(cls.isPool),
          selected: !cls.isPool,
        });
      }
    } else if (cls.category === "imu") {
      imus.push({
        id: c.name,
        expr: c.name,
        label: cls.kind === "dm_imu" ? `外置陀螺仪 (${c.name})` : `板载/姿态 IMU (${c.name})`,
        kind: cls.kind,
        structType: tInfo.baseType,
        isPointer: tInfo.isPointer,
        selected: cls.kind === "dm_imu" && tInfo.isPointer,
        activeModeSym: typesByName["g_dm_imu_active_mode"] ? "g_dm_imu_active_mode" : null,
        eulerSeqSym: typesByName["s_euler_seq"] ? "s_euler_seq" : null,
        gyroSeqSym: typesByName["s_gyro_seq"] ? "s_gyro_seq" : null,
        eulerRxMsSym: typesByName["s_euler_rx_ms"] ? "s_euler_rx_ms" : null,
        gyroRxMsSym: typesByName["s_gyro_rx_ms"] ? "s_gyro_rx_ms" : null,
      });
    } else if (cls.category === "comm") {
      commVars.push(c.name);
    } else if (cls.category === "aux") {
      auxScalars.push({ name: c.name, addr: c.addr, rawType: tMeta.rawType, type: inferScalarType(tMeta.rawType, tMeta.size) });
    }
  }

  // Fallback for CAN handles found in nm even if skipped by GDB cap
  for (const cn of canHintNames) {
    if (!canBuses.some((b) => b.name === cn)) {
      const nInfo = candidates.find((c) => c.name === cn);
      if (nInfo) canBuses.push({ name: cn, bus: cn.replace(/^h(fd)?/i, "").toUpperCase(), addr: nInfo.addr, rawType: "CAN_HandleTypeDef" });
    }
  }

  const commChecks = buildCommPairsFromVars(commVars).map((cc) => ({
    ...cc,
    selected: !(fwIdentity?.boardName === "CHASSIS" && cc.id === "pc"),
  }));
  // If no named motors found (unusual firmware), fall back to selecting pool entries
  if (motors.length > 0 && !motors.some((m) => m.selected)) {
    motors.slice(0, 8).forEach((m) => { m.selected = true; });
  }
  // If no external DM-IMU pointer was auto-selected, don't force INS unless user chooses it
  const targetPreset = detectTargetFromElf(elfPath);

  // 5) Check struct offsets for all discovered motor/IMU struct types + Daemon/CAN
  const structOffsets = {};
  const uniqueMotorTypes = [...new Set(motors.map((m) => `${m.kind}|${m.structType}`))];
  for (const key of uniqueMotorTypes) {
    const [kind, st] = key.split("|");
    if (kind === "dm" || kind === "dji") {
      structOffsets[st] = queryStructOffsets(tools.armGdbExe, elfPath, st, DEFAULT_ADAPTERS[kind]);
    }
  }
  const uniqueImuTypes = [...new Set(imus.map((m) => `${m.kind}|${m.structType}`))];
  for (const key of uniqueImuTypes) {
    const [kind, st] = key.split("|");
    structOffsets[st] = queryStructOffsets(tools.armGdbExe, elfPath, st, DEFAULT_ADAPTERS[kind]);
  }
  const daemonOff = queryStructOffsets(tools.armGdbExe, elfPath, "DaemonInstance", DEFAULT_ADAPTERS.daemon);
  const canOff = queryStructOffsets(tools.armGdbExe, elfPath, "CANInstance", DEFAULT_ADAPTERS.can);

  // Preserve cache schema 2 after heuristic refinement
  const result = {
    schema: 2,
    elfPath,
    size: stat.size,
    sha256,
    fwIdentity,
    targetPreset: targetPreset.id,
    targetCfg: targetPreset.targetCfg,
    canEsr: targetPreset.canEsr,
    canBuses,
    motors,
    imus,
    commChecks,
    auxScalars,
    commVars,
    structOffsets,
    daemonOffsets: daemonOff,
    canOffsets: canOff,
    hasFwIdentity: Boolean(fwIdentity),
    totalNmSymbols: candidates.length,
    scannedAt: new Date().toISOString(),
  };

  fs.writeFileSync(cacheFile, JSON.stringify(result, null, 2), "utf8");
  return { ...result, fromCache: false };
}

function resolveProfileExpressions(profile, tools, { useCacheOnly = false } = {}) {
  const elfPath = profile.elfPath;
  if (!elfPath || !fs.existsSync(elfPath)) {
    throw new Error(`找不到 Profile 指定的 ELF 文件: ${elfPath}`);
  }
  const sha256 = computeSha256(elfPath);

  // Collect every expression needed by this profile
  const exprSet = new Set();
  if (profile.identityExpr) exprSet.add(profile.identityExpr);
  for (const cb of profile.canBuses || []) exprSet.add(cb.name);
  for (const m of profile.motors || []) if (m.expr) exprSet.add(m.expr);
  for (const imu of profile.imus || []) {
    if (imu.expr) exprSet.add(imu.expr);
    if (imu.activeModeSym) exprSet.add(imu.activeModeSym);
    if (imu.eulerSeqSym) exprSet.add(imu.eulerSeqSym);
    if (imu.gyroSeqSym) exprSet.add(imu.gyroSeqSym);
    if (imu.eulerRxMsSym) exprSet.add(imu.eulerRxMsSym);
    if (imu.gyroRxMsSym) exprSet.add(imu.gyroRxMsSym);
  }
  for (const cc of profile.commChecks || []) {
    [cc.req, cc.ack, cc.ok, cc.online, cc.rxCnt, cc.txCnt].filter(Boolean).forEach((s) => exprSet.add(s));
  }
  const exprList = [...exprSet];

  // Try legacy SHA256 cache if ARM GDB is unavailable (great for mechanical laptops with bundled sample ELFs!)
  const hasGdb = Boolean(tools && tools.armGdbExe && fs.existsSync(tools.armGdbExe));
  if (!hasGdb || useCacheOnly) {
    const legacyFile = path.join(LEGACY_CACHE_DIR, `${sha256.slice(0, 16)}.json`);
    if (fs.existsSync(legacyFile)) {
      const legacy = JSON.parse(fs.readFileSync(legacyFile, "utf8"));
      const symbols = {};
      for (const expr of exprList) {
        if (legacy.symbols && legacy.symbols[expr]) {
          const s = legacy.symbols[expr];
          symbols[expr] = {
            ...s,
            ...stripPointerAndArray(s.cType || ""),
          };
        }
      }
      const lo = legacy.offsets || {};
      const offsets = {
        dm: {
          id: lo.DM_ID, state: lo.DM_STATE, pos: lo.DM_POS, singleDeg: lo.DM_SINGLE_DEG,
          totalDeg: lo.DM_TOTAL_DEG, vel: lo.DM_VEL, torque: lo.DM_TORQUE, tMos: lo.DM_T_MOS,
          tRotor: lo.DM_T_ROTOR, lastRxMs: lo.DM_LAST_RX_MS, stopFlag: lo.DM_STOP_FLAG,
          motorType: lo.DM_MOTOR_TYPE, canInstance: lo.DM_CAN_INS, daemon: lo.DM_COMM_DAEMON, pidRef: lo.DM_PID_REF,
        },
        dji: {
          ecd: lo.DJI_ECD, singleDeg: lo.DJI_SINGLE_DEG, totalDeg: lo.DJI_TOTAL_ANGLE,
          speed: lo.DJI_SPEED, realCurrent: lo.DJI_CURRENT, setCurrent: lo.DJI_SET,
          temp: lo.DJI_TEMP, stopFlag: lo.DJI_STOP_FLAG, motorType: lo.DJI_MOTOR_TYPE,
          canInstance: lo.DJI_CAN_INS, daemon: lo.DJI_DAEMON, pidRef: lo.DJI_PID_REF,
        },
        dm_imu: {
          yaw: lo.DM_IMU_YAW, yawTotal: lo.DM_IMU_YAW_TOTAL, pitch: lo.DM_IMU_PITCH,
          roll: lo.DM_IMU_ROLL, gyroX: lo.DM_IMU_GYRO_X, gyroY: lo.DM_IMU_GYRO_Y,
          gyroZ: lo.DM_IMU_GYRO_Z, canId: lo.DM_IMU_CAN_ID, mstId: lo.DM_IMU_MST_ID,
          canInstance: lo.DM_IMU_CAN_INS, lastRxMs: lo.DM_IMU_LAST_RX_MS,
        },
        ins_imu: { yaw: lo.INS_YAW, pitch: lo.INS_PITCH, roll: lo.INS_ROLL },
        daemon: { reloadCount: lo.DAEMON_RELOAD, tempCount: lo.DAEMON_TEMP },
        can: { handle: lo.CAN_HANDLE, txId: lo.CAN_TX_ID, rxId: lo.CAN_RX_ID },
      };
      return { elfPath, sha256, fwIdentity: legacy.fwIdentity || null, symbols, offsets, fromLegacyCache: true };
    }
    if (!hasGdb) {
      throw new Error("未检测到 arm-none-eabi-gdb.exe，且该 ELF 无本地预解析缓存。请先点击「工具链检查」配置 ARM 工具链。");
    }
  }

  // Live GDB batch resolve
  const symbols = {};
  for (let i = 0; i < exprList.length; i += 35) {
    const chunk = exprList.slice(i, i + 35);
    const args = [];
    for (const expr of chunk) {
      args.push("-ex", `printf "\\nEXPR|%s|SZ=%zu|", "${expr}", sizeof(${expr})`);
      args.push("-ex", `p &(${expr})`);
    }
    const out = runGdbBatch(tools.armGdbExe, elfPath, args);
    for (const ln of out.split(/\r?\n/)) {
      const m = /^EXPR\|([^|]+)\|SZ=(\d+)\|\$\d+\s*=\s*\(([^)]+)\)\s*(0x[0-9a-fA-F]+)/.exec(ln.trim());
      if (!m) continue;
      const expr = m[1];
      const byteSize = Number(m[2]);
      const rawTypeStr = m[3];
      const addr = parseInt(m[4], 16);
      // Outer pointer returned by `p &(expr)` — peel one pointer level to inspect the symbol's real type
      const peeled = rawTypeStr.replace(/\*\s*$/, "").trim();
      const tInfo = stripPointerAndArray(peeled);
      symbols[expr] = {
        addr,
        size: byteSize,
        hex: "0x" + addr.toString(16).padStart(8, "0"),
        type: inferScalarType(rawTypeStr, byteSize),
        cType: peeled,
        writable: isRamAddr(addr),
        ...tInfo,
      };
    }
  }

  // Resolve struct offsets using profile's adapters (falls back to DEFAULT_ADAPTERS)
  const adapters = profile.structAdapters || {};
  const offsets = {};
  const motorKindsSeen = new Set((profile.motors || []).map((m) => `${m.kind}|${m.structType || ""}`));
  for (const key of motorKindsSeen) {
    const [kind, st] = key.split("|");
    const typeName = st || (kind === "dm" ? "DMMotorInstance" : kind === "dji" ? "DJIMotorInstance" : "");
    const fieldMap = { ...(DEFAULT_ADAPTERS[kind] || {}), ...(adapters[kind] || {}), ...(adapters[typeName] || {}) };
    if (typeName && Object.keys(fieldMap).length) {
      const off = queryStructOffsets(tools.armGdbExe, elfPath, typeName, fieldMap);
      offsets[kind] = { ...(offsets[kind] || {}), ...off };
      offsets[typeName] = off;
    }
  }
  const imuKindsSeen = new Set((profile.imus || []).map((m) => `${m.kind}|${m.structType || ""}`));
  for (const key of imuKindsSeen) {
    const [kind, st] = key.split("|");
    const typeName = st || (kind === "dm_imu" ? "imu_t" : kind === "ins_imu" ? "INS_t" : "");
    const fieldMap = { ...(DEFAULT_ADAPTERS[kind] || {}), ...(adapters[kind] || {}), ...(adapters[typeName] || {}) };
    if (typeName && Object.keys(fieldMap).length) {
      const off = queryStructOffsets(tools.armGdbExe, elfPath, typeName, fieldMap);
      offsets[kind] = { ...(offsets[kind] || {}), ...off };
      offsets[typeName] = off;
    }
  }
  offsets.daemon = queryStructOffsets(tools.armGdbExe, elfPath, adapters.daemonType || "DaemonInstance", { ...DEFAULT_ADAPTERS.daemon, ...(adapters.daemon || {}) });
  offsets.can = queryStructOffsets(tools.armGdbExe, elfPath, adapters.canType || "CANInstance", { ...DEFAULT_ADAPTERS.can, ...(adapters.can || {}) });

  let fwIdentity = null;
  if (profile.identityExpr && symbols[profile.identityExpr]) {
    const elfBuf = fs.readFileSync(elfPath);
    fwIdentity = decodeFwIdentity(readElfVirtualBytes(elfBuf, symbols[profile.identityExpr].addr, 56));
  }

  return { elfPath, sha256, fwIdentity, symbols, offsets, fromLegacyCache: false };
}

function validateProfile(profile, tools) {
  const errors = [];
  const warnings = [];
  if (!profile || typeof profile !== "object") {
    return { ok: false, errors: ["Profile 配置为空或格式非法"], warnings, resolved: null };
  }
  if (!profile.id || !/^[a-zA-Z0-9_-]+$/.test(String(profile.id))) {
    errors.push("Profile ID 只能包含字母、数字、下划线或短横线");
  }
  if (!profile.elfPath) {
    errors.push("未指定 ELF 文件路径 (.elf)");
    return { ok: false, errors, warnings, resolved: null };
  }
  if (!fs.existsSync(profile.elfPath)) {
    errors.push(`ELF 文件不存在: ${profile.elfPath}`);
    return { ok: false, errors, warnings, resolved: null };
  }

  let resolved = null;
  try {
    resolved = resolveProfileExpressions(profile, tools);
  } catch (e) {
    errors.push(e.message);
    return { ok: false, errors, warnings, resolved: null };
  }

  const syms = resolved.symbols || {};
  for (const m of profile.motors || []) {
    if (!m.expr) { errors.push(`电机「${m.label || m.id}」未填写变量名 expr`); continue; }
    if (!syms[m.expr]) errors.push(`电机「${m.label || m.expr}」变量 ${m.expr} 在当前 ELF 中不存在`);
    const stOff = resolved.offsets[m.structType] || resolved.offsets[m.kind] || {};
    if (!Object.keys(stOff).length) {
      warnings.push(`电机「${m.label || m.expr}」未能解析结构体成员偏移 (${m.structType || m.kind})，请检查编译是否开启 -g 或在高级字段映射中补齐成员名`);
    }
  }
  for (const imu of profile.imus || []) {
    if (!imu.expr) { errors.push(`IMU「${imu.label || imu.id}」未填写变量名 expr`); continue; }
    if (!syms[imu.expr]) errors.push(`IMU「${imu.label || imu.expr}」变量 ${imu.expr} 在当前 ELF 中不存在`);
  }
  for (const cc of profile.commChecks || []) {
    if (cc.type === "token_echo") {
      for (const f of ["req", "ack", "ok"]) {
        if (cc[f] && !syms[cc[f]]) errors.push(`通信链路「${cc.labelZh || cc.id}」缺少变量 ${cc[f]}`);
      }
    }
    if (cc.online && !syms[cc.online]) warnings.push(`通信链路「${cc.labelZh || cc.id}」在线标志 ${cc.online} 未在 ELF 中找到`);
  }
  for (const cb of profile.canBuses || []) {
    if (cb.name && !syms[cb.name]) warnings.push(`CAN 句柄 ${cb.name} 未在 ELF 中找到（不影响基础读取，仅无法自动显示总线名）`);
  }
  if ((profile.motors || []).length === 0 && (profile.imus || []).length === 0 && (profile.commChecks || []).length === 0) {
    warnings.push("当前未勾选任何电机、IMU 或通信链路，连接后仅显示 SWD 状态");
  }
  if (profile.identityExpr && !syms[profile.identityExpr]) {
    warnings.push(`固件签名符号 ${profile.identityExpr} 不存在（已自动跳过签名校验，不影响监控）`);
  }

  return { ok: errors.length === 0, errors, warnings, resolved };
}

function pickElfFileDialog(initialDir = "") {
  return new Promise((resolve) => {
    const startDir = initialDir && fs.existsSync(initialDir) ? initialDir : process.cwd();
    const escaped = String(startDir).replace(/'/g, "''");
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '选择 STM32 固件 ELF 文件 (*.elf)'
$dlg.Filter = 'ELF 固件 (*.elf)|*.elf|所有文件 (*.*)|*.*'
$dlg.InitialDirectory = '${escaped}'
$dlg.RestoreDirectory = $true
$top = New-Object System.Windows.Forms.Form
$top.TopMost = $true
$res = $dlg.ShowDialog($top)
$top.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.FileName }
`;
    execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], { windowsHide: true, timeout: 120000 }, (err, stdout) => {
      const picked = String(stdout || "").trim();
      resolve({ cancelled: err || !picked, filePath: picked || null });
    });
  });
}

module.exports = {
  DEFAULT_ADAPTERS,
  TARGET_PRESETS,
  isRamAddr,
  computeSha256,
  stripPointerAndArray,
  inferScalarType,
  scanElfForProfile,
  resolveProfileExpressions,
  validateProfile,
  pickElfFileDialog,
};
