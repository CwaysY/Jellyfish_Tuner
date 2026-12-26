// ELF / DWARF symbol & FwIdentity resolver for ARM ELF32 firmware.
// Uses arm-none-eabi-nm (writability + section) and single-batch arm-none-eabi-gdb (member offsets) cached by ELF SHA256.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const CACHE_DIR = path.resolve(__dirname, "../data/elf_cache");

// Standard variable expression queries resolved against DWARF per board
const COMMON_EXPRS = [
  "g_fw_identity",
  "g_fw_id_check",
  "hcan1",
  "hcan2",
  "_SEGGER_RTT",
  "can_instance",
];

const GIMBAL_EXPRS = [
  "g_gimbal_calib_cmd",
  "gimbal_cmd_send.yaw",
  "gimbal_cmd_send.pitch",
  "gimbal_cmd_send.gimbal_mode",
  "gimbal_cmd_recv.gimbal_mode",
  "gimbal_cmd_recv.yaw",
  "gimbal_cmd_recv.pitch",
  "s_yaw_angle_fb",
  "s_yaw_speed_fb",
  "s_pitch_angle_fb",
  "s_pitch_speed_fb",
  "s_pitch_imu_speed_fb",
  "g_dm_imu_active_mode",
  "s_euler_seq",
  "s_gyro_seq",
  "s_euler_rx_ms",
  "s_gyro_rx_ms",
  "gimbal_dbg_pitch_deg",
  "gimbal_dbg_pitch_err_deg",
  "gimbal_dbg_pitch_torque",
  "gimbal_dbg_imu_pitch_deg",
  "gimbal_pitch_gravity_ff",
  "gimbal_pitch_gravity_test_tau",
  "s_pitch_g_kg",
  "s_pitch_g_cg_deg",
  "s_pitch_g_offset",
  "s_pitch_g_sign",
  "gimbal_yaw_fric_scale",
  "gimbal_yaw_fric_w_thresh",
  "gimbal_yaw_fric_ff",
  "yaw_motor",
  "pitch_motor",
  "dm_imu_data",
  "friction_l",
  "friction_r",
  "loader",
  "g_gimbal_comm_test_req",
  "g_gimbal_comm_test_ack",
  "g_gimbal_comm_test_ok",
  "g_gimbal_dual_online",
  "g_gimbal_comm_rx_cnt",
  "g_pc_comm_test_req",
  "g_pc_comm_test_ack",
  "g_pc_comm_test_ok",
  "g_pc_comm_online",
  "g_pc_comm_rx_cnt",
  "g_pc_comm_tx_cnt",
  "cmd_can_comm",
];

const CHASSIS_EXPRS = [
  "g_chassis_calib_cmd",
  "g_tau_arm_sweep_en",
  "g_tau_arm_sweep_idx",
  "LEG_CALIB",
  "LEG_CALIB[0].zero_deg",
  "LEG_CALIB[1].zero_deg",
  "LEG_CALIB[2].zero_deg",
  "LEG_CALIB[3].zero_deg",
  "LEG_CALIB[0].hip_sign",
  "LEG_CALIB[0].wheel_sign",
  "s_state",
  "s_z_t",
  "s_z",
  "s_theta_eff",
  "s_phi_eff",
  "s_slope_p_lpf",
  "s_slope_r_lpf",
  "chassis_cmd_recv.chassis_mode",
  "chassis_cmd_recv.mode_flags",
  "chassis_cmd_recv.delta_leglen",
  "chassis_cmd_recv.gimbal_yaw",
  "chassis_cmd_recv.gimbal_yaw_cdeg",
  "s_in.theta",
  "s_in.phi",
  "s_in.wx",
  "s_in.wy",
  "s_in.ax",
  "s_in.ay",
  "s_in.q[0]", "s_in.q[1]", "s_in.q[2]", "s_in.q[3]",
  "s_in.qd[0]", "s_in.qd[1]", "s_in.qd[2]", "s_in.qd[3]",
  "s_in.tau[0]", "s_in.tau[1]", "s_in.tau[2]", "s_in.tau[3]",
  "s_in.t_rotor[0]", "s_in.t_rotor[1]", "s_in.t_rotor[2]", "s_in.t_rotor[3]",
  "s_out.z",
  "s_out.q_star[0]", "s_out.q_star[1]", "s_out.q_star[2]", "s_out.q_star[3]",
  "s_out.tau_ff[0]", "s_out.tau_ff[1]", "s_out.tau_ff[2]", "s_out.tau_ff[3]",
  "s_out.tau_imp[0]", "s_out.tau_imp[1]", "s_out.tau_imp[2]", "s_out.tau_imp[3]",
  "s_out.tau_cmd[0]", "s_out.tau_cmd[1]", "s_out.tau_cmd[2]", "s_out.tau_cmd[3]",
  "s_out.n_hat[0]", "s_out.n_hat[1]", "s_out.n_hat[2]", "s_out.n_hat[3]",
  "s_out.conf[0]", "s_out.conf[1]", "s_out.conf[2]", "s_out.conf[3]",
  "s_out.q_load[0]", "s_out.q_load[1]", "s_out.q_load[2]", "s_out.q_load[3]",
  "s_out.dbg.nsum",
  "s_out.dbg.ell[0]", "s_out.dbg.ell[1]", "s_out.dbg.ell[2]", "s_out.dbg.ell[3]",
  "s_out.dbg.f_att[0]", "s_out.dbg.f_att[1]", "s_out.dbg.f_att[2]", "s_out.dbg.f_att[3]",
  "s_out.dbg.slope_pitch",
  "s_out.dbg.slope_roll",
  "s_out.dbg.z_managed",
  "s_out.dbg.motor_state[0]", "s_out.dbg.motor_state[1]", "s_out.dbg.motor_state[2]", "s_out.dbg.motor_state[3]",
  "s_Kv", "s_Dv",
  "s_att_kp_th", "s_att_ki_th", "s_att_kd_th",
  "s_att_kp_ph", "s_att_ki_ph", "s_att_kd_ph",
  "s_att_kq_th", "s_att_kqd_th", "s_att_kq_ph", "s_att_kqd_ph", "s_att_q_trim",
  "s_f_sus", "s_ff_acc_gain", "s_com_off", "s_half_x", "s_half_y", "s_terrain_level_gain",
  "s_tunnel_align_ki", "s_tunnel_align_i_max", "s_tunnel_align_tol_deg",
  "Chassis_IMU_data",
  "hip[0]", "hip[1]", "hip[2]", "hip[3]",
  "driven[0]", "driven[1]", "driven[2]", "driven[3]",
  "g_chassis_comm_test_req",
  "g_chassis_comm_test_ack",
  "g_chassis_comm_test_ok",
  "g_chassis_dual_online",
  "g_chassis_comm_rx_cnt",
  "chassis_can_comm",
  "s_cap",
  "s_pm",
];

// Struct offsets resolved at runtime via DWARF (independent of struct alignment changes)
const STRUCT_OFFSETS = [
  { key: "DM_ID", type: "DMMotorInstance", field: "measure.id" },
  { key: "DM_TORQUE", type: "DMMotorInstance", field: "measure.torque" },
  { key: "DM_POS", type: "DMMotorInstance", field: "measure.position" },
  { key: "DM_SINGLE_DEG", type: "DMMotorInstance", field: "measure.angle_single_round" },
  { key: "DM_TOTAL_DEG", type: "DMMotorInstance", field: "measure.total_angle" },
  { key: "DM_VEL", type: "DMMotorInstance", field: "measure.velocity" },
  { key: "DM_T_MOS", type: "DMMotorInstance", field: "measure.T_Mos" },
  { key: "DM_T_ROTOR", type: "DMMotorInstance", field: "measure.T_Rotor" },
  { key: "DM_STATE", type: "DMMotorInstance", field: "measure.state" },
  { key: "DM_LAST_RX_MS", type: "DMMotorInstance", field: "measure.last_rx_ms" },
  { key: "DM_STOP_FLAG", type: "DMMotorInstance", field: "stop_flag" },
  { key: "DM_MOTOR_TYPE", type: "DMMotorInstance", field: "motor_type" },
  { key: "DM_CAN_INS", type: "DMMotorInstance", field: "motor_can_instace" },
  { key: "DM_COMM_DAEMON", type: "DMMotorInstance", field: "motor_comm_daemon" },
  { key: "DM_ANG_KP", type: "DMMotorInstance", field: "motor_controller.angle_PID.Kp" },
  { key: "DM_ANG_KI", type: "DMMotorInstance", field: "motor_controller.angle_PID.Ki" },
  { key: "DM_ANG_KD", type: "DMMotorInstance", field: "motor_controller.angle_PID.Kd" },
  { key: "DM_ANG_MAXOUT", type: "DMMotorInstance", field: "motor_controller.angle_PID.MaxOut" },
  { key: "DM_ANG_DEAD", type: "DMMotorInstance", field: "motor_controller.angle_PID.DeadBand" },
  { key: "DM_ANG_ILIM", type: "DMMotorInstance", field: "motor_controller.angle_PID.IntegralLimit" },
  { key: "DM_ANG_COEFA", type: "DMMotorInstance", field: "motor_controller.angle_PID.CoefA" },
  { key: "DM_ANG_COEFB", type: "DMMotorInstance", field: "motor_controller.angle_PID.CoefB" },
  { key: "DM_ANG_LPF", type: "DMMotorInstance", field: "motor_controller.angle_PID.Output_LPF_RC" },
  { key: "DM_SPD_KP", type: "DMMotorInstance", field: "motor_controller.speed_PID.Kp" },
  { key: "DM_SPD_KI", type: "DMMotorInstance", field: "motor_controller.speed_PID.Ki" },
  { key: "DM_SPD_MAXOUT", type: "DMMotorInstance", field: "motor_controller.speed_PID.MaxOut" },
  { key: "DM_SPD_LPF", type: "DMMotorInstance", field: "motor_controller.speed_PID.Output_LPF_RC" },
  { key: "DM_PID_REF", type: "DMMotorInstance", field: "motor_controller.pid_ref" },
  { key: "DJI_ECD", type: "DJIMotorInstance", field: "measure.ecd" },
  { key: "DJI_SINGLE_DEG", type: "DJIMotorInstance", field: "measure.angle_single_round" },
  { key: "DJI_SPEED", type: "DJIMotorInstance", field: "measure.speed" },
  { key: "DJI_CURRENT", type: "DJIMotorInstance", field: "measure.real_current" },
  { key: "DJI_TEMP", type: "DJIMotorInstance", field: "measure.temperature" },
  { key: "DJI_TOTAL_ANGLE", type: "DJIMotorInstance", field: "measure.total_angle" },
  { key: "DJI_CAN_INS", type: "DJIMotorInstance", field: "motor_can_instance" },
  { key: "DJI_SET", type: "DJIMotorInstance", field: "set" },
  { key: "DJI_MOTOR_TYPE", type: "DJIMotorInstance", field: "motor_type" },
  { key: "DJI_STOP_FLAG", type: "DJIMotorInstance", field: "stop_flag" },
  { key: "DJI_DAEMON", type: "DJIMotorInstance", field: "daemon" },
  { key: "DJI_PID_REF", type: "DJIMotorInstance", field: "motor_controller.pid_ref" },
  { key: "DAEMON_RELOAD", type: "DaemonInstance", field: "reload_count" },
  { key: "DAEMON_TEMP", type: "DaemonInstance", field: "temp_count" },
  { key: "CAN_HANDLE", type: "CANInstance", field: "can_handle" },
  { key: "CAN_TX_ID", type: "CANInstance", field: "tx_id" },
  { key: "CAN_RX_ID", type: "CANInstance", field: "rx_id" },
  { key: "CAN_OWNER", type: "CANInstance", field: "id" },
  { key: "DM_IMU_YAW", type: "imu_t", field: "yaw" },
  { key: "DM_IMU_YAW_TOTAL", type: "imu_t", field: "yaw_total" },
  { key: "DM_IMU_PITCH", type: "imu_t", field: "pitch" },
  { key: "DM_IMU_ROLL", type: "imu_t", field: "roll" },
  { key: "DM_IMU_CAN_ID", type: "imu_t", field: "can_id" },
  { key: "DM_IMU_MST_ID", type: "imu_t", field: "mst_id" },
  { key: "DM_IMU_CAN_INS", type: "imu_t", field: "can_instance" },
  { key: "DM_IMU_GYRO_X", type: "imu_t", field: "gyro[0]" },
  { key: "DM_IMU_GYRO_Y", type: "imu_t", field: "gyro[1]" },
  { key: "DM_IMU_GYRO_Z", type: "imu_t", field: "gyro[2]" },
  { key: "DM_IMU_LAST_RX_MS", type: "imu_t", field: "last_rx_ms" },
  { key: "INS_ROLL", type: "INS_t", field: "Roll" },
  { key: "INS_PITCH", type: "INS_t", field: "Pitch" },
  { key: "INS_YAW", type: "INS_t", field: "Yaw" },
];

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

// Reads bytes at a virtual address VMA directly out of an ELF32 little-endian binary via PT_LOAD headers.
function readElfVirtualBytes(elfBuf, vaddr, size) {
  if (elfBuf.readUInt32BE(0) !== 0x7f454c46 || elfBuf[4] !== 1 || elfBuf[5] !== 1) {
    throw new Error("Invalid ELF32 little-endian binary");
  }
  const e_phoff = elfBuf.readUInt32LE(28);
  const e_phentsize = elfBuf.readUInt16LE(42);
  const e_phnum = elfBuf.readUInt16LE(44);
  for (let i = 0; i < e_phnum; i++) {
    const off = e_phoff + i * e_phentsize;
    const p_type = elfBuf.readUInt32LE(off);
    if (p_type !== 1) continue; // PT_LOAD
    const p_offset = elfBuf.readUInt32LE(off + 4);
    const p_vaddr = elfBuf.readUInt32LE(off + 8);
    const p_filesz = elfBuf.readUInt32LE(off + 16);
    if (vaddr >= p_vaddr && vaddr + size <= p_vaddr + p_filesz) {
      const filePos = p_offset + (vaddr - p_vaddr);
      return elfBuf.subarray(filePos, filePos + size);
    }
  }
  return null;
}

function decodeFwIdentity(buf) {
  if (!buf || buf.length < 56) return null;
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x4a465431) return null; // 'JFT1'
  const boardType = buf[4];
  const carType = buf[5];
  const cstr = (start, len) => {
    const sub = buf.subarray(start, start + len);
    const nul = sub.indexOf(0);
    return (nul >= 0 ? sub.subarray(0, nul) : sub).toString("utf8");
  };
  return {
    magic: "0x" + magic.toString(16).toUpperCase(),
    boardType,
    boardName: boardType === 1 ? "CHASSIS" : boardType === 2 ? "GIMBAL" : boardType === 3 ? "ONE" : "UNKNOWN",
    carType,
    carName: carType === 1 ? "SENTRY" : carType === 2 ? "FIRST" : carType === 3 ? "EIGHTH" : "UNKNOWN",
    tag: cstr(8, 16),
    date: cstr(24, 16),
    time: cstr(40, 16),
    rawHex: buf.subarray(0, 56).toString("hex"),
  };
}

function inferType(expr, gdbTypeText, byteSize) {
  let t = (gdbTypeText || "").toLowerCase().trim();
  // p &(expr) returns a pointer-to-type (e.g. "volatile float *", "DMMotorInstance **"). Strip outer pointer.
  if (t.endsWith("*")) t = t.slice(0, -1).trim();
  else if (/\(\*\)\[\d+\]$/.test(t)) t = t.replace(/\(\*\)\[\d+\]$/, "").trim();
  t = t.replace(/\b(volatile|const)\b/g, "").trim();

  if (t.endsWith("*")) return "u32"; // variable itself is a pointer
  const isUnsigned = t.includes("uint") || t.includes("unsigned");
  if (byteSize === 1) {
    if (!isUnsigned && (t.includes("int8") || t.includes("signed char"))) return "i8";
    return "u8";
  }
  if (byteSize === 2) {
    if (!isUnsigned && (t.includes("int16") || t.includes("short"))) return "i16";
    return "u16";
  }
  if (byteSize === 4) {
    if (t.includes("float")) return "f32";
    if (!isUnsigned && (t.includes("int32") || t === "int" || t.startsWith("int "))) return "i32";
    return "u32";
  }
  if (byteSize === 8 && t.includes("double")) return "f64";
  if (byteSize > 4) return "blob";
  if (t.includes("float")) return "f32";
  if (!isUnsigned && (t.includes("int8") || t.includes("signed char"))) return "i8";
  if (t.includes("uint8_t") || t.includes("unsigned char")) return "u8";
  if (!isUnsigned && (t.includes("int16") || t.includes("short"))) return "i16";
  if (t.includes("uint16_t") || t.includes("unsigned short")) return "u16";
  if (!isUnsigned && (t.includes("int32") || t === "int")) return "i32";
  return "u32";
}

function runGdbBatch(armGdbExe, elfPath, exArgs) {
  const args = ["--batch", "-nx", ...exArgs, elfPath];
  try {
    return execFileSync(armGdbExe, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15000,
      windowsHide: true,
    });
  } catch (e) {
    return (e.stdout || "") + "\n" + (e.stderr || "");
  }
}

function parseGdbOutput(gdbOut, symbols, offsets) {
  for (const rawLine of gdbOut.split(/\r?\n/)) {
    if (rawLine.startsWith("EXPR|")) {
      const m = /^EXPR\|([^|]+)\|SZ=(\d+)\|\$\d+\s*=\s*\(([^)]+)\)\s*(0x[0-9a-fA-F]+)/.exec(rawLine);
      if (m) {
        const expr = m[1];
        const byteSize = Number(m[2]);
        const typeStr = m[3];
        const addr = parseInt(m[4], 16);
        symbols[expr] = {
          addr,
          size: byteSize,
          hex: "0x" + addr.toString(16).padStart(8, "0"),
          type: inferType(expr, typeStr, byteSize),
          cType: typeStr,
          writable: addr >= 0x20000000 && addr < 0x20040000,
        };
      }
    } else if (rawLine.startsWith("OFF|")) {
      const m = /^OFF\|([^|]+)\|(\d+)/.exec(rawLine);
      if (m) offsets[m[1]] = Number(m[2]);
    }
  }
}

function inspectElf(elfPath, tools) {
  if (!fs.existsSync(elfPath)) {
    throw new Error(`ELF file does not exist: ${elfPath}`);
  }
  const stat = fs.statSync(elfPath);
  const sha256 = computeSha256(elfPath);

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cacheFile = path.join(CACHE_DIR, `${sha256.slice(0, 16)}.json`);
  let legacyCache = null;
  if (fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (cached.sha256 === sha256 && cached.schema === 12) {
        return { ...cached, elfPath, mtimeMs: stat.mtimeMs };
      }
      if (cached.sha256 === sha256 && (cached.schema === 10 || cached.schema === 11)) {
        legacyCache = { ...cached, elfPath, mtimeMs: stat.mtimeMs };
      }
    } catch { /* rebuild cache */ }
  }
  const hasArmTools = Boolean(
    tools && tools.armNmExe && fs.existsSync(tools.armNmExe) &&
    tools.armGdbExe && fs.existsSync(tools.armGdbExe)
  );
  if (!hasArmTools && legacyCache) {
    return legacyCache;
  }

  // 1. Run nm for section writability inventory
  const nmOut = execFileSync(tools.armNmExe, ["-n", "-S", elfPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
    windowsHide: true,
  });
  const nmSymbols = {};
  for (const ln of nmOut.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]+)\s+([0-9a-fA-F]+)?\s*([a-zA-Z])\s+(\S+)/.exec(ln.trim());
    if (!m) continue;
    const addr = parseInt(m[1], 16);
    const size = m[2] ? parseInt(m[2], 16) : 0;
    const sec = m[3];
    const name = m[4];
    nmSymbols[name] = {
      addr,
      size,
      sec,
      inRam: addr >= 0x20000000 && addr < 0x20040000,
      writable: ["D", "d", "B", "b", "C"].includes(sec),
    };
  }

  const symbols = {};
  const offsets = {};

  // 2a. Probe common identity first so we only query expressions belonging to this ELF's board
  const commonArgs = [];
  for (const expr of COMMON_EXPRS) {
    commonArgs.push("-ex", `printf "\\nEXPR|%s|SZ=%zu|", "${expr}", sizeof(${expr})`);
    commonArgs.push("-ex", `p &(${expr})`);
  }
  parseGdbOutput(runGdbBatch(tools.armGdbExe, elfPath, commonArgs), symbols, offsets);

  const elfBuf = fs.readFileSync(elfPath);
  let fwIdentity = null;
  if (symbols["g_fw_identity"]) {
    const idBytes = readElfVirtualBytes(elfBuf, symbols["g_fw_identity"].addr, 56);
    fwIdentity = decodeFwIdentity(idBytes);
  }

  const boardName = fwIdentity ? fwIdentity.boardName : "BOTH";
  const targetExprs = [];
  if (boardName === "GIMBAL" || boardName === "ONE" || boardName === "BOTH") targetExprs.push(...GIMBAL_EXPRS);
  if (boardName === "CHASSIS" || boardName === "ONE" || boardName === "BOTH") targetExprs.push(...CHASSIS_EXPRS);

  // 2b. Chunked -ex GDB queries (unlike -x scripts, -ex continues past any missing symbol)
  const batches = [];
  for (let i = 0; i < targetExprs.length; i += 35) {
    const chunk = targetExprs.slice(i, i + 35);
    const args = [];
    for (const expr of chunk) {
      args.push("-ex", `printf "\\nEXPR|%s|SZ=%zu|", "${expr}", sizeof(${expr})`);
      args.push("-ex", `p &(${expr})`);
    }
    batches.push(args);
  }
  const offArgs = [];
  for (const item of STRUCT_OFFSETS) {
    offArgs.push("-ex", `printf "\\nOFF|%s|%zu\\n", "${item.key}", (size_t)&((${item.type} *)0)->${item.field}`);
  }
  batches.push(offArgs);

  for (const b of batches) {
    parseGdbOutput(runGdbBatch(tools.armGdbExe, elfPath, b), symbols, offsets);
  }

  // Fallback to nm symbol table for static symbols that LTO/DWARF omitted from global GDB scope
  for (const nmName of ["_SEGGER_RTT", "can_instance", "s_cap", "s_pm", "chassis_can_comm", "cmd_can_comm"]) {
    if (!symbols[nmName] && nmSymbols[nmName]) {
      const nm = nmSymbols[nmName];
      symbols[nmName] = {
        addr: nm.addr,
        size: nm.size || (nmName === "can_instance" ? 64 : nmName === "_SEGGER_RTT" ? 168 : 4),
        hex: "0x" + nm.addr.toString(16).padStart(8, "0"),
        type: (nm.size === 4) ? "u32" : "blob",
        cType: nmName === "can_instance" ? "CANInstance *[16]" : (nm.size === 4 ? "void *" : "blob"),
        writable: nm.writable,
      };
    }
  }

  const result = {
    schema: 12,
    elfPath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256,
    fwIdentity,
    symbols,
    offsets,
    nmCount: Object.keys(nmSymbols).length,
  };
  fs.writeFileSync(cacheFile, JSON.stringify(result, null, 2), "utf8");
  return result;
}

module.exports = {
  inspectElf,
  decodeFwIdentity,
};
