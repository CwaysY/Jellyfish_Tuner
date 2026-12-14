// Safe C/H configuration manager for application/robot_param.h, chassis_leg.c, chassis.c.
// Scopes edits strictly inside #if defined(ROBOT_CAR_<CAR>) blocks, saves backups before modifying, and runs CMake builds.
"use strict";

const fs = require("fs");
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

  return { car: carKey, activeBoards, defines: defs, legTable, tauArmTable, legCalib };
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

module.exports = {
  CAR_MAP,
  readAllConfig,
  applyPatch,
  listBackups,
  rollbackBackup,
  runCmakeBuild,
  saveBackup,
};
