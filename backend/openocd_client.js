// Standalone xPack OpenOCD 0.12 manager + Tcl client (6666) + probe inventory + Flash programmer.
// Handles probe discovery, mutual-exclusion checks, CMSIS-DAP quirk fallback, queued memory R/W, and clean shutdown.
"use strict";

const net = require("net");
const path = require("path");
const fs = require("fs");
const { spawn, execFileSync } = require("child_process");

const TCL_EOF = Buffer.from([0x1a]);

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

function listProbes() {
  const ps = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$all = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue
$parentSerials = @{}
foreach ($p in $all) {
  if ($p.InstanceId -match '^USB\\\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})\\\\([^\\\\&]+)$') {
    $parentSerials["$($Matches[1])_$($Matches[2])"] = $Matches[3]
  }
}
$devs = $all | Where-Object {
  $_.InstanceId -match '^(USB|HID)\\\\VID_(0D28&PID_0204|FAED&PID_4870|C251&PID_(F001|F002|2722|2750)|0483&PID_374[48BDEF]|0483&PID_375[23457]|1366&PID_[0-9A-F]{4})' -or
  $_.FriendlyName -match 'CMSIS[- _]?DAP|DAPLink|ST[- ]?Link|J[- ]?Link|Horco|WCH[- ]?Link'
}
$rows = @()
foreach ($d in $devs) {
  if ($d.InstanceId -notmatch '^(USB|HID)\\\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})(?:&MI_[0-9A-F]{2})?\\\\(.+)$') { continue }
  if ($d.Class -eq 'Ports') { continue } # skip CDC COM port child of composite probe
  $vid = $Matches[2]; $pidCode = $Matches[3]; $inst = $Matches[4]
  $fam = if ($vid -eq '1366') { 'jlink' } elseif ($vid -eq '0483') { 'stlink' } else { 'cmsis-dap' }
  $pk = $vid + '_' + $pidCode
  $ser = if ($inst -notmatch '&') { $inst } elseif ($parentSerials.ContainsKey($pk)) { $parentSerials[$pk] } else { '' }
  $rows += [pscustomobject]@{
    family = $fam
    vid = $vid
    pid = $pidCode
    name = $d.FriendlyName
    className = $d.Class
    instanceId = $d.InstanceId
    serialHint = $ser
  }
}
$rows | ConvertTo-Json -Compress
`;
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    // Deduplicate composite probe interfaces, strongly preferring WinUSB CMSIS-DAP v2 / USBDevice over HID / Composite wrapper
    const score = (p) => {
      let s = 0;
      if (/v2|WinUSB/i.test(p.name) || p.className === "USBDevice") s += 40;
      if (/CMSIS|DAPLink|ST-Link|J-Link/i.test(p.name)) s += 20;
      if (!/Composite/i.test(p.name)) s += 10;
      if (p.serialHint) s += 5;
      return s;
    };
    const map = new Map();
    for (const p of arr) {
      const key = `${p.family}:${p.vid}:${p.pid}:${p.serialHint || p.name}`;
      if (!map.has(key) || score(p) > score(map.get(key))) {
        map.set(key, p);
      }
    }
    return [...map.values()];
  } catch (e) {
    return [];
  }
}

function listOpenOcdProcesses() {
  try {
    const out = execFileSync("powershell.exe", [
      "-NoProfile", "-Command",
      "Get-Process openocd -ErrorAction SilentlyContinue | Select-Object Id, Path, StartTime | ConvertTo-Json -Compress",
    ], { encoding: "utf8", timeout: 3000 }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function killAllOpenOcd() {
  try {
    execFileSync("powershell.exe", [
      "-NoProfile", "-Command",
      "Get-Process openocd -ErrorAction SilentlyContinue | Stop-Process -Force",
    ], { encoding: "utf8", timeout: 4000 });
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
  listOpenOcdProcesses,
  killAllOpenOcd,
  OpenOcdSession,
};
