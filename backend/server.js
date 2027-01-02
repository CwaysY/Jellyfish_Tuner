// Local HTTP + SSE + JSON-RPC server for Jellyfish Tuner (zero external npm dependencies).
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { TunerEngine } = require("./calibrator");
const { listProbes, listOpenOcdProcesses, killAllOpenOcd, killOwnedOpenOcd } = require("./openocd_client");
const configMgr = require("./config_manager");
const dmImuProto = require("./dm_imu_protocol");
const { GitHubGitManager } = require("./github_manager");
const toolchainMgr = require("./toolchain_manager");
const releaseUpdater = require("./release_updater");

const ROOT_DIR = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(ROOT_DIR, "data", "config.json");
const FRONTEND_DIR = path.join(ROOT_DIR, "frontend");
const EXPORT_DIR = path.join(ROOT_DIR, "exports");
const LOG_DIR = path.join(ROOT_DIR, "logs");
const LOG_FILE = path.join(LOG_DIR, "tuner.log");
const SERIAL_BRIDGE_EXE = path.join(ROOT_DIR, "bin", "serial_bridge.exe");

function writeDiskLog(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1024 * 1024) {
      fs.renameSync(LOG_FILE, path.join(LOG_DIR, "tuner.prev.log"));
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

function inspectToolchainWithContext(config, opts = {}) {
  const insp = toolchainMgr.inspectToolchain(config, opts);
  insp.appRoot = ROOT_DIR;
  const vsTools = configMgr.findVsCodeBuildTools();
  const byId = new Map((insp.tools || []).map((t) => [t.id, t]));
  const found = (id) => Boolean(byId.get(id) && byId.get(id).found);
  insp.vscodeBuild = vsTools ? {
    found: true,
    cubeCmakeExe: vsTools.cubeCmakeExe,
    cubeExe: vsTools.cubeExe,
  } : { found: false };
  insp.readyForElf = found("armGdb") && found("armNm");
  insp.missingObserveIds = ["openocd"].filter((id) => !found(id));
  insp.readyForObserve = insp.missingObserveIds.length === 0;
  insp.readyForFlash = insp.readyForObserve;
  insp.missingFlashIds = [...insp.missingObserveIds];
  const buildChainOk = Boolean(vsTools) || found("cmake");
  insp.missingBuildIds = ["armGdb", "armNm"].filter((id) => !found(id));
  if (!buildChainOk) insp.missingBuildIds.push("vscodeBuild");
  insp.readyForBuild = insp.missingBuildIds.length === 0;
  insp.buildChain = vsTools ? "vscode-cube-cmake" : (found("cmake") ? "cmake-fallback" : "missing");
  return insp;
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
    if (!fs.existsSync(SERIAL_BRIDGE_EXE)) {
      throw new Error(`找不到串口桥程序: ${SERIAL_BRIDGE_EXE}（请确认已完成编译）`);
    }
    this.proc = spawn(SERIAL_BRIDGE_EXE, [], { windowsHide: true });
    this.proc.stdout.on("data", (chunk) => {
      this.lineBuf += chunk.toString("utf8");
      let nl;
      while ((nl = this.lineBuf.indexOf("\n")) >= 0) {
        const line = this.lineBuf.slice(0, nl).trim();
        this.lineBuf = this.lineBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          this._handleMessage(msg);
        } catch (e) {
          this.onEvent("serial_log", { text: `[Bridge raw] ${line}` });
        }
      }
    });
    this.proc.stderr.on("data", (chunk) => {
      this.onEvent("serial_log", { text: chunk.toString("utf8").trim(), level: "warn" });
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
      // Try parsing ACK frames
      const ack = dmImuProto.parseAckFrame(this.rxStreamBuf);
      if (ack) {
        this.latestImu.lastAck = {
          cmdId: ack.cmdId,
          ack: ack.ack,
          hex: ack.data.toString("hex"),
          ts: Date.now(),
        };
        if (ack.cmdId === dmImuProto.DM_CMD.READ_CONFIG && ack.data.length === 22) {
          const b = ack.data;
          this.latestImu.config = {
            accelEnabled: b[0] !== 0,
            gyroEnabled: b[1] !== 0,
            eulerEnabled: b[2] !== 0,
            quatEnabled: b[3] !== 0,
            canEnabled: b[4] !== 0,
            comType: ["USB", "RS485", "CAN"][b[5]] || String(b[5]),
            intervalMs: b.readUInt16LE(6),
            tempControl: b[8] !== 0,
            targetTemp: b[9],
            slaveId: b.readUInt16LE(10),
            masterId: b.readUInt16LE(12),
            canBaudIndex: b[14],
            mode: ["normal", "setting", "update", "admin"][b[16]] || String(b[16]),
          };
        }
        this.onEvent("serial_ack", this.latestImu.lastAck);
      }

      const parsed = dmImuProto.parseStreamFrames(this.rxStreamBuf);
      this.rxStreamBuf = parsed.rest.length > 2048 ? parsed.rest.subarray(parsed.rest.length - 512) : Buffer.from(parsed.rest);
      if (parsed.frames.length) {
        for (const f of parsed.frames) {
          this.latestImu[f.type] = f;
          this.latestImu.frameCount++;
        }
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
    this.latestImu = { euler: null, accel: null, gyro: null, quat: null, config: null, lastAck: null, frameCount: 0, lastAt: 0 };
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

  async sendBuffer(buf) {
    return this.request({ cmd: "send", hex: Buffer.from(buf).toString("hex") });
  }

  dispose() {
    if (this.proc) {
      try { this.proc.kill(); } catch {}
      this.proc = null;
    }
  }
}

function createServer({ engine, onShutdownRequest = null }) {
  const sseClients = new Set();
  let lastTelemPush = 0;

  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch {}
    }
  };

  engine.on("telemetry", (snap) => {
    const now = Date.now();
    if (now - lastTelemPush >= 30) { // ~33Hz cap to keep WebView2 butter smooth
      lastTelemPush = now;
      broadcast("telemetry", snap);
    }
  });
  engine.on("status", (st) => broadcast("status", st));
  engine.on("log", (entry) => {
    writeDiskLog(`[${entry.src || "app"}:${entry.level || "info"}] ${entry.text}`);
    broadcast("log", { ...entry, ts: Date.now() });
  });
  engine.on("progress", (prog) => broadcast("progress", prog));
  engine.on("id_audit", (audit) => broadcast("id_audit", audit));

  const serial = new SerialBridgeClient((ev, data) => broadcast(ev, data));
  const gitMgr = new GitHubGitManager(() => engine.config.workspaceDir, () => ROOT_DIR);
  gitMgr.initRestoreIfSaved().catch(() => {});

  async function handleRpc(method, params = {}) {
    switch (method) {
      case "status.get":
        engine.checkElfFileChanged(false);
        return { ...engine.getStatus(), serialOpen: serial.portOpen, latestImu: serial.latestImu };

      case "probes.list":
        return engine.refreshHardwareInventory();

      case "openocd.killAll": {
        const ok = killAllOpenOcd();
        engine.refreshHardwareInventory();
        broadcast("status", engine.getStatus());
        return { ok, openocdProcesses: engine.cachedOpenOcdProcs };
      }

      case "toolchain.inspect":
        return inspectToolchainWithContext(engine.config, { includeRegistryPath: params.includeRegistryPath !== false });

      case "toolchain.browseFolder":
        return toolchainMgr.pickFolderDialog(params.initialDir || ROOT_DIR);

      case "toolchain.scan": {
        const scanDir = String(params.dir || "").trim() || ROOT_DIR;
        const maxMs = Math.max(2000, Math.min(30000, Number(params.maxMs) || 10000));
        const scan = await toolchainMgr.scanDirectoryForToolchain(scanDir, { maxMs });
        const mergedOverrides = { ...(params.existing || {}) };
        for (const [k, v] of Object.entries(scan.found)) {
          if (v) mergedOverrides[k] = v;
        }
        const inspected = inspectToolchainWithContext(engine.config, {
          includeRegistryPath: true,
          overridePaths: mergedOverrides,
        });
        return { scan, inspected };
      }

      case "toolchain.applyConfig": {
        const patch = toolchainMgr.buildConfigPatchFromToolPaths(params.paths || {});
        if (Object.keys(patch).length > 0) {
          engine.saveConfig(patch);
          try { engine.refreshElf(); } catch {}
          broadcast("status", engine.getStatus());
        }
        return {
          ok: true,
          savedPatch: patch,
          inspected: inspectToolchainWithContext(engine.config, { includeRegistryPath: true }),
        };
      }

      case "toolchain.addToPath": {
        const res = await toolchainMgr.addDirsToWindowsPath(params.dirs || [], { scope: params.scope || "user" });
        const inspected = inspectToolchainWithContext(engine.config, { includeRegistryPath: true });
        return { ...res, inspected };
      }

      case "config.save": {
        engine.saveConfig(params);
        engine.refreshElf();
        broadcast("status", engine.getStatus());
        return engine.getStatus();
      }

      case "config.savePreferences": {
        // Persists lightweight UI/startup preferences without requiring a valid workspace or ELF.
        const allowed = {};
        if (params.defaultUiMode === "full" || params.defaultUiMode === "youth") {
          allowed.defaultUiMode = params.defaultUiMode;
        }
        if (params.defaultLang === "zh" || params.defaultLang === "en") {
          allowed.defaultLang = params.defaultLang;
        }
        if (typeof params.skipGitHubLogin === "boolean") {
          allowed.skipGitHubLogin = params.skipGitHubLogin;
        }
        if (typeof params.startupConfigured === "boolean") {
          allowed.startupConfigured = params.startupConfigured;
        }
        if (typeof params.openGitHubOnStart === "boolean") {
          allowed.openGitHubOnStart = params.openGitHubOnStart;
        }
        if (typeof params.skippedReleaseTag === "string") {
          allowed.skippedReleaseTag = params.skippedReleaseTag.trim().slice(0, 64);
        }
        if (Object.keys(allowed).length > 0) {
          engine.saveConfig(allowed);
          broadcast("status", engine.getStatus());
        }
        return engine.getStatus();
      }

      case "config.read":
        return configMgr.readAllConfig(engine.config.workspaceDir, params.car || engine.config.activeCar || "SENTRY");

      case "config.dryRunPatch":
        return configMgr.applyPatch(engine.config.workspaceDir, params.car || engine.config.activeCar || "SENTRY", params.patch || {}, { dryRun: true });

      case "config.applyPatch": {
        const res = configMgr.applyPatch(engine.config.workspaceDir, params.car || engine.config.activeCar || "SENTRY", params.patch || {}, { dryRun: false });
        broadcast("status", engine.getStatus());
        return res;
      }

      case "config.backups.list":
        return configMgr.listBackups();

      case "config.backups.rollback": {
        const res = configMgr.rollbackBackup(params.backupId);
        broadcast("status", engine.getStatus());
        return res;
      }

      case "elf.inspect": {
        const elf = engine.refreshElf();
        broadcast("status", engine.getStatus());
        return elf;
      }

      case "build.run": {
        const tc = inspectToolchainWithContext(engine.config, { includeRegistryPath: true });
        if (tc.configNeedsSync) {
          const syncPatch = toolchainMgr.buildConfigPatchFromToolPaths(tc.effectiveMap);
          if (Object.keys(syncPatch).length > 0) engine.saveConfig(syncPatch);
        }
        if (params.activeBoard) {
          configMgr.applyPatch(engine.config.workspaceDir, params.car || engine.config.activeCar || "SENTRY", { activeBoard: params.activeBoard });
        }
        const extraDirs = [
          tc.effectiveMap.ninja ? path.dirname(tc.effectiveMap.ninja) : engine.config.ninjaDir,
          tc.effectiveMap.armGcc ? path.dirname(tc.effectiveMap.armGcc) : path.dirname(engine.config.armGdbExe || ""),
        ].filter(Boolean);
        const res = await configMgr.runVsCodeBuild(engine.config.workspaceDir, {
          fallbackCmakeExe: tc.effectiveMap.cmake || engine.config.cmakeExe,
          extraToolDirs: extraDirs,
          onLine: (line) => {
            writeDiskLog(`[build] ${line}`);
            broadcast("build_line", { line });
          },
        });
        let elfWarning = null;
        try {
          engine.refreshElf();
        } catch (elfErr) {
          elfWarning = elfErr.message;
          writeDiskLog(`[build] WARN ${elfWarning}`);
          broadcast("build_line", { line: `[WARN] ${elfWarning}` });
        }
        broadcast("status", engine.getStatus());
        return { ...res, elfInfo: engine.elfInfo?.fwIdentity || null, elfWarning };
      }

      case "flash.run": {
        const tc = inspectToolchainWithContext(engine.config, { includeRegistryPath: true });
        if (!tc.readyForFlash) {
          const byId = new Map(tc.tools.map((t) => [t.id, t]));
          const miss = tc.missingFlashIds.map((id) => (byId.get(id) && byId.get(id).exeName) || id).join(", ");
          writeDiskLog(`[flash] WARN 工具链缺少 (${miss})，仍尝试烧录`);
          broadcast("build_line", { line: `[WARN] 工具链缺少 (${miss})，仍尝试烧录` });
        }
        if (tc.configNeedsSync) {
          const syncPatch = toolchainMgr.buildConfigPatchFromToolPaths(tc.effectiveMap);
          if (Object.keys(syncPatch).length > 0) engine.saveConfig(syncPatch);
        }
        const res = await engine.flashAndReconnect({
          probe: params.probe || null,
          speedKhz: Number(params.speedKhz || 4000),
          quirk: Boolean(params.quirk),
          reconnect: params.reconnect !== false,
          onProgress: (line) => {
            writeDiskLog(`[flash] ${line}`);
            broadcast("build_line", { line: `[Flash] ${line}` });
          },
        });
        broadcast("status", engine.getStatus());
        return res;
      }

      case "connect":
        return engine.connect(params);

      case "disconnect":
        await engine.disconnect();
        return { ok: true };

      case "dm.calibCmd":
        return engine.sendDmCalibCmd(params.board, Number(params.cmd));

      case "comm.dualTest":
        return engine.testDualBoardComm({ timeoutMs: Number(params.timeoutMs || 1200) });

      case "comm.pcTest":
        return engine.testPcComm({ timeoutMs: Number(params.timeoutMs || 1500) });

      case "canId.audit": {
        const audit = await engine.refreshCanIdAudit({
          forceStatic: true,
          forceRuntime: Boolean(engine.connected),
          pollRtt: Boolean(engine.connected),
        });
        broadcast("status", engine.getStatus());
        return audit;
      }

      case "rtt.clear": {
        const audit = engine.clearRttLogs();
        broadcast("status", engine.getStatus());
        return audit;
      }

      case "ram.write":
        return engine.writeParamRam(params.key, params.value);

      case "calib.pitchLimit.start":
        return engine.startPitchLimitCapture();

      case "calib.pitchLimit.stop":
        return engine.stopPitchLimitCapture();

      case "calib.pitchGravity.start":
        return engine.runPitchGravitySweep(params);

      case "calib.chassisImuFlat":
        return engine.measureChassisImuFlat(params.durationMs || 1500);

      case "calib.chassisLegZero":
        return engine.captureChassisLegZero();

      case "calib.chassisTauArm.start":
        return engine.runChassisTauArmSweep(params);

      case "calib.abort":
        engine.abortActiveTask();
        return { ok: true };

      case "calib.swLegExtract":
        return engine.runSwLegTableExtract({
          swDir: params.swDir || engine.config.swDefaultDir,
          analyticalOnly: Boolean(params.analyticalOnly),
        });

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
          await send(dmImuProto.DM_CMD.MODE, [1]);
          await waitMs(80);
          await send(dmImuProto.DM_CMD.READ_CONFIG);
          await waitMs(120);
          await send(dmImuProto.DM_CMD.MODE, [0]);
          return { ok: true, config: serial.latestImu.config };
        }
        if (action === "configCan1M") {
          await send(dmImuProto.DM_CMD.MODE, [1]); await waitMs(80);
          await send(dmImuProto.DM_CMD.COM_TYPE, [2]); await waitMs(80);      // 2 = CAN
          await send(dmImuProto.DM_CMD.CAN_BAUD, [0]); await waitMs(80);      // 0 = 1Mbps
          await send(dmImuProto.DM_CMD.OUTPUT_SWITCH, [4, 1]); await waitMs(80); // CAN output on
          await send(dmImuProto.DM_CMD.SAVE); await waitMs(180);
          await send(dmImuProto.DM_CMD.READ_CONFIG); await waitMs(100);
          await send(dmImuProto.DM_CMD.MODE, [0]);
          return { ok: true, config: serial.latestImu.config };
        }
        if (action === "gyroCal") {
          await send(dmImuProto.DM_CMD.MODE, [1]); await waitMs(80);
          await send(dmImuProto.DM_CMD.CALIBRATE_GYRO); await waitMs(3500);
          await send(dmImuProto.DM_CMD.MODE, [0]);
          return { ok: true };
        }
        if (action === "yawZero") {
          await send(dmImuProto.DM_CMD.YAW_ZERO);
          return { ok: true };
        }
        if (action === "reboot") {
          await send(dmImuProto.DM_CMD.REBOOT);
          return { ok: true };
        }
        throw new Error(`未知 DM-IMU 命令: ${action}`);
      }

      case "desktopTool.launch": {
        const key = params.tool;
        const exe = engine.config.desktopTools && engine.config.desktopTools[key];
        if (!exe || !fs.existsSync(exe)) throw new Error(`找不到工具路径: ${exe}`);
        spawn(exe, [], { detached: true, stdio: "ignore" }).unref();
        return { ok: true, launched: exe };
      }

      case "export.csv": {
        fs.mkdirSync(EXPORT_DIR, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const safeName = String(params.filename || "calib").replace(/[^a-zA-Z0-9_-]/g, "_");
        const outPath = path.join(EXPORT_DIR, `${stamp}_${safeName}.csv`);
        fs.writeFileSync(outPath, String(params.csv || ""), "utf8");
        return { ok: true, path: outPath };
      }

      // ==================== GitHub Auth & VS Code Source Control / GitLens ====================
      case "github.status": {
        await gitMgr.initRestoreIfSaved();
        return { ...gitMgr.getAuthStatus(), preview: await gitMgr.getPreviewInfo() };
      }
      case "github.loginToken":
        return gitMgr.loginWithToken(params.token, { remember: params.remember !== false, authMethod: "pat" });
      case "github.loginGcm":
        return gitMgr.loginWithGcm({ browser: Boolean(params.browser), remember: params.remember !== false });
      case "github.logout":
        return gitMgr.logout({ eraseSystemGcm: Boolean(params.eraseSystemGcm) });
      case "github.openExternal": {
        const u = String(params.url || "").trim();
        if (!/^https:\/\/github\.com(\/|$)/i.test(u)) throw new Error("仅允许打开 GitHub HTTPS 链接");
        spawn("rundll32.exe", ["url.dll,FileProtocolHandler", u], { detached: true, stdio: "ignore" }).unref();
        return { ok: true };
      }
      case "git.overview":
        return gitMgr.getOverview({ repoTarget: params.repoTarget, forceGithubRefresh: Boolean(params.forceGithubRefresh) });
      case "git.graph":
        return gitMgr.getCommitGraph(params);
      case "git.commitDetail":
        return gitMgr.getCommitDetail(params.hash, params.repoTarget);
      case "git.diff":
        return gitMgr.getWorkingDiff(params);
      case "git.stage":
        return gitMgr.stageFiles(params);
      case "git.unstage":
        return gitMgr.unstageFiles(params);
      case "git.discard":
        return gitMgr.discardFile(params);
      case "git.commit":
        return gitMgr.commit(params);
      case "git.fetch":
        return gitMgr.fetch(params);
      case "git.pull":
        return gitMgr.pull(params);
      case "git.push":
        return gitMgr.push(params);
      case "git.checkout":
        return gitMgr.checkout(params);
      case "git.deleteBranch":
        return gitMgr.deleteBranch(params);
      case "git.stash":
        return gitMgr.stash(params);
      case "git.checkUpdate":
        return gitMgr.checkBranchUpdate(params);
      case "host.checkUpdate":
        return gitMgr.checkHostUpdate();
      case "release.checkUpdate": {
        let curVer = "0.0.0";
        try { curVer = fs.readFileSync(path.join(ROOT_DIR, "VERSION"), "utf8").trim(); } catch {}
        return releaseUpdater.checkLatestRelease({
          currentVersion: curVer,
          rootDir: ROOT_DIR,
        });
      }
      case "release.downloadAndApply":
        return releaseUpdater.downloadAndApplyReleaseUpdate({
          rootDir: ROOT_DIR,
          tag: params.tag,
          zipName: params.zipName || "",
          mode: params.mode === "direct" ? "direct" : "mirror",
          onProgress: (p) => broadcast("release_update_progress", p),
          onWillRestart: () => {
            if (onShutdownRequest) setTimeout(() => onShutdownRequest(), 320);
          },
        });
      case "release.openUrl": {
        const u = String(params.url || "").trim();
        if (!releaseUpdater.isAllowedExternalReleaseUrl(u)) throw new Error("仅允许打开 GitHub 或内置镜像的 HTTPS 发布链接");
        spawn("rundll32.exe", ["url.dll,FileProtocolHandler", u], { detached: true, stdio: "ignore" }).unref();
        return { ok: true };
      }
      case "host.pullAndRestart":
        return gitMgr.pullHostUpdateAndPrepareRestart({
          autoStash: Boolean(params.autoStash),
          onWillRestart: () => {
            if (onShutdownRequest) setTimeout(() => onShutdownRequest(), 280);
          },
        });

      case "system.shutdown": {
        if (onShutdownRequest) setTimeout(() => onShutdownRequest(), 100);
        return { ok: true };
      }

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
      res.write(`event: status\ndata: ${JSON.stringify(engine.getStatus())}\n\n`);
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

    // Serve static frontend files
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
    serial,
    handleRpc,
    dispose: async () => {
      serial.dispose();
      await engine.disconnect().catch(() => {});
      killOwnedOpenOcd();
      if (typeof engine.dispose === "function") engine.dispose();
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
  const engine = new TunerEngine(CONFIG_PATH);
  try { engine.refreshElf(); } catch {}

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(0), 2500).unref();
    await ctx.dispose();
    process.exit(0);
  };

  const ctx = createServer({ engine, onShutdownRequest: shutdown });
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
