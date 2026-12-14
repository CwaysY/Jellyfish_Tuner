// Pure JS implementation of DM-IMU-L1 USB CDC protocol (0xA5..0x5A command/ack & 0x55 0xAA..0x0A stream)
// Matches modules/DM-IMU-L1 / build/tmp/dmimu/x/dm_imu/protocol.py 100%.
"use strict";

function crc16CcittFalse(buf) {
  let crc = 0xffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] << 8;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

const DM_CMD = {
  REBOOT: 0x01,
  MODE: 0x02,
  OUTPUT_SWITCH: 0x03,
  INTERVAL: 0x04,
  TEMP_CONTROL: 0x05,
  SLAVE_ID: 0x07,
  MASTER_ID: 0x08,
  COM_TYPE: 0x09,
  CAN_BAUD: 0x0a,
  SAVE: 0x0c,
  READ_VERSION: 0x0e,
  READ_CONFIG: 0x10,
  CALIBRATE_GYRO: 0x11,
  YAW_ZERO: 0x17,
};

function buildCommand(cmdId, dataBuf = Buffer.alloc(0)) {
  const pkt = Buffer.alloc(7 + dataBuf.length);
  pkt[0] = 0xa5;
  pkt[1] = cmdId & 0xff;
  pkt.writeUInt16LE(dataBuf.length, 2);
  if (dataBuf.length) dataBuf.copy(pkt, 4);
  const crc = crc16CcittFalse(pkt.subarray(1, 4 + dataBuf.length));
  pkt.writeUInt16LE(crc, 4 + dataBuf.length);
  pkt[6 + dataBuf.length] = 0x5a;
  return pkt;
}

function parseStreamFrames(rawBuf) {
  const frames = [];
  let i = 0;
  while (i + 19 <= rawBuf.length) {
    if (rawBuf[i] === 0x55 && rawBuf[i + 1] === 0xaa) {
      const ftype = rawBuf[i + 3];
      const len = ftype === 0x04 ? 23 : 19; // 4=quat(16B), 1=accel,2=gyro,3=euler(12B)
      if (i + len > rawBuf.length) break;
      if (rawBuf[i + len - 1] === 0x0a) {
        const crcCalc = crc16CcittFalse(rawBuf.subarray(i, i + len - 3));
        const crcPkg = rawBuf.readUInt16LE(i + len - 3);
        if (crcCalc === crcPkg) {
          if (ftype === 0x01) {
            frames.push({ type: "accel", x: rawBuf.readFloatLE(i + 4), y: rawBuf.readFloatLE(i + 8), z: rawBuf.readFloatLE(i + 12) });
          } else if (ftype === 0x02) {
            frames.push({ type: "gyro", x: rawBuf.readFloatLE(i + 4), y: rawBuf.readFloatLE(i + 8), z: rawBuf.readFloatLE(i + 12) });
          } else if (ftype === 0x03) {
            frames.push({ type: "euler", roll: rawBuf.readFloatLE(i + 4), pitch: rawBuf.readFloatLE(i + 8), yaw: rawBuf.readFloatLE(i + 12) });
          } else if (ftype === 0x04) {
            frames.push({ type: "quat", w: rawBuf.readFloatLE(i + 4), x: rawBuf.readFloatLE(i + 8), y: rawBuf.readFloatLE(i + 12), z: rawBuf.readFloatLE(i + 16) });
          }
          i += len;
          continue;
        }
      }
    }
    i++;
  }
  return { frames, rest: rawBuf.subarray(i) };
}

function parseAckFrame(rawBuf) {
  for (let i = 0; i + 8 <= rawBuf.length; i++) {
    if (rawBuf[i] !== 0xa5) continue;
    const len = rawBuf.readUInt16LE(i + 3);
    const total = 8 + len;
    if (len > 64 || i + total > rawBuf.length) continue;
    if (rawBuf[i + total - 1] !== 0x5a) continue;
    const crcCalc = crc16CcittFalse(rawBuf.subarray(i + 1, i + 5 + len));
    const crcPkg = rawBuf.readUInt16LE(i + 5 + len);
    if (crcCalc === crcPkg) {
      return {
        cmdId: rawBuf[i + 1],
        ack: rawBuf[i + 2],
        data: rawBuf.subarray(i + 5, i + 5 + len),
      };
    }
  }
  return null;
}

module.exports = {
  DM_CMD,
  crc16CcittFalse,
  buildCommand,
  parseStreamFrames,
  parseAckFrame,
};
