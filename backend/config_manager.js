// Safe C/H configuration manager for application/robot_param.h, chassis_leg.c, chassis.c.
// Scopes edits strictly inside #if defined(ROBOT_CAR_<CAR>) blocks, saves backups before modifying, and runs CMake builds.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const CAR_MAP = {
  SENTRY: { macro: "ROBOT_CAR_SENTRY", chassisMacro: "SENTRY_CHASSIS_BOARD", gimbalMacro: "SENTRY_GIMBAL_BOARD", oneMacro: "SENTRY_ONE_BOARD" },
  FIRST:  { macro: "ROBOT_CAR_FIRST",  chassisMacro: "FIRST_CHASSIS_BOARD",  gimbalMacro: "FIRST_GIMBAL_BOARD",  oneMacro: "FIRST_LEG_ONE_BOARD" },
  EIGHTH: { macro: "ROBOT_CAR_EIGHTH", chassisMacro: "EIGHTH_CHASSIS_BOARD", gimbalMacro: "EIGHTH_GIMBAL_BOARD", oneMacro: "EIGHTH_LEG_ONE_BOARD" },
};

const BACKUP_ROOT = path.resolve(__dirname, "../backups");

function getFilePaths(workspaceDir) {
  return {
    robotParam: path.join(workspaceDir, "application", "robot_param.h"),
    chassisLeg: path.join(workspaceDir, "application", "chassis", "chassis_leg.c"),
    chassisC: path.join(workspaceDir, "application", "chassis", "chassis.c"),
    gimbalC: path.join(workspaceDir, "application", "gimbal", "gimbal.c"),
    motorDefH: path.join(workspaceDir, "modules", "motor", "motor_def.h"),
  };
}

const DEFAULT_MOTOR_TYPE_ENUM = {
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

function stripCComments(text) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const nx = text[i + 1];
    if (inLine) {
      if (ch === "\n" || ch === "\r") {
        inLine = false;
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && nx === "/") {
        inBlock = false;
        out += "  ";
        i++;
      } else if (ch === "\n" || ch === "\r") {
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += text[++i];
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += text[++i];
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "/" && nx === "/") {
      inLine = true;
      out += "  ";
      i++;
      continue;
    }
    if (ch === "/" && nx === "*") {
      inBlock = true;
      out += "  ";
      i++;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    out += ch;
  }
  return out;
}

function parseMotorTypeEnum(workspaceDir) {
  const byValue = { ...DEFAULT_MOTOR_TYPE_ENUM };
  const byName = {};
  for (const [k, v] of Object.entries(byValue)) byName[v] = Number(k);

  const fp = path.join(workspaceDir, "modules", "motor", "motor_def.h");
  if (!fs.existsSync(fp)) return { byValue, byName };
  try {
    const clean = stripCComments(fs.readFileSync(fp, "latin1"));
    const m = /typedef\s+enum\b(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\{([^{}]*)\}\s*Motor_Type_e\s*;/.exec(clean);
    if (!m) return { byValue, byName };
    const parsedByVal = {};
    const parsedByName = {};
    let nextVal = 0;
    for (const part of m[1].split(",")) {
      const item = part.trim();
      if (!item) continue;
      const em = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.+))?$/.exec(item);
      if (!em) continue;
      const name = em[1];
      let val = nextVal;
      if (em[2] !== undefined) {
        const rhs = em[2].trim().replace(/[uUlL]+$/, "");
        if (/^(?:0x[0-9a-fA-F]+|0b[01]+|\d+)$/.test(rhs)) {
          val = rhs.startsWith("0b") ? parseInt(rhs.slice(2), 2) : Number(rhs);
        } else if (Object.prototype.hasOwnProperty.call(parsedByName, rhs)) {
          val = parsedByName[rhs];
        }
      }
      parsedByName[name] = val;
      parsedByVal[val] = name;
      nextVal = val + 1;
    }
    if (Object.keys(parsedByName).length > 0) return { byValue: parsedByVal, byName: parsedByName };
  } catch { /* fallback to defaults */ }
  return { byValue, byName };
}

function extractBalancedBraceBlock(text, openBraceIdx) {
  if (openBraceIdx < 0 || text[openBraceIdx] !== "{") return null;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "\\") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { body: text.slice(openBraceIdx + 1, i), endIdx: i + 1 };
    }
  }
  return { body: text.slice(openBraceIdx + 1), endIdx: text.length };
}

function extractTopLevelMotorType(blockBody) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let result = { present: false, rawToken: "" };
  for (let i = 0; i < blockBody.length; i++) {
    const ch = blockBody[i];
    if (inSingle) {
      if (ch === "\\") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "{") { depth++; continue; }
    if (ch === "}") { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;

    if (ch === "." && blockBody.slice(i + 1, i + 11) === "motor_type") {
      const afterKey = blockBody.slice(i + 11);
      const eq = /^(\s*=)/.exec(afterKey);
      if (!eq) continue;
      let j = i + 11 + eq[1].length;
      let val = "";
      let valDepth = 0;
      while (j < blockBody.length) {
        const vc = blockBody[j];
        if (valDepth === 0 && (vc === "," || vc === ";" || vc === "}")) break;
        if (valDepth === 0 && vc === "." && /^\.[A-Za-z_][A-Za-z0-9_]*\s*=/.test(blockBody.slice(j))) break;
        if (vc === "{" || vc === "(") valDepth++;
        else if (vc === "}" || vc === ")") valDepth = Math.max(0, valDepth - 1);
        val += vc;
        j++;
      }
      result = { present: true, rawToken: val.trim() };
      i = j;
    }
  }
  return result;
}

function findGimbalAxisConfigVar(cleanText, axisPrefix, motorPtrName) {
  const preferred = `${axisPrefix}_config`;
  const rePref = new RegExp(`(?:\\bMotor_Init_Config_s\\s+)?\\b${preferred}\\s*=\\s*\\{`);
  if (rePref.test(cleanText)) return preferred;
  const reCall = new RegExp(`\\b${motorPtrName}\\s*=\\s*[A-Za-z_][A-Za-z0-9_]*\\s*\\(\\s*&\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\)`);
  const mc = reCall.exec(cleanText);
  return mc ? mc[1] : preferred;
}

function parseAxisMotorType(cleanText, axis, varName, defines, enumInfo) {
  const reInit = new RegExp(`(?:\\bMotor_Init_Config_s\\s+)?\\b${varName}\\s*=\\s*\\{`, "g");
  let match = { present: false, rawToken: "" };
  let blockEnd = 0;
  let im;
  while ((im = reInit.exec(cleanText)) !== null) {
    const openIdx = cleanText.indexOf("{", im.index);
    const blk = extractBalancedBraceBlock(cleanText, openIdx);
    if (blk) {
      match = extractTopLevelMotorType(blk.body);
      blockEnd = blk.endIdx;
    }
  }
  // Check standalone member assignments like `yaw_config.motor_type = DM4340;` after struct initializer
  const reAssign = new RegExp(`\\b${varName}\\s*\\.\\s*motor_type\\s*=([^;{}]*)`, "g");
  reAssign.lastIndex = blockEnd;
  let am;
  while ((am = reAssign.exec(cleanText)) !== null) {
    match = { present: true, rawToken: am[1].trim() };
  }

  let tok = String(match.rawToken || "").trim();
  for (let hop = 0; hop < 3 && tok; hop++) {
    tok = tok.replace(/^\(\s*/, "").replace(/\s*\)$/, "").trim();
    if (Object.prototype.hasOwnProperty.call(defines, tok)) {
      tok = String(defines[tok]).trim();
    } else {
      break;
    }
  }

  let numericVal = null;
  const numLit = /^(?:0x[0-9a-fA-F]+|\d+)(?:[uUlL]*)$/.exec(tok);
  if (numLit) {
    const parsedNum = Number(tok.replace(/[uUlL]+$/, ""));
    if (Number.isInteger(parsedNum)) {
      numericVal = parsedNum;
      tok = enumInfo.byValue[parsedNum] || (parsedNum === 0 ? "MOTOR_TYPE_NONE" : `#${parsedNum}`);
    }
  }

  const isEmpty = !match.present || !tok || /^(?:MOTOR_TYPE_NONE|NONE|NULL)$/i.test(tok);
  let emptyReason = null;
  if (isEmpty) {
    if (!match.present) emptyReason = "omitted";
    else if (!tok) emptyReason = "blank";
    else emptyReason = "MOTOR_TYPE_NONE";
  }

  return {
    axis,
    configVar: varName,
    present: match.present,
    empty: isEmpty,
    emptyReason,
    type: isEmpty ? null : tok,
    enumValue: isEmpty ? 0 : (numericVal ?? enumInfo.byName[tok] ?? null),
    raw: match.rawToken || "",
  };
}

function readGimbalMotorTypes(workspaceDir, carKey = "SENTRY") {
  const enumInfo = parseMotorTypeEnum(workspaceDir);
  const gimbalPath = path.join(workspaceDir, "application", "gimbal", "gimbal.c");
  const rpPath = path.join(workspaceDir, "application", "robot_param.h");
  const emptyAxis = (axis, configVar, reason) => ({
    axis,
    configVar,
    present: false,
    empty: true,
    emptyReason: reason,
    type: null,
    enumValue: 0,
    raw: "",
  });

  if (!fs.existsSync(gimbalPath)) {
    return {
      sourceFile: "application/gimbal/gimbal.c",
      exists: false,
      mtimeMs: 0,
      motorEnumByValue: enumInfo.byValue,
      yaw: emptyAxis("yaw", "yaw_config", "missing_file"),
      pitch: emptyAxis("pitch", "pitch_config", "missing_file"),
    };
  }

  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(gimbalPath).mtimeMs; } catch {}
  const cleanText = stripCComments(fs.readFileSync(gimbalPath, "latin1"));
  const defines = { ...parseDefines(cleanText) };
  try {
    const car = CAR_MAP[carKey];
    if (car && fs.existsSync(rpPath)) {
      const rpText = stripCComments(fs.readFileSync(rpPath, "latin1"));
      const rpSec = findCarSection(rpText, car.macro);
      Object.assign(defines, parseDefines(rpText.slice(rpSec.start, rpSec.end)));
    }
  } catch { /* optional macro enrichment */ }

  const yawVar = findGimbalAxisConfigVar(cleanText, "yaw", "yaw_motor");
  const pitchVar = findGimbalAxisConfigVar(cleanText, "pitch", "pitch_motor");
  return {
    sourceFile: "application/gimbal/gimbal.c",
    exists: true,
    mtimeMs,
    motorEnumByValue: enumInfo.byValue,
    yaw: parseAxisMotorType(cleanText, "yaw", yawVar, defines, enumInfo),
    pitch: parseAxisMotorType(cleanText, "pitch", pitchVar, defines, enumInfo),
  };
}

// Find character bounds [start, end) of `#if defined(ROBOT_CAR_<CAR>) ... (#elif|#endif)`
function findCarSection(text, carMacro, fromIndex = 0) {
  const reStart = new RegExp(`#(?:el)?if\\s+defined\\(${carMacro}\\)`, "g");
  reStart.lastIndex = fromIndex;
  const m = reStart.exec(text);
  if (!m) throw new Error(`找不到宏区块 ${carMacro}`);
  const start = m.index;
  const bodyStart = m.index + m[0].length;
  // Track #if depth to find matching #elif / #endif at depth 0
  const lines = text.slice(bodyStart).split(/\r?\n/);
  let pos = bodyStart;
  let depth = 0;
  for (const ln of lines) {
    const trimmed = ln.trim();
    if (depth === 0 && (/^#elif\b/.test(trimmed) || /^#endif\b/.test(trimmed))) {
      return { start, end: pos };
    }
    if (/^#if\b/.test(trimmed) || /^#ifdef\b/.test(trimmed) || /^#ifndef\b/.test(trimmed)) depth++;
    else if (/^#endif\b/.test(trimmed)) depth = Math.max(0, depth - 1);
    pos += ln.length + (text[pos + ln.length] === "\r" ? 2 : 1);
  }
  return { start, end: text.length };
}

function parseDefines(sectionText) {
  const defs = {};
  for (const ln of sectionText.split(/\r?\n/)) {
    const m = /^\s*#define\s+([A-Z0-9_]+)\s+([^/\n\r]+)/.exec(ln);
    if (!m) continue;
    const raw = m[2].trim();
    if (raw.startsWith("{") || raw.endsWith("\\")) continue;
    const stripped = raw.replace(/^\(/, "").replace(/\)$/, "").replace(/f$/i, "");
    const num = Number(stripped);
    defs[m[1]] = Number.isFinite(num) ? num : raw.replace(/^"|"$/g, "");
  }
  return defs;
}

function parseLegTable(sectionText) {
  const m = /static\s+const\s+LegPoint\s+LEG_TABLE\[LEG_TABLE_N\]\s*=\s*\{([\s\S]*?)\};/.exec(sectionText);
  if (!m) return [];
  const rows = [];
  const reRow = /\{\s*([-+\d.eE]+)f?\s*,\s*([-+\d.eE]+)f?\s*,\s*([-+\d.eE]+)f?\s*\}/g;
  let r;
  while ((r = reRow.exec(m[1])) !== null) {
    rows.push({ hip: Number(r[1]), height: Number(r[2]), r_eff: Number(r[3]) });
  }
  return rows;
}

function parseTauArmTable(sectionText) {
  const m = /static\s+const\s+float\s+TAU_ARM_TABLE\[LEG_N\]\[LEG_TABLE_N\]\s*=\s*\{([\s\S]*?)\};/.exec(sectionText);
  if (!m) return [];
  const legs = [];
  const reLeg = /\{([^{}]+)\}/g;
  let lm;
  while ((lm = reLeg.exec(m[1])) !== null) {
    const vals = [...lm[1].matchAll(/([-+\d.eE]+)f/g)].map((x) => Number(x[1]));
    if (vals.length) legs.push(vals);
  }
  return legs;
}

function parseLegCalib(sectionText) {
  const m = /LEG_CALIB\[LEG_N\]\s*=\s*\{([\s\S]*?)\};/.exec(sectionText);
  if (!m) return [];
  const legs = [];
  const reLeg = /\{\s*([-+\d.eE]+)f?\s*,\s*([-+\d]+)\s*,\s*([-+\d]+)\s*\}/g;
  let lm;
  while ((lm = reLeg.exec(m[1])) !== null) {
    legs.push({ zero_deg: Number(lm[1]), hip_sign: Number(lm[2]), wheel_sign: Number(lm[3]) });
  }
  return legs;
}

function readAllConfig(workspaceDir, carKey) {
  const car = CAR_MAP[carKey];
  if (!car) throw new Error(`未知车型: ${carKey}`);
  const p = getFilePaths(workspaceDir);

  const rpText = fs.readFileSync(p.robotParam, "utf8");
  const clText = fs.readFileSync(p.chassisLeg, "utf8");
  const chText = fs.readFileSync(p.chassisC, "utf8");

  const rpSec = findCarSection(rpText, car.macro);
  const defs = parseDefines(rpText.slice(rpSec.start, rpSec.end));

  const legTblSec = findCarSection(clText, car.macro, 0);
  const legTable = parseLegTable(clText.slice(legTblSec.start, legTblSec.end));

  const tauSec = findCarSection(clText, car.macro, legTblSec.end);
  const tauArmTable = parseTauArmTable(clText.slice(tauSec.start, tauSec.end));

  const calibSec = findCarSection(chText, car.macro, 0);
  const legCalib = parseLegCalib(chText.slice(calibSec.start, calibSec.end));

  // Detect currently active board macro in robot_param.h
  const topHeader = rpText.slice(0, 600);
  const activeBoards = [];
  for (const k of ["SENTRY", "FIRST", "EIGHTH"]) {
    const c = CAR_MAP[k];
    for (const bm of [c.chassisMacro, c.gimbalMacro, c.oneMacro]) {
      if (new RegExp(`^\\s*#define\\s+${bm}\\b`, "m").test(topHeader)) activeBoards.push(bm);
    }
  }

  let gimbalMotors = null;
  try {
    gimbalMotors = readGimbalMotorTypes(workspaceDir, carKey);
  } catch { /* ignore */ }

  return { car: carKey, activeBoards, defines: defs, legTable, tauArmTable, legCalib, gimbalMotors };
}

function saveBackup(files, label) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dir = path.join(BACKUP_ROOT, `${stamp}_${label || "edit"}`);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = [];
  for (const fp of files) {
    if (!fs.existsSync(fp)) continue;
    const base = path.basename(fp);
    fs.copyFileSync(fp, path.join(dir, base));
    manifest.push({ src: fp, backup: path.join(dir, base), name: base });
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ stamp, label, files: manifest }, null, 2), "utf8");
  return dir;
}

function listBackups() {
  if (!fs.existsSync(BACKUP_ROOT)) return [];
  return fs.readdirSync(BACKUP_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const mf = path.join(BACKUP_ROOT, d.name, "manifest.json");
      let meta = { stamp: d.name, label: "", files: [] };
      if (fs.existsSync(mf)) meta = JSON.parse(fs.readFileSync(mf, "utf8"));
      return { id: d.name, ...meta };
    })
    .sort((a, b) => b.id.localeCompare(a.id));
}

function rollbackBackup(backupId) {
  const dir = path.join(BACKUP_ROOT, backupId);
  const mf = path.join(dir, "manifest.json");
  if (!fs.existsSync(mf)) throw new Error(`找不到备份: ${backupId}`);
  const meta = JSON.parse(fs.readFileSync(mf, "utf8"));
  for (const item of meta.files) {
    fs.copyFileSync(item.backup, item.src);
  }
  return { ok: true, restored: meta.files.map((f) => f.src) };
}

function replaceDefineInSection(secText, macroName, valueFormatted) {
  const re = new RegExp(`^([ \\t]*#define[ \\t]+${macroName}[ \\t]+)([^\\r\\n/]+)([ \\t]*(?:/\\*[^\\r\\n]*|//[^\\r\\n]*)?)$`, "m");
  if (!re.test(secText)) {
    throw new Error(`目标区块中未找到宏 #define ${macroName}`);
  }
  return secText.replace(re, `$1${valueFormatted}$3`);
}

function formatFloatMacro(name, val) {
  const v = Number(val);
  if (!Number.isFinite(v)) throw new Error(`${name} 非法数值: ${val}`);
  if (name === "PITCH_MAX_ANGLE" || name === "PITCH_MIN_ANGLE" || name === "GIMBAL_PITCH_GRAVITY_CG_DEG") {
    return `(${v.toFixed(2)}f)`;
  }
  if (name.startsWith("CHASSIS_") && name.endsWith("_GYRO")) {
    return String(Math.round(v));
  }
  if (Math.abs(v) > 0 && Math.abs(v) < 1e-3) {
    return v.toExponential(2) + "f";
  }
  return v.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".0") + "f";
}

function applyPatch(workspaceDir, carKey, patch, { dryRun = false } = {}) {
  const car = CAR_MAP[carKey];
  if (!car) throw new Error(`未知车型: ${carKey}`);
  const p = getFilePaths(workspaceDir);

  // Guardrails: reject known dangerous PID/config settings
  if (patch.defines) {
    if (patch.defines.GIMBAL_PITCH_MAX_TORQUE_NM > 7.0) throw new Error("GIMBAL_PITCH_MAX_TORQUE_NM 超过安全阈值 7.0 Nm");
    if (patch.defines.PITCH_MIN_ANGLE >= patch.defines.PITCH_MAX_ANGLE) throw new Error("PITCH_MIN_ANGLE 必须小于 PITCH_MAX_ANGLE");
  }

  const touched = [];
  const diffs = [];

  if (patch.activeBoard) {
    let rp = fs.readFileSync(p.robotParam, "utf8");
    const allMacros = Object.values(CAR_MAP).flatMap((c) => [c.chassisMacro, c.gimbalMacro, c.oneMacro]);
    const prevActive = allMacros.filter((bm) => new RegExp(`^[ \\t]*#define[ \\t]+${bm}\\b`, "m").test(rp));
    let rpNew = rp;
    for (const bm of allMacros) {
      const reActive = new RegExp(`^([ \\t]*)(?://[ \\t]*)?(#define[ \\t]+${bm}\\b.*)`, "m");
      rpNew = rpNew.replace(reActive, bm === patch.activeBoard ? `$1$2` : `$1// $2`);
    }
    if (rpNew !== rp) {
      touched.push(p.robotParam);
      diffs.push({
        file: "application/robot_param.h",
        macro: "ACTIVE_BOARD",
        oldValue: prevActive.join(", ") || "--",
        value: patch.activeBoard,
        deltaText: "切换目标板宏",
      });
      if (!dryRun) {
        saveBackup([p.robotParam], `board_${patch.activeBoard}`);
        fs.writeFileSync(p.robotParam, rpNew, "utf8");
      }
    }
  }

  if (patch.defines && Object.keys(patch.defines).length) {
    const rp = fs.readFileSync(p.robotParam, "utf8");
    const sec = findCarSection(rp, car.macro);
    let secText = rp.slice(sec.start, sec.end);
    const oldDefs = parseDefines(secText);
    for (const [k, v] of Object.entries(patch.defines)) {
      const fmt = formatFloatMacro(k, v);
      const next = replaceDefineInSection(secText, k, fmt);
      const oldRaw = oldDefs[k];
      const oldNum = Number(oldRaw);
      const newNum = Number(v);
      const delta = Number.isFinite(oldNum) && Number.isFinite(newNum) ? newNum - oldNum : null;
      const deltaText = delta !== null ? `${delta >= 0 ? "+" : ""}${delta.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".0")}` : "--";
      diffs.push({
        file: "application/robot_param.h",
        macro: k,
        oldValue: oldRaw !== undefined ? String(oldRaw) : "--",
        oldNum: Number.isFinite(oldNum) ? oldNum : null,
        value: fmt,
        newNum: Number.isFinite(newNum) ? newNum : null,
        delta,
        deltaText,
      });
      secText = next;
    }
    const rpNew = rp.slice(0, sec.start) + secText + rp.slice(sec.end);
    if (!dryRun && rpNew !== rp) {
      saveBackup([p.robotParam], `defines_${carKey}`);
      fs.writeFileSync(p.robotParam, rpNew, "utf8");
      touched.push(p.robotParam);
    }
  }

  if (patch.legCalib && Array.isArray(patch.legCalib) && patch.legCalib.length === 4) {
    const ch = fs.readFileSync(p.chassisC, "utf8");
    const sec = findCarSection(ch, car.macro, 0);
    let secText = ch.slice(sec.start, sec.end);
    const oldCalib = parseLegCalib(secText);
    const names = ["LF", "LB", "RB", "RF"];
    const body = patch.legCalib.map((leg, i) =>
      `    /* ${names[i]} */ {${leg.zero_deg >= 0 ? "+" : ""}${Number(leg.zero_deg).toFixed(2)}f, ${leg.hip_sign >= 0 ? "+" : ""}${leg.hip_sign}, ${leg.wheel_sign >= 0 ? "+" : ""}${leg.wheel_sign}},`
    ).join("\r\n");
    const reBlock = /(LEG_CALIB\[LEG_N\]\s*=\s*\{\s*)[\s\S]*?(\};)/;
    if (!reBlock.test(secText)) throw new Error("未找到 LEG_CALIB 块");
    secText = secText.replace(reBlock, `$1\r\n${body}\r\n$2`);
    for (let i = 0; i < 4; i++) {
      const oldZ = oldCalib[i]?.zero_deg;
      const newZ = Number(patch.legCalib[i].zero_deg);
      const d = Number.isFinite(oldZ) ? newZ - oldZ : null;
      diffs.push({
        file: "application/chassis/chassis.c",
        macro: `LEG_CALIB[${names[i]}]`,
        oldValue: Number.isFinite(oldZ) ? `${oldZ.toFixed(2)}°` : "--",
        value: `${newZ.toFixed(2)}°`,
        delta: d,
        deltaText: d !== null ? `${d >= 0 ? "+" : ""}${d.toFixed(2)}°` : "--",
      });
    }
    const chNew = ch.slice(0, sec.start) + secText + ch.slice(sec.end);
    if (!dryRun && chNew !== ch) {
      saveBackup([p.chassisC], `legcalib_${carKey}`);
      fs.writeFileSync(p.chassisC, chNew, "utf8");
      touched.push(p.chassisC);
    }
  }

  if (patch.tauArmTable && Array.isArray(patch.tauArmTable) && patch.tauArmTable.length === 4) {
    const cl = fs.readFileSync(p.chassisLeg, "utf8");
    const legSec = findCarSection(cl, car.macro, 0);
    const tauSec = findCarSection(cl, car.macro, legSec.end);
    let secText = cl.slice(tauSec.start, tauSec.end);
    const oldTau = parseTauArmTable(secText);
    const names = ["LF", "LB", "RB", "RF"];
    const body = patch.tauArmTable.map((arr, leg) => {
      const lines = [];
      for (let i = 0; i < arr.length; i += 5) {
        lines.push("        " + arr.slice(i, i + 5).map((v) => `${Number(v).toFixed(4).padStart(7)}f,`).join(" "));
      }
      return `    {   /* leg${leg} ${names[leg]} */\r\n${lines.join("\r\n")}\r\n    },`;
    }).join("\r\n");
    const reTau = /(static\s+const\s+float\s+TAU_ARM_TABLE\[LEG_N\]\[LEG_TABLE_N\]\s*=\s*\{\s*)[\s\S]*?(\};)/;
    if (!reTau.test(secText)) throw new Error("未找到 TAU_ARM_TABLE 块");
    secText = secText.replace(reTau, `$1\r\n${body}\r\n$2`);
    for (let leg = 0; leg < 4; leg++) {
      const oArr = oldTau[leg] || [];
      const nArr = patch.tauArmTable[leg] || [];
      let maxAbs = 0, sumDiff = 0;
      for (let k = 0; k < Math.min(oArr.length, nArr.length); k++) {
        const d = nArr[k] - oArr[k];
        sumDiff += d;
        if (Math.abs(d) > maxAbs) maxAbs = Math.abs(d);
      }
      const meanD = oArr.length ? sumDiff / oArr.length : 0;
      diffs.push({
        file: "application/chassis/chassis_leg.c",
        macro: `TAU_ARM[${names[leg]}]`,
        oldValue: oArr.length ? `${oArr[0].toFixed(3)}..${oArr[oArr.length - 1].toFixed(3)}` : "--",
        value: `${Number(nArr[0]).toFixed(3)}..${Number(nArr[nArr.length - 1]).toFixed(3)}`,
        delta: maxAbs,
        deltaText: oArr.length ? `max|Δ|=${maxAbs.toFixed(3)} Nm (均${meanD >= 0 ? "+" : ""}${meanD.toFixed(3)})` : "--",
      });
    }
    const clNew = cl.slice(0, tauSec.start) + secText + cl.slice(tauSec.end);
    if (!dryRun && clNew !== cl) {
      saveBackup([p.chassisLeg], `tauarm_${carKey}`);
      fs.writeFileSync(p.chassisLeg, clNew, "utf8");
      touched.push(p.chassisLeg);
    }
  }

  if (patch.legTable && Array.isArray(patch.legTable) && patch.legTable.length === 25) {
    const cl = fs.readFileSync(p.chassisLeg, "utf8");
    const legSec = findCarSection(cl, car.macro, 0);
    let secText = cl.slice(legSec.start, legSec.end);
    const oldLeg = parseLegTable(secText);
    const body = patch.legTable.map((r) =>
      `    {${Number(r.hip).toFixed(6)}f, ${Number(r.height).toFixed(6)}f, ${Number(r.r_eff).toFixed(6)}f},`
    ).join("\r\n");
    const reLeg = /(static\s+const\s+LegPoint\s+LEG_TABLE\[LEG_TABLE_N\]\s*=\s*\{\s*)[\s\S]*?(\};)/;
    if (!reLeg.test(secText)) throw new Error("未找到 LEG_TABLE 块");
    secText = secText.replace(reLeg, `$1\r\n${body}\r\n$2`);
    let maxDh = 0, maxDr = 0;
    for (let k = 0; k < Math.min(oldLeg.length, patch.legTable.length); k++) {
      maxDh = Math.max(maxDh, Math.abs(patch.legTable[k].height - oldLeg[k].height) * 1000);
      maxDr = Math.max(maxDr, Math.abs(patch.legTable[k].r_eff - oldLeg[k].r_eff) * 1000);
    }
    diffs.push({
      file: "application/chassis/chassis_leg.c",
      macro: "LEG_TABLE[25]",
      oldValue: oldLeg.length ? `h=${oldLeg[0].height.toFixed(4)}..${oldLeg[oldLeg.length - 1].height.toFixed(4)}m` : "--",
      value: `h=${Number(patch.legTable[0].height).toFixed(4)}..${Number(patch.legTable[24].height).toFixed(4)}m`,
      delta: Math.max(maxDh, maxDr),
      deltaText: oldLeg.length ? `max|Δh|=${maxDh.toFixed(2)}mm, max|Δr|=${maxDr.toFixed(2)}mm` : "--",
    });
    const clNew = cl.slice(0, legSec.start) + secText + cl.slice(legSec.end);
    if (!dryRun && clNew !== cl) {
      saveBackup([p.chassisLeg], `legtable_${carKey}`);
      fs.writeFileSync(p.chassisLeg, clNew, "utf8");
      touched.push(p.chassisLeg);
    }
  }

  return { ok: true, dryRun, touched, diffs };
}

function runCmakeBuild(workspaceDir, cmakeExe, onLine = null, extraToolDirs = ["C:\\Toolchain\\ninja", "C:\\Toolchain\\arm-none-eabi-14.3\\bin"]) {
  return new Promise((resolve, reject) => {
    const buildDir = path.join(workspaceDir, "build", "Debug");
    const args = fs.existsSync(path.join(buildDir, "build.ninja"))
      ? ["--build", buildDir]
      : ["--preset", "Debug"];
    const env = { ...process.env };
    const prepend = [path.dirname(cmakeExe), ...(extraToolDirs || [])].filter((d) => d && fs.existsSync(d));
    env.PATH = `${prepend.join(";")};${env.PATH || ""}`;

    const proc = spawn(cmakeExe, args, { cwd: workspaceDir, env, windowsHide: true });
    proc.on("error", (err) => reject(new Error(`无法启动 CMake (${cmakeExe}): ${err.message}`)));
    const lines = [];
    const onData = (chunk) => {
      for (const l of String(chunk).split(/\r?\n/)) {
        const t = l.trim();
        if (!t) continue;
        lines.push(t);
        if (onLine) onLine(t);
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("exit", (code) => {
      if (code === 0) resolve({ ok: true, lines });
      else reject(new Error(`CMake 编译失败 (exit=${code}):\n${lines.slice(-15).join("\n")}`));
    });
  });
}

// Locate the VS Code STM32Cube CMake extension (cube-cmake + cube CLI).
// The extension prepends these two directories to PATH; `cube-cmake` then forwards
// to the STM32Cube-provided CMake/Ninja/ARM-GCC bundles, matching VS Code's build.
function findVsCodeBuildTools() {
  const extensionsRoots = [
    ...(process.env.VSCODE_EXTENSIONS ? String(process.env.VSCODE_EXTENSIONS).split(path.delimiter) : []),
    path.join(os.homedir(), ".vscode", "extensions"),
    path.join(os.homedir(), ".vscode-insiders", "extensions"),
    path.join(os.homedir(), ".vscode-server", "extensions"),
  ].filter(Boolean);

  const findInExtension = (prefix, relCandidates) => {
    for (const root of extensionsRoots) {
      let entries = [];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      const dirs = entries
        .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
        .map((d) => path.join(root, d.name))
        .sort((a, b) => {
          try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
        });
      for (const dir of dirs) {
        for (const rel of relCandidates) {
          const cand = path.join(dir, rel);
          if (fs.existsSync(cand)) return cand;
        }
      }
    }
    return null;
  };

  const cubeExe = findInExtension("stmicroelectronics.stm32cube-ide-core-", [
    path.join("resources", "binaries", "win32", "x86_64", "cube.exe"),
  ]);
  const cubeCmakeExe = findInExtension("stmicroelectronics.stm32cube-ide-build-cmake-", [
    path.join("resources", "cube-cmake", "win32", "x86_64", "cube-cmake.exe"),
  ]);
  if (!cubeCmakeExe || !cubeExe) return null;
  return {
    cubeCmakeExe,
    cubeExe: cubeExe || null,
    cubeDir: cubeExe ? path.dirname(cubeExe) : null,
    cubeCmakeDir: path.dirname(cubeCmakeExe),
  };
}

// Run the same build command VS Code's STM32Cube extension uses:
//   cube-cmake --build <workspace>/build/Debug --
// Falls back to the configured cmake.exe only when the VS Code extension is absent.
function runVsCodeBuild(workspaceDir, { fallbackCmakeExe = null, extraToolDirs = [], onLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const buildDir = path.join(workspaceDir, "build", "Debug");
    const vsTools = findVsCodeBuildTools();
    let builder = "vscode-cube-cmake";
    let exe = null;
    let baseArgs = null;
    const prepend = [];

    if (vsTools) {
      if (vsTools.cubeDir) prepend.push(vsTools.cubeDir);
      prepend.push(vsTools.cubeCmakeDir);
      exe = vsTools.cubeCmakeExe;
      baseArgs = fs.existsSync(path.join(buildDir, "build.ninja"))
        ? ["--build", buildDir.replace(/\\/g, "/"), "--"]
        : ["--preset", "Debug"];
    } else if (fallbackCmakeExe && fs.existsSync(fallbackCmakeExe)) {
      builder = "cmake-fallback";
      if (onLine) onLine("[WARN] 未找到 VS Code STM32Cube 编译扩展，回退到 cmake 直接编译 build/Debug");
      prepend.push(path.dirname(fallbackCmakeExe), ...(extraToolDirs || []));
      exe = fallbackCmakeExe;
      baseArgs = fs.existsSync(path.join(buildDir, "build.ninja"))
        ? ["--build", buildDir]
        : ["--preset", "Debug"];
    } else {
      return reject(new Error("未找到 VS Code STM32Cube 编译扩展 (cube-cmake / cube.exe)，也未配置本机 cmake.exe。请确认已安装 VS Code 的 STM32CubeIDE 扩展，或在工具链设置中配置 cmake。"));
    }

    const env = { ...process.env };
    const validPrepend = prepend.filter((d) => d && fs.existsSync(d));
    env.PATH = `${validPrepend.join(";")}${validPrepend.length ? ";" : ""}${env.PATH || ""}`;

    const allLines = [];
    const steps = [];
    if (!fs.existsSync(path.join(buildDir, "build.ninja"))) steps.push(["--preset", "Debug"]);
    steps.push(baseArgs[0] === "--preset" ? ["--build", buildDir.replace(/\\/g, "/"), "--"] : baseArgs);

    const runStep = (args) => new Promise((stepResolve, stepReject) => {
      const proc = spawn(exe, args, { cwd: workspaceDir, env, windowsHide: true });
      proc.on("error", (err) => stepReject(new Error(`无法启动 VS Code 编译命令 (${exe}): ${err.message}`)));
      const bufs = { out: "", err: "" };
      const handle = (key) => (chunk) => {
        bufs[key] += String(chunk);
        let nl;
        while ((nl = bufs[key].indexOf("\n")) >= 0) {
          const raw = bufs[key].slice(0, nl).replace(/\r$/, "");
          bufs[key] = bufs[key].slice(nl + 1);
          if (!raw.trim()) continue;
          allLines.push(raw);
          if (onLine) onLine(raw);
        }
      };
      proc.stdout.on("data", handle("out"));
      proc.stderr.on("data", handle("err"));
      proc.on("exit", (code) => {
        for (const rem of [bufs.out.trim(), bufs.err.trim()]) {
          if (!rem) continue;
          allLines.push(rem);
          if (onLine) onLine(rem);
        }
        if (code === 0) stepResolve();
        else stepReject(new Error(`编译失败 (exit=${code}):\n${allLines.slice(-15).join("\n")}`));
      });
    });

    (async () => {
      for (const args of steps) {
        await runStep(args);
      }
      resolve({
        ok: true,
        builder,
        buildDir,
        command: `${exe} ${steps[steps.length - 1].join(" ")}`,
        lines: allLines,
      });
    })().catch(reject);
  });
}

module.exports = {
  CAR_MAP,
  readAllConfig,
  readGimbalMotorTypes,
  parseMotorTypeEnum,
  applyPatch,
  listBackups,
  rollbackBackup,
  runCmakeBuild,
  findVsCodeBuildTools,
  runVsCodeBuild,
  saveBackup,
};
