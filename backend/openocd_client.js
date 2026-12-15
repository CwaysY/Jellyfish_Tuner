// Standalone xPack OpenOCD 0.12 manager + Tcl client (6666) + probe inventory + Flash programmer.
// Handles probe discovery, mutual-exclusion checks, CMSIS-DAP quirk fallback, queued memory R/W, and clean shutdown.
"use strict";

const net = require("net");
const path = require("path");
const fs = require("fs");
const { spawn, execFileSync, spawnSync } = require("child_process");

const TCL_EOF = Buffer.from([0x1a]);
const SERIAL_BRIDGE_EXE = path.join(__dirname, "..", "bin", "serial_bridge.exe");
const PNP_QUERY_TIMEOUT_MS = 15000;
const BRIDGE_PROBE_TIMEOUT_MS = 8000;

// Known USB debug-probe vendors (whole VID) and specific VID:PID pairs.
// Kept broad so different DAP-Link / CMSIS-DAP / ST-Link / J-Link / WCH-Link boards are recognized.
const KNOWN_PROBE_VIDS = new Set(["1366", "FAED", "0D28", "C251"]);
const KNOWN_PROBE_VID_PIDS = new Set([
  "0483:3748", "0483:374B", "0483:374D", "0483:374E", "0483:374F",
  "0483:3752", "0483:3753", "0483:3754", "0483:3755", "0483:3757",
  "1A86:8010", "1A86:8012",
  "1D50:6017", "1D50:6018",
  "03EB:2111", "03EB:2141",
  "1FC9:0090", "1FC9:0143",
  "2E3C:0001", "0C45:0001", "0416:0001",
]);
const PROBE_NAME_RE = /CMSIS[- _]?DAP|DAP[- ]?Link|DAPLink|ST[- ]?Link|J[- ]?Link|WCH[- ]?Link|Horco|Debug[- ]?Probe|SWD|OpenOCD|Black[- ]?Magic|XDS110|FT2232|FT232H|调试器|仿真器/i;
const PORTS_CLASS_GUID = "4D36E978-E325-11CE-BFC1-08002BE10318";
const WINUSB_CLASS_GUID = "88BAE032-5A81-49F0-BC3D-A4FF138216D6";

function friendlyProbeLabel(vid, pid, family) {
  const key = `${vid}:${pid}`;
  if (key === "FAED:4870") return "Horco CMSIS-DAP v2";
  if (key === "0D28:0204") return "DAPLink CMSIS-DAP";
  if (vid === "0483") return "ST-Link";
  if (vid === "1366") return "J-Link";
  if (vid === "1A86") return "WCH-Link";
  if (vid === "C251") return "CMSIS-DAP (Keil)";
  if (key === "1D50:6017" || key === "1D50:6018") return "CMSIS-DAP";
  return family.toUpperCase();
}

const PNP_PS_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$devs = $null",
  "$src = ''",
  "try { $devs = Get-WmiObject -Class Win32_PnPEntity; if ($devs) { $src = 'wmi' } } catch {}",
  "if (-not $devs) { try { $devs = Get-CimInstance -ClassName Win32_PnPEntity; if ($devs) { $src = 'cim' } } catch {} }",
  "if (-not $devs) { try { $devs = Get-PnpDevice -PresentOnly; if ($devs) { $src = 'pnpdevice' } } catch {} }",
  "if (-not $devs) { throw 'Get-WmiObject / Get-CimInstance / Get-PnpDevice 均无法枚举本机 PnP 设备' }",
  "$rows = New-Object System.Collections.ArrayList",
  "foreach ($d in $devs) {",
  "  $pnp = ''",
  "  if ($d.PSObject.Properties['PNPDeviceID'] -and $d.PNPDeviceID) { $pnp = [string]$d.PNPDeviceID }",
  "  elseif ($d.PSObject.Properties['InstanceId'] -and $d.InstanceId) { $pnp = [string]$d.InstanceId }",
  "  if (-not $pnp) { continue }",
  "  $name = ''",
  "  if ($d.PSObject.Properties['Name'] -and $d.Name) { $name = [string]$d.Name }",
  "  elseif ($d.PSObject.Properties['FriendlyName'] -and $d.FriendlyName) { $name = [string]$d.FriendlyName }",
  "  $desc = ''",
  "  if ($d.PSObject.Properties['Description'] -and $d.Description) { $desc = [string]$d.Description }",
  "  $manu = ''",
  "  if ($d.PSObject.Properties['Manufacturer'] -and $d.Manufacturer) { $manu = [string]$d.Manufacturer }",
  "  $svc = ''",
  "  if ($d.PSObject.Properties['Service'] -and $d.Service) { $svc = [string]$d.Service }",
  "  $st = ''",
  "  if ($d.PSObject.Properties['Status'] -and $d.Status) { $st = [string]$d.Status }",
  "  $guid = ''",
  "  if ($d.PSObject.Properties['ClassGuid'] -and $d.ClassGuid) { $guid = [string]$d.ClassGuid }",
  "  $problem = 0",
  "  if ($d.PSObject.Properties['ConfigManagerErrorCode'] -and $null -ne $d.ConfigManagerErrorCode) { $problem = [int]$d.ConfigManagerErrorCode }",
  "  [void]$rows.Add([pscustomobject]@{ name = $name; description = $desc; pnpId = $pnp; manufacturer = $manu; service = $svc; status = $st; problem = $problem; classGuid = $guid })",
  "}",
  "$payload = [pscustomobject]@{ source = $src; devices = $rows } | ConvertTo-Json -Depth 4 -Compress",
  "$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($payload))",
  "Write-Output ('JFT_PNP_B64:' + $b64)",
].join("\n");

function _powershellCandidates() {
  const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  return [...new Set([
    path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    path.join(sysRoot, "Sysnative", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "powershell.exe",
    "pwsh.exe",
  ])];
}

function _runPowerShell(script, timeoutMs = PNP_QUERY_TIMEOUT_MS) {
  let lastErr = null;
  for (const exe of _powershellCandidates()) {
    if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
    try {
      return String(execFileSync(exe, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      }) || "");
    } catch (e) {
      lastErr = e;
      if (e.code === "ENOENT" || e.code === "EACCES") continue;
      break;
    }
  }
  if (!lastErr) throw new Error("未找到可用的 PowerShell (powershell.exe / pwsh.exe)");
  const extra = [];
  if (lastErr.stdout) extra.push("stdout: " + String(lastErr.stdout).slice(-300));
  if (lastErr.stderr) extra.push("stderr: " + String(lastErr.stderr).slice(-300));
  throw new Error(lastErr.message + (extra.length ? " | " + extra.join(" | ") : ""));
}

function classifyProbes(rawDevices) {
  const devices = Array.isArray(rawDevices) ? rawDevices : [];
  const parentSerials = new Map();
  for (const d of devices) {
    if (!d) continue;
    const id = String(d.pnpId || d.instanceId || "").trim();
    const m = id.match(/^USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})\\([^\\&]+)$/i);
    if (m) parentSerials.set(`${m[1].toUpperCase()}_${m[2].toUpperCase()}`, m[3]);
  }
  const rows = [];
  for (const d of devices) {
    if (!d) continue;
    const id = String(d.pnpId || d.instanceId || "").trim();
    const m = id.match(/^(USB|HID)\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})(?:&MI_[0-9A-F]{2})?\\(.+)$/i);
    if (!m) continue;
    const vid = m[2].toUpperCase();
    const pid = m[3].toUpperCase();
    const inst = m[4];
    const name = String(d.name || d.friendlyName || d.description || "").trim();
    const description = String(d.description || "").trim();
    const manufacturer = String(d.manufacturer || "").trim();
    const service = String(d.service || "").trim();
    const status = String(d.status || "").trim();
    const classGuid = String(d.classGuid || "").trim().replace(/^\{|\}$/g, "").toUpperCase();
    const problem = Number(d.problem || 0) || 0;
    if (classGuid === PORTS_CLASS_GUID) continue; // CDC COM port child of composite probe
    const known = KNOWN_PROBE_VIDS.has(vid) || KNOWN_PROBE_VID_PIDS.has(`${vid}:${pid}`);
    const hay = `${name} ${description} ${manufacturer}`;
    if (!known && !PROBE_NAME_RE.test(hay)) continue;
    const family = vid === "1366" ? "jlink" : vid === "0483" ? "stlink" : "cmsis-dap";
    const serialHint = !inst.includes("&") ? inst : (parentSerials.get(`${vid}_${pid}`) || "");
    const genericName = /^(USB (Input Device|输入设备|设备|复合设备)|未知设备|USB Composite Device|HID-compliant|HID 设备|HID 标准)/i.test(name);
    const displayName = name && !genericName ? name : `${friendlyProbeLabel(vid, pid, family)} (${vid}:${pid})`;
    let score = 0;
    if (/CMSIS[- _]?DAP|DAP[- ]?Link|DAPLink/i.test(hay)) score += 60;
    if (/Horco|ST[- ]?Link|J[- ]?Link|WCH[- ]?Link|Debug[- ]?Probe|CMSIS/i.test(hay)) score += 25;
    if (/v2|WinUSB/i.test(name) || classGuid === WINUSB_CLASS_GUID) score += 30;
    if (/WinUSB|libusbK|libusb0/i.test(service) || /WinUsb/i.test(manufacturer)) score += 20;
    if (!/Composite|复合设备/i.test(`${name} ${description}`)) score += 10;
    if (!/^(USB (Input Device|输入设备|设备)|HID-compliant|HID 设备|未知设备)/i.test(name)) score += 8;
    if (serialHint) score += 5;
    rows.push({
      family,
      vid,
      pid,
      name: displayName,
      description,
      manufacturer,
      service,
      status,
      problem,
      className: classGuid,
      instanceId: id,
      serialHint,
      score,
    });
  }
  const map = new Map();
  for (const p of rows) {
    const key = `${p.family}:${p.vid}:${p.pid}:${p.serialHint || "noserial"}`;
    const prev = map.get(key);
    if (!prev || p.score > prev.score) map.set(key, p);
  }
  return [...map.values()]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map(({ score, ...p }) => p);
}

function _listPnpViaBridge() {
  if (!fs.existsSync(SERIAL_BRIDGE_EXE)) return null;
  const res = spawnSync(SERIAL_BRIDGE_EXE, [], {
    input: JSON.stringify({ id: 1, cmd: "probes" }) + "\n",
    encoding: "utf8",
    timeout: BRIDGE_PROBE_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw new Error(`serial_bridge 启动失败: ${res.error.message}`);
  const lines = String(res.stdout || "").replace(/^\uFEFF/, "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const line of lines) {
    let msg;
    try {
      msg = JSON.parse(line.replace(/^\uFEFF/, ""));
    } catch {
      continue;
    }
    if (!msg) continue;
    if (msg.ok === true && Array.isArray(msg.result)) return { devices: msg.result, source: "serial_bridge" };
    if (msg.ok === false) {
      const err = String(msg.error || "serial_bridge probes 失败");
      if (/未知指令/.test(err)) return null; // old binary without "probes" command -> fallback to PowerShell
      throw new Error(err);
    }
  }
  return null;
}

function _listPnpViaPowerShell() {
  const out = _runPowerShell(PNP_PS_SCRIPT, PNP_QUERY_TIMEOUT_MS);
  const text = String(out || "").replace(/^\uFEFF/, "");
  const m = text.match(/JFT_PNP_B64:([A-Za-z0-9+/=]+)/);
  if (!m) throw new Error(`PowerShell 设备枚举输出无法解析: ${text.slice(0, 200)}`);
  const payload = JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
  const raw = payload && payload.devices;
  const devices = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  return { devices, source: "powershell-" + ((payload && payload.source) || "wmi") };
}

function scanProbes() {
  const startedAt = Date.now();
  const attempts = [];
  try {
    const nat = _listPnpViaBridge();
    if (nat && nat.devices.length > 0) {
      return {
        probes: classifyProbes(nat.devices),
        source: nat.source,
        error: null,
        attempts,
        elapsedMs: Date.now() - startedAt,
        scannedAt: Date.now(),
      };
    }
    if (nat) attempts.push({ source: "serial_bridge", error: "未枚举到 USB/HID 设备，尝试 PowerShell 回退" });
    else attempts.push({ source: "serial_bridge", error: "未找到新版 serial_bridge.exe 或旧版不支持 probes，回退 PowerShell" });
  } catch (e) {
    attempts.push({ source: "serial_bridge", error: e.message });
  }
  try {
    const ps = _listPnpViaPowerShell();
    return {
      probes: classifyProbes(ps.devices),
      source: ps.source,
      error: null,
      attempts,
      elapsedMs: Date.now() - startedAt,
      scannedAt: Date.now(),
    };
  } catch (e) {
    attempts.push({ source: "powershell", error: e.message });
  }
  return {
    probes: [],
    source: "none",
    error: attempts.map((a) => `${a.source}: ${a.error}`).join(" | ") || "未知错误",
    attempts,
    elapsedMs: Date.now() - startedAt,
    scannedAt: Date.now(),
  };
}

function listProbes() {
  return scanProbes().probes;
}

function findFreePort(start = 6666) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => {
      resolve(findFreePort(start + 1));
    });
    srv.listen(start, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function listOpenOcdProcesses() {
  try {
    const out = _runPowerShell("Get-Process openocd -ErrorAction SilentlyContinue | Select-Object Id, Path, StartTime | ConvertTo-Json -Compress", 8000).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function killAllOpenOcd() {
  try {
    _runPowerShell("Get-Process openocd -ErrorAction SilentlyContinue | Stop-Process -Force", 8000);
    return true;
  } catch {
    return false;
  }
}

class OpenOcdSession {
  constructor(openocdExe) {
    this.openocdExe = openocdExe;
    this.proc = null;
    this.socket = null;
    this.tclPort = 0;
    this.telnetPort = 0;
    this.rttPort = 0;
    this.connected = false;
    this.logs = [];
    this.queue = Promise.resolve();
    this.rxBuf = Buffer.alloc(0);
    this.pendingResolve = null;
    this.pendingReject = null;
    this.probeInfo = null;
    this.speedKhz = 4000;
    this.onLog = null;
    this.onDisconnect = null;
  }

  _log(line) {
    const msg = String(line).replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!msg) return;
    // Suppress raw read_memory hex dump lines echoed to OpenOCD stdout from flooding UI logs
    if (/^(?:0x[0-9a-fA-F]{1,8}\s*){3,}$/.test(msg)) return;
    this.logs.push(msg);
    if (this.logs.length > 400) this.logs.shift();
    if (this.onLog) this.onLog(msg);
  }

  _scriptsDir() {
    const root = path.dirname(path.dirname(this.openocdExe));
    for (const rel of ["openocd/scripts", "share/openocd/scripts", "scripts"]) {
      const cand = path.join(root, rel);
      if (fs.existsSync(path.join(cand, "interface"))) return cand;
    }
    return null;
  }

  _interfaceCfg(probe) {
    if (!probe || probe.family === "cmsis-dap") return "interface/cmsis-dap.cfg";
    if (probe.family === "stlink") return "interface/stlink.cfg";
    if (probe.family === "jlink") return "interface/jlink.cfg";
    return "interface/cmsis-dap.cfg";
  }

  async connect({ probe = null, speedKhz = 4000, transport = "swd", quirk = false } = {}) {
    if (this.connected || this.proc || this.socket) {
      await this.disconnect();
    }

    // Reset session framing & queue state cleanly before opening a new OpenOCD instance
    this.rxBuf = Buffer.alloc(0);
    this.queue = Promise.resolve();
    this.pendingResolve = null;
    this.pendingReject = null;

    this.probeInfo = probe;
    this.speedKhz = speedKhz || 4000;
    this.tclPort = await findFreePort(6670);
    this.telnetPort = await findFreePort(4450);

    const args = [];
    const sdir = this._scriptsDir();
    if (sdir) args.push("-s", sdir);
    args.push("-f", this._interfaceCfg(probe));
    if (probe && probe.serialHint) {
      args.push("-c", `adapter serial ${probe.serialHint}`);
    }
    if (quirk && (!probe || probe.family === "cmsis-dap")) {
      args.push("-c", "cmsis-dap quirk enable");
    }
    if (!probe || probe.family !== "stlink") {
      args.push("-c", `transport select ${transport}`);
    }
    args.push("-f", "target/stm32f4x.cfg");
    args.push("-c", `adapter speed ${this.speedKhz}`);
    args.push("-c", `tcl port ${this.tclPort}`);
    args.push("-c", `telnet port ${this.telnetPort}`);
    args.push("-c", "gdb port disabled");
    args.push("-c", "init");

    this._log(`[OpenOCD] 启动: ${path.basename(this.openocdExe)} (speed=${this.speedKhz} kHz, tcl=${this.tclPort}${probe?.serialHint ? ", sn=" + probe.serialHint : ""})`);

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.disconnect().finally(() => reject(new Error("OpenOCD 启动超时；请检查探针接线、供电或是否被 VS Code/Ozone 占用。\n" + this.logs.slice(-8).join("\n"))));
        }
      }, 9000);

      const proc = spawn(this.openocdExe, args, { windowsHide: true });
      proc.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`无法启动 OpenOCD (${this.openocdExe}): ${err.message}`));
        }
      });
      this.proc = proc;

      // Properly line-buffer stdout & stderr independently so chunk splits mid-line never break regex detection!
      const bufs = { out: "", err: "" };
      const makeHandler = (key) => (chunk) => {
        bufs[key] += String(chunk);
        let nl;
        while ((nl = bufs[key].indexOf("\n")) >= 0) {
          const line = bufs[key].slice(0, nl).replace(/\r$/, "");
          bufs[key] = bufs[key].slice(nl + 1);
          this._log(line);
          if (!settled && /Listening on port \d+ for tcl connections/i.test(line)) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        }
      };
      proc.stdout.on("data", makeHandler("out"));
      proc.stderr.on("data", makeHandler("err"));
      proc.on("exit", (code) => {
        if (bufs.out.trim()) this._log(bufs.out);
        if (bufs.err.trim()) this._log(bufs.err);
        const wasConnected = this.connected;
        this.connected = false;
        this.proc = null;
        if (this.pendingReject) {
          this.pendingReject(new Error("OpenOCD exited"));
          this.pendingResolve = null;
          this.pendingReject = null;
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`OpenOCD 退出 (code=${code}):\n${this.logs.slice(-10).join("\n")}`));
        } else if (wasConnected && this.onDisconnect) {
          this.onDisconnect(new Error(`OpenOCD 意外断开 (code=${code})`));
        }
      });
    });

    await this._openTclSocket();
    this.connected = true;
    // Quick target check (no halt!)
    await this.tcl("targets");
    this._log("[OpenOCD] SWD 实时连接就绪 (目标不停机)");
  }

  _openTclSocket() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: this.tclPort }, () => {
        sock.setNoDelay(true);
        this.socket = sock;
        resolve();
      });
      sock.on("error", (err) => reject(err));
      sock.on("data", (chunk) => {
        this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
        let idx;
        while ((idx = this.rxBuf.indexOf(0x1a)) >= 0) {
          const reply = this.rxBuf.subarray(0, idx).toString("utf8").trim();
          this.rxBuf = this.rxBuf.subarray(idx + 1);
          if (this.pendingResolve) {
            const fn = this.pendingResolve;
            this.pendingResolve = null;
            this.pendingReject = null;
            fn(reply);
          }
        }
      });
      sock.on("close", () => {
        if (this.connected) {
          this.connected = false;
          if (this.pendingReject) {
            this.pendingReject(new Error("Tcl socket closed"));
            this.pendingResolve = null;
            this.pendingReject = null;
          }
          if (this.onDisconnect) this.onDisconnect(new Error("OpenOCD Tcl 通道断开"));
        }
      });
    });
  }

  tcl(cmd, timeoutMs = 2500) {
    const task = this.queue.then(() => new Promise((resolve, reject) => {
      if (!this.socket || !this.connected || this.socket.destroyed) {
        return reject(new Error("OpenOCD 未连接"));
      }
      const timer = setTimeout(() => {
        if (this.pendingReject) {
          this.pendingReject = null;
          this.pendingResolve = null;
          reject(new Error(`OpenOCD Tcl 超时: ${cmd}`));
        }
      }, timeoutMs);
      this.pendingResolve = (val) => { clearTimeout(timer); resolve(val); };
      this.pendingReject = (err) => { clearTimeout(timer); reject(err); };
      this.socket.write(Buffer.concat([Buffer.from(cmd, "utf8"), TCL_EOF]));
    }));
    this.queue = task.catch(() => {});
    return task;
  }

  async readBytes(addr, count) {
    const out = await this.tcl(`read_memory 0x${addr.toString(16)} 8 ${count}`);
    const parts = out.split(/\s+/).filter(Boolean).map((s) => parseInt(s, 16) & 0xff);
    if (parts.length < count || parts.some(Number.isNaN)) {
      throw new Error(`read_memory 异常 (${addr.toString(16)} x ${count}): ${out}`);
    }
    return Buffer.from(parts.slice(0, count));
  }

  async readU32Words(addr, count) {
    const out = await this.tcl(`read_memory 0x${addr.toString(16)} 32 ${count}`);
    const parts = out.split(/\s+/).filter(Boolean).map((s) => parseInt(s, 16) >>> 0);
    if (parts.length < count || parts.some(Number.isNaN)) {
      throw new Error(`read_memory32 异常: ${out}`);
    }
    return parts.slice(0, count);
  }

  async readTyped(addr, type) {
    if (type === "u8" || type === "i8") {
      const b = await this.readBytes(addr, 1);
      return type === "u8" ? b.readUInt8(0) : b.readInt8(0);
    }
    if (type === "u16" || type === "i16") {
      const b = await this.readBytes(addr, 2);
      return type === "u16" ? b.readUInt16LE(0) : b.readInt16LE(0);
    }
    if (addr % 4 !== 0) {
      const b = await this.readBytes(addr, 4);
      if (type === "f32") return b.readFloatLE(0);
      if (type === "i32") return b.readInt32LE(0);
      return b.readUInt32LE(0);
    }
    const [w] = await this.readU32Words(addr, 1);
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(w, 0);
    if (type === "f32") return b.readFloatLE(0);
    if (type === "i32") return b.readInt32LE(0);
    return w;
  }

  // Batch read consecutive addresses inside the same region or grouped single requests
  async readMany(items) {
    // Coalesce variables inside [minAddr, maxAddr] when span <= 256 bytes to cut SWD round-trips dramatically!
    if (!items.length) return {};
    const results = {};
    const valid = items.filter((it) => it && Number.isInteger(it.addr) && it.addr > 0);
    valid.sort((a, b) => a.addr - b.addr);

    const groups = [];
    for (const it of valid) {
      const sz = (it.type === "u8" || it.type === "i8") ? 1 : (it.type === "u16" || it.type === "i16") ? 2 : 4;
      const last = groups[groups.length - 1];
      if (last && (it.addr + sz - last.start) <= 240 && Math.floor(it.addr / 0x10000) === Math.floor(last.start / 0x10000)) {
        last.end = Math.max(last.end, it.addr + sz);
        last.items.push(it);
      } else {
        groups.push({ start: it.addr, end: it.addr + sz, items: [it] });
      }
    }

    for (const g of groups) {
      // Align 32-bit block reads cleanly whenever all offsets/sizes align, else 8-bit
      const buf = await this.readBytes(g.start, g.end - g.start);
      for (const it of g.items) {
        const off = it.addr - g.start;
        if (it.type === "u8") results[it.key] = buf.readUInt8(off);
        else if (it.type === "i8") results[it.key] = buf.readInt8(off);
        else if (it.type === "u16") results[it.key] = buf.readUInt16LE(off);
        else if (it.type === "i16") results[it.key] = buf.readInt16LE(off);
        else if (it.type === "i32") results[it.key] = buf.readInt32LE(off);
        else if (it.type === "u32") results[it.key] = buf.readUInt32LE(off);
        else results[it.key] = buf.readFloatLE(off);
      }
    }
    return results;
  }

  async writeTyped(addr, type, val, verify = true) {
    const num = Number(val);
    if (!Number.isFinite(num)) throw new Error(`非法写入数值: ${val}`);
    const b = Buffer.alloc(4);
    if (type === "u8") {
      const byteVal = Math.max(0, Math.min(255, Math.round(num)));
      await this.tcl(`write_memory 0x${addr.toString(16)} 8 {0x${byteVal.toString(16)}}`);
      if (verify) {
        const rb = await this.readTyped(addr, "u8");
        return { written: byteVal, readback: rb };
      }
      return { written: byteVal };
    }
    if (type === "i8") {
      const byteVal = Math.max(-128, Math.min(127, Math.round(num))) & 0xff;
      await this.tcl(`write_memory 0x${addr.toString(16)} 8 {0x${byteVal.toString(16)}}`);
      if (verify) {
        const rb = await this.readTyped(addr, "i8");
        return { written: num, readback: rb };
      }
      return { written: num };
    }
    if (type === "u16" || type === "i16") {
      if (type === "u16") b.writeUInt16LE(Math.round(num) >>> 0, 0);
      else b.writeInt16LE(Math.round(num), 0);
      await this.tcl(`write_memory 0x${addr.toString(16)} 16 {0x${b.readUInt16LE(0).toString(16)}}`);
      if (verify) {
        const rb = await this.readTyped(addr, type);
        return { written: num, readback: rb };
      }
      return { written: num };
    }
    if (type === "f32") b.writeFloatLE(num, 0);
    else if (type === "i32") b.writeInt32LE(Math.round(num), 0);
    else b.writeUInt32LE(Math.round(num) >>> 0, 0);
    if (addr % 4 !== 0) {
      const bytesHex = `${b[0].toString(16)} ${b[1].toString(16)} ${b[2].toString(16)} ${b[3].toString(16)}`.replace(/\b([0-9a-f]+)\b/g, "0x$1");
      await this.tcl(`write_memory 0x${addr.toString(16)} 8 {${bytesHex}}`);
    } else {
      const word = b.readUInt32LE(0);
      await this.tcl(`write_memory 0x${addr.toString(16)} 32 {0x${word.toString(16)}}`);
    }
    if (verify) {
      const rb = await this.readTyped(addr, type);
      return { written: num, readback: rb };
    }
    return { written: num };
  }

  async disconnect() {
    this.connected = false;
    if (this.pendingReject) {
      try { this.pendingReject(new Error("OpenOCD 主动断开")); } catch {}
      this.pendingResolve = null;
      this.pendingReject = null;
    }
    this.rxBuf = Buffer.alloc(0);
    if (this.socket && !this.socket.destroyed) {
      try {
        this.socket.write(Buffer.concat([Buffer.from("shutdown", "utf8"), TCL_EOF]));
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
      try { this.socket.destroy(); } catch {}
    }
    this.socket = null;
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { p.kill("SIGKILL"); } catch {}
          resolve();
        }, 900);
        p.once("exit", () => { clearTimeout(t); resolve(); });
      });
      // Give WinUSB a brief moment to release device handle cleanly
      await new Promise((r) => setTimeout(r, 250));
    }
    this.rxBuf = Buffer.alloc(0);
    this.queue = Promise.resolve();
  }

  // One-shot flash using standalone OpenOCD (disconnects live session cleanly first, then reconnects if requested)
  async flashElf(elfPath, { probe = null, speedKhz = 4000, transport = "swd", onProgress = null } = {}) {
    const wasConnected = this.connected;
    if (wasConnected) await this.disconnect();

    const args = [];
    const sdir = this._scriptsDir();
    if (sdir) args.push("-s", sdir);
    args.push("-f", this._interfaceCfg(probe));
    if (probe && probe.serialHint) {
      args.push("-c", `adapter serial ${probe.serialHint}`);
    }
    if (!probe || probe.family !== "stlink") args.push("-c", `transport select ${transport}`);
    args.push("-f", "target/stm32f4x.cfg");
    args.push("-c", `adapter speed ${speedKhz}`);
    const escapedElf = elfPath.replace(/\\/g, "/");
    args.push("-c", `program "${escapedElf}" verify reset exit`);

    const lines = [];
    await new Promise((resolve, reject) => {
      const proc = spawn(this.openocdExe, args, { windowsHide: true });
      proc.on("error", (err) => reject(new Error(`无法启动 OpenOCD (${this.openocdExe}): ${err.message}`)));
      const bufs = { out: "", err: "" };
      const makeHandler = (key) => (chunk) => {
        bufs[key] += String(chunk);
        let nl;
        while ((nl = bufs[key].indexOf("\n")) >= 0) {
          const t = bufs[key].slice(0, nl).trim();
          bufs[key] = bufs[key].slice(nl + 1);
          if (!t) continue;
          lines.push(t);
          this._log(`[Flash] ${t}`);
          if (onProgress) onProgress(t);
        }
      };
      proc.stdout.on("data", makeHandler("out"));
      proc.stderr.on("data", makeHandler("err"));
      proc.on("exit", (code) => {
        for (const rem of [bufs.out.trim(), bufs.err.trim()]) {
          if (rem) { lines.push(rem); this._log(`[Flash] ${rem}`); if (onProgress) onProgress(rem); }
        }
        if (code === 0) resolve();
        else reject(new Error(`OpenOCD 烧录失败 (exit=${code}):\n${lines.slice(-10).join("\n")}`));
      });
    });
    // Wait briefly for WinUSB handle release and target power-on reset boot
    await new Promise((r) => setTimeout(r, 450));
    return { ok: true, lines };
  }
}

module.exports = {
  listProbes,
  scanProbes,
  classifyProbes,
  _listPnpViaPowerShell,
  listOpenOcdProcesses,
  killAllOpenOcd,
  OpenOcdSession,
};
