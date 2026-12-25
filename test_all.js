// Offline verification suite for JellyCore (Youth/Lite portable minimal system + preserved Full-Mode APIs).
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");

const ROOT = __dirname;
const {
  scanElfForProfile,
  validateProfile,
  stripPointerAndArray,
} = require("./backend/profile_scanner");
const {
  CoreEngine,
  listProfiles,
  buildCoreMotorsSnapshot,
  buildCoreImuSnapshots,
  decodeCanEsrWord,
} = require("./backend/core_engine");
const { createServer } = require("./backend/server");

function runSyntaxChecks() {
  const files = [
    "backend/profile_scanner.js",
    "backend/core_engine.js",
    "backend/server.js",
    "backend/openocd_client.js",
    "backend/elf_inspector.js",
    "backend/calibrator.js",
    "backend/config_manager.js",
    "backend/toolchain_manager.js",
    "backend/github_manager.js",
    "backend/dm_imu_protocol.js",
    "frontend/i18n.js",
    "frontend/app.js",
  ];
  for (const f of files) {
    execFileSync(process.execPath, ["-c", path.join(ROOT, f)], { stdio: "pipe" });
  }
  console.log(`  OK syntax: ${files.length} JS files`);
}

function testTypeHelpers() {
  assert.deepStrictEqual(stripPointerAndArray("DMMotorInstance *[4]"), { baseType: "DMMotorInstance", arrLen: 4, isPointer: true, ptrDepth: 1 });
  assert.deepStrictEqual(stripPointerAndArray("DJIMotorInstance"), { baseType: "DJIMotorInstance", arrLen: 0, isPointer: false, ptrDepth: 0 });
  assert.deepStrictEqual(stripPointerAndArray("volatile imu_t *"), { baseType: "imu_t", arrLen: 0, isPointer: true, ptrDepth: 1 });
  const esr = decodeCanEsrWord((12 << 24) | (5 << 16) | (3 << 4) | 0x01);
  assert.strictEqual(esr.rec, 12);
  assert.strictEqual(esr.tec, 5);
  assert.strictEqual(esr.lecName, "ACK");
  assert.strictEqual(esr.ewgf, 1);
  console.log("  OK stripPointerAndArray & decodeCanEsrWord");
}

function testProfilesAndScanner() {
  const profiles = listProfiles();
  assert(profiles.some((p) => p.id === "sentry_chassis"), "sentry_chassis profile missing");
  assert(profiles.some((p) => p.id === "sentry_gimbal"), "sentry_gimbal profile missing");
  assert(profiles.some((p) => p.id === "custom_robot_template"), "template profile missing");

  const tools = {
    armNmExe: "C:\\Toolchain\\arm-none-eabi-14.3\\bin\\arm-none-eabi-nm.exe",
    armGdbExe: "C:\\Toolchain\\arm-none-eabi-14.3\\bin\\arm-none-eabi-gdb.exe",
  };
  const hasArm = fs.existsSync(tools.armNmExe) && fs.existsSync(tools.armGdbExe);
  const chElf = path.join(ROOT, "data/firmware/chassis/basic_framework.elf");
  const gmElf = path.join(ROOT, "data/firmware/gimbal/basic_framework.elf");

  if (hasArm && fs.existsSync(chElf) && fs.existsSync(gmElf)) {
    const chScan = scanElfForProfile(chElf, tools);
    const selectedCh = chScan.motors.filter((m) => m.selected).map((m) => m.expr);
    assert.strictEqual(selectedCh.length, 8, `Expected 8 real chassis motors, got ${selectedCh.join(",")}`);
    assert(!selectedCh.some((e) => e.includes("motor_instance")), "Pool array should not be default-selected");

    const gmScan = scanElfForProfile(gmElf, tools);
    const selectedGm = gmScan.motors.filter((m) => m.selected).map((m) => m.expr);
    assert.strictEqual(selectedGm.length, 5, `Expected 5 real gimbal motors, got ${selectedGm.join(",")}`);
    assert(gmScan.imus.some((i) => i.expr === "dm_imu_data" && i.selected), "dm_imu_data should be default-selected");
    assert(!gmScan.imus.some((i) => i.expr === "g_dm_imu_active_mode"), "Scalar flag must not be classified as IMU");

    // Validation catches nonexistent symbol with clear Chinese error
    const badVal = validateProfile({ id: "bad", elfPath: chElf, motors: [{ id: "m1", expr: "non_existent_motor_xyz", kind: "dji" }] }, tools);
    assert.strictEqual(badVal.ok, false);
    assert(badVal.errors.some((e) => e.includes("non_existent_motor_xyz")), "Validator must report missing symbol");
    console.log("  OK real ELF auto-scan (chassis=8, gimbal=5 + dm_imu_data) & Chinese validation error");
  } else {
    console.log("  SKIP live ARM scan (arm-none-eabi tools not found on PATH)");
  }

  // Legacy cache fallback works without ARM GDB
  const chProf = JSON.parse(fs.readFileSync(path.join(ROOT, "profiles/sentry_chassis.profile.json"), "utf8"));
  const cacheVal = validateProfile({ ...chProf, elfPath: chElf }, { armGdbExe: "", armNmExe: "" });
  assert.strictEqual(cacheVal.ok, true, `Cache-fallback validate failed: ${cacheVal.errors.join("; ")}`);
  assert.strictEqual(cacheVal.resolved.fromLegacyCache, true);
  console.log("  OK cache-fallback profile validation without ARM toolchain");
}

function testSnapshotBuilders() {
  const profile = {
    motors: [
      { id: "hip0", expr: "hip[0]", label: "LF 髋", group: "hips", kind: "dm" },
      { id: "w0", expr: "wheel[0]", label: "W1", group: "wheels", kind: "dji" },
      { id: "custom0", expr: "my_mot", label: "自定义", group: "custom", kind: "generic" },
    ],
    imus: [
      { id: "imu0", expr: "dm_imu_data", label: "DM-IMU", kind: "dm_imu", eulerSeqSym: "s_euler_seq", gyroSeqSym: "s_gyro_seq", activeModeSym: "g_dm_imu_active_mode" },
    ],
  };
  const raw = {
    "m.hip0.state": 1, "m.hip0.total_deg": -25.4, "m.hip0.torque": 1.8, "m.hip0.t_rotor": 36, "m.hip0.t_mos": 34, "m.hip0.daemon_temp": 10,
    "m.w0.speed": 1200, "m.w0.real_current": 350, "m.w0.set": 1500, "m.w0.stop_flag": 1, "m.w0.temp": 42, "m.w0.daemon_temp": 10,
    "m.custom0.single_deg": 45.2, "m.custom0.vel": 3.5, "m.custom0.temp": 29,
    "imu.imu0.pitch": -2.1, "imu.imu0.roll": 0.5, "imu.imu0.yaw": 91.3, "imu.imu0.yaw_total": 451.3,
    "imu.imu0.gyro_x": 0.0, "imu.imu0.gyro_y": 0.12, "imu.imu0.gyro_z": -0.34,
    "imu.imu0.euler_seq": 10, "imu.imu0.gyro_seq": 10, "imu.imu0.active_mode": 1,
  };
  const ptrs = { hip0: 0x20001000, w0: 0x20001100, custom0: 0x20001200, imu0: 0x20001300 };
  const meta = { hip0: { bus: "CAN1", rxId: 0x11, reloadCount: 10 }, w0: { bus: "CAN1", rxId: 0x201, reloadCount: 10 } };
  const motors = buildCoreMotorsSnapshot(profile, raw, meta, ptrs, true);
  assert.strictEqual(motors.length, 3);
  assert.strictEqual(motors[0].online, true);
  assert.strictEqual(motors[0].torque, 1.8);
  assert.strictEqual(motors[1].speedRpm, 1200);
  assert.strictEqual(motors[2].kind, "generic");
  assert.strictEqual(motors[2].angleDeg, 45.2);

  const trackers = {};
  const imu1 = buildCoreImuSnapshots(profile, raw, {}, ptrs, trackers, true, 1000);
  assert.strictEqual(imu1[0].healthState, "detecting");
  const imu2 = buildCoreImuSnapshots(profile, { ...raw, "imu.imu0.euler_seq": 20, "imu.imu0.gyro_seq": 20 }, {}, ptrs, trackers, true, 1500);
  assert.strictEqual(imu2[0].online, true);
  assert.strictEqual(imu2[0].activeMode, "active");
  assert.strictEqual(imu2[0].eulerHz, 20);
  console.log("  OK buildCoreMotorsSnapshot (DM/DJI/generic) & buildCoreImuSnapshots (Hz/mode)");
}

async function testServerSmoke() {
  const tmpCfg = path.join(os.tmpdir(), `jc_test_${Date.now()}.json`);
  fs.writeFileSync(tmpCfg, JSON.stringify({ activeProfileId: "sentry_chassis" }), "utf8");
  const core = new CoreEngine(tmpCfg);
  const ctx = createServer({ coreEngine: core });
  await new Promise((r) => ctx.server.listen(0, "127.0.0.1", r));
  const port = ctx.server.address().port;
  const postRpc = (method, params = {}) => new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ method, params }), "utf8");
    const req = http.request({ host: "127.0.0.1", port, path: "/api/rpc", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": body.length } }, (res) => {
      let buf = "";
      res.on("data", (c) => (buf += c));
      res.on("end", () => resolve(JSON.parse(buf)));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });

  try {
    const st = await postRpc("status.get");
    assert.strictEqual(st.ok, true);
    assert.strictEqual(st.result.engineMode, "jellycore");
    assert.strictEqual(st.result.coreVersion, "0.1.1");
    assert.strictEqual(st.result.activeProfile.id, "sentry_chassis");

    const man = await postRpc("api.manifest");
    assert.strictEqual(man.ok, true);
    assert(man.result.preservedFullModeApis.includes("calib.chassisTauArm.start"));
    assert(man.result.preservedFullModeApis.includes("git.*"));

    const bk = await postRpc("config.backups.list");
    assert.strictEqual(bk.ok, true);

    const html = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/`, (res) => {
        let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(b));
      }).on("error", reject);
    });
    assert(html.includes("profileWizardModal") && html.includes("JellyCore"), "Frontend HTML missing wizard");
    console.log("  OK HTTP + RPC smoke test (JellyCore APIs + preserved Full-Mode APIs)");
  } finally {
    await ctx.dispose();
    try { fs.unlinkSync(tmpCfg); } catch {}
  }
}

(async function main() {
  console.log("=== JellyCore Offline Verification Suite ===");
  runSyntaxChecks();
  testTypeHelpers();
  testProfilesAndScanner();
  testSnapshotBuilders();
  await testServerSmoke();
  console.log("\nALL JELLYCORE OFFLINE CHECKS PASSED!");
})().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
