// Toolchain discovery, directory scanner, pre-build/flash readiness check,
// Windows folder picker, and safe (non-truncating) Windows PATH configurator.
"use strict";

const fs = require("fs");
const path = require("path");
const { execFile, execFileSync } = require("child_process");

const APP_ROOT_DIR = path.resolve(__dirname, "..");

const TOOL_SPECS = [
  {
    id: "cmake",
    configKey: "cmakeExe",
    configIsDir: false,
    exeName: "cmake.exe",
    labelZh: "CMake 构建工具",
    labelEn: "CMake",
    role: "build",
    roleLabelZh: "编译",
    roleLabelEn: "Build",
  },
  {
    id: "ninja",
    configKey: "ninjaDir",
    configIsDir: true,
    exeName: "ninja.exe",
    labelZh: "Ninja 构建器",
    labelEn: "Ninja",
    role: "build",
    roleLabelZh: "编译",
    roleLabelEn: "Build",
  },
  {
    id: "armGcc",
    configKey: "armGccExe",
    configIsDir: false,
    exeName: "arm-none-eabi-gcc.exe",
    labelZh: "ARM GCC 编译器",
    labelEn: "ARM GCC (gcc)",
    role: "build",
    roleLabelZh: "编译",
    roleLabelEn: "Build",
  },
  {
    id: "armGdb",
    configKey: "armGdbExe",
    configIsDir: false,
    exeName: "arm-none-eabi-gdb.exe",
    labelZh: "ARM GDB (ELF/DWARF)",
    labelEn: "ARM GDB (DWARF)",
    role: "elf",
    roleLabelZh: "解析/烧录",
    roleLabelEn: "ELF/Flash",
  },
  {
    id: "armNm",
    configKey: "armNmExe",
    configIsDir: false,
    exeName: "arm-none-eabi-nm.exe",
    labelZh: "ARM NM 符号工具",
    labelEn: "ARM NM (Symbols)",
    role: "elf",
    roleLabelZh: "解析/烧录",
    roleLabelEn: "ELF/Flash",
  },
  {
    id: "armReadelf",
    configKey: "armReadelfExe",
    configIsDir: false,
    exeName: "arm-none-eabi-readelf.exe",
    labelZh: "ARM ReadELF",
    labelEn: "ARM ReadELF",
    role: "elf",
    roleLabelZh: "解析/编译",
    roleLabelEn: "ELF/Build",
  },
  {
    id: "openocd",
    configKey: "openocdExe",
    configIsDir: false,
    exeName: "openocd.exe",
    labelZh: "OpenOCD 调试烧录器",
    labelEn: "OpenOCD",
    role: "flash",
    roleLabelZh: "烧录/SWD",
    roleLabelEn: "Flash/SWD",
  },
];

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "backups",
  "logs",
  "exports",
  "__pycache__",
  ".cache",
  ".gradle",
  ".vscode",
  ".idea",
  "$recycle.bin",
  "system volume information",
  "windows",
  "winsxs",
  "system32",
  "syswow64",
  "program files",
  "program files (x86)",
  "programdata",
  "appdata",
  "edge_profile",
  "elf_cache",
]);

function isExistingFile(p) {
  try {
    return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function normalizeDirKey(dirPath) {
  if (!dirPath) return "";
  return String(dirPath).trim().replace(/^"+|"+$/g, "").replace(/[\\/]+$/, "").toLowerCase();
}

function parseEnvPathList(rawPath) {
  if (!rawPath) return [];
  return String(rawPath)
    .split(";")
    .map((s) => s.trim().replace(/^"+|"+$/g, ""))
    .filter(Boolean);
}

// Safely append missing directories to a Windows PATH string while preserving
// existing entries, %VAR% tokens, and entries past setx's 1024-char limit.
function mergePathEntries(existingRaw, addDirs = []) {
  const current = parseEnvPathList(existingRaw);
  const seen = new Set(current.map(normalizeDirKey));
  const added = [];
  const next = [...current];
  for (const rawDir of addDirs || []) {
    const clean = String(rawDir || "").trim().replace(/^"+|"+$/g, "").replace(/[\\/]+$/, "");
    const key = normalizeDirKey(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(clean);
    added.push(clean);
  }
  return {
    added,
    nextList: next,
    nextRaw: next.join(";"),
  };
}

function resolveFromPathList(exeName, pathDirs) {
  const lower = exeName.toLowerCase();
  for (const dir of pathDirs) {
    if (!dir) continue;
    try {
      const cand = path.join(dir, exeName);
      if (isExistingFile(cand)) return cand;
      // Handle case differences or missing .exe hint gracefully
      if (!lower.endsWith(".exe")) {
        const candExe = path.join(dir, `${exeName}.exe`);
        if (isExistingFile(candExe)) return candExe;
      }
    } catch { /* ignore inaccessible dir */ }
  }
  return "";
}

function readWindowsRegistryPathSync() {
  if (process.platform !== "win32") {
    return { userRaw: process.env.PATH || "", machineRaw: "", supported: false };
  }
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$uKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)",
    "$mKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', $false)",
    "$uPath = if ($uKey) { $uKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { '' }",
    "$mPath = if ($mKey) { $mKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { '' }",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Write-Output (@{ userRaw = [string]$uPath; machineRaw = [string]$mPath } | ConvertTo-Json -Compress)",
  ].join("; ");
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { encoding: "utf8", timeout: 4000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
    const parsed = JSON.parse(out);
    return {
      userRaw: String(parsed.userRaw || ""),
      machineRaw: String(parsed.machineRaw || ""),
      supported: true,
    };
  } catch {
    return { userRaw: "", machineRaw: "", supported: false };
  }
}

function expandEnvStrings(raw) {
  if (!raw) return "";
  return String(raw).replace(/%([^%]+)%/g, (m, name) => {
    const hit = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase());
    return hit ? process.env[hit] : m;
  });
}

function scoreToolCandidate(toolId, fullPath, allByDir) {
  const norm = fullPath.replace(/\//g, "\\").toLowerCase();
  const dir = path.dirname(fullPath);
  const dirLower = dir.toLowerCase();
  const baseDirName = path.basename(dirLower);
  let score = 0;

  if (baseDirName === "bin") score += 40;
  if (norm.includes("share\\") || norm.includes("\\doc\\") || norm.includes("\\docs\\") || norm.includes("\\test")) score -= 45;
  if (norm.includes("\\mingw") && toolId === "openocd") score -= 5;

  if (toolId.startsWith("arm")) {
    const siblings = allByDir.get(dirLower) || new Set();
    let armPeerCount = 0;
    for (const exe of ["arm-none-eabi-gcc.exe", "arm-none-eabi-gdb.exe", "arm-none-eabi-nm.exe", "arm-none-eabi-readelf.exe"]) {
      if (siblings.has(exe)) armPeerCount++;
    }
    score += armPeerCount * 25;
  }

  if (toolId === "openocd") {
    const parent = path.dirname(dir);
    if (
      fs.existsSync(path.join(parent, "openocd", "scripts")) ||
      fs.existsSync(path.join(parent, "share", "openocd", "scripts")) ||
      fs.existsSync(path.join(parent, "scripts"))
    ) {
      score += 50;
    }
  }

  // Prefer shorter cleaner paths among equal matches
  score -= Math.min(20, Math.floor(norm.length / 20));
  return score;
}

// Fast bounded recursive directory scanner for local toolchain archives/folders.
// Async + hard time budget so a huge folder / stalled network share can never freeze the whole backend.
function emptyToolScan(rootDir = "", extra = {}) {
  return {
    rootDir,
    visitedDirs: 0,
    visitedFiles: 0,
    truncated: false,
    timedOut: false,
    elapsedMs: 0,
    isEmptyDir: true,
    found: Object.fromEntries(TOOL_SPECS.map((t) => [t.id, ""])),
    foundCount: 0,
    ...extra,
  };
}

async function scanDirectoryForToolchain(rootDir, { maxDepth = 5, maxDirs = 3000, maxMs = 10000 } = {}) {
  const startedAt = Date.now();
  const cleanRoot = String(rootDir || "").trim().replace(/^"+|"+$/g, "");
  if (!cleanRoot) return emptyToolScan();
  const resolvedRoot = path.resolve(cleanRoot);

  const work = (async () => {
    let st;
    try {
      st = await fs.promises.stat(cleanRoot);
    } catch (err) {
      if (err && err.code === "ENOENT") throw new Error(`目录不存在: ${cleanRoot}`);
      throw new Error(`无法访问目录 (${cleanRoot}): ${err.message}`);
    }
    if (!st.isDirectory()) throw new Error(`请选择文件夹而非文件: ${cleanRoot}`);

    let rootEntries;
    try {
      rootEntries = await fs.promises.readdir(cleanRoot, { withFileTypes: true });
    } catch (err) {
      throw new Error(`无法读取目录 (${cleanRoot}): ${err.message}`);
    }
    if (rootEntries.length === 0) {
      return emptyToolScan(resolvedRoot, { visitedDirs: 1, elapsedMs: Date.now() - startedAt });
    }

    const targetNames = new Map(TOOL_SPECS.map((t) => [t.exeName.toLowerCase(), t.id]));
    const candidatesByTool = new Map(TOOL_SPECS.map((t) => [t.id, []]));
    const exeSetByDir = new Map();
    let visitedDirs = 0;
    let visitedFiles = 0;
    let truncated = false;
    let timedOut = false;
    let entryCounter = 0;
    const deadline = startedAt + maxMs;
    const queue = [{ dir: resolvedRoot, depth: 0 }];

    while (queue.length > 0) {
      if (Date.now() > deadline) { truncated = true; timedOut = true; break; }
      if (visitedDirs >= maxDirs) { truncated = true; break; }
      const { dir, depth } = queue.shift();
      visitedDirs++;
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const dirLower = dir.toLowerCase();
      for (const ent of entries) {
        entryCounter++;
        if ((entryCounter & 127) === 0 && Date.now() > deadline) { truncated = true; timedOut = true; break; }
        if (ent.isSymbolicLink()) continue;
        const nameLower = ent.name.toLowerCase();
        if (ent.isFile()) {
          visitedFiles++;
          if (targetNames.has(nameLower)) {
            const full = path.join(dir, ent.name);
            const tId = targetNames.get(nameLower);
            candidatesByTool.get(tId).push(full);
            if (!exeSetByDir.has(dirLower)) exeSetByDir.set(dirLower, new Set());
            exeSetByDir.get(dirLower).add(nameLower);
          }
        } else if (ent.isDirectory() && depth < maxDepth) {
          if (IGNORED_SCAN_DIRS.has(nameLower)) continue;
          if (nameLower === "cmakefiles" || nameLower === "release" || nameLower === "debug") continue;
          queue.push({ dir: path.join(dir, ent.name), depth: depth + 1 });
        }
      }
      if (timedOut) break;
    }

    const found = {};
    for (const spec of TOOL_SPECS) {
      const cands = candidatesByTool.get(spec.id) || [];
      if (!cands.length) {
        found[spec.id] = "";
        continue;
      }
      cands.sort((a, b) => scoreToolCandidate(spec.id, b, exeSetByDir) - scoreToolCandidate(spec.id, a, exeSetByDir));
      found[spec.id] = cands[0];
    }

    return {
      rootDir: resolvedRoot,
      visitedDirs,
      visitedFiles,
      truncated,
      timedOut,
      elapsedMs: Date.now() - startedAt,
      isEmptyDir: visitedFiles === 0,
      found,
      foundCount: Object.values(found).filter(Boolean).length,
    };
  })();

  // Hard guard: even a stalled network share / blocked readdir cannot keep the RPC pending forever.
  const hardTimeoutMs = Math.max(1000, maxMs) + 2000;
  let timer = null;
  const hardTimeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(emptyToolScan(resolvedRoot, {
        truncated: true,
        timedOut: true,
        isEmptyDir: false,
        elapsedMs: Date.now() - startedAt,
        aborted: true,
      }));
    }, hardTimeoutMs);
    if (timer.unref) timer.unref();
  });
  try {
    return await Promise.race([work, hardTimeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getConfiguredExeForTool(config, spec) {
  if (!config) return "";
  if (spec.id === "armGcc") {
    const siblingSources = [config.armGdbExe, config.armNmExe, config.armReadelfExe].filter(Boolean);
    for (const s of siblingSources) {
      const cand = path.join(path.dirname(s), spec.exeName);
      if (isExistingFile(cand)) return cand;
    }
    return config.armGccExe || "";
  }
  if (!spec.configKey) return "";
  const val = config[spec.configKey];
  if (!val) return "";
  return spec.configIsDir ? path.join(val, spec.exeName) : val;
}

function getBundledExeForTool(spec) {
  const rels = [];
  if (spec.id === "openocd") {
    rels.push(path.join("bin", "tools", "openocd", "bin", "openocd.exe"));
    rels.push(path.join("bin", "tools", "openocd", "openocd.exe"));
  }
  if (spec.id === "armGcc" || spec.id === "armGdb" || spec.id === "armNm" || spec.id === "armReadelf") {
    rels.push(path.join("bin", "tools", "arm-none-eabi", "bin", spec.exeName));
  }
  for (const rel of rels) {
    const cand = path.join(APP_ROOT_DIR, rel);
    if (isExistingFile(cand)) return cand;
  }
  return "";
}

function inspectToolchain(config = {}, { includeRegistryPath = true, overridePaths = null } = {}) {
  const regPaths = includeRegistryPath ? readWindowsRegistryPathSync() : { userRaw: "", machineRaw: "", supported: false };
  const processDirs = parseEnvPathList(process.env.PATH || "");
  const userDirs = parseEnvPathList(expandEnvStrings(regPaths.userRaw));
  const machineDirs = parseEnvPathList(expandEnvStrings(regPaths.machineRaw));

  // Combined search path list for fallback discovery (process PATH + live Registry User/Machine PATH)
  const combinedPathDirs = [];
  const seenPath = new Set();
  for (const d of [...processDirs, ...userDirs, ...machineDirs]) {
    const k = normalizeDirKey(d);
    if (!k || seenPath.has(k)) continue;
    seenPath.add(k);
    combinedPathDirs.push(d);
  }

  const userDirSet = new Set(userDirs.map(normalizeDirKey));
  const machineDirSet = new Set(machineDirs.map(normalizeDirKey));
  const procDirSet = new Set(processDirs.map(normalizeDirKey));

  const tools = [];
  const missingByRole = { build: [], elf: [], flash: [] };
  const effectiveMap = {};

  for (const spec of TOOL_SPECS) {
    const ovPath = overridePaths && overridePaths[spec.id] ? String(overridePaths[spec.id]) : "";
    const configuredExe = getConfiguredExeForTool(config, spec);
    const bundledExe = getBundledExeForTool(spec);
    const ovExists = isExistingFile(ovPath);
    const bundledExists = isExistingFile(bundledExe);
    const cfgExists = isExistingFile(configuredExe);
    const pathExe = resolveFromPathList(spec.exeName, combinedPathDirs);
    const pathExists = isExistingFile(pathExe);

    let effectivePath = "";
    let source = "missing";
    if (ovExists) {
      effectivePath = ovPath;
      source = "scanned";
    } else if (bundledExists) {
      effectivePath = bundledExe;
      source = "bundled";
    } else if (cfgExists) {
      effectivePath = configuredExe;
      source = "config";
    } else if (pathExists) {
      effectivePath = pathExe;
      source = "path";
    }

    const found = Boolean(effectivePath);
    effectiveMap[spec.id] = effectivePath;
    const binDir = found ? path.dirname(effectivePath) : "";
    const dirKey = normalizeDirKey(binDir);
    const inUserPath = Boolean(dirKey && userDirSet.has(dirKey));
    const inMachinePath = Boolean(dirKey && machineDirSet.has(dirKey));
    const inProcessPath = Boolean(dirKey && procDirSet.has(dirKey));

    if (!found) missingByRole[spec.role].push(spec.id);

    tools.push({
      id: spec.id,
      exeName: spec.exeName,
      configKey: spec.configKey,
      configIsDir: spec.configIsDir,
      labelZh: spec.labelZh,
      labelEn: spec.labelEn,
      role: spec.role,
      roleLabelZh: spec.roleLabelZh,
      roleLabelEn: spec.roleLabelEn,
      found,
      source,
      configuredPath: configuredExe,
      configuredExists: cfgExists,
      pathMatch: pathExe,
      effectivePath,
      binDir,
      inUserPath,
      inMachinePath,
      inProcessPath,
      inAnyEnvPath: regPaths.supported ? (inUserPath || inMachinePath) : inProcessPath,
    });
  }

  const dirsMissingFromUserPath = [];
  const dirsMissingFromMachinePath = [];
  const seenUser = new Set();
  const seenMachine = new Set();
  for (const t of tools) {
    if (!t.found || !t.binDir || t.source === "bundled") continue;
    const k = normalizeDirKey(t.binDir);
    if (!t.inUserPath && !seenUser.has(k)) {
      seenUser.add(k);
      dirsMissingFromUserPath.push(t.binDir);
    }
    if (!t.inMachinePath && !seenMachine.has(k)) {
      seenMachine.add(k);
      dirsMissingFromMachinePath.push(t.binDir);
    }
  }

  const allFoundDirs = [];
  const seenAll = new Set();
  for (const t of tools) {
    if (!t.found || !t.binDir || t.source === "bundled") continue;
    const k = normalizeDirKey(t.binDir);
    if (!seenAll.has(k)) {
      seenAll.add(k);
      allFoundDirs.push(t.binDir);
    }
  }

  const missingBuildTools = tools.filter((t) => !t.found && (t.role === "build" || t.role === "elf"));
  const missingFlashTools = tools.filter((t) => !t.found && (t.id === "openocd" || t.id === "armGdb" || t.id === "armNm"));
  const missingAllTools = tools.filter((t) => !t.found);

  return {
    tools,
    effectiveMap,
    allFoundDirs,
    dirsMissingFromUserPath,
    dirsMissingFromMachinePath,
    missingBuildIds: missingBuildTools.map((t) => t.id),
    missingFlashIds: missingFlashTools.map((t) => t.id),
    missingAllIds: missingAllTools.map((t) => t.id),
    readyForElf: tools.filter((t) => t.id === "armGdb" || t.id === "armNm").every((t) => t.found),
    readyForObserve: tools.filter((t) => t.id === "openocd" || t.id === "armGdb" || t.id === "armNm").every((t) => t.found),
    readyForBuild: missingBuildTools.length === 0,
    readyForFlash: missingFlashTools.length === 0,
    readyForAll: missingAllTools.length === 0,
    configNeedsSync: tools.some((t) => t.configKey && t.found && t.source !== "bundled" && normalizeDirKey(t.effectivePath) !== normalizeDirKey(t.configuredPath)),
    registrySupported: regPaths.supported,
  };
}

function buildConfigPatchFromToolPaths(pathsById = {}) {
  const patch = {};
  for (const spec of TOOL_SPECS) {
    if (!spec.configKey) continue;
    const exePath = pathsById[spec.id];
    if (!isExistingFile(exePath)) continue;
    patch[spec.configKey] = spec.configIsDir ? path.dirname(exePath) : exePath;
  }
  return patch;
}

let activePickerChild = null;

function pickFolderDialog(initialDir = "") {
  if (process.platform !== "win32") {
    return Promise.resolve({ canceled: true, path: "", unsupported: true });
  }
  if (activePickerChild) {
    try { activePickerChild.kill(); } catch {}
    activePickerChild = null;
  }

  let validInit = initialDir && fs.existsSync(initialDir) ? path.resolve(initialDir) : "";
  if (!validInit && fs.existsSync(APP_ROOT_DIR)) validInit = APP_ROOT_DIR;
  const b64Init = Buffer.from(validInit, "utf8").toString("base64");
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$cs = @'
using System;
using System.Drawing;
using System.Windows.Forms;

public static class FolderPickerHost {
  public static string Pick(string initialDir, string title) {
    using (var owner = new Form()) {
      owner.TopMost = true;
      owner.ShowInTaskbar = false;
      owner.StartPosition = FormStartPosition.Manual;
      var wa = Screen.PrimaryScreen.WorkingArea;
      owner.Location = new Point(wa.Left + wa.Width / 2, wa.Top + wa.Height / 2);
      owner.Size = new Size(1, 1);
      owner.Opacity = 0.01;
      owner.FormBorderStyle = FormBorderStyle.None;
      owner.Show();
      owner.Activate();
      owner.BringToFront();
      try {
        using (var dlg = new FolderBrowserDialog()) {
          dlg.Description = title ?? "";
          dlg.ShowNewFolderButton = true;
          if (!string.IsNullOrEmpty(initialDir) && System.IO.Directory.Exists(initialDir)) dlg.SelectedPath = initialDir;
          var dr = dlg.ShowDialog(owner);
          return dr == DialogResult.OK ? dlg.SelectedPath : "";
        }
      } finally {
        owner.Close();
      }
    }
  }
}
'@
Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Windows.Forms,System.Drawing
$initStr = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Init}'))
$picked = [FolderPickerHost]::Pick($initStr, '选择工具链文件夹 - Jellyfish Tuner')
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if ([string]::IsNullOrWhiteSpace($picked)) {
  Write-Output (@{ canceled = $true; path = '' } | ConvertTo-Json -Compress)
} else {
  Write-Output (@{ canceled = $false; path = $picked } | ConvertTo-Json -Compress)
}
`;


  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const child = execFile(
      "powershell.exe",
      ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { encoding: "utf8", timeout: 120000, windowsHide: true },
      (err, stdout, stderr) => {
        if (activePickerChild === child) activePickerChild = null;
        if (err) {
          if (err.killed) return resolve({ canceled: true, path: "" });
          return reject(new Error(`无法打开系统文件夹选择对话框: ${stderr || err.message}`));
        }
        try {
          const line = String(stdout || "").trim().split(/\r?\n/).pop() || "{}";
          resolve(JSON.parse(line));
        } catch (parseErr) {
          reject(new Error(`文件夹选择结果解析失败: ${parseErr.message}`));
        }
      }
    );
    activePickerChild = child;
  });
}

function addDirsToWindowsPath(dirs = [], { scope = "user" } = {}) {
  const cleanDirs = (dirs || [])
    .map((d) => String(d || "").trim().replace(/^"+|"+$/g, "").replace(/[\\/]+$/, ""))
    .filter((d) => d && fs.existsSync(d));

  if (cleanDirs.length === 0) {
    return Promise.resolve({ ok: true, scope, added: [], skipped: true, message: "没有可写入的有效工具目录" });
  }

  // Always update current Node backend process PATH immediately
  const procMerged = mergePathEntries(process.env.PATH || "", cleanDirs);
  process.env.PATH = procMerged.nextRaw;

  if (process.platform !== "win32") {
    return Promise.resolve({ ok: true, scope, added: procMerged.added, processOnly: true });
  }

  const targetScope = scope === "machine" ? "machine" : "user";
  const b64Dirs = Buffer.from(JSON.stringify(cleanDirs), "utf8").toString("base64");

  const writeScript = [
    "$ErrorActionPreference = 'Stop'",
    `$dirsJson = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Dirs}'))`,
    "$addDirs = ConvertFrom-Json $dirsJson",
    targetScope === "machine"
      ? "$regRoot = [Microsoft.Win32.Registry]::LocalMachine; $subPath = 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'"
      : "$regRoot = [Microsoft.Win32.Registry]::CurrentUser; $subPath = 'Environment'",
    "$key = $regRoot.OpenSubKey($subPath, $true)",
    "if (-not $key) { throw 'Cannot open Windows Environment Registry Key for write.' }",
    "$rawPath = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    "$items = @()",
    "if ($rawPath) { $items = @($rawPath.Split(';') | ForEach-Object { $_.Trim().Trim('\"') } | Where-Object { $_ }) }",
    "$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)",
    "foreach ($it in $items) { [void]$seen.Add($it.TrimEnd('\\','/')) }",
    "$added = @()",
    "foreach ($d in $addDirs) { $c = ([string]$d).Trim().Trim('\"').TrimEnd('\\','/'); if ($c -and $seen.Add($c)) { $items += $c; $added += $c } }",
    "$newPath = ($items -join ';')",
    "$key.SetValue('Path', $newPath, [Microsoft.Win32.RegistryValueKind]::ExpandString)",
    "$key.Close()",
    "Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition '[DllImport(\"user32.dll\", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'",
    "$outPtr = [UIntPtr]::Zero",
    "[void][Win32.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 3000, [ref]$outPtr)",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Write-Output (@{ ok = $true; added = @($added); totalEntries = $items.Count } | ConvertTo-Json -Compress)",
  ].join("; ");

  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(writeScript, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { encoding: "utf8", timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) {
          try {
            const parsed = JSON.parse(String(stdout || "").trim().split(/\r?\n/).pop() || "{}");
            return resolve({
              ok: true,
              scope: targetScope,
              added: Array.isArray(parsed.added) ? parsed.added : (parsed.added ? [parsed.added] : []),
              totalEntries: parsed.totalEntries || 0,
            });
          } catch {
            return resolve({ ok: true, scope: targetScope, added: procMerged.added });
          }
        }
        const rawErr = `${stderr || ""} ${err.message || ""}`;
        if (targetScope === "machine") {
          // Any HKLM write failure (including localized Access Denied text) triggers one UAC retry.
          const tmpOut = path.join(process.env.TEMP || process.cwd(), `jft_env_${Date.now()}.json`);
          const elevatedBody = writeScript.replace(
            "Write-Output (@{ ok = $true; added = $added; totalEntries = $items.Count } | ConvertTo-Json -Compress)",
            `Set-Content -LiteralPath '${tmpOut.replace(/'/g, "''")}' -Encoding UTF8 -Value (@{ ok = $true; added = $added; totalEntries = $items.Count } | ConvertTo-Json -Compress)`
          );
          const elevEnc = Buffer.from(elevatedBody, "utf16le").toString("base64");
          const wrapCmd = `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${elevEnc}'; exit $p.ExitCode`;
          execFile(
            "powershell.exe",
            ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", wrapCmd],
            { encoding: "utf8", timeout: 60000, windowsHide: true },
            (uacErr) => {
              let resObj = { ok: true, scope: "machine", added: procMerged.added, elevated: true };
              let gotResult = false;
              if (fs.existsSync(tmpOut)) {
                try {
                  const raw = fs.readFileSync(tmpOut, "utf8").replace(/^\uFEFF/, "").trim();
                  const parsed = JSON.parse(raw);
                  resObj.added = Array.isArray(parsed.added) ? parsed.added : (parsed.added ? [parsed.added] : []);
                  resObj.totalEntries = parsed.totalEntries || 0;
                  gotResult = true;
                } catch {}
                try { fs.unlinkSync(tmpOut); } catch {}
              }
              if (uacErr || !gotResult) {
                return reject(new Error("写入系统环境变量需要管理员权限（可能已取消 UAC 授权或提权失败），请重试并在 UAC 弹窗中选择“是”，或改用【用户环境变量】。详细信息: " + rawErr.trim().slice(0, 300)));
              }
              resolve(resObj);
            }
          );
          return;
        }
        reject(new Error(`写入 Windows 环境变量失败: ${rawErr.trim()}`));
      }
    );
  });
}

module.exports = {
  TOOL_SPECS,
  parseEnvPathList,
  normalizeDirKey,
  mergePathEntries,
  scanDirectoryForToolchain,
  inspectToolchain,
  buildConfigPatchFromToolPaths,
  pickFolderDialog,
  addDirsToWindowsPath,
};
