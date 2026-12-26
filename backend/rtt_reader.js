// Non-invasive SEGGER RTT up-buffer reader over OpenOCD SWD memory access.
// Reads boot & runtime logs (including while(1) CAN ID crash loops), strips ANSI escapes,
// advances RdOff cleanly to prevent NO_BLOCK_SKIP drops, and extracts structured fault/crash alerts.
"use strict";

const RTT_CB_HEADER_SIZE = 48; // acID[16] + MaxNumUp(4) + MaxNumDown(4) + aUp[0](24)
const RTT_UP0_OFF = 24;
const RTT_UP0_WROFF_OFF = RTT_UP0_OFF + 12; // 36
const RTT_UP0_RDOFF_OFF = RTT_UP0_OFF + 16; // 40
const MAX_LINES = 220;
const MAX_ALERTS = 64;

function isSramAddr(addr) {
  return (addr >= 0x20000000 && addr < 0x20040000) || (addr >= 0x10000000 && addr < 0x10010000);
}

// Strip ANSI / SEGGER RTT terminal escape codes (colors, clear, terminal switch).
function stripRttEscapes(text) {
  return String(text || "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/\x00/g, "");
}

function parseRttControlBlock(buf) {
  if (!buf || buf.length < RTT_CB_HEADER_SIZE) return { valid: false, reason: "header_too_short" };
  const acId = buf.subarray(0, 16);
  const nul = acId.indexOf(0);
  const idStr = (nul >= 0 ? acId.subarray(0, nul) : acId).toString("ascii");
  if (idStr !== "SEGGER RTT") {
    return { valid: false, reason: `bad_acid:${idStr.replace(/[^\x20-\x7e]/g, "?")}` };
  }
  const maxUp = buf.readInt32LE(16);
  const maxDown = buf.readInt32LE(20);
  if (maxUp < 1 || maxUp > 16 || maxDown < 0 || maxDown > 16) {
    return { valid: false, reason: `bad_buf_count:${maxUp}/${maxDown}` };
  }
  const pName = buf.readUInt32LE(RTT_UP0_OFF);
  const pBuffer = buf.readUInt32LE(RTT_UP0_OFF + 4);
  const size = buf.readUInt32LE(RTT_UP0_OFF + 8);
  const wrOff = buf.readUInt32LE(RTT_UP0_WROFF_OFF);
  const rdOff = buf.readUInt32LE(RTT_UP0_RDOFF_OFF);
  const flags = buf.readUInt32LE(RTT_UP0_OFF + 20);
  if (!isSramAddr(pBuffer)) return { valid: false, reason: `bad_pbuffer:0x${pBuffer.toString(16)}` };
  if (size < 16 || size > 65536) return { valid: false, reason: `bad_size:${size}` };
  if (wrOff >= size || rdOff >= size) return { valid: false, reason: `bad_offsets:${rdOff}/${wrOff}/${size}` };
  return { valid: true, idStr, maxUp, maxDown, pName, pBuffer, size, wrOff, rdOff, flags };
}

function classifyRttLine(rawLine, stateCtx = {}) {
  const clean = stripRttEscapes(rawLine).trim();
  if (!clean) return null;

  let level = "info";
  let text = clean;
  if (/^E:/i.test(clean)) { level = "error"; text = clean.slice(2).trim(); }
  else if (/^W:/i.test(clean)) { level = "warn"; text = clean.slice(2).trim(); }
  else if (/^I:/i.test(clean)) { level = "info"; text = clean.slice(2).trim(); }

  const tagMatch = /^\[([a-zA-Z0-9_]+)\]/.exec(text);
  const tag = tagMatch ? tagMatch[1] : "";

  let alert = null;

  // 1) bsp_can.c fatal duplicate rx_id crash loop
  let m = /\[bsp_can\]\s*CAN id crash\s*,?\s*tx\s*\[(\d+)\]\s*or\s*rx\s*\[(\d+)\]/i.exec(text);
  if (m) {
    level = "error";
    alert = {
      kind: "id_crash",
      severity: "error",
      source: "bsp_can",
      bus: null,
      txId: Number(m[1]),
      rxId: Number(m[2]),
      key: `bsp_can:crash:${m[1]}:${m[2]}`,
      message: `RTT 捕获 [bsp_can] CAN ID 冲突死循环 (tx=0x${Number(m[1]).toString(16).toUpperCase()}/${m[1]}, rx=0x${Number(m[2]).toString(16).toUpperCase()}/${m[2]})`,
    };
  }

  // 2) dji_motor.c fatal ID crash loop (header line followed by id/can_bus line)
  if (!alert && /\[dji_motor\]\s*ID crash/i.test(text)) {
    level = "error";
    stateCtx.djiCrashPending = true;
    alert = {
      kind: "id_crash",
      severity: "error",
      source: "dji_motor",
      bus: null,
      txId: null,
      rxId: null,
      key: "dji_motor:crash:header",
      message: "RTT 捕获 [dji_motor] DJI 电机 ID 冲突（常见于 6020 ID 1-4 与 3508/2006 ID 5-8 共用 0x205-0x208）",
    };
  }
  if (!alert && (m = /\[dji_motor\]\s*id\s*\[(\d+)\]\s*,?\s*can_bus\s*\[(\d+)\]/i.exec(text))) {
    level = "error";
    const rxId = Number(m[1]);
    const bus = `CAN${m[2]}`;
    stateCtx.djiCrashPending = false;
    alert = {
      kind: "id_crash",
      severity: "error",
      source: "dji_motor",
      bus,
      txId: null,
      rxId,
      key: `dji_motor:crash:${bus}:${rxId}`,
      message: `RTT 捕获 [dji_motor] ID 冲突死循环 (${bus} rx=0x${rxId.toString(16).toUpperCase()}/${rxId})`,
    };
  }

  // 3) bsp_can.c fatal max instance / DLC
  if (!alert && /\[bsp_can\]\s*CAN instance exceeded MAX num/i.test(text)) {
    level = "error";
    alert = {
      kind: "can_fatal",
      severity: "error",
      source: "bsp_can",
      bus: null,
      txId: null,
      rxId: null,
      key: "bsp_can:max_num",
      message: "RTT 捕获 [bsp_can] CAN 实例数量超出 CAN_MX_REGISTER_CNT (16)",
    };
  }
  if (!alert && /\[bsp_can\]\s*CAN DLC error/i.test(text)) {
    level = "error";
    alert = {
      kind: "can_fatal",
      severity: "error",
      source: "bsp_can",
      bus: null,
      txId: null,
      rxId: null,
      key: "bsp_can:dlc_err",
      message: "RTT 捕获 [bsp_can] CAN DLC 非法越界",
    };
  }

  // 4) bsp_can.c bus health warning
  if (!alert && (m = /\[bsp_can\]\s*CAN(\d+)\s*(FAULT|RECOVERED):\s*state=([A-Z-]+)\s*tx_fail=(\d+)\s*TEC=(\d+)\s*REC=(\d+)\s*LEC=(\d+)/i.exec(text))) {
    const bus = `CAN${m[1]}`;
    const isFault = m[2].toUpperCase() === "FAULT";
    level = isFault ? "warn" : "info";
    if (isFault) {
      alert = {
        kind: "can_fault",
        severity: m[3] === "BUS-OFF" ? "error" : "warn",
        source: "bsp_can",
        bus,
        txId: null,
        rxId: null,
        key: `bsp_can:fault:${bus}:${m[3]}`,
        message: `RTT 捕获 ${bus} 总线异常 (${m[3]}, tx_fail=${m[4]}, TEC=${m[5]}, REC=${m[6]}, LEC=${m[7]})`,
      };
    }
  }

  // 5) Device lost warnings
  if (!alert && (m = /\[dji_motor\]\s*Motor lost,\s*can bus\s*\[(\d+)\]\s*,\s*id\s*\[(\d+)\]/i.exec(text))) {
    level = "warn";
    const bus = `CAN${m[1]}`;
    const id = Number(m[2]);
    alert = {
      kind: "device_lost",
      severity: "warn",
      source: "dji_motor",
      bus,
      txId: id,
      rxId: null,
      key: `dji_motor:lost:${bus}:${id}`,
      message: `RTT: DJI 电机离线 (${bus} id=${id})`,
    };
  }
  if (!alert && (m = /\[dm_motor\]\s*comm lost,\s*can bus\s*\[(\d+)\],\s*id\s*\[(\d+)\]/i.exec(text))) {
    level = "warn";
    const bus = `CAN${m[1]}`;
    const id = Number(m[2]);
    alert = {
      kind: "device_lost",
      severity: "warn",
      source: "dm_motor",
      bus,
      txId: id,
      rxId: null,
      key: `dm_motor:lost:${bus}:${id}`,
      message: `RTT: DM 电机通讯丢失 (${bus} tx=0x${id.toString(16).toUpperCase()})`,
    };
  }
  if (!alert && (m = /\[can_comm\]\s*can comm lost,\s*can bus\s*\[(\d+)\],\s*rx\s*\[(\d+)\]/i.exec(text))) {
    level = "warn";
    const bus = `CAN${m[1]}`;
    const rxId = Number(m[2]);
    alert = {
      kind: "device_lost",
      severity: "warn",
      source: "can_comm",
      bus,
      txId: null,
      rxId,
      key: `can_comm:lost:${bus}:${rxId}`,
      message: `RTT: 板间 CANComm 断链 (${bus} rx=0x${rxId.toString(16).toUpperCase()})`,
    };
  }

  return { level, tag, text, alert };
}

class RttReader {
  constructor() {
    this.reset();
  }

  reset() {
    this.state = "idle"; // idle | active | no_symbol | invalid_cb | error
    this.lastError = null;
    this.cbAddr = 0;
    this.bufSize = 0;
    this.totalBytes = 0;
    this.totalLines = 0;
    this.lastPollAt = 0;
    this.lastLineAt = 0;
    this.partial = "";
    this.lines = [];
    this.alertsByKey = new Map();
    this.parseCtx = {};
    this._invalidCbCount = 0;
  }

  clearLogs() {
    this.partial = "";
    this.lines = [];
    this.alertsByKey.clear();
    this.parseCtx = {};
    this.totalLines = 0;
  }

  feedBytes(chunk, nowMs = Date.now()) {
    if (!chunk || !chunk.length) return [];
    this.totalBytes += chunk.length;
    const raw = this.partial + chunk.toString("utf8");
    const parts = raw.split(/\r?\n/);
    this.partial = parts.pop() || "";
    if (this.partial.length > 512) {
      parts.push(this.partial);
      this.partial = "";
    }
    const newAlerts = [];
    for (const part of parts) {
      const parsed = classifyRttLine(part, this.parseCtx);
      if (!parsed) continue;
      this.totalLines++;
      this.lastLineAt = nowMs;
      const entry = {
        ts: nowMs,
        level: parsed.level,
        tag: parsed.tag,
        text: parsed.text,
        kind: parsed.alert ? parsed.alert.kind : null,
      };
      // Collapse consecutive identical crash lines to avoid flooding UI on while(1) loops
      const prev = this.lines[this.lines.length - 1];
      if (prev && prev.text === entry.text && entry.kind === "id_crash") {
        prev.repeat = (prev.repeat || 1) + 1;
        prev.ts = nowMs;
      } else {
        this.lines.push(entry);
        if (this.lines.length > MAX_LINES) this.lines.shift();
      }
      if (parsed.alert) {
        const existing = this.alertsByKey.get(parsed.alert.key);
        if (existing) {
          existing.count++;
          existing.lastTs = nowMs;
          existing.raw = parsed.text;
        } else {
          const item = {
            ...parsed.alert,
            raw: parsed.text,
            count: 1,
            firstTs: nowMs,
            lastTs: nowMs,
          };
          this.alertsByKey.set(parsed.alert.key, item);
          if (this.alertsByKey.size > MAX_ALERTS) {
            const firstKey = this.alertsByKey.keys().next().value;
            this.alertsByKey.delete(firstKey);
          }
          newAlerts.push(item);
        }
      }
    }
    return newAlerts;
  }

  async poll(session, rttAddr, { advanceRdOff = true } = {}) {
    const nowMs = Date.now();
    this.lastPollAt = nowMs;
    if (!session || !session.connected) {
      this.state = "idle";
      return { newAlerts: [], readBytes: 0 };
    }
    if (!isSramAddr(rttAddr)) {
      this.state = "no_symbol";
      this.lastError = "ELF 中未包含 _SEGGER_RTT 符号";
      return { newAlerts: [], readBytes: 0 };
    }
    this.cbAddr = rttAddr;

    const hdrBuf = await session.readBytes(rttAddr, RTT_CB_HEADER_SIZE);
    const cb = parseRttControlBlock(hdrBuf);
    if (!cb.valid) {
      this._invalidCbCount++;
      this.state = "invalid_cb";
      this.lastError = `RTT 控制块未就绪 (${cb.reason})`;
      return { newAlerts: [], readBytes: 0 };
    }
    this._invalidCbCount = 0;
    this.state = "active";
    this.lastError = null;
    this.bufSize = cb.size;

    const { pBuffer, size, wrOff, rdOff } = cb;
    if (wrOff === rdOff) {
      return { newAlerts: [], readBytes: 0 };
    }

    // Drain ring buffer slices cleanly across wrap boundary
    let data;
    if (wrOff > rdOff) {
      data = await session.readBytes(pBuffer + rdOff, wrOff - rdOff);
    } else {
      const tail = await session.readBytes(pBuffer + rdOff, size - rdOff);
      const head = wrOff > 0 ? await session.readBytes(pBuffer, wrOff) : Buffer.alloc(0);
      data = Buffer.concat([tail, head]);
    }

    const newAlerts = this.feedBytes(data, nowMs);

    // Advance target RdOff so SEGGER_RTT_MODE_NO_BLOCK_SKIP keeps emitting fresh logs
    if (advanceRdOff) {
      await session.writeTyped(rttAddr + RTT_UP0_RDOFF_OFF, "u32", wrOff, false);
    }
    return { newAlerts, readBytes: data.length };
  }

  getSnapshot() {
    const alerts = [...this.alertsByKey.values()];
    const crashCount = alerts.filter((a) => a.kind === "id_crash" || a.kind === "can_fatal").length;
    const faultCount = alerts.filter((a) => a.kind === "can_fault").length;
    const lostCount = alerts.filter((a) => a.kind === "device_lost").length;
    return {
      state: this.state,
      lastError: this.lastError,
      cbAddr: this.cbAddr ? "0x" + this.cbAddr.toString(16).padStart(8, "0") : null,
      bufSize: this.bufSize,
      totalBytes: this.totalBytes,
      totalLines: this.totalLines,
      lastPollAt: this.lastPollAt,
      lastLineAt: this.lastLineAt,
      crashCount,
      faultCount,
      lostCount,
      alerts,
      lines: this.lines.slice(-120),
    };
  }
}

module.exports = {
  RttReader,
  parseRttControlBlock,
  classifyRttLine,
  stripRttEscapes,
};
