// JellyCore HTTP + SSE + JSON-RPC server (zero external npm dependencies).
// Default engine = CoreEngine (portable Youth/Lite profile-driven SWD monitor).
// Full-mode backend APIs (calibrator, config_manager, serial/DM-IMU, GitHub/Git) are preserved
// behind a lazy legacy TunerEngine so future teammates can build Full-mode plugins/UIs without rewriting drivers.
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const {
  CoreEngine,
  listProfiles,
  loadProfileFromDisk,
  saveProfileToDisk,
  deleteProfileFromDisk,
} = require("./core_engine");
const { scanElfForProfile, validateProfile, pickElfFileDialog, TARGET_PRESETS } = require("./profile_scanner");
const { listOpenOcdProcesses, killAllOpenOcd, killOwnedOpenOcd } = require("./openocd_client");
const toolchainMgr = require("./toolchain_manager");

// Preserved Full-Mode backend modules (lazy-used only when a Full-Mode API is called)
const configMgr = require("./config_manager");
const dmImuProto = require("./dm_imu_protocol");
const { GitHubGitManager } = require("./github_manager");

const ROOT_DIR = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(ROOT_DIR, "data", "config.json");
const FRONTEND_DIR = path.join(ROOT_DIR, "frontend");
const EXPORT_DIR = path.join(ROOT_DIR, "exports");
const LOG_DIR = path.join(ROOT_DIR, "logs");
const LOG_FILE = path.join(LOG_DIR, "jellycore.log");
const SERIAL_BRIDGE_EXE = path.join(ROOT_DIR, "bin", "serial_bridge.exe");

function writeDiskLog(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1024 * 1024) {
      fs.renameSync(LOG_FILE, path.join(LOG_DIR, "jellycore.prev.log"));
    }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {}
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function parseCliArgs() {
  const args = process.argv.slice(2);
  const out = { port: 0, readyFile: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) out.port = Number(args[++i]) || 0;
    else if (args[i] === "--ready-file" && args[i + 1]) out.readyFile = args[++i];
  }
  return out;
}

function inspectToolchainForCore(config, opts = {}) {
  const insp = toolchainMgr.inspectToolchain(config, opts);
  insp.appRoot = ROOT_DIR;
  const vsTools = configMgr.findVsCodeBuildTools();
  const byId = new Map((insp.tools || []).map((t) => [t.id, t]));
  const found = (id) => Boolean(byId.get(id) && byId.get(id).found);
  insp.vscodeBuild = vsTools ? { found: true, cubeCmakeExe: vsTools.cubeCmakeExe, cubeExe: vsTools.cubeExe } : { found: false };
  insp.readyForElf = found("armGdb") && found("armNm");
  insp.missingObserveIds = ["openocd"].filter((id) => !found(id));
  insp.readyForObserve = insp.missingObserveIds.length === 0;
  insp.readyForFlash = insp.readyForObserve;
  insp.missingFlashIds = [...insp.missingObserveIds];
  insp.missingBuildIds = ["armGdb", "armNm"].filter((id) => !found(id));
  if (!(Boolean(vsTools) || found("cmake"))) insp.missingBuildIds.push("vscodeBuild");
  insp.readyForBuild = insp.missingBuildIds.length === 0;
  return insp;
}

function resolveAbsElf(p) {
  if (!p) return "";
  return path.isAbsolute(p) ? p : path.resolve(ROOT_DIR, p);
}

class SerialBridgeClient {
  constructor(onEvent) {
    this.proc = null;
    this.onEvent = onEvent;
    this.nextId = 1;
    this.pending = new Map();
    this.lineBuf = "";
    this.rxStreamBuf = Buffer.alloc(0);
    this.latestImu = { euler: null, accel: null, gyro: null, quat: null, config: null, lastAck: null, frameCount: 0, lastAt: 0 };
    this.portOpen = null;
  }

  _ensureStarted() {
    if (this.proc && !this.proc.killed) return;
    if (!fs.existsSync(SERIAL_BRIDGE_EXE)) throw new Error(`找不到串口桥程序: ${SERIAL_BRIDGE_EXE}`);
    this.proc = spawn(SERIAL_BRIDGE_EXE, [], { windowsHide: true });
    this.proc.stdout.on("data", (chunk) => {
      this.lineBuf += chunk.toString("utf8");
      let nl;
      while ((nl = this.lineBuf.indexOf("\n")) >= 0) {
        const line = this.lineBuf.slice(0, nl).trim();
        this.lineBuf = this.lineBuf.slice(nl + 1);
        if (!line) continue;
        try { this._handleMessage(JSON.parse(line)); } catch {}
      }
    });
    this.proc.on("exit", (code) => {
      this.portOpen = null;
      this.proc = null;
      for (const [, p] of this.pending) p.reject(new Error(`serial_bridge 退出 (code=${code})`));
      this.pending.clear();
      this.onEvent("serial_status", { open: false, port: null });
    });
  }

  _handleMessage(msg) {
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || "串口操作失败"));
      return;
    }
    if (msg.event === "rx" && msg.hex) {
      const chunk = Buffer.from(msg.hex, "hex");
      this.rxStreamBuf = Buffer.concat([this.rxStreamBuf, chunk]);
      const ack = dmImuProto.parseAckFrame(this.rxStreamBuf);
      if (ack) {
        this.latestImu.lastAck = { cmdId: ack.cmdId, ack: ack.ack, hex: ack.data.toString("hex"), ts: Date.now() };
        this.onEvent("serial_ack", this.latestImu.lastAck);
      }
      const parsed = dmImuProto.parseStreamFrames(this.rxStreamBuf);
      this.rxStreamBuf = parsed.rest.length > 2048 ? parsed.rest.subarray(parsed.rest.length - 512) : Buffer.from(parsed.rest);
      if (parsed.frames.length) {
        for (const f of parsed.frames) { this.latestImu[f.type] = f; this.latestImu.frameCount++; }
        this.latestImu.lastAt = Date.now();
        this.onEvent("serial_imu", this.latestImu);
      } else {
        this.onEvent("serial_rx", { hex: msg.hex, len: chunk.length });
      }
    } else if (msg.event === "closed") {
      this.portOpen = null;
      this.onEvent("serial_status", { open: false, port: null });
    }
  }

  request(cmdObj, timeoutMs = 4000) {
    this._ensureStarted();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`串口指令超时: ${cmdObj.cmd}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify({ id, ...cmdObj }) + "\n");
    });
  }

  async open(port, baud = 921600) {
    this.rxStreamBuf = Buffer.alloc(0);
    const res = await this.request({ cmd: "open", port, baud });
    this.portOpen = port;
    this.onEvent("serial_status", { open: true, port, baud });
    return res;
  }

  async close() {
    if (!this.proc) return { open: false };
    const res = await this.request({ cmd: "close" });
    this.portOpen = null;
    this.onEvent("serial_status", { open: false, port: null });
    return res;
  }

  async sendBuffer(buf) { return this.request({ cmd: "send", hex: Buffer.from(buf).toString("hex") }); }
  dispose() { if (this.proc) { try { this.proc.kill(); } catch {} this.proc = null; } }
}

function createServer({ coreEngine = null, engine = null, onShutdownRequest = null }) {
  const core = coreEngine || new CoreEngine(CONFIG_PATH);
  let legacyEngine = engine || null;
  let gitMgr = null;

  const getLegacyEngine = () => {
    if (!legacyEngine) {
      const { TunerEngine } = require("./calibrator");
      legacyEngine = new TunerEngine(CONFIG_PATH);
      legacyEngine.on("log", (entry) => broadcast("log", { ...entry, ts: Date.now() }));
      legacyEngine.on("progress", (prog) => broadcast("progress", prog));
      try { legacyEngine.refreshElf(); } catch {}
    }
    return legacyEngine;
  };
  const getGitMgr = () => {
    if (!gitMgr) {
      gitMgr = new GitHubGitManager(() => core.config.workspaceDir || ROOT_DIR, () => ROOT_DIR);
      gitMgr.initRestoreIfSaved().catch(() => {});
    }
    return gitMgr;
  };

  const sseClients = new Set();
  let lastTelemPush = 0;
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch {}
    }
  };

  core.on("telemetry", (snap) => {
    const now = Date.now();
    if (now - lastTelemPush >= 30) {
      lastTelemPush = now;
      broadcast("telemetry", snap);
    }
  });
  core.on("status", (st) => broadcast("status", st));
  core.on("log", (entry) => {
    writeDiskLog(`[${entry.src || "core"}:${entry.level || "info"}] ${entry.text}`);
    broadcast("log", { ...entry, ts: Date.now() });
  });

  const serial = new SerialBridgeClient((ev, data) => broadcast(ev, data));

  async function handleRpc(method, params = {}) {
    switch (method) {
      // ==================== JellyCore Minimal Youth APIs ====================
      case "status.get":
        return core.getStatus();

      case "probes.list":
        return core.refreshHardwareInventory();

      case "openocd.killAll": {
        const ok = killAllOpenOcd();
        core.refreshHardwareInventory();
        broadcast("status", core.getStatus());
        return { ok, openocdProcesses: listOpenOcdProcesses() };
      }

      case "connect":
        return core.connect(params);

      case "disconnect":
        await core.disconnect();
        return { ok: true };

      case "comm.runTest":
        return core.runCommTest(params.id, { timeoutMs: Number(params.timeoutMs || 1500) });

      // ==================== Zero-JS Robot Profile Wizard APIs ====================
      case "profile.list":
        return { profiles: listProfiles(), targetPresets: TARGET_PRESETS };

      case "profile.get":
        return loadProfileFromDisk(params.id);

      case "profile.save": {
        const saved = saveProfileToDisk(params.profile || params);
        if (params.select !== false) {
          core.selectProfile(saved.id, { save: true });
        } else {
          broadcast("status", core.getStatus());
        }
        return { ok: true, profile: saved, status: core.getStatus() };
      }

      case "profile.delete": {
        const res = deleteProfileFromDisk(params.id);
        if (core.profile?.id === params.id) {
          core.profile = null;
          const rest = listProfiles();
          if (rest[0]) core.selectProfile(rest[0].id, { save: true });
          else { core.saveConfig({ activeProfileId: null }); broadcast("status", core.getStatus()); }
        } else {
          broadcast("status", core.getStatus());
        }
        return { ...res, status: core.getStatus() };
      }

      case "profile.select":
        return core.selectProfile(params.id, { save: true });

      case "profile.browseElf":
        return pickElfFileDialog(params.initialDir || path.dirname(resolveAbsElf(core.profile?.elfPath || "")) || ROOT_DIR);

      case "profile.scanElf": {
        const abs = resolveAbsElf(params.elfPath);
        return scanElfForProfile(abs, core.getTools(), { force: Boolean(params.force) });
      }

      case "profile.validate": {
        const p = params.profile || core.profile;
        const abs = resolveAbsElf(p?.elfPath);
        return validateProfile({ ...p, elfPath: abs }, core.getTools());
      }

      // ==================== Toolchain & Preferences ====================
      case "toolchain.inspect":
        return inspectToolchainForCore(core.config, { includeRegistryPath: params.includeRegistryPath !== false });

      case "toolchain.browseFolder":
        return toolchainMgr.pickFolderDialog(params.initialDir || ROOT_DIR);

      case "toolchain.scan": {
        const scanDir = String(params.dir || "").trim() || ROOT_DIR;
        const scan = await toolchainMgr.scanDirectoryForToolchain(scanDir, { maxMs: Math.max(2000, Math.min(30000, Number(params.maxMs) || 10000)) });
        const mergedOverrides = { ...(params.existing || {}) };
        for (const [k, v] of Object.entries(scan.found)) { if (v) mergedOverrides[k] = v; }
        const inspected = inspectToolchainForCore(core.config, { includeRegistryPath: true, overridePaths: mergedOverrides });
        return { scan, inspected };
      }

      case "toolchain.applyConfig": {
        const patch = toolchainMgr.buildConfigPatchFromToolPaths(params.paths || {});
        if (Object.keys(patch).length > 0) {
          core.saveConfig(patch);
          if (core.profile?.id) { try { core.selectProfile(core.profile.id, { save: false }); } catch {} }
          broadcast("status", core.getStatus());
        }
        return { ok: true, savedPatch: patch, inspected: inspectToolchainForCore(core.config, { includeRegistryPath: true }) };
      }

      case "toolchain.addToPath": {
        const res = await toolchainMgr.addDirsToWindowsPath(params.dirs || [], { scope: params.scope || "user" });
        return { ...res, inspected: inspectToolchainForCore(core.config, { includeRegistryPath: true }) };
      }

      case "config.savePreferences": {
        const allowed = {};
        if (params.defaultLang === "zh" || params.defaultLang === "en") allowed.defaultLang = params.defaultLang;
        if (typeof params.startupConfigured === "boolean") allowed.startupConfigured = params.startupConfigured;
        if (Object.keys(allowed).length > 0) {
          core.saveConfig(allowed);
          broadcast("status", core.getStatus());
        }
        return core.getStatus();
      }

      case "export.csv": {
        fs.mkdirSync(EXPORT_DIR, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const safeName = String(params.filename || "jellycore").replace(/[^a-zA-Z0-9_-]/g, "_");
        const outPath = path.join(EXPORT_DIR, `${stamp}_${safeName}.csv`);
        fs.writeFileSync(outPath, String(params.csv || ""), "utf8");
        return { ok: true, path: outPath };
      }

      case "system.shutdown":
        if (onShutdownRequest) setTimeout(() => onShutdownRequest(), 100);
        return { ok: true };

      // ==================== Preserved Full-Mode Backend APIs (for future teammate development) ====================
      case "api.manifest":
        return {
          engineMode: "jellycore",
          youthApis: ["status.get", "probes.list", "openocd.killAll", "connect", "disconnect", "comm.runTest", "profile.*", "toolchain.*", "config.savePreferences", "export.csv", "system.shutdown"],
          preservedFullModeApis: [
            "config.save", "config.read", "config.dryRunPatch", "config.applyPatch", "config.backups.list", "config.backups.rollback",
            "elf.inspect", "build.run", "flash.run", "ram.write", "dm.calibCmd", "comm.dualTest", "comm.pcTest",
            "calib.pitchLimit.start", "calib.pitchLimit.stop", "calib.pitchGravity.start",
            "calib.chassisImuFlat", "calib.chassisLegZero", "calib.chassisTauArm.start", "calib.abort", "calib.swLegExtract",
            "serial.list", "serial.open", "serial.close", "serial.sendHex", "dmImu.cmd",
            "desktopTool.launch", "github.*", "git.*", "host.*",
          ],
        };

      case "config.save": {
        const leg = getLegacyEngine();
        leg.saveConfig(params);
        core.saveConfig(params);
        try { leg.refreshElf(); } catch {}
        return leg.getStatus();
      }
      case "config.read":
        return configMgr.readAllConfig(getLegacyEngine().config.workspaceDir, params.car || core.config.activeCar || "SENTRY");
      case "config.dryRunPatch":
        return configMgr.applyPatch(getLegacyEngine().config.workspaceDir, params.car || core.config.activeCar || "SENTRY", params.patch || {}, { dryRun: true });
      case "config.applyPatch":
        return configMgr.applyPatch(getLegacyEngine().config.workspaceDir, params.car || core.config.activeCar || "SENTRY", params.patch || {}, { dryRun: false });
      case "config.backups.list":
        return configMgr.listBackups();
      case "config.backups.rollback":
        return configMgr.rollbackBackup(params.backupId);
      case "elf.inspect":
        return getLegacyEngine().refreshElf();
      case "build.run": {
        const leg = getLegacyEngine();
        const tc = inspectToolchainForCore(leg.config, { includeRegistryPath: true });
        if (params.activeBoard) {
          configMgr.applyPatch(leg.config.workspaceDir, params.car || leg.config.activeCar || "SENTRY", { activeBoard: params.activeBoard });
        }
        return configMgr.runVsCodeBuild(leg.config.workspaceDir, {
          fallbackCmakeExe: tc.effectiveMap.cmake || leg.config.cmakeExe,
          extraToolDirs: [tc.effectiveMap.ninja ? path.dirname(tc.effectiveMap.ninja) : leg.config.ninjaDir].filter(Boolean),
          onLine: (line) => broadcast("build_line", { line }),
        });
      }
      case "flash.run":
        return getLegacyEngine().flashAndReconnect({
          probe: params.probe || null,
          speedKhz: Number(params.speedKhz || 4000),
          quirk: Boolean(params.quirk),
          reconnect: params.reconnect !== false,
          onProgress: (line) => broadcast("build_line", { line: `[Flash] ${line}` }),
        });
      case "dm.calibCmd":
        return getLegacyEngine().sendDmCalibCmd(params.board, Number(params.cmd));
      case "comm.dualTest":
        return getLegacyEngine().testDualBoardComm({ timeoutMs: Number(params.timeoutMs || 1200) });
      case "comm.pcTest":
        return getLegacyEngine().testPcComm({ timeoutMs: Number(params.timeoutMs || 1500) });
      case "ram.write":
        return getLegacyEngine().writeParamRam(params.key, params.value);
      case "calib.pitchLimit.start":
        return getLegacyEngine().startPitchLimitCapture();
      case "calib.pitchLimit.stop":
        return getLegacyEngine().stopPitchLimitCapture();
      case "calib.pitchGravity.start":
        return getLegacyEngine().runPitchGravitySweep(params);
      case "calib.chassisImuFlat":
        return getLegacyEngine().measureChassisImuFlat(params.durationMs || 1500);
      case "calib.chassisLegZero":
        return getLegacyEngine().captureChassisLegZero();
      case "calib.chassisTauArm.start":
        return getLegacyEngine().runChassisTauArmSweep(params);
      case "calib.abort":
        getLegacyEngine().abortActiveTask();
        return { ok: true };
      case "calib.swLegExtract":
        return getLegacyEngine().runSwLegTableExtract(params);

      case "serial.list":
        return serial.request({ cmd: "list" });
      case "serial.open":
        return serial.open(params.port, Number(params.baud || 921600));
      case "serial.close":
        return serial.close();
      case "serial.sendHex":
        return serial.sendBuffer(Buffer.from(String(params.hex || "").replace(/\s+/g, ""), "hex"));
      case "dmImu.cmd": {
        const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
        const send = (cmdId, arr = []) => serial.sendBuffer(dmImuProto.buildCommand(cmdId, Buffer.from(arr)));
        const action = params.action;
        if (action === "readConfig") {
          await send(dmImuProto.DM_CMD.MODE, [1]); await waitMs(80);
          await send(dmImuProto.DM_CMD.READ_CONFIG); await waitMs(120);
          await send(dmImuProto.DM_CMD.MODE, [0]);
          return { ok: true, config: serial.latestImu.config };
        }
        if (action === "configCan1M") {
          await send(dmImuProto.DM_CMD.MODE, [1]); await waitMs(80);
          await send(dmImuProto.DM_CMD.COM_TYPE, [2]); await waitMs(80);
          await send(dmImuProto.DM_CMD.CAN_BAUD, [0]); await waitMs(80);
          await send(dmImuProto.DM_CMD.OUTPUT_SWITCH, [4, 1]); await waitMs(80);
          await send(dmImuProto.DM_CMD.SAVE); await waitMs(180);
          await send(dmImuProto.DM_CMD.MODE, [0]);
          return { ok: true, config: serial.latestImu.config };
        }
        if (action === "gyroCal") {
          await send(dmImuProto.DM_CMD.MODE, [1]); await waitMs(80);
          await send(dmImuProto.DM_CMD.CALIBRATE_GYRO); await waitMs(3500);
          await send(dmImuProto.DM_CMD.MODE, [0]);
          return { ok: true };
        }
        if (action === "yawZero") { await send(dmImuProto.DM_CMD.YAW_ZERO); return { ok: true }; }
        if (action === "reboot") { await send(dmImuProto.DM_CMD.REBOOT); return { ok: true }; }
        throw new Error(`未知 DM-IMU 命令: ${action}`);
      }

      case "desktopTool.launch": {
        const exe = core.config.desktopTools && core.config.desktopTools[params.tool];
        if (!exe || !fs.existsSync(exe)) throw new Error(`找不到工具路径: ${exe}`);
        spawn(exe, [], { detached: true, stdio: "ignore" }).unref();
        return { ok: true, launched: exe };
      }

      case "github.status": {
        const gm = getGitMgr();
        await gm.initRestoreIfSaved();
        return { ...gm.getAuthStatus(), preview: await gm.getPreviewInfo() };
      }
      case "github.loginToken":
        return getGitMgr().loginWithToken(params.token, { remember: params.remember !== false, authMethod: "pat" });
      case "github.loginGcm":
        return getGitMgr().loginWithGcm({ browser: Boolean(params.browser), remember: params.remember !== false });
      case "github.logout":
        return getGitMgr().logout({ eraseSystemGcm: Boolean(params.eraseSystemGcm) });
      case "github.openExternal": {
        const u = String(params.url || "").trim();
        if (!/^https:\/\/github\.com(\/|$)/i.test(u)) throw new Error("仅允许打开 GitHub HTTPS 链接");
        spawn("rundll32.exe", ["url.dll,FileProtocolHandler", u], { detached: true, stdio: "ignore" }).unref();
        return { ok: true };
      }
      case "git.overview": return getGitMgr().getOverview(params);
      case "git.graph": return getGitMgr().getCommitGraph(params);
      case "git.commitDetail": return getGitMgr().getCommitDetail(params.hash, params.repoTarget);
      case "git.diff": return getGitMgr().getWorkingDiff(params);
      case "git.stage": return getGitMgr().stageFiles(params);
      case "git.unstage": return getGitMgr().unstageFiles(params);
      case "git.discard": return getGitMgr().discardFile(params);
      case "git.commit": return getGitMgr().commit(params);
      case "git.fetch": return getGitMgr().fetch(params);
      case "git.pull": return getGitMgr().pull(params);
      case "git.push": return getGitMgr().push(params);
      case "git.checkout": return getGitMgr().checkout(params);
      case "git.deleteBranch": return getGitMgr().deleteBranch(params);
      case "git.stash": return getGitMgr().stash(params);
      case "git.checkUpdate": return getGitMgr().checkBranchUpdate(params);
      case "host.checkUpdate": return getGitMgr().checkHostUpdate();
      case "host.pullAndRestart":
        return getGitMgr().pullHostUpdateAndPrepareRestart({
          autoStash: Boolean(params.autoStash),
          onWillRestart: () => { if (onShutdownRequest) setTimeout(() => onShutdownRequest(), 280); },
        });

      default:
        throw new Error(`未知 RPC 方法: ${method}`);
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");

    if (req.method === "GET" && reqUrl.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: status\ndata: ${JSON.stringify(core.getStatus())}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/rpc") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
      const method = body.method || "";
      const t0 = Date.now();
      if (method !== "status.get") writeDiskLog(`[RPC ->] ${method}`);
      try {
        const result = await handleRpc(method, body.params || {});
        if (method !== "status.get") writeDiskLog(`[RPC OK] ${method} (${Date.now() - t0}ms)`);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        writeDiskLog(`[RPC ERR] ${method} (${Date.now() - t0}ms): ${err.stack || err.message}`);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    let relPath = reqUrl.pathname === "/" ? "/index.html" : reqUrl.pathname;
    const safeRel = path.normalize(relPath).replace(/^(\.\.[/\\])+/, "");
    const filePath = path.join(FRONTEND_DIR, safeRel);
    if (!filePath.startsWith(FRONTEND_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(filePath).pipe(res);
  });

  return {
    server,
    core,
    serial,
    handleRpc,
    dispose: async () => {
      serial.dispose();
      await core.disconnect().catch(() => {});
      if (legacyEngine) {
        await legacyEngine.disconnect().catch(() => {});
        if (typeof legacyEngine.dispose === "function") legacyEngine.dispose();
      }
      killOwnedOpenOcd();
      core.dispose();
      server.close();
    },
  };
}

if (require.main === module) {
  const cli = parseCliArgs();
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    const exPath = path.join(ROOT_DIR, "config.example.json");
    if (fs.existsSync(exPath)) fs.copyFileSync(exPath, CONFIG_PATH);
  }
  const coreEngine = new CoreEngine(CONFIG_PATH);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(0), 2500).unref();
    await ctx.dispose();
    process.exit(0);
  };

  const ctx = createServer({ coreEngine, onShutdownRequest: shutdown });
  ctx.server.listen(cli.port, "127.0.0.1", () => {
    const addr = ctx.server.address();
    const url = `http://127.0.0.1:${addr.port}`;
    if (cli.readyFile) {
      fs.mkdirSync(path.dirname(cli.readyFile), { recursive: true });
      fs.writeFileSync(cli.readyFile, JSON.stringify({ port: addr.port, url, pid: process.pid }), "utf8");
    }
    console.log(`JFT_READY ${url}`);
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createServer };
