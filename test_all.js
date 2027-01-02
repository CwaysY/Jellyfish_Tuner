// Automated offline verification suite for Jellyfish Tuner (zero hardware required).
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const ROOT = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "data/config.json"), "utf8"));
const elf = require("./backend/elf_inspector");
const cm = require("./backend/config_manager");
const dm = require("./backend/dm_imu_protocol");
const oc = require("./backend/openocd_client");
const cal = require("./backend/calibrator");
const gm = require("./backend/github_manager");
const tm = require("./backend/toolchain_manager");
const { createServer } = require("./backend/server");
const http = require("http");

async function main() {
  console.log("=== 1. JS Syntax Check ===");
  for (const rel of [
    "backend/elf_inspector.js",
    "backend/openocd_client.js",
    "backend/dm_imu_protocol.js",
    "backend/config_manager.js",
    "backend/calibrator.js",
    "backend/github_manager.js",
    "backend/git_cred_helper.js",
    "backend/toolchain_manager.js",
    "backend/rtt_reader.js",
    "backend/can_id_audit.js",
    "backend/release_updater.js",
    "backend/server.js",
    "frontend/i18n.js",
    "frontend/app.js",
  ]) {
    execFileSync(process.execPath, ["-c", path.join(ROOT, rel)]);
    console.log("  OK syntax:", rel);
  }

  console.log("=== 2. Pure Math & Protocol Unit Tests ===");
  // Cosine fit with +/-0.18 Nm Coulomb hysteresis (matches gimbal.c cos(theta - cg_deg))
  const pts2 = [];
  const trueKg = 1.65, trueCg = 14.5, trueOff = 0.08, trueSign = -1;
  for (let th = -28; th <= 6; th += 2) {
    const base = trueSign * trueKg * Math.cos(((th - trueCg) * Math.PI) / 180);
    pts2.push({ targetDeg: th, dir: "up", thetaDeg: th, torqueNm: base + 0.18 });
    pts2.push({ targetDeg: th, dir: "dn", thetaDeg: th, torqueNm: base - 0.18 });
  }
  const fit = cal.fitCosineModel(pts2, -1);
  assert.strictEqual(fit.fitOffset, false);
  assert.strictEqual(fit.offset, 0);
  assert(Math.abs(fit.k_g - trueKg) < 1e-4, `2p k_g mismatch: ${fit.k_g}`);
  assert(Math.abs(fit.cg_deg - trueCg) < 1e-3, `2p cg_deg mismatch: ${fit.cg_deg}`);
  assert(fit.r2 > 0.99999, `2p R2 too low: ${fit.r2}`);
  assert(Math.abs(fit.meanHystNm - 0.18) < 1e-4, `hyst mismatch: ${fit.meanHystNm}`);

  // Explicit 3-parameter fit with offset
  const pts3 = [];
  for (let th = -28; th <= 6; th += 2) {
    const base = trueOff + trueSign * trueKg * Math.cos(((th - trueCg) * Math.PI) / 180);
    pts3.push({ targetDeg: th, dir: "up", thetaDeg: th, torqueNm: base + 0.18 });
    pts3.push({ targetDeg: th, dir: "dn", thetaDeg: th, torqueNm: base - 0.18 });
  }
  const fit3 = cal.fitCosineModel(pts3, -1, { fitOffset: true });
  assert.strictEqual(fit3.fitOffset, true);
  assert(Math.abs(fit3.k_g - trueKg) < 1e-4, `3p k_g mismatch: ${fit3.k_g}`);
  assert(Math.abs(fit3.cg_deg - trueCg) < 1e-3, `3p cg_deg mismatch: ${fit3.cg_deg}`);
  assert(Math.abs(fit3.offset - trueOff) < 1e-4, `3p offset mismatch: ${fit3.offset}`);

  // Narrow-arc regression check: default 2-param fit stays bounded instead of drifting
  const narrowPts = [];
  const noise = [0.008, -0.006, 0.005, -0.009, 0.004, 0.007, -0.005, 0.006, -0.004, -0.007, 0.008, -0.003, 0.005];
  for (let i = 0; i < noise.length; i++) {
    const th = -31 + i * 2.5;
    const base = 1.04 * Math.cos(((th - (-38.3)) * Math.PI) / 180) + noise[i];
    narrowPts.push({ targetDeg: th, dir: "up", thetaDeg: th, torqueNm: base + 0.65 });
    narrowPts.push({ targetDeg: th, dir: "dn", thetaDeg: th, torqueNm: base - 0.65 });
  }
  const fitNarrow = cal.fitCosineModel(narrowPts, 1);
  assert.strictEqual(fitNarrow.offset, 0);
  assert(Math.abs(fitNarrow.k_g - 1.04) < 0.05, `narrow k_g drifted: ${fitNarrow.k_g}`);
  assert(Math.abs(fitNarrow.cg_deg - (-38.3)) < 3.0, `narrow cg drifted: ${fitNarrow.cg_deg}`);

  // Unpaired single-direction endpoints must be dropped when bidirectional pairs exist
  const withUnpaired = [
    ...narrowPts,
    { targetDeg: -36, dir: "dn", thetaDeg: -36, torqueNm: 1.72 },
    { targetDeg: 4, dir: "up", thetaDeg: 4, torqueNm: 0.15 },
  ];
  const fitClean = cal.fitCosineModel(withUnpaired, 1);
  assert.strictEqual(fitClean.unpairedDroppedCount, 2);
  assert.strictEqual(fitClean.k_g, fitNarrow.k_g);
  assert.strictEqual(fitClean.cg_deg, fitNarrow.cg_deg);

  // Continuous sweep binning trims turnaround margins against actual IMU extrema and rejects spikes/braking bins
  const stream = [];
  for (let th = -33; th <= 1.6 + 1e-6; th += 0.2) {
    const g = 1.04 * Math.cos(((th - (-38.3)) * Math.PI) / 180);
    // Simulate IMU lag + violent braking spike near actual upper turnaround (th > -2.5)
    if (th <= 0.2) {
      const upBrake = th > -2.4 ? 0.9 : 0;
      const dnBrake = th < -30.5 ? -0.9 : 0;
      stream.push({ dir: "up", thetaDeg: th, torqueNm: g - 0.72 + upBrake, errDeg: 0.1, velRadS: 0.12 });
      stream.push({ dir: "dn", thetaDeg: th, torqueNm: g + 0.72 + dnBrake, errDeg: -0.1, velRadS: -0.12 });
    }
  }
  // Reverse-jerk spike at -15 deg + single high-variance bump inside an interior bin around -19 deg
  stream.push({ dir: "up", thetaDeg: -15, torqueNm: 4.9, errDeg: 0, velRadS: -0.4 });
  for (let k = 0; k < 4; k++) {
    stream.push({ dir: "up", thetaDeg: -19.0 + k * 0.1, torqueNm: 1.4, errDeg: 0, velRadS: 0.05 });
  }
  const binned = cal.binPitchSweepSamples(stream, { lo: -33, hi: 1.6, stepDeg: 2.5 });
  assert.strictEqual(binned.reverseRejected, 1);
  assert(binned.outlierBinsRejected >= 1, `expected high-std interior bin rejected, got ${binned.outlierBinsRejected}`);
  assert(binned.pairedBins >= 8, `too few bins: ${binned.pairedBins}`);
  assert(binned.innerHi <= 0.2 - 2.5 + 1e-6, `bin edge leaked past actual IMU turnaround: ${binned.innerHi}`);
  const fitBin = cal.fitCosineModel(binned.binnedPoints, 1);
  assert(Math.abs(fitBin.k_g - 1.04) < 1e-3, `binned k_g mismatch: ${fitBin.k_g}`);
  assert(Math.abs(fitBin.cg_deg - (-38.3)) < 0.05, `binned cg mismatch: ${fitBin.cg_deg}`);
  assert(fitBin.r2 > 0.9999, `binned R2 too low: ${fitBin.r2}`);
  console.log(`  OK fitCosineModel: 2p(k_g=${fit.k_g.toFixed(4)}, cg=${fit.cg_deg.toFixed(2)}), 3p(off=${fit3.offset.toFixed(4)}), narrow(k_g=${fitNarrow.k_g.toFixed(4)}, cg=${fitNarrow.cg_deg.toFixed(2)}), binned(bins=${binned.pairedBins}, k_g=${fitBin.k_g.toFixed(4)}, cg=${fitBin.cg_deg.toFixed(2)})`);

  // LEG_TABLE & TAU_ARM math
  const sentryCfg = cm.readAllConfig(cfg.workspaceDir, "SENTRY");
  assert.strictEqual(sentryCfg.legTable.length, 25);
  assert.strictEqual(sentryCfg.tauArmTable.length, 4);
  assert.strictEqual(sentryCfg.legCalib.length, 4);
  for (const car of ["SENTRY", "FIRST", "EIGHTH"]) {
    const c = cm.readAllConfig(cfg.workspaceDir, car);
    const upZ = cal.buildTauArmSweepHeights(c.legTable, c.defines.CHASSIS_H_MIN + 0.004, c.defines.CHASSIS_H_HIGH - 0.004);
    assert.strictEqual(upZ.length, c.legTable.length, `${car} sweep height count mismatch`);
    assert.strictEqual(new Set(upZ.map((z) => z.toFixed(4))).size, c.legTable.length, `${car} duplicate sweep heights`);
  }
  const g0 = cal.interpLegGeo(sentryCfg.legTable, -0.5);
  assert(g0.ell > 0.05 && g0.height > 0.06 && g0.height < 0.16 && g0.ellRef > 0.05);
  // Check ell continuity across an interior node and ell^2 impedance scaling clamp
  const qNode = sentryCfg.legTable[10].hip;
  const gL = cal.interpLegGeo(sentryCfg.legTable, qNode - 1e-5);
  const gR = cal.interpLegGeo(sentryCfg.legTable, qNode + 1e-5);
  assert(Math.abs(gL.ell - gR.ell) < 1e-4, `ell jump across node: ${gL.ell} vs ${gR.ell}`);
  const sHi = cal.computeTauArmSample({ q: [-1.26, 0, 0, 0], qStar: [-1.36, 0, 0, 0], tau: [1.5, 0, 0, 0], fAtt: [5.0, 0, 0, 0], kv: 16, legMass: sentryCfg.defines.LEG_MASS, legTable: sentryCfg.legTable });
  assert(Math.abs(sHi[0].spring - 0.4) < 1e-4, `expected clamped high-stance spring 0.4, got ${sHi[0].spring}`);
  // tauArm must equal tau - N_nom * ell (NOT subtracting spring or f_att * ell, avoiding tau_arm_old tautology)
  assert(Math.abs(sHi[0].tauArm - (1.5 - sHi[0].bodyTorque)) < 1e-6, `tauArm must not subtract spring/fAtt: got ${sHi[0].tauArm}`);
  const recs = [];
  for (let k = 0; k < 8; k++) {
    const z = 0.065 + k * 0.012;
    const node = sentryCfg.legTable[Math.min(24, Math.floor((k / 7) * 24))];
    for (const [dir, dh] of [["up", 0.15], ["dn", -0.15]]) {
      const geo = cal.interpLegGeo(sentryCfg.legTable, node.hip);
      const nNom = (sentryCfg.defines.LEG_MASS * 9.81) / 4;
      const trueArm = 0.72 + 0.1 * Math.sin(node.hip);
      const tauMeas = nNom * geo.ell + trueArm + dh;
      const legs = cal.computeTauArmSample({
        q: [node.hip, node.hip, node.hip, node.hip],
        qStar: [node.hip - 0.08, node.hip - 0.08, node.hip - 0.08, node.hip - 0.08],
        tau: [tauMeas, tauMeas, tauMeas, tauMeas],
        fAtt: [8.0, -8.0, 8.0, -8.0],
        kv: 120,
        legMass: sentryCfg.defines.LEG_MASS,
        legTable: sentryCfg.legTable,
      });
      recs.push({ targetZ: z, dir, legs });
    }
  }
  const builtTau = cal.buildTauArmTables(recs, sentryCfg.legTable);
  assert.strictEqual(builtTau.tables.length, 4);
  assert.strictEqual(builtTau.tables[0].length, 25);
  assert(Math.abs(builtTau.tables[0][0] - 0.72) < 0.02, `TAU_ARM[0][0] mismatch: ${builtTau.tables[0][0]}`);
  assert(Math.abs(builtTau.diagnostics[0].maxHystNm - 0.15) < 1e-3, `hyst mismatch: ${builtTau.diagnostics[0].maxHystNm}`);
  assert.strictEqual(builtTau.diagnostics[0].coveredPct, 100);
  // Actual-q pairing with shifted q per targetZ, stuck DN turnaround plateau, and bounded linear extrapolation
  const trueLin = (q) => 0.70 - 0.60 * q; // sloped: 0.70 at q=0, 1.456 at q=-1.26
  const shiftRecs = [];
  const makeRec = (z, dir, qVal, dh, fAttVal = 0) => {
    const geo = cal.interpLegGeo(sentryCfg.legTable, qVal);
    const nNom = (sentryCfg.defines.LEG_MASS * 9.81) / 4;
    const tauMeas = nNom * geo.ell + trueLin(qVal) + dh;
    const legs = cal.computeTauArmSample({
      q: [qVal, qVal, qVal, qVal],
      qStar: [qVal - 0.12, qVal - 0.12, qVal - 0.12, qVal - 0.12],
      tau: [tauMeas, tauMeas, tauMeas, tauMeas],
      fAtt: [fAttVal, fAttVal, fAttVal, fAttVal],
      kv: 32,
      legMass: sentryCfg.defines.LEG_MASS,
      legTable: sentryCfg.legTable,
    });
    return { targetZ: z, dir, legs };
  };
  for (let k = 0; k < 14; k++) {
    const z = 0.070 + k * 0.005;
    const qUp = -0.10 - k * 0.055; // [-0.10 .. -0.815]
    shiftRecs.push(makeRec(z, "up", qUp, +0.65, 6.0));
  }
  // DN starts with 3 stuck turnaround samples at -0.815 (un-reversed +0.65 friction!) then breaks free with 0.06 rad lag
  shiftRecs.push(makeRec(0.135, "dn", -0.815, +0.65, 6.0));
  shiftRecs.push(makeRec(0.130, "dn", -0.815, +0.20, 6.0));
  shiftRecs.push(makeRec(0.125, "dn", -0.815, -0.25, 6.0));
  for (let k = 10; k >= 0; k--) {
    const z = 0.070 + k * 0.005;
    const qDn = -0.16 - k * 0.055; // [-0.71 .. -0.16], shifted by 0.06 rad vs UP at same z
    shiftRecs.push(makeRec(z, "dn", qDn, -0.65, 6.0));
  }
  const builtShift = cal.buildTauArmTables(shiftRecs, sentryCfg.legTable);
  const d0 = builtShift.diagnostics[0];
  assert(d0.stuckDropped >= 3, `expected stuck DN plateau dropped >= 3, got ${d0.stuckDropped}`);
  assert(Math.abs(d0.qCoveredMin - (-0.71)) < 1e-3 && Math.abs(d0.qCoveredMax - (-0.16)) < 1e-3, `overlap mismatch: [${d0.qCoveredMin}, ${d0.qCoveredMax}]`);
  assert(Math.abs(d0.maxHystNm - 0.65) < 0.02, `actual-q hyst mismatch: ${d0.maxHystNm}`);
  assert(d0.uncoveredLow > 0 && d0.uncoveredHigh > 0 && d0.coveredPct < 90, `expected uncovered endpoints reported: ${JSON.stringify({ l: d0.uncoveredLow, h: d0.uncoveredHigh, p: d0.coveredPct })}`);
  // Linear extrapolation should track sloped trueLin closely at both uncovered ends (not flat-clamp to 1.126 / 0.796)
  assert(Math.abs(builtShift.tables[0][0] - trueLin(0)) < 0.02, `low-stance extrap mismatch: ${builtShift.tables[0][0]} vs ${trueLin(0)}`);
  const qTop = sentryCfg.legTable[24].hip;
  assert(Math.abs(builtShift.tables[0][24] - trueLin(qTop)) < 0.02, `high-stance extrap mismatch: ${builtShift.tables[0][24]} vs ${trueLin(qTop)}`);
  console.log(`  OK buildTauArmTables: 4x25 hyst=${builtTau.diagnostics[0].maxHystNm.toFixed(3)} Nm, shifted-q hyst=${d0.maxHystNm.toFixed(3)} Nm, cov=${d0.coveredPct}%, stuckDropped=${d0.stuckDropped}`);

  // Continuous TAU_ARM stream binning: stall/snap rejection + turnaround trim + Huber-IRLS smooth fit
  const trueSmooth = (q) => 0.45 + 0.18 * Math.cos(q + 0.4) - 0.12 * q;
  const nNomS = (sentryCfg.defines.LEG_MASS * 9.81) / 4;
  const tauStream = [];
  const pushFrame = (dir, qVal, qdVal, dh) => {
    const geo = cal.interpLegGeo(sentryCfg.legTable, qVal);
    const tVal = nNomS * geo.ell + trueSmooth(qVal) + dh;
    tauStream.push({ dir, targetZ: geo.height, theta: 0, phi: 0, q: [qVal, qVal, qVal, qVal], qd: [qdVal, qdVal, qdVal, qdVal], tau: [tVal, tVal, tVal, tVal] });
  };
  for (let cyc = 0; cyc < 3; cyc++) {
    for (let i = 0; i <= 180; i++) {
      const qVal = -0.06 - (1.02 * i) / 180; // [-0.06 .. -1.08]
      const jit = ((i * 7 + cyc * 13) % 11 - 5) * 0.012;
      pushFrame("up", qVal, -0.22, +0.85 + jit);
    }
    // Stalled DM4340 turnaround frames (qd=+0.0137 standstill offset, un-reversed +0.85 friction)
    for (let s = 0; s < 5; s++) pushFrame("dn", -1.08, +0.0137, +0.85);
    for (let i = 0; i <= 180; i++) {
      const qVal = -1.08 + (1.02 * i) / 180;
      const jit = ((i * 5 + cyc * 17) % 11 - 5) * 0.012;
      // Inject a consistent +0.9 Nm outlier bin near q=-0.525 and a breakaway hyst surge near left edge q=-0.998
      const spike = Math.abs(qVal - (-0.525)) < 0.02 ? +0.90 : 0;
      const breakaway = Math.abs(qVal - (-0.998)) < 0.025 ? -0.95 : 0;
      pushFrame("dn", qVal, +0.22, -0.85 + jit + spike + breakaway);
    }
    // Mid-sweep stalled & snap-release DN artifacts
    for (let s = 0; s < 4; s++) pushFrame("dn", -0.72, +0.0137, -1.55);
    for (let s = 0; s < 2; s++) pushFrame("dn", -0.68, +1.85, +0.95);
  }
  const contBuilt = cal.binTauArmSweepSamples(tauStream, sentryCfg.legTable, { legMass: sentryCfg.defines.LEG_MASS });
  const cd0 = contBuilt.diagnostics[0];
  assert(cd0.stalledRejected >= 27, `expected stalledRejected >= 27, got ${cd0.stalledRejected}`);
  assert(cd0.fastRejected >= 6, `expected fastRejected >= 6, got ${cd0.fastRejected}`);
  assert(cd0.pairedBins >= 15, `expected pairedBins >= 15, got ${cd0.pairedBins}`);
  assert(Math.abs(cd0.medHystNm - 0.85) < 0.05, `continuous medHyst mismatch: ${cd0.medHystNm}`);
  let maxCovErr = 0;
  for (let k = 0; k < sentryCfg.legTable.length; k++) {
    const qk = sentryCfg.legTable[k].hip;
    const err = Math.abs(contBuilt.tables[0][k] - trueSmooth(qk));
    if (qk >= cd0.qCoveredMin && qk <= cd0.qCoveredMax) {
      if (err > maxCovErr) maxCovErr = err;
    } else {
      assert(err < 0.08, `continuous extrap err too high at k=${k} q=${qk.toFixed(3)}: ${err.toFixed(4)}`);
    }
  }
  assert(maxCovErr < 0.04, `continuous smooth fit err too high (incl. outlier bin): ${maxCovErr.toFixed(4)}`);
  assert(contBuilt.stepRecords.length >= 20, `expected compact binned stepRecords, got ${contBuilt.stepRecords.length}`);
  console.log(`  OK binTauArmSweepSamples: bins=${cd0.pairedBins}, medHyst=${cd0.medHystNm.toFixed(3)} Nm, maxCovErr=${maxCovErr.toFixed(4)} Nm, rmse=${cd0.fitRmseNm.toFixed(3)}, drop(stall=${cd0.stalledRejected},fast=${cd0.fastRejected})`);

  // LEG_CALIB zero calculation
  const calibOut = cal.computeLegCalibFromAngles([12.5, -8.3, 4.1, -15.2], sentryCfg.legCalib, 0);
  assert.strictEqual(calibOut[0].newZeroDeg, 12.5);
  console.log("  OK computeLegCalibFromAngles");

  // DM-IMU protocol roundtrip
  const cmdPkt = dm.buildCommand(dm.DM_CMD.CAN_BAUD, Buffer.from([0x00]));
  assert.strictEqual(cmdPkt[0], 0xa5);
  assert.strictEqual(cmdPkt[cmdPkt.length - 1], 0x5a);
  const stFrame = Buffer.alloc(19);
  stFrame[0] = 0x55; stFrame[1] = 0xaa; stFrame[2] = 0x01; stFrame[3] = 0x03;
  stFrame.writeFloatLE(1.25, 4); stFrame.writeFloatLE(-6.5, 8); stFrame.writeFloatLE(42.0, 12);
  stFrame.writeUInt16LE(dm.crc16CcittFalse(stFrame.subarray(0, 16)), 16);
  stFrame[18] = 0x0a;
  const parsedSt = dm.parseStreamFrames(stFrame);
  assert.strictEqual(parsedSt.frames.length, 1);
  assert(Math.abs(parsedSt.frames[0].pitch - (-6.5)) < 1e-4);
  console.log("  OK dm_imu_protocol CRC & stream parse");

  // Motor snapshot builder (GIMBAL & CHASSIS + fault/stall flags)
  const chMotors = cal.buildMotorsSnapshot(
    {
      "hip0.state": 1, "hip0.daemon_temp": 10, "hip0.total_deg": 60.8, "s_in.q[0]": -1.077, "s_out.q_star[0]": -1.161,
      "driven2.ecd": 4128, "driven2.speed": 0, "driven2.real_current": -1965, "driven2.set": -1996, "driven2.stop_flag": 1, "driven2.daemon_temp": 10,
      "driven0.ecd": 7297, "driven0.speed": -13, "driven0.real_current": -1964, "driven0.set": -1997, "driven0.stop_flag": 1, "driven0.daemon_temp": 0,
    },
    { driven2: { bus: "CAN1", txId: 3, rxId: 0x203, reloadCount: 10 }, hip0: { bus: "CAN1", txId: 1, rxId: 0x11, reloadCount: 10 } },
    { hip: [0x2000a548, 0, 0, 0], driven: [0x20009ab8, 0, 0x2000a000, 0] },
    "CHASSIS"
  );
  assert.strictEqual(chMotors.hips.length, 4);
  assert.strictEqual(chMotors.wheels.length, 4);
  assert.strictEqual(chMotors.hips[0].online, true);
  assert.strictEqual(chMotors.wheels[2].stalled, true);
  assert.strictEqual(chMotors.wheels[0].online, false);

  // SWD power-loss auto-disconnect behavior (offline mock)
  const tmpCfg = path.join(ROOT, "data/config.json");
  const eng = new cal.TunerEngine(tmpCfg);
  eng.pollErrorDisconnectThreshold = 3;
  eng.elfInfo = { symbols: { g_fw_identity: { addr: 0x20000100, type: "u32" } }, offsets: {} };
  eng.connected = true;
  eng.linkHealth = { state: "ok", errStreak: 0, lastOkAt: Date.now(), lastError: null };
  eng.lastTelemetry = { ts: Date.now(), board: "CHASSIS", raw: {} };
  let sessionDisconnects = 0;
  eng.session = {
    readMany: async () => { throw new Error("read_memory 异常 (2000016c x 120): failed to read memory"); },
    disconnect: async () => { sessionDisconnects++; },
  };
  eng.startPolling(10);
  for (let i = 0; i < 40 && eng.connected; i++) await new Promise((r) => setTimeout(r, 25));
  assert.strictEqual(eng.connected, false, "Expected auto-disconnect after continuous SWD read failures");
  assert.strictEqual(eng.lastTelemetry, null, "Expected stale telemetry cleared on auto-disconnect");
  assert(eng.disconnectReason && eng.disconnectReason.includes("断电"), `Unexpected disconnectReason: ${eng.disconnectReason}`);
  assert.strictEqual(sessionDisconnects, 1);
  eng.dispose();
  console.log("  OK buildMotorsSnapshot + SWD power-loss auto-disconnect");

  // GitHub remote parsing, GitLens graph lane layout, and fail-closed auth gate
  assert.strictEqual(gm.parseGithubRepoFromUrl("https://github.com/CwaysY/Jellyfish.git")?.fullName, "CwaysY/Jellyfish");
  assert.strictEqual(gm.parseGithubRepoFromUrl("git@github.com:CwaysY/Jellyfish.git")?.fullName, "CwaysY/Jellyfish");
  assert.strictEqual(gm.parseRepoWebInfo("https://github.com/CwaysY/Jellyfish_Tuner.git")?.provider, "github");
  assert.strictEqual(gm.parseRepoWebInfo("https://github.com/CwaysY/Jellyfish_Tuner.git")?.webUrl, "https://github.com/CwaysY/Jellyfish_Tuner");
  const layout = gm.computeCommitGraphLayout([
    { hash: "c5", parents: ["c4", "c3"], refs: [{ kind: "head", label: "HEAD -> chassis" }], subject: "merge nav" },
    { hash: "c3", parents: ["c2"], refs: [{ kind: "remote", label: "origin/nav" }], subject: "nav commit" },
    { hash: "c4", parents: ["c2"], refs: [], subject: "chassis commit" },
    { hash: "c2", parents: ["c1"], refs: [], subject: "base commit" },
    { hash: "c1", parents: [], refs: [], subject: "init" },
  ]);
  assert.strictEqual(layout.rows.length, 5);
  assert(layout.maxCols >= 2, `Expected >=2 lanes for branch+merge, got ${layout.maxCols}`);
  assert(layout.rows[0].bottomEdges.length >= 2, "Merge commit must draw >=2 parent edges");
  const mgr = new gm.GitHubGitManager(() => cfg.workspaceDir, () => ROOT);
  const prev = await mgr.getPreviewInfo();
  assert.strictEqual(prev.githubRepoFullName, "CwaysY/Jellyfish");
  assert.strictEqual(prev.repoWebUrl, "https://github.com/CwaysY/Jellyfish");
  assert.strictEqual(prev.hostBranch, "Host_Win");
  assert.strictEqual(prev.hostGitReady, true);
  // Decoupling guardrails check (logged-in state mocked only inside local unit test)
  mgr.session = { loggedIn: true, user: { login: "unit-test" }, token: "dummy" };
  let blockFwToHost = false;
  try { await mgr.checkout({ repoTarget: "firmware", branch: "Host_Win" }); } catch { blockFwToHost = true; }
  assert(blockFwToHost, "Expected firmware repo to block switching to Host_Win");
  let blockHostToChassis = false;
  try { await mgr.checkout({ repoTarget: "host", branch: "chassis" }); } catch { blockHostToChassis = true; }
  assert(blockHostToChassis, "Expected host repo to block switching to chassis");
  mgr.session = { loggedIn: false, user: null, token: null };
  let authBlocked = false;
  try { await mgr.getOverview(); } catch { authBlocked = true; }
  assert(authBlocked, "Expected getOverview() to block when GitHub is not logged in");
  let graphBlocked = false;
  try { await mgr.getCommitGraph(); } catch { graphBlocked = true; }
  assert(graphBlocked, "Expected getCommitGraph() to block when GitHub is not logged in");
  console.log(`  OK github_manager (repo=${prev.repoWebUrl || prev.githubRepoFullName}, Host_Win decoupled guardrails, fail-closed auth)`);

  // HTTP Server + UI static + RPC fail-closed check
  const ctx = createServer({ engine: eng });
  await new Promise((r) => ctx.server.listen(0, "127.0.0.1", r));
  const port = ctx.server.address().port;
  const html = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/`, (res) => {
      let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve(b));
    }).on("error", reject);
  });
  assert(
    html.includes("motorStatusCard") &&
    html.includes("tab-git") &&
    html.includes("gitGraphBody") &&
    html.includes("scopeChannelGroups") &&
    html.includes("chkScopeNormalize") &&
    html.includes("btnTargetHost") &&
    html.includes("btnHostPullUpdate") &&
    html.includes("btnGitDeleteBranch") &&
    html.includes("chkGitCreateSyncRemote") &&
    html.includes("selUiFont") &&
    html.includes("btnOpenSettings") &&
    html.includes("settingsModal") &&
    html.includes("rngFontSize") &&
    html.includes("langSwitch"),
    "Frontend HTML missing new sections"
  );
  const cssSrc = fs.readFileSync(path.join(ROOT, "frontend/styles.css"), "utf8");
  assert(!cssSrc.includes("clip-path:"), "styles.css must avoid clip-path on text containers for ClearType sharpness");
  assert(!cssSrc.includes("Microsoft YaHei UI"), "styles.css must not force blurry Microsoft YaHei UI");
  assert(cssSrc.includes("button, input, select, textarea { font-family: inherit; }"), "Form controls must inherit --ui font");
  assert(cssSrc.includes("--ui-base-size"), "styles.css must support dynamic --ui-base-size font scaling");
  assert(cssSrc.includes(".m-stripes") && cssSrc.includes(".gauge-needle-group"), "styles.css must define BMW M4 gauge dial styles");
  assert(!cssSrc.includes("transition: transform 65ms linear"), "Gauge needles must use smooth rAF interpolation instead of 65ms linear step transitions");
  assert(
    cssSrc.includes("bmwIgnitionHalo") &&
    cssSrc.includes("swd-ignition-flash") &&
    cssSrc.includes(".bmw-headlight-cones") &&
    cssSrc.includes(".bmw-m-horizon"),
    "styles.css must define BMW headlight breathing ignition flash"
  );
  assert(html.includes("bmwIgnitionStage"), "Frontend HTML must include BMW ignition overlay stage");
  assert(
    html.includes('href="/jellyfish.svg"') &&
    html.includes("brandJellyBell") &&
    !html.includes('<polygon points="6,2') &&
    fs.existsSync(path.join(ROOT, "frontend/jellyfish.svg")) &&
    fs.existsSync(path.join(ROOT, "frontend/favicon.png")) &&
    fs.existsSync(path.join(ROOT, "frontend/favicon.ico")) &&
    fs.existsSync(path.join(ROOT, "bin/jellyfish.ico")),
    "Frontend and launcher assets must include SpongeBob Jellyfish icons instead of old geometric polygon"
  );
  assert(
    html.includes("btnToolchainStatus") &&
    html.includes("toolchainModal") &&
    html.includes("btnBrowseToolchainDir") &&
    html.includes("btnToolchainAddPath") &&
    html.includes("dualCommCard") &&
    html.includes("btnTestDualComm") &&
    html.includes("btnTestPcComm") &&
    html.includes("btnResetCommFails"),
    "Frontend HTML must include toolchain checker, dual-board CAN, Mini-PC comm, and fail-reset controls"
  );
  const appSrcCheck = fs.readFileSync(path.join(ROOT, "frontend/app.js"), "utf8");
  assert(
    appSrcCheck.includes("runWithToolchainGate") &&
    appSrcCheck.includes('rpc("toolchain.scan"') &&
    appSrcCheck.includes('rpc("comm.dualTest"') &&
    appSrcCheck.includes('rpc("comm.pcTest"') &&
    appSrcCheck.includes("renderDualCommStatus") &&
    appSrcCheck.includes("runAutoConnectCommTests") &&
    appSrcCheck.includes("commFailCount"),
    "app.js must implement toolchain checks, auto 2x comm test on SWD connect, failure counter, and Mini-PC comm test"
  );
  assert(appSrcCheck.includes("data-gauge-needle") && appSrcCheck.includes("updateOrRenderDashboardGauges"), "app.js must implement BMW M4 needle gauges with in-place updates");
  assert(
    appSrcCheck.includes("stepGaugeAnimations") &&
    appSrcCheck.includes("triggerBmwIgnitionFlash") &&
    appSrcCheck.includes("swdNeedleSweepPeakUntil"),
    "app.js must implement rAF gauge smoothing, SWD ignition flash, and cluster welcome needle sweep"
  );
  assert(!appSrcCheck.includes("支反力"), "app.js must not use ambiguous 支反力 wording");
  assert(
    /function showToast[\s\S]{0,400}stack\.prepend\(el\)[\s\S]{0,160}lastElementChild/.test(appSrcCheck),
    "showToast must insert newest toast at the top and evict oldest from bottom"
  );
  const gValFnMatch = appSrcCheck.match(/function gaugeValToDeg\(val, min, max\) \{[\s\S]*?\n\}/);
  assert(gValFnMatch, "Expected gaugeValToDeg function in app.js");
  const testGaugeValToDeg = new Function("GAUGE_START_DEG", "GAUGE_SWEEP_DEG", `return (${gValFnMatch[0]});`)(145, 250);
  assert(testGaugeValToDeg(-60, 15, -75) > testGaugeValToDeg(0, 15, -75), "ch_q0 gauge must rotate clockwise as leg rises from 0 to -60 deg");

  // Verify i18n zh/en dictionaries have identical keys and browser helper loads cleanly
  const i18nSrc = fs.readFileSync(path.join(ROOT, "frontend/i18n.js"), "utf8").replace(/\r\n/g, "\n");
  const zhBlock = i18nSrc.match(/\bzh:\s*\{([\s\S]*?)\n\s*\},\n\s*en:\s*\{/);
  const enBlock = i18nSrc.match(/\ben:\s*\{([\s\S]*?)\n\s*\},\n\s*\};/);
  assert(zhBlock && enBlock, "i18n.js must define zh and en dictionaries");
  const extractKeys = (blk) => new Set([...blk.matchAll(/"([^"]+)":/g)].map((m) => m[1]));
  const zhKeys = extractKeys(zhBlock[1]);
  const enKeys = extractKeys(enBlock[1]);
  for (const k of zhKeys) assert(enKeys.has(k), `i18n missing en key: ${k}`);
  for (const k of enKeys) assert(zhKeys.has(k), `i18n missing zh key: ${k}`);
  assert(zhKeys.size >= 100, `Expected full UI i18n coverage, got ${zhKeys.size} keys`);

  const tcCtx = await ctx.handleRpc("toolchain.inspect", { includeRegistryPath: false });
  assert(tcCtx && tcCtx.vscodeBuild && typeof tcCtx.vscodeBuild.found === "boolean", "toolchain.inspect must report VS Code STM32Cube build chain availability");
  assert(Array.isArray(tcCtx.missingObserveIds) && Array.isArray(tcCtx.missingBuildIds), "toolchain.inspect must report operation-specific missing tool ids");
  assert(typeof tcCtx.readyForObserve === "boolean" && typeof tcCtx.readyForBuild === "boolean", "toolchain.inspect must expose per-operation readiness");
  assert(Array.isArray(tcCtx.missingFlashIds) && tcCtx.missingFlashIds.every((id) => id === "openocd"), "flash/observe should only require OpenOCD (bundled)");
  const bundledOc = tcCtx.tools.find((t) => t.id === "openocd");
  assert(bundledOc && bundledOc.found && bundledOc.source === "bundled", "bundled OpenOCD must be detected automatically");
  assert(typeof tcCtx.buildChain === "string", "toolchain.inspect must report selected build chain");
  assert(tcCtx.appRoot && path.isAbsolute(tcCtx.appRoot), "toolchain.inspect must expose appRoot for default scan directory");
  console.log("  OK per-operation toolchain readiness (observe/flash=openocd bundled; build=VS Code cube-cmake fallback cmake+ELF tools)");
  await ctx.dispose();
  console.log("  OK HTTP UI + RPC server smoke check");

  console.log("=== 3. Config Guardrails, Patch & Rollback ===");
  let blocked = false;
  try { cm.applyPatch(cfg.workspaceDir, "SENTRY", { defines: { GIMBAL_PITCH_MAX_TORQUE_NM: 9.0 } }, { dryRun: true }); } catch { blocked = true; }
  assert(blocked, "Expected pitch torque > 7.0 guardrail to reject");
  const preTestBackups = new Set(cm.listBackups().map((b) => b.id));
  const rpOrig = fs.readFileSync(path.join(cfg.workspaceDir, "application/robot_param.h"), "utf8");
  const pRes = cm.applyPatch(cfg.workspaceDir, "SENTRY", { defines: { KV_DEFAULT: 912.5 } });
  const bks = cm.listBackups();
  assert(bks.length > 0);
  cm.rollbackBackup(bks[0].id);
  const rpRestored = fs.readFileSync(path.join(cfg.workspaceDir, "application/robot_param.h"), "utf8");
  assert.strictEqual(rpRestored, rpOrig, "Rollback did not restore byte-identical robot_param.h");
  console.log("  OK config guardrails + backup + byte-identical rollback");

  console.log("=== 4. Hardware CLI / Native Tool Checks ===");
  const ocVer = execFileSync(cfg.openocdExe, ["--version"], { encoding: "utf8" });
  console.log("  OpenOCD:", ocVer.split(/\r?\n/)[0]);
  const probes = oc.listProbes();
  console.log("  Probes connected right now:", probes.length, probes.map((p) => p.name));
  const sb = spawnSync(path.join(ROOT, "bin/serial_bridge.exe"), [], {
    input: JSON.stringify({ id: 1, cmd: "list" }) + "\n",
    encoding: "utf8",
    timeout: 6000,
  });
  const sbJson = JSON.parse(sb.stdout.trim().split(/\r?\n/)[0]);
  assert(sbJson.ok, "serial_bridge list failed");
  console.log("  serial_bridge COM ports:", sbJson.result.map((p) => `${p.port}(${p.description})`));

  // Probe enumeration: native bridge command + composite/driverless/multi-vendor classification
  const sbProbes = spawnSync(path.join(ROOT, "bin/serial_bridge.exe"), [], {
    input: JSON.stringify({ id: 2, cmd: "probes" }) + "\n",
    encoding: "utf8",
    timeout: 8000,
  });
  const sbProbesJson = JSON.parse(String(sbProbes.stdout || "").trim().split(/\r?\n/)[0] || "{}");
  assert(sbProbesJson.ok && Array.isArray(sbProbesJson.result), "serial_bridge probes command failed (old binary?)");
  console.log("  serial_bridge PnP devices:", sbProbesJson.result.length);

  const horcoRows = [
    { name: "Horco CMSIS-DAP v2", description: "Horco CMSIS-DAP v2", pnpId: "USB\\VID_FAED&PID_4870&MI_00\\6&15FA31EA&2&0000", manufacturer: "WinUsb Device", service: "WinUSB", status: "OK", problem: 0, classGuid: "{88bae032-5a81-49f0-bc3d-a4ff138216d6}" },
    { name: "USB Composite Device", description: "USB Composite Device", pnpId: "USB\\VID_FAED&PID_4870\\102021326040", manufacturer: "(Standard USB Host Controller)", service: "usbccgp", status: "OK", problem: 0, classGuid: "{36fc9e60-c465-11cf-8056-444553540000}" },
    { name: "USB 输入设备", description: "USB 输入设备", pnpId: "USB\\VID_FAED&PID_4870&MI_01\\6&15FA31EA&2&0001", manufacturer: "(标准系统设备)", service: "HidUsb", status: "OK", problem: 0, classGuid: "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}" },
    { name: "USB 串行设备 (COM9)", description: "USB 串行设备", pnpId: "USB\\VID_FAED&PID_4870&MI_02\\6&15FA31EA&2&0002", manufacturer: "Microsoft", service: "usbser", status: "OK", problem: 0, classGuid: "{4d36e978-e325-11ce-bfc1-08002be10318}" },
    { name: "HID-compliant vendor-defined device", description: "HID-compliant vendor-defined device", pnpId: "HID\\VID_FAED&PID_4870&MI_01\\7&18B0DDF6&0&0000", manufacturer: "(Standard system devices)", service: "HidUsb", status: "OK", problem: 0, classGuid: "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}" },
    { name: "Camera DFU Device", description: "Camera DFU Device", pnpId: "USB\\VID_2B7E&PID_C711&MI_04\\6&1604019&0&0004", manufacturer: "WinUsb Device", service: "WinUSB", status: "OK", problem: 0, classGuid: "{88bae032-5a81-49f0-bc3d-a4ff138216d6}" },
    { name: "USB Input Device", description: "USB Input Device", pnpId: "USB\\VID_0B05&PID_1ACE&MI_00\\6&3048FE29&3&0000", manufacturer: "(Standard system devices)", service: "HidUsb", status: "OK", problem: 0, classGuid: "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}" },
  ];
  const horco = oc.classifyProbes(horcoRows);
  assert.strictEqual(horco.length, 1, `Expected 1 deduped Horco probe, got ${JSON.stringify(horco)}`);
  assert.strictEqual(horco[0].family, "cmsis-dap");
  assert.strictEqual(horco[0].vid, "FAED");
  assert.strictEqual(horco[0].pid, "4870");
  assert.strictEqual(horco[0].name, "Horco CMSIS-DAP v2");
  assert.strictEqual(horco[0].serialHint, "102021326040");

  const driverless = oc.classifyProbes([
    { name: "CMSIS-DAP v2", description: "USB 设备", pnpId: "USB\\VID_FAED&PID_4870&MI_00\\6&AAAA&0&0000", manufacturer: "WinUsb Device", service: "", status: "Error", problem: 28, classGuid: "{88bae032-5a81-49f0-bc3d-a4ff138216d6}" },
  ]);
  assert.strictEqual(driverless.length, 1, "Driverless CMSIS-DAP v2 must still be detected");
  assert.strictEqual(driverless[0].problem, 28);

  const mixed = oc.classifyProbes([
    { name: "STM32 STLink", pnpId: "USB\\VID_0483&PID_3748\\5&230B0289&0&7", manufacturer: "STMicroelectronics", service: "WinUSB", classGuid: "{88bae032-5a81-49f0-bc3d-a4ff138216d6}" },
    { name: "J-Link driver", pnpId: "USB\\VID_1366&PID_0101\\000775032169", manufacturer: "Segger", service: "WinUSB", classGuid: "{88bae032-5a81-49f0-bc3d-a4ff138216d6}" },
    { name: "USB 输入设备", pnpId: "USB\\VID_0D28&PID_0204\\9900001", manufacturer: "(Standard system devices)", service: "HidUsb", classGuid: "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}" },
    { name: "HID-compliant mouse", pnpId: "HID\\VID_0D28&PID_0204\\9900001", manufacturer: "Microsoft", service: "HidUsb", classGuid: "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}" },
  ]);
  assert.strictEqual(mixed.length, 3, `Expected 3 probes (ST-Link/J-Link/DAPLink), got ${JSON.stringify(mixed.map((p) => p.name))}`);
  assert.strictEqual(mixed.find((p) => p.vid === "0483").family, "stlink");
  assert.strictEqual(mixed.find((p) => p.vid === "1366").family, "jlink");
  assert.strictEqual(mixed.find((p) => p.vid === "0D28").family, "cmsis-dap");

  const atkRows = [
    { name: "USB Composite Device", description: "USB Composite Device", pnpId: "USB\\VID_04D8&PID_00DF\\ATK_20190528", manufacturer: "(Standard USB Host Controller)", service: "usbccgp", status: "OK", problem: 0, classGuid: "{36fc9e60-c465-11cf-8056-444553540000}", busReportedDesc: "ATK-HS-V3-CMSIS-DAP" },
    { name: "USB 输入设备", description: "USB 输入设备", pnpId: "USB\\VID_04D8&PID_00DF&MI_02\\6&1A5C7253&2&0002", manufacturer: "(标准系统设备)", service: "HidUsb", status: "OK", problem: 0, classGuid: "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}", busReportedDesc: "ATK-HS-V3-CMSIS-DAP" },
    { name: "符合 HID 标准的供应商定义设备", description: "符合 HID 标准的供应商定义设备", pnpId: "HID\\VID_04D8&PID_00DF&MI_02\\7&3753A7B0&0&0000", manufacturer: "(Standard system devices)", service: "", status: "OK", problem: 0, classGuid: "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}", busReportedDesc: "" },
    { name: "USB 串行设备 (COM7)", description: "USB 串行设备", pnpId: "USB\\VID_04D8&PID_00DF&MI_00\\6&1A5C7253&2&0000", manufacturer: "Microsoft", service: "usbser", status: "OK", problem: 0, classGuid: "{4d36e978-e325-11ce-bfc1-08002be10318}", busReportedDesc: "ATK" },
    { name: "USB Composite Device", description: "USB Composite Device", pnpId: "USB\\VID_0B05&PID_1ACE\\S9MPGDD066HZ", manufacturer: "(Standard USB Host Controller)", service: "usbccgp", status: "OK", problem: 0, classGuid: "{36fc9e60-c465-11cf-8056-444553540000}" },
    { name: "HID Keyboard Device", description: "HID Keyboard Device", pnpId: "HID\\VID_0B05&PID_1ACE&MI_00\\7&2290976A&0&0001", manufacturer: "(标准键盘)", service: "kbdhid", status: "OK", problem: 0, classGuid: "{4d36e96b-e325-11ce-bfc1-08002be10318}" },
    { name: "符合 HID 标准的供应商定义设备", description: "符合 HID 标准的供应商定义设备", pnpId: "HID\\VID_0B05&PID_1ACE&MI_03\\7&364EE549&0&0003", manufacturer: "(Standard system devices)", service: "", status: "OK", problem: 0, classGuid: "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}" },
  ];
  const atk = oc.classifyProbes(atkRows);
  assert.strictEqual(atk.length, 1, `Expected 1 ATK CMSIS-DAP probe, got ${JSON.stringify(atk.map((p) => p.name))}`);
  assert.strictEqual(atk[0].family, "cmsis-dap");
  assert.strictEqual(atk[0].vid, "04D8");
  assert.strictEqual(atk[0].pid, "00DF");
  assert.strictEqual(atk[0].name, "ATK-HS-V3-CMSIS-DAP");
  assert.strictEqual(atk[0].serialHint, "ATK_20190528");

  const PORTS_GUID = "{4d36e978-e325-11ce-bfc1-08002be10318}";
  const HID_GUID = "{745a17a0-74d3-11d0-b6fe-00a0c90f57da}";
  const WINUSB_GUID = "{88bae032-5a81-49f0-bc3d-a4ff138216d6}";
  const USB_GUID = "{36fc9e60-c465-11cf-8056-444553540000}";
  const STORAGE_GUID = "{4d36e967-e325-11ce-bfc1-08002be10318}";
  const commonProbeCases = [
    {
      label: "ST-Link V3",
      family: "stlink",
      name: "STLINK-V3",
      rows: [
        { name: "USB Composite Device", pnpId: "USB\\VID_0483&PID_374F\\003A0024484E500B20313332", service: "usbccgp", classGuid: USB_GUID, manufacturer: "(Standard USB Host Controller)", busReportedDesc: "STLINK-V3" },
        { name: "STMicroelectronics STLink Virtual COM Port (COM12)", pnpId: "USB\\VID_0483&PID_374F&MI_00\\6&ABCD&0&0000", service: "usbser", classGuid: PORTS_GUID, manufacturer: "Microsoft", busReportedDesc: "STLINK-V3" },
        { name: "USB 输入设备", pnpId: "USB\\VID_0483&PID_374F&MI_01\\6&ABCD&0&0001", service: "HidUsb", classGuid: HID_GUID, manufacturer: "(标准系统设备)", busReportedDesc: "STLINK-V3" },
      ],
    },
    {
      label: "J-Link composite",
      family: "jlink",
      rows: [
        { name: "USB Composite Device", pnpId: "USB\\VID_1366&PID_0101\\000775032169", service: "usbccgp", classGuid: USB_GUID, manufacturer: "SEGGER", busReportedDesc: "J-Link" },
        { name: "J-Link driver", pnpId: "USB\\VID_1366&PID_0101&MI_00\\6&ABCD&0&0000", service: "WinUSB", classGuid: WINUSB_GUID, manufacturer: "SEGGER", busReportedDesc: "J-Link" },
        { name: "J-Link", pnpId: "USB\\VID_1366&PID_0101&MI_01\\6&ABCD&0&0001", service: "USBSTOR", classGuid: STORAGE_GUID, manufacturer: "SEGGER", busReportedDesc: "J-Link" },
      ],
    },
    {
      label: "unknown WinUSB debugger",
      family: "cmsis-dap",
      name: "BrandX Debug Probe",
      rows: [
        { name: "USB 设备", pnpId: "USB\\VID_1234&PID_5678\\SN123", service: "WINUSB", classGuid: WINUSB_GUID, manufacturer: "BrandX", busReportedDesc: "BrandX Debug Probe" },
      ],
    },
  ];
  for (const c of commonProbeCases) {
    const parsed = oc.classifyProbes(c.rows);
    assert.strictEqual(parsed.length, 1, `Expected 1 probe for ${c.label}, got ${JSON.stringify(parsed.map((p) => p.name))}`);
    assert.strictEqual(parsed[0].family, c.family, `${c.label} family mismatch: ${parsed[0].family}`);
    if (c.name) assert.strictEqual(parsed[0].name, c.name, `${c.label} name mismatch: ${parsed[0].name}`);
  }

  const liveScan = oc.scanProbes();
  assert(Array.isArray(liveScan.probes), "scanProbes().probes must be an array");
  assert(/serial_bridge|powershell/.test(liveScan.source), `Unexpected probe scan source: ${liveScan.source}`);
  assert(!liveScan.error, `Probe scan reported error: ${liveScan.error}`);
  console.log(`  OK probe enumeration/classification (source=${liveScan.source}, elapsed=${liveScan.elapsedMs}ms, found=${liveScan.probes.length})`);

  const vsBuildTools = cm.findVsCodeBuildTools();
  if (vsBuildTools) {
    assert(fs.existsSync(vsBuildTools.cubeCmakeExe), "cube-cmake.exe not found");
    assert(fs.existsSync(vsBuildTools.cubeExe), "cube.exe not found");
    console.log(`  OK VS Code STM32Cube auto-build tools: cube-cmake=${path.basename(vsBuildTools.cubeCmakeExe)}, cube=${path.basename(vsBuildTools.cubeExe)}`);
  } else {
    console.log("  WARN VS Code STM32Cube build extension not found (build.run will fall back to cmake)");
  }

  console.log("=== 5. Bundled Firmware ELF + Pre-parsed Cache Inspection (read-only) ===");
  assert.strictEqual(
    path.resolve(cfg.elfPath),
    path.resolve(path.join(cfg.workspaceDir, "build", "Debug", "basic_framework.elf")),
    "config.elfPath must point to build/Debug/basic_framework.elf"
  );
  const bundledManifest = cal.readFirmwareManifest();
  for (const boardKey of ["gimbal", "chassis"]) {
    const meta = bundledManifest[boardKey];
    assert(meta && meta.sha256, `data/firmware/manifest.json missing ${boardKey}`);
    const elfFile = path.join(cal.HOST_FIRMWARE_DIR, meta.file);
    assert(fs.existsSync(elfFile), `Bundled ${boardKey} ELF missing: ${elfFile}`);
    const cacheFile = path.join(ROOT, "data", "elf_cache", `${meta.sha256.slice(0, 16)}.json`);
    assert(fs.existsSync(cacheFile), `Missing pre-parsed cache for ${boardKey}: ${cacheFile}`);
    // Deliberately pass nonexistent arm tools: observation must work from the bundled cache.
    const curElf = elf.inspectElf(elfFile, { armNmExe: "Z:/nope/arm-none-eabi-nm.exe", armGdbExe: "Z:/nope/arm-none-eabi-gdb.exe" });
    const board = curElf.fwIdentity.boardName;
    assert.strictEqual(board.toUpperCase(), boardKey.toUpperCase(), `Bundled ELF identity mismatch for ${boardKey}: ${board}`);
    if (board === "GIMBAL") {
      const missingGm = ["yaw_motor", "pitch_motor", "dm_imu_data", "g_dm_imu_active_mode", "s_euler_seq", "s_gyro_seq", "friction_l", "friction_r", "loader", "hcan1", "hcan2"].filter((k) => !curElf.symbols[k]);
      const missingOff = ["DM_T_MOS", "DM_STOP_FLAG", "DM_COMM_DAEMON", "DM_IMU_CAN_ID", "DM_IMU_MST_ID", "DM_IMU_CAN_INS", "DM_IMU_GYRO_Y", "DM_IMU_GYRO_Z", "DM_IMU_LAST_RX_MS", "DJI_ECD", "DJI_SPEED", "DJI_CURRENT", "DJI_DAEMON", "DAEMON_TEMP", "CAN_HANDLE", "CAN_TX_ID", "CAN_RX_ID"].filter((k) => curElf.offsets[k] === undefined);
      assert.strictEqual(missingGm.length, 0, `Missing Gimbal DWARF symbols: ${missingGm}`);
      assert.strictEqual(missingOff.length, 0, `Missing struct offsets: ${missingOff}`);
      console.log(`  GIMBAL bundled ELF+cache (no arm tools needed): syms=${Object.keys(curElf.symbols).length}, offsets=${Object.keys(curElf.offsets).length}`);
    } else if (board === "CHASSIS") {
      const missingCh = [
        "g_chassis_calib_cmd", "s_Kv", "s_state", "s_z_t", "LEG_CALIB[0].zero_deg",
        "chassis_cmd_recv.mode_flags", "chassis_cmd_recv.gimbal_yaw_cdeg",
        "s_in.q[0]", "s_out.q_star[0]", "s_out.dbg.f_att[0]", "Chassis_IMU_data",
        "hip[0]", "hip[3]", "driven[0]", "driven[3]", "hcan1", "hcan2",
      ].filter((k) => !curElf.symbols[k]);
      assert.strictEqual(missingCh.length, 0, `Missing Chassis DWARF symbols: ${missingCh}`);
      assert.strictEqual(curElf.symbols["chassis_cmd_recv.mode_flags"].type, "u8");
      assert.strictEqual(curElf.symbols["chassis_cmd_recv.gimbal_yaw_cdeg"].type, "i16");
      console.log(`  CHASSIS bundled ELF+cache (no arm tools needed): syms=${Object.keys(curElf.symbols).length}, INS_PITCH_off=${curElf.offsets.INS_PITCH}`);
    }
  }

  // Clean synthetic backups created by this test run
  for (const b of cm.listBackups()) {
    if (!preTestBackups.has(b.id)) {
      fs.rmSync(path.join(ROOT, "backups", b.id), { recursive: true, force: true });
    }
  }

  console.log("=== 6. Synced Branch Create + Strict Empty-Branch Delete + Proxy Error Check ===");
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "jft_git_test_"));
  try {
    const bareDir = path.join(tmpBase, "origin.git");
    const workDir = path.join(tmpBase, "work");
    execFileSync("git", ["init", "--bare", bareDir]);
    execFileSync("git", ["clone", bareDir, workDir]);
    execFileSync("git", ["-C", workDir, "config", "user.name", "TestUser"]);
    execFileSync("git", ["-C", workDir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", workDir, "checkout", "-b", "chassis"]);
    fs.writeFileSync(path.join(workDir, "init.txt"), "hello\n", "utf8");
    execFileSync("git", ["-C", workDir, "add", "init.txt"]);
    execFileSync("git", ["-C", workDir, "commit", "-m", "init"]);
    execFileSync("git", ["-C", workDir, "push", "-u", "origin", "chassis"]);

    const testMgr = new gm.GitHubGitManager(() => workDir, () => workDir);
    testMgr.session = { loggedIn: true, user: { login: "tester" }, token: "dummy", authMethod: "test", remember: false, lastVerifiedAt: Date.now() };
    assert.strictEqual(
      testMgr._isLocalProxyConnectError("fatal: unable to access 'https://github.com/CwaysY/Jellyfish.git/': Failed to connect to github.com port 443 via 127.0.0.1 after 2058 ms: Could not connect to server"),
      true
    );

    // 6a. Create empty branch -> synced both locally and on bare remote
    const crRes = await testMgr.checkout({ repoTarget: "firmware", branch: "feat_empty", create: true, syncRemote: true });
    assert.strictEqual(crRes.remoteSynced, true, "New branch must sync to origin remote automatically");
    const lsEmptyCreated = execFileSync("git", ["-C", bareDir, "branch", "--list", "feat_empty"], { encoding: "utf8" }).trim();
    assert(lsEmptyCreated.includes("feat_empty"), "Remote bare origin must contain feat_empty");

    // Switch back to chassis & verify overview marks feat_empty as deletable empty branch
    await testMgr.checkout({ repoTarget: "firmware", branch: "chassis", create: false });
    const ov1 = await testMgr.getOverview({ repoTarget: "firmware", forceGithubRefresh: false });
    const bEmpty = ov1.localBranches.find((b) => b.name === "feat_empty");
    const bChassis = ov1.localBranches.find((b) => b.name === "chassis");
    assert(bEmpty && bEmpty.empty === true && bEmpty.uniqueCommits === 0, `feat_empty should be marked empty: ${JSON.stringify(bEmpty)}`);
    assert(bChassis && bChassis.empty === false && bChassis.protected === true, "chassis must be protected/non-deletable");

    // 6b. Delete empty branch -> removed locally AND remotely
    const delEmptyRes = await testMgr.deleteBranch({ repoTarget: "firmware", branch: "feat_empty", deleteRemote: true });
    assert(delEmptyRes.deletedLocal && delEmptyRes.deletedRemote, "Deleting empty branch should remove both local and remote");
    const lsAfterDel = execFileSync("git", ["-C", bareDir, "branch", "--list", "feat_empty"], { encoding: "utf8" }).trim();
    assert.strictEqual(lsAfterDel, "", "Remote origin feat_empty should be deleted");

    // 6c. Non-empty branch MUST NOT be deleted
    await testMgr.checkout({ repoTarget: "firmware", branch: "feat_work", create: true, syncRemote: true });
    fs.writeFileSync(path.join(workDir, "work.txt"), "new work\n", "utf8");
    await testMgr.commit({ repoTarget: "firmware", message: "add work.txt", stageAll: true });
    await testMgr.push({ repoTarget: "firmware", remote: "origin", branch: "feat_work" });
    await testMgr.checkout({ repoTarget: "firmware", branch: "chassis", create: false });

    const ov2 = await testMgr.getOverview({ repoTarget: "firmware", forceGithubRefresh: false });
    const bWork = ov2.localBranches.find((b) => b.name === "feat_work");
    assert(bWork && bWork.empty === false && bWork.uniqueCommits === 1, `feat_work must be marked non-empty with 1 commit: ${JSON.stringify(bWork)}`);

    let nonEmptyRejected = false;
    try {
      await testMgr.deleteBranch({ repoTarget: "firmware", branch: "feat_work", deleteRemote: true });
    } catch (err) {
      nonEmptyRejected = /非空分支/.test(err.message);
    }
    assert(nonEmptyRejected, "Expected deleteBranch to reject non-empty branch feat_work");
    const stillOnRemote = execFileSync("git", ["-C", bareDir, "branch", "--list", "feat_work"], { encoding: "utf8" }).trim();
    assert(stillOnRemote.includes("feat_work"), "Remote feat_work must survive failed delete attempt");
    // 6d. Branch-aware update check (Host_Win vs chassis vs feature branch) + remote checkout + cache isolation
    const hostDir = path.join(tmpBase, "host");
    execFileSync("git", ["clone", bareDir, hostDir]);
    execFileSync("git", ["-C", hostDir, "config", "user.name", "TestUser"]);
    execFileSync("git", ["-C", hostDir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", hostDir, "checkout", "-b", "Host_Win"]);
    fs.writeFileSync(path.join(hostDir, "host.txt"), "host v1\n", "utf8");
    execFileSync("git", ["-C", hostDir, "add", "host.txt"]);
    execFileSync("git", ["-C", hostDir, "commit", "-m", "host init"]);
    execFileSync("git", ["-C", hostDir, "push", "-u", "origin", "Host_Win"]);

    // Simulate a second machine pushing 1 commit to origin/chassis and 1 commit to origin/Host_Win
    const peerDir = path.join(tmpBase, "peer");
    execFileSync("git", ["clone", bareDir, peerDir]);
    execFileSync("git", ["-C", peerDir, "config", "user.name", "Peer"]);
    execFileSync("git", ["-C", peerDir, "config", "user.email", "peer@example.com"]);
    execFileSync("git", ["-C", peerDir, "checkout", "chassis"]);
    fs.writeFileSync(path.join(peerDir, "peer_chassis.txt"), "update\n", "utf8");
    execFileSync("git", ["-C", peerDir, "add", "peer_chassis.txt"]);
    execFileSync("git", ["-C", peerDir, "commit", "-m", "remote chassis update"]);
    execFileSync("git", ["-C", peerDir, "push", "origin", "chassis"]);

    execFileSync("git", ["-C", peerDir, "checkout", "Host_Win"]);
    fs.writeFileSync(path.join(peerDir, "peer_host.txt"), "host update\n", "utf8");
    execFileSync("git", ["-C", peerDir, "add", "peer_host.txt"]);
    execFileSync("git", ["-C", peerDir, "commit", "-m", "remote host update"]);
    execFileSync("git", ["-C", peerDir, "push", "origin", "Host_Win"]);

    // Also create a remote-only branch to test tracking checkout
    execFileSync("git", ["-C", peerDir, "checkout", "-b", "remote_only", "chassis"]);
    execFileSync("git", ["-C", peerDir, "push", "origin", "remote_only"]);

    const dualMgr = new gm.GitHubGitManager(() => workDir, () => hostDir);
    dualMgr.session = { loggedIn: true, user: { login: "tester" }, token: "dummy", authMethod: "test", remember: false, lastVerifiedAt: Date.now() };

    const hostUpd = await dualMgr.checkBranchUpdate({ repoTarget: "host" });
    assert.strictEqual(hostUpd.repoTarget, "host");
    assert.strictEqual(hostUpd.branch, "Host_Win");
    assert.strictEqual(hostUpd.behind, 1);

    const chassisUpd = await dualMgr.checkBranchUpdate({ repoTarget: "firmware" });
    assert.strictEqual(chassisUpd.repoTarget, "firmware");
    assert.strictEqual(chassisUpd.branch, "chassis", "Firmware checkBranchUpdate must check chassis, not Host_Win");
    assert.strictEqual(chassisUpd.behind, 1);
    assert.strictEqual(chassisUpd.latestRemoteSubject, "remote chassis update");

    // Switch firmware branch to feat_work and verify update check follows switched branch synchronously
    await dualMgr.checkout({ repoTarget: "firmware", branch: "feat_work", create: false });
    const featUpd = await dualMgr.checkBranchUpdate({ repoTarget: "firmware" });
    assert.strictEqual(featUpd.branch, "feat_work");
    assert.strictEqual(featUpd.behind, 0);

    // Checkout remote-only branch via origin/remote_only and verify tracking branch is created + checked
    await dualMgr.fetch({ repoTarget: "firmware", remote: "origin", prune: true });
    const ckRemote = await dualMgr.checkout({ repoTarget: "firmware", branch: "origin/remote_only", create: false });
    assert.strictEqual(ckRemote.branch, "remote_only");
    const remoteUpd = await dualMgr.checkBranchUpdate({ repoTarget: "firmware" });
    assert.strictEqual(remoteUpd.branch, "remote_only");
    assert.strictEqual(remoteUpd.behind, 0);

    // Verify lastRepoCache isolates host vs firmware even if fullName matches
    dualMgr.lastRepoCache = {
      fetchedAt: Date.now(),
      repoTarget: "host",
      branch: "Host_Win",
      fullName: "CwaysY/Jellyfish",
      defaultBranch: "chassis",
      remoteCommits: [{ sha: "deadbee", message: "stale host commit" }],
    };
    const fwOvAfterHostCache = await dualMgr.getOverview({ repoTarget: "firmware", forceGithubRefresh: false });
    assert.notStrictEqual(
      fwOvAfterHostCache.githubInfo?.branch,
      "Host_Win",
      "getOverview(firmware) must not reuse Host_Win githubInfo cache"
    );

    const appJsSrc = fs.readFileSync(path.join(ROOT, "frontend/app.js"), "utf8");
    assert(appJsSrc.includes('rpc("git.checkUpdate"'), "Frontend must call branch-aware git.checkUpdate");
    assert(
      /\$\("btnGitPush"\)\.onclick[\s\S]{0,600}inpGitCommitMsg[\s\S]{0,80}=\s*""/.test(appJsSrc),
      "btnGitPush must clear inpGitCommitMsg after push succeeds"
    );
    console.log("  OK branch-aware update check, remote branch checkout, cache isolation, and push clear");
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  console.log("=== 7. Toolchain Directory Scanner, Readiness & Non-Truncating PATH Merge ===");
  const tcTmp = fs.mkdtempSync(path.join(os.tmpdir(), "jft_tc_test_"));
  try {
    const cmakeBin = path.join(tcTmp, "cmake", "bin");
    const ninjaBin = path.join(tcTmp, "ninja");
    const armBin = path.join(tcTmp, "arm-gnu", "bin");
    const ocdBin = path.join(tcTmp, "openocd", "bin");
    fs.mkdirSync(cmakeBin, { recursive: true });
    fs.mkdirSync(ninjaBin, { recursive: true });
    fs.mkdirSync(armBin, { recursive: true });
    fs.mkdirSync(ocdBin, { recursive: true });
    fs.mkdirSync(path.join(tcTmp, "openocd", "openocd", "scripts"), { recursive: true });
    for (const f of [
      path.join(cmakeBin, "cmake.exe"),
      path.join(ninjaBin, "ninja.exe"),
      path.join(armBin, "arm-none-eabi-gcc.exe"),
      path.join(armBin, "arm-none-eabi-gdb.exe"),
      path.join(armBin, "arm-none-eabi-nm.exe"),
      path.join(armBin, "arm-none-eabi-readelf.exe"),
      path.join(ocdBin, "openocd.exe"),
    ]) fs.writeFileSync(f, "MZ");

    const emptyDir = path.join(tcTmp, "empty_folder");
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyScan = await tm.scanDirectoryForToolchain(emptyDir);
    assert.strictEqual(emptyScan.isEmptyDir, true);
    assert.strictEqual(emptyScan.foundCount, 0);
    const blankScan = await tm.scanDirectoryForToolchain("   ");
    assert.strictEqual(blankScan.isEmptyDir, true);

    const scanRes = await tm.scanDirectoryForToolchain(tcTmp);
    assert.strictEqual(scanRes.foundCount, 7, `Expected all 7 toolchain binaries found, got ${scanRes.foundCount}`);
    assert.strictEqual(scanRes.found.ninja, path.join(ninjaBin, "ninja.exe"));
    assert.strictEqual(scanRes.found.openocd, path.join(ocdBin, "openocd.exe"));

    const origPathEnv = process.env.PATH;
    try {
      process.env.PATH = "C:\\Windows\\System32";
      const missInspect = tm.inspectToolchain({ cmakeExe: "Z:\\nope\\cmake.exe" }, { includeRegistryPath: false });
      assert.strictEqual(missInspect.readyForBuild, false);
      assert.strictEqual(missInspect.readyForFlash, false);
      assert.strictEqual(missInspect.readyForAll, false);

      const readyInspect = tm.inspectToolchain({}, { includeRegistryPath: false, overridePaths: scanRes.found });
      assert.strictEqual(readyInspect.readyForAll, true);
      assert.strictEqual(readyInspect.allFoundDirs.length, 4);

      const patch = tm.buildConfigPatchFromToolPaths(scanRes.found);
      assert.strictEqual(patch.ninjaDir, ninjaBin);
      assert.strictEqual(patch.openocdExe, path.join(ocdBin, "openocd.exe"));
    } finally {
      process.env.PATH = origPathEnv;
    }

    // Verify mergePathEntries preserves %VAR% macros, deduplicates trailing slashes/casing, and never truncates >1024 chars
    const longPrefix = Array.from({ length: 30 }, (_, i) => `C:\\VeryLongToolDirectoryNumber_${i}_WithPadding`).join(";");
    const existingRaw = `%SystemRoot%\\system32;${longPrefix};${ninjaBin}\\`;
    const merged = tm.mergePathEntries(existingRaw, [ninjaBin.toLowerCase(), cmakeBin, ocdBin]);
    assert(merged.nextRaw.includes("%SystemRoot%\\system32"), "Must preserve existing %VAR% tokens");
    assert(merged.nextRaw.length > 1500, "Must never truncate PATH past setx 1024-char limit");
    assert.deepStrictEqual(merged.added, [cmakeBin, ocdBin]);

    // Verify dual-board CAN communication closed-loop test logic & ELF symbol queries
    const elfInspectorSrc = fs.readFileSync(path.join(ROOT, "backend/elf_inspector.js"), "utf8");
    for (const sym of [
      "g_chassis_comm_test_req", "g_chassis_comm_test_ack", "g_chassis_comm_test_ok", "g_chassis_dual_online", "g_chassis_comm_rx_cnt",
      "g_gimbal_comm_test_req", "g_gimbal_comm_test_ack", "g_gimbal_comm_test_ok", "g_gimbal_dual_online", "g_gimbal_comm_rx_cnt",
      "g_pc_comm_test_req", "g_pc_comm_test_ack", "g_pc_comm_test_ok", "g_pc_comm_online", "g_pc_comm_rx_cnt", "g_pc_comm_tx_cnt",
    ]) {
      assert(elfInspectorSrc.includes(sym), `elf_inspector.js must query ${sym}`);
    }
    const mockDualEngine = Object.create(cal.TunerEngine.prototype);
    mockDualEngine.connected = true;
    mockDualEngine.config = { activeBoard: "CHASSIS" };
    mockDualEngine.mcuIdentity = { boardName: "CHASSIS", carName: "SENTRY" };
    mockDualEngine.identityMatch = { ok: true };
    mockDualEngine.elfInfo = {
      symbols: {
        g_chassis_comm_test_req: { addr: 0x20001000, type: "u8", writable: true },
        g_chassis_comm_test_ack: { addr: 0x20001001, type: "u8", writable: true },
        g_chassis_comm_test_ok: { addr: 0x20001002, type: "u8", writable: true },
        g_chassis_dual_online: { addr: 0x20001003, type: "u8", writable: true },
        g_chassis_comm_rx_cnt: { addr: 0x20001004, type: "u32", writable: true },
      },
    };
    const mockMem = { req: 0, ack: 0, ok: 0, online: 1, rx: 40 };
    mockDualEngine.session = {
      async readTyped(addr) {
        if (addr === 0x20001000) return mockMem.req;
        if (addr === 0x20001004) return mockMem.rx;
        return 0;
      },
      async writeTyped(addr, _type, val) {
        if (addr === 0x20001000) {
          mockMem.req = val;
          if (val !== 0) {
            mockMem.ack = val;
            mockMem.ok = 1;
            mockMem.rx += 2;
          }
        }
      },
      async readMany() {
        return { ack: mockMem.ack, ok: mockMem.ok, dualOnline: mockMem.online, rxCnt: mockMem.rx };
      },
    };
    const dualRes = await mockDualEngine.testDualBoardComm({ timeoutMs: 500 });
    assert.strictEqual(dualRes.ok, true);
    assert.strictEqual(dualRes.token, 1);
    assert.strictEqual(dualRes.ack, 1);
    assert.strictEqual(mockMem.req, 0, "Dual-board test must reset req token back to 0 in finally");

    // Verify Mini-PC USB CDC communication check (requires GIMBAL/ONE)
    mockDualEngine.mcuIdentity = { boardName: "GIMBAL", carName: "SENTRY" };
    mockDualEngine.elfInfo = {
      symbols: {
        g_pc_comm_test_req: { addr: 0x20002000, type: "u8", writable: true },
        g_pc_comm_test_ack: { addr: 0x20002001, type: "u8", writable: true },
        g_pc_comm_test_ok: { addr: 0x20002002, type: "u8", writable: true },
        g_pc_comm_online: { addr: 0x20002003, type: "u8", writable: true },
        g_pc_comm_rx_cnt: { addr: 0x20002004, type: "u32", writable: true },
        g_pc_comm_tx_cnt: { addr: 0x20002008, type: "u32", writable: true },
      },
    };
    const pcMem = { req: 0, ack: 7, ok: 0, online: 1, rx: 120, tx: 300 };
    mockDualEngine.session = {
      async readTyped(addr) {
        if (addr === 0x20002000) return pcMem.req;
        if (addr === 0x20002004) return pcMem.rx;
        if (addr === 0x20002008) return pcMem.tx;
        return 0;
      },
      async writeTyped(addr, _type, val) {
        if (addr === 0x20002000) {
          pcMem.req = val;
          if (val !== 0) {
            pcMem.ok = 1;
            pcMem.ack = 9;
            pcMem.rx += 1;
            pcMem.tx += 1;
          }
        }
      },
      async readMany() {
        return { ok: pcMem.ok, pcOnline: pcMem.online, ack: pcMem.ack, rxCnt: pcMem.rx, txCnt: pcMem.tx };
      },
    };
    const pcRes = await mockDualEngine.testPcComm({ timeoutMs: 500 });
    assert.strictEqual(pcRes.ok, true);
    assert.strictEqual(pcRes.ack, 9);
    assert.strictEqual(pcRes.pcOnline, true);
    assert.strictEqual(pcMem.req, 0, "PC comm test must reset g_pc_comm_test_req back to 0 in finally");

    // Verify frontend runAutoConnectCommTests runs 2x CAN2 and 2x Mini-PC checks on GIMBAL/ONE
    const appJs = fs.readFileSync(path.join(ROOT, "frontend/app.js"), "utf8");
    assert(appJs.includes("st.elfInfo?.hasPcComm"), "renderStatus must gate auto-test on hasPcComm");
    assert(appJs.includes("dualLast?.error || pcLast?.error"), "badge status must surface Mini-PC errors alongside CAN status");
    const fnStart = appJs.indexOf("async function runAutoConnectCommTests(");
    assert(fnStart >= 0, "runAutoConnectCommTests must exist in frontend/app.js");
    let depth = 0;
    let started = false;
    let fnEnd = -1;
    for (let i = fnStart; i < appJs.length; i++) {
      if (appJs[i] === "{") {
        depth++;
        started = true;
      } else if (appJs[i] === "}" && started) {
        depth--;
        if (depth === 0) {
          fnEnd = i + 1;
          break;
        }
      }
    }
    assert(fnEnd > fnStart, "Could not slice runAutoConnectCommTests block");
    const runAutoFnFactory = new Function(
      "state", "rpc", "renderDualCommStatus", "appendLog", "showBanner", "showToast", "tl",
      `${appJs.slice(fnStart, fnEnd)}\nreturn runAutoConnectCommTests;`
    );
    const rpcCalls = [];
    const autoToasts = [];
    const autoState = {
      commConnSeq: 1,
      commFailCount: 0,
      pcCommFailCount: 0,
      commAutoRunning: false,
      commAutoProgress: "",
      lastDualCommResult: null,
      lastPcCommResult: null,
      status: {
        connected: true,
        mcuIdentity: { boardName: "GIMBAL" },
        elfInfo: { hasDualComm: true, hasPcComm: true, boardName: "GIMBAL" },
      },
      telem: null,
    };
    const runAuto = runAutoFnFactory(
      autoState,
      async (method) => {
        rpcCalls.push(method);
        if (method === "comm.dualTest") {
          return { ok: true, board: "GIMBAL", token: rpcCalls.length, ack: rpcCalls.length, rttMs: 12 };
        }
        if (method === "comm.pcTest") {
          throw new Error("未检测到小电脑 USB CDC 下行帧 (tx=100, rx=0)");
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
      () => {},
      () => {},
      () => {},
      (_title, _body, level) => autoToasts.push(level),
      (zh) => zh
    );
    await runAuto(1);
    assert.deepStrictEqual(rpcCalls, ["comm.dualTest", "comm.dualTest", "comm.pcTest", "comm.pcTest"]);
    assert.strictEqual(autoState.commFailCount, 0);
    assert.strictEqual(autoState.pcCommFailCount, 2);
    assert.strictEqual(autoState.lastDualCommResult?.ok, true);
    assert.strictEqual(autoState.lastPcCommResult?.ok, false);
    assert.strictEqual(autoState.lastPcCommResult?.autoRound, "2/2");
    assert.strictEqual(autoState.commAutoRunning, false);
    assert.deepStrictEqual(autoToasts, ["err", "err"]);
    console.log("  OK toolchain directory scanner, empty-dir guard, safe PATH merge, dual-board CAN & Mini-PC comm tests (incl. 2x auto-check)");
  } finally {
    fs.rmSync(tcTmp, { recursive: true, force: true });
  }

  console.log("=== 7b. Last-Flashed ELF Cache & Local ELF Fallback ===");
  const fwTmp = fs.mkdtempSync(path.join(os.tmpdir(), "jft_fwcache_"));
  try {
    const curElf = fs.existsSync(cfg.elfPath) ? cfg.elfPath : path.join(cfg.workspaceDir, "build", "Debug", "basic_framework.elf");
    if (fs.existsSync(curElf)) {
      const info = elf.inspectElf(curElf, cfg);
      const legacyDir = path.join(fwTmp, info.fwIdentity.boardName.toLowerCase());
      fs.mkdirSync(legacyDir, { recursive: true });
      const legacyFile = path.join(legacyDir, "basic_framework.elf.elf");
      fs.writeFileSync(legacyFile, "legacy");
      const savedG = cal.saveLastFlashedElf(curElf, info, fwTmp);
      const board = info.fwIdentity.boardName;
      assert.strictEqual(savedG.meta.board, board);
      assert(savedG.path.endsWith("basic_framework.elf") && !savedG.path.endsWith(".elf.elf"), "Saved ELF must use single .elf suffix");
      assert(!fs.existsSync(legacyFile), "saveLastFlashedElf must remove stale legacy .elf.elf");
      assert(fs.existsSync(savedG.path), "Saved last-flashed ELF must exist in host firmware cache");
      assert.strictEqual(cal.resolveSavedElfPath(board, fwTmp), savedG.path);
      const fakeChassis = { ...info, fwIdentity: { ...info.fwIdentity, boardName: "CHASSIS" } };
      const savedC = cal.saveLastFlashedElf(curElf, fakeChassis, fwTmp);
      assert.strictEqual(savedC.meta.board, "CHASSIS");
      assert(fs.existsSync(cal.resolveSavedElfPath("CHASSIS", fwTmp)), "Chassis last-flashed ELF must resolve");
      const manifest = cal.readFirmwareManifest(fwTmp);
      assert(manifest.gimbal || manifest.chassis, "manifest.json must record saved boards");
      // Verify legacy .elf.elf config fallback and single-.elf preference
      const wsElfDir = path.join(fwTmp, "ws_build");
      fs.mkdirSync(wsElfDir, { recursive: true });
      const wsSingle = path.join(wsElfDir, "basic_framework.elf");
      const wsLegacy = path.join(wsElfDir, "basic_framework.elf.elf");
      const resEng = Object.create(cal.TunerEngine.prototype);
      resEng.config = { elfPath: wsLegacy, activeBoard: "GIMBAL", firmwareCacheDir: fwTmp };
      fs.writeFileSync(wsLegacy, "old");
      assert.strictEqual(resEng._resolveElfPath().path, wsLegacy, "Should fall back to legacy .elf.elf when only legacy exists");
      fs.writeFileSync(wsSingle, "new");
      assert.strictEqual(resEng._resolveElfPath().path, wsSingle, "Should prefer single .elf even when config.elfPath still says .elf.elf");
      resEng.config.elfPath = wsSingle;
      assert.strictEqual(resEng._resolveElfPath().path, wsSingle);
      console.log(`  OK last-flashed ELF cache save/resolve (${board} + CHASSIS, manifest.json, single .elf)`);
    } else {
      console.log("  (no build/Debug ELF found; skipped last-flashed cache test)");
    }
  } finally {
    fs.rmSync(fwTmp, { recursive: true, force: true });
  }

  console.log("=== 8. Gimbal motor_type Live Source Parsing, Empty Guard & File Watcher ===");
  const realGm = cm.readGimbalMotorTypes(cfg.workspaceDir, "SENTRY");
  assert.strictEqual(realGm.exists, true);
  assert.strictEqual(realGm.yaw.type, "DM4310");
  assert.strictEqual(realGm.pitch.type, "DM4310");
  assert.strictEqual(realGm.yaw.empty, false);
  assert.strictEqual(realGm.pitch.empty, false);
  assert.strictEqual(realGm.motorEnumByValue[8], "DM4310");
  assert.strictEqual(realGm.motorEnumByValue[9], "DM4340");

  const gmTmp = fs.mkdtempSync(path.join(os.tmpdir(), "jft_gm_type_"));
  try {
    const gmDir = path.join(gmTmp, "application", "gimbal");
    const motorDir = path.join(gmTmp, "modules", "motor");
    fs.mkdirSync(gmDir, { recursive: true });
    fs.mkdirSync(motorDir, { recursive: true });
    fs.writeFileSync(path.join(motorDir, "motor_def.h"), `
      typedef enum {
        MOTOR_TYPE_NONE = 0,
        GM6020_VOLTAGE,
        GM6020_CURRENT,
        M3508,
        M2006,
        LK9025,
        HT04,
        DM8009,
        DM4310,
        DM4340,
      } Motor_Type_e;
    `, "utf8");
    const mockGimbalFile = path.join(gmDir, "gimbal.c");
    const writeMockGimbal = (yawLine, pitchLine, extra = "") => {
      fs.writeFileSync(mockGimbalFile, `
        ${extra}
        void GimbalInit() {
          Motor_Init_Config_s yaw_config = {
            .can_init_config = { .tx_id = 0x06, .rx_id = 0x16 },
            ${yawLine}
          };
          Motor_Init_Config_s pitch_config = {
            .can_init_config = { .tx_id = 0x03, .rx_id = 0x13 },
            ${pitchLine}
          };
          yaw_motor = DMMotorInit(&yaw_config);
          pitch_motor = DMMotorInit(&pitch_config);
        }
      `, "utf8");
    };

    // Case A: Modified types
    writeMockGimbal(".motor_type = DM4340,", ".motor_type = DM8009,");
    const parsedA = cm.readGimbalMotorTypes(gmTmp, "SENTRY");
    assert.strictEqual(parsedA.yaw.type, "DM4340");
    assert.strictEqual(parsedA.yaw.empty, false);
    assert.strictEqual(parsedA.pitch.type, "DM8009");
    assert.strictEqual(parsedA.pitch.empty, false);

    // Case B: Omitted / blank / commented / MOTOR_TYPE_NONE -> empty === true
    writeMockGimbal("// .motor_type = DM4310,", ".motor_type = ,");
    const parsedB = cm.readGimbalMotorTypes(gmTmp, "SENTRY");
    assert.strictEqual(parsedB.yaw.empty, true);
    assert.strictEqual(parsedB.yaw.type, null);
    assert.strictEqual(parsedB.pitch.empty, true);
    assert.strictEqual(parsedB.pitch.type, null);
    assert.strictEqual(parsedB.pitch.emptyReason, "blank");

    writeMockGimbal(".motor_type = MOTOR_TYPE_NONE,", "");
    const parsedC = cm.readGimbalMotorTypes(gmTmp, "SENTRY");
    assert.strictEqual(parsedC.yaw.empty, true);
    assert.strictEqual(parsedC.yaw.emptyReason, "MOTOR_TYPE_NONE");
    assert.strictEqual(parsedC.pitch.empty, true);
    assert.strictEqual(parsedC.pitch.emptyReason, "omitted");

    // Case C: Macro indirection & post-init assignment
    writeMockGimbal(".motor_type = CUSTOM_YAW_TYPE,", ".motor_type = DM4310,", "#define CUSTOM_YAW_TYPE DM4340\n");
    fs.appendFileSync(mockGimbalFile, "\nvoid after() { pitch_config.motor_type = GM6020_CURRENT; }\n", "utf8");
    const parsedD = cm.readGimbalMotorTypes(gmTmp, "SENTRY");
    assert.strictEqual(parsedD.yaw.type, "DM4340");
    assert.strictEqual(parsedD.pitch.type, "GM6020_CURRENT");

    // Case D: Real-time workspace file watcher pushes status on save
    writeMockGimbal(".motor_type = DM4310,", ".motor_type = DM4310,");
    const mockCfgPath = path.join(gmTmp, "cfg.json");
    fs.writeFileSync(mockCfgPath, JSON.stringify({
      workspaceDir: gmTmp,
      elfPath: path.join(gmTmp, "none.elf"),
      activeCar: "SENTRY",
      activeBoard: "GIMBAL",
    }), "utf8");
    const watchEng = new cal.TunerEngine(mockCfgPath);
    try {
      const statusUpdatePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Workspace watcher did not emit status within 2500ms")), 2500);
        watchEng.on("status", (st) => {
          const gm = st?.workspaceConfig?.gimbalMotors;
          if (gm?.yaw?.type === "DM4340" && gm?.pitch?.empty === true) {
            clearTimeout(timer);
            resolve(st);
          }
        });
      });
      await new Promise((r) => setTimeout(r, 120));
      writeMockGimbal(".motor_type = DM4340,", "// .motor_type = DM4310,");
      const liveSt = await statusUpdatePromise;
      assert.strictEqual(liveSt.workspaceConfig.gimbalMotors.yaw.type, "DM4340");
      assert.strictEqual(liveSt.workspaceConfig.gimbalMotors.pitch.empty, true);
    } finally {
      watchEng.dispose();
    }

    // Case E: buildMotorsSnapshot combines live code motor_type with MCU DM_MOTOR_TYPE mismatch detection
    const snapMotors = cal.buildMotorsSnapshot(
      { "yawMotor.state": 1, "yawMotor.daemon_temp": 10, "yawMotor.motor_type": 8, "pitchMotor.state": 1, "pitchMotor.daemon_temp": 10, "pitchMotor.motor_type": 8 },
      { yawMotor: { bus: "CAN2", txId: 6, rxId: 0x16, motorType: 8 }, pitchMotor: { bus: "CAN1", txId: 3, rxId: 0x13, motorType: 8 } },
      { yawMotor: 0x20004000, pitchMotor: 0x20004100 },
      "GIMBAL",
      {
        exists: true,
        motorEnumByValue: cm.parseMotorTypeEnum(gmTmp).byValue,
        yaw: { empty: false, type: "DM4340", raw: "DM4340" },
        pitch: { empty: true, emptyReason: "blank", type: null, raw: "" },
      }
    );
    assert.strictEqual(snapMotors.gimbal[0].motorTypeName, "DM4340");
    assert.strictEqual(snapMotors.gimbal[0].mcuMotorType, "DM4310");
    assert.strictEqual(snapMotors.gimbal[0].motorTypeMismatch, true);
    assert.strictEqual(snapMotors.gimbal[1].motorTypeEmpty, true);
    assert(snapMotors.gimbal[1].label.includes("空"), "Empty pitch label must clearly show 空");
    assert.strictEqual(snapMotors.gimbal[1].motorTypeMismatch, true);

    // Case F: Frontend no longer hardcodes DM4310 for yaw/pitch UI, and software E-Stop is fully removed
    const appUiSrc = fs.readFileSync(path.join(ROOT, "frontend/app.js"), "utf8");
    const elfUiSrc = fs.readFileSync(path.join(ROOT, "backend/elf_inspector.js"), "utf8");
    const srvUiSrc = fs.readFileSync(path.join(ROOT, "backend/server.js"), "utf8");
    const idxHtmlSrc = fs.readFileSync(path.join(ROOT, "frontend/index.html"), "utf8");
    assert(elfUiSrc.includes("DM_MOTOR_TYPE"), "elf_inspector.js must query DM_MOTOR_TYPE");
    assert(!elfUiSrc.includes("g_gimbal_tuner_estop") && !elfUiSrc.includes("g_chassis_tuner_estop"), "elf_inspector.js must not query removed tuner_estop symbols");
    assert(!srvUiSrc.includes("estop.set") && !appUiSrc.includes("estop.set") && !idxHtmlSrc.includes("btnEstop"), "Software E-Stop UI/RPC must be removed");
    assert.strictEqual(typeof cal.TunerEngine.prototype.setEstop, "undefined", "TunerEngine.setEstop must be removed");
    assert(appUiSrc.includes("getGimbalAxisTypeInfo") && appUiSrc.includes("syncGimbalMotorTypeChangeFeedback"));
    assert(!appUiSrc.includes('tl("Yaw 轴 (DM4310)"'), "app.js must not hardcode DM4310 on Yaw standby card");
    assert(!appUiSrc.includes('tl("Pitch 轴 (DM4310)"'), "app.js must not hardcode DM4310 on Pitch standby card");
    assert(!appUiSrc.includes('tl("云台关节电机 (DM4310)"'), "app.js must not hardcode DM4310 in gimbal subhead");
    console.log("  OK real gimbal.c parsing, blank/omitted/commented/NONE empty handling, live watcher, and UI sync");
  } finally {
    fs.rmSync(gmTmp, { recursive: true, force: true });
  }

  console.log("=== 9. ELF Live Change Watch & Incremental-Build SHA256 Mismatch Detection ===");
  const elfTmp = fs.mkdtempSync(path.join(os.tmpdir(), "jft_elf_watch_"));
  try {
    const fwDir = path.join(elfTmp, "fw");
    const mockElf = path.join(elfTmp, "build", "basic_framework.elf");
    fs.mkdirSync(path.dirname(mockElf), { recursive: true });
    fs.writeFileSync(mockElf, "elf-v1-bytes");
    const cfgP = path.join(elfTmp, "cfg.json");
    fs.writeFileSync(cfgP, JSON.stringify({
      workspaceDir: elfTmp,
      elfPath: mockElf,
      firmwareCacheDir: fwDir,
      activeCar: "SENTRY",
      activeBoard: "CHASSIS",
    }), "utf8");
    const eng = new cal.TunerEngine(cfgP);
    const sameId = { carName: "SENTRY", boardName: "CHASSIS", date: "Dec 18 2026", time: "20:29:40", rawHex: "aa".repeat(56) };
    const newId = { carName: "SENTRY", boardName: "CHASSIS", date: "Dec 18 2026", time: "20:45:00", rawHex: "bb".repeat(56) };
    const makeInfo = (sha, id, addr) => ({
      elfPath: mockElf, sha256: sha, mtimeMs: Date.now(), fwIdentity: id,
      symbols: { g_fw_identity: { addr, type: "blob" } }, offsets: {}, nmCount: 1,
    });
    try {
      let curInfo = makeInfo("11".repeat(32), sameId, 0x20001000);
      eng.refreshElf = () => {
        eng.elfResolvedPath = mockElf;
        eng.elfSource = "workspace";
        eng.elfInfo = curInfo;
        eng._lastElfStatSig = eng._elfStatSig();
        if (eng.connected) eng._recomputeIdentityMatch();
        return curInfo;
      };
      // Save v1 as last flashed, then simulate incremental rebuild v2 (same robot.c timestamp, new SHA256)
      cal.saveLastFlashedElf(mockElf, curInfo, fwDir);
      eng.refreshElf();
      assert.strictEqual(eng.getStatus().elfFlashStatus.stale, false);

      // Connected and verified on v1
      eng.connected = true;
      eng.mcuIdentity = sameId;
      eng._recomputeIdentityMatch({ fromFreshMcuRead: true });
      assert.strictEqual(eng.identityMatch.ok, true);
      eng.verifiedElfSha256 = curInfo.sha256;
      eng.verifiedElfInfo = curInfo;

      // Incremental rebuild v2 (same __TIME__, new SHA256) -> watcher emits mismatch & preserves verifiedElfInfo
      const mismatchP = new Promise((resolve, reject) => {
        const tmr = setTimeout(() => reject(new Error("ELF watcher did not emit mismatch within 2500ms")), 2500);
        eng.on("status", (st) => {
          if (st.identityMatch && st.identityMatch.ok === false && st.identityMatch.shaMatch === false) {
            clearTimeout(tmr);
            resolve(st);
          }
        });
      });
      await new Promise((r) => setTimeout(r, 120));
      curInfo = makeInfo("22".repeat(32), sameId, 0x20002000);
      fs.writeFileSync(mockElf, "elf-v2-bytes!");
      const stMis = await mismatchP;
      assert.strictEqual(stMis.identityMatch.timestampMatch, true);
      assert.strictEqual(stMis.identityMatch.shaMatch, false);
      assert.strictEqual(stMis.elfFlashStatus.stale, true);
      assert.strictEqual(eng.verifiedElfInfo.symbols.g_fw_identity.addr, 0x20001000, "verifiedElfInfo must stay pinned to MCU ELF");
      assert.throws(() => eng._requireReady({ write: true, board: "CHASSIS" }), /SHA256|不一致/);

      // Reconnecting fresh while MCU still matches manifest v1's timestamp must also flag stale v2
      eng._recomputeIdentityMatch({ fromFreshMcuRead: true });
      assert.strictEqual(eng.identityMatch.ok, false);
      assert.strictEqual(eng.identityMatch.shaMatch, false);

      // Timestamp change v3 -> also flags mismatch
      curInfo = makeInfo("33".repeat(32), newId, 0x20003000);
      eng.refreshElf();
      assert.strictEqual(eng.identityMatch.ok, false);
      assert.strictEqual(eng.identityMatch.timestampMatch, false);

      // Disconnected stale indicator
      eng.connected = false;
      eng._clearRuntimeState();
      assert.strictEqual(eng.getStatus().elfFlashStatus.stale, true);
      console.log("  OK ELF live watcher, incremental-build SHA256 mismatch, write lock & disconnected stale status");
    } finally {
      eng.dispose();
    }
  } finally {
    fs.rmSync(elfTmp, { recursive: true, force: true });
  }

  console.log("=== 10. Gimbal External DM-IMU-L1 Live Status & UI Integration ===");
  assert.strictEqual(cal.buildDmImuSnapshot({}, {}, 0x20008600, "CHASSIS"), null, "CHASSIS must return null dmImu");
  const imuUninit = cal.buildDmImuSnapshot({}, {}, 0, "GIMBAL");
  assert.strictEqual(imuUninit.ready, false);
  assert.strictEqual(imuUninit.online, false);
  assert.strictEqual(imuUninit.healthState, "uninit");

  const imuNoData = cal.buildDmImuSnapshot({ s_euler_seq: 0, s_gyro_seq: 0, "dmImu.last_rx_ms": 0 }, { bus: "CAN2", txId: 4, rxId: 0x14 }, 0x20008600, "GIMBAL", {}, 1000);
  assert.strictEqual(imuNoData.online, false);
  assert.strictEqual(imuNoData.healthState, "no_data");

  const imuTracker = {};
  const metaImu = { bus: "CAN2", txId: 0x04, rxId: 0x14, canId: 4, mstId: 0x14 };
  const s0 = cal.buildDmImuSnapshot(
    { s_euler_seq: 100, s_gyro_seq: 100, g_dm_imu_active_mode: 1, s_euler_rx_ms: 5000, s_gyro_rx_ms: 5001, "dmImu.last_rx_ms": 5001, "dmImu.pitch": -5.2, "dmImu.roll": 0.8, "dmImu.yaw": 30.1, "dmImu.yaw_total": 390.1, "dmImu.gyro_y": 0.12, "dmImu.gyro_z": -0.34 },
    metaImu, 0x20008600, "GIMBAL", imuTracker, 1000
  );
  assert.strictEqual(s0.healthState, "detecting");
  const s1 = cal.buildDmImuSnapshot(
    { s_euler_seq: 225, s_gyro_seq: 225, g_dm_imu_active_mode: 1, s_euler_rx_ms: 5260, s_gyro_rx_ms: 5261, "dmImu.last_rx_ms": 5261, "dmImu.pitch": -5.0 },
    metaImu, 0x20008600, "ONE", imuTracker, 1260
  );
  assert.strictEqual(s1.online, true);
  assert.strictEqual(s1.healthState, "active");
  assert.strictEqual(s1.activeMode, "active");
  assert(Math.abs(s1.eulerHz - 480.8) < 1.0, `Expected ~480.8Hz, got ${s1.eulerHz}`);
  assert(Math.abs(s1.gyroHz - 480.8) < 1.0, `Expected ~480.8Hz, got ${s1.gyroHz}`);

  // Polling mode
  const pollTrk = {};
  cal.buildDmImuSnapshot({ s_euler_seq: 10, s_gyro_seq: 10, g_dm_imu_active_mode: 0, s_euler_rx_ms: 100, s_gyro_rx_ms: 101 }, metaImu, 0x20008600, "GIMBAL", pollTrk, 100);
  const pollOk = cal.buildDmImuSnapshot({ s_euler_seq: 30, s_gyro_seq: 30, g_dm_imu_active_mode: 0, s_euler_rx_ms: 145, s_gyro_rx_ms: 146 }, metaImu, 0x20008600, "GIMBAL", pollTrk, 145);
  assert.strictEqual(pollOk.online, true);
  assert.strictEqual(pollOk.healthState, "polling");

  // Only Euler stops while Gyro keeps advancing -> euler_lost
  const halfLost = cal.buildDmImuSnapshot({ s_euler_seq: 225, s_gyro_seq: 380, g_dm_imu_active_mode: 1, s_euler_rx_ms: 5260, s_gyro_rx_ms: 5620 }, metaImu, 0x20008600, "GIMBAL", imuTracker, 1620);
  assert.strictEqual(halfLost.online, false);
  assert.strictEqual(halfLost.healthState, "euler_lost");

  // Both freeze -> timeout
  const bothLost = cal.buildDmImuSnapshot({ s_euler_seq: 225, s_gyro_seq: 380, g_dm_imu_active_mode: 0, s_euler_rx_ms: 5260, s_gyro_rx_ms: 5620 }, metaImu, 0x20008600, "GIMBAL", imuTracker, 2000);
  assert.strictEqual(bothLost.online, false);
  assert.strictEqual(bothLost.healthState, "timeout");

  const idxImuHtml = fs.readFileSync(path.join(ROOT, "frontend/index.html"), "utf8");
  const appImuJs = fs.readFileSync(path.join(ROOT, "frontend/app.js"), "utf8");
  assert(idxImuHtml.includes('id="badgeImu"'), "index.html must include topbar badgeImu pill");
  assert(appImuJs.includes("renderDmImuCard") && appImuJs.includes("dmImuBadge") && appImuJs.includes("updateImuTopBadge"), "app.js must implement external DM-IMU status rendering");
  console.log("  OK buildDmImuSnapshot states (uninit/no_data/active/polling/Hz/euler_lost/timeout) & UI integration");

  console.log("=== 11. Dual-Mode UI, Smiling Icon, Sidebar, Task HUD, Ocean Effect & DPI Launcher ===");
  const svgIcon = fs.readFileSync(path.join(ROOT, "frontend/jellyfish.svg"), "utf8");
  assert(svgIcon.includes("#2A1233") && svgIcon.includes("Q 32.0 30.1 36.0 26.2"), "jellyfish.svg must include smiling face eyes & mouth");
  assert(fs.statSync(path.join(ROOT, "frontend/favicon.png")).size > 5000, "favicon.png must be generated");
  const icoBuf = fs.readFileSync(path.join(ROOT, "bin/jellyfish.ico"));
  assert.strictEqual(icoBuf.readUInt16LE(2), 1, "bin/jellyfish.ico must be valid ICO");
  assert(icoBuf.readUInt16LE(4) >= 4, "bin/jellyfish.ico must contain multi-resolution frames");

  const idxV12 = fs.readFileSync(path.join(ROOT, "frontend/index.html"), "utf8");
  const cssV12 = fs.readFileSync(path.join(ROOT, "frontend/styles.css"), "utf8");
  const appV12 = fs.readFileSync(path.join(ROOT, "frontend/app.js"), "utf8");
  const i18nV12 = fs.readFileSync(path.join(ROOT, "frontend/i18n.js"), "utf8");
  const launcherCs = fs.readFileSync(path.join(ROOT, "bin/launcher.cs"), "utf8");

  assert(idxV12.includes('id="uiModeSwitch"') && idxV12.includes('id="youthDashboard"'), "index.html must include Youth/Full mode switch & youth dashboard");
  assert(idxV12.includes('id="btnToggleSidebar"') && idxV12.includes('id="btnSideMiniRing"'), "index.html must include collapsible sidebar toggle & mini progress ring");
  assert(idxV12.includes('id="taskFocusOverlay"') && idxV12.includes('id="taskFocusCard"'), "index.html must include centered Task Focus HUD");
  assert(idxV12.includes('id="oceanConnectStage"') && idxV12.includes("ocean-jelly-hero") && idxV12.includes("ocean-kelp-bed"), "index.html must include underwater ocean jellyfish SWD effect");
  assert(!idxV12.includes("急停 [SPACE]"), "index.html must not reintroduce removed software E-Stop button");
  assert(cssV12.includes("container-name: mainpanel") && cssV12.includes("@container mainpanel"), "styles.css must use container queries on main-panel");
  assert(cssV12.includes("body.ui-mode-youth") && cssV12.includes("body.sidebar-collapsed") && cssV12.includes("body.swd-ocean-flash"), "styles.css must define youth, collapsed sidebar & ocean flash states");
  assert(appV12.includes("triggerOceanJellyfishFlash") && appV12.includes("renderYouthDashboard") && appV12.includes("updateTaskFocusHud") && appV12.includes("ResizeObserver"), "app.js must implement ocean flash, youth dashboard, task HUD & ResizeObserver");
  assert(i18nV12.includes('"mode.youth"') && i18nV12.includes('"hud.calibrating"') && i18nV12.includes('"youth.comm_title"'), "i18n.js must include new bilingual keys");
  assert(launcherCs.includes("SetProcessDpiAwarenessContext") && launcherCs.includes("window_placement") && launcherCs.includes("WorkingArea"), "launcher.cs must enable PerMonitorV2 DPI & clean stale monitor bounds");
  assert(idxV12.includes('id="rngFontSize" type="range" min="12" max="28"'), "index.html font size slider must support up to 28px");
  assert(appV12.includes("FONT_MAX_PX = 28") && appV12.includes("FONT_DEFAULT_PX = 17"), "app.js must cap font size at 28px and use unified 17px standard default");
  assert(idxV12.includes('data-font-preset="17" data-i18n="set.size_default"'), "index.html must mark 17px as the Standard font preset");
  assert(cssV12.includes(".banner.ok") && cssV12.includes("border-collapse: separate"), "styles.css must style .banner.ok and separate table borders for sticky header alignment");
  assert(idxV12.includes("toolchain-table-box"), "index.html toolchain modal must use toolchain-table-box class");
  assert(idxV12.includes('id="brandJellyLogo"') && cssV12.includes("@keyframes brandJellyWiggle") && appV12.includes("brandJellyWiggleTimer"), "brand jellyfish double-click wiggle animation must be wired");
  assert(idxV12.includes('id="winControls"') && idxV12.includes('id="btnTopSidebarToggle"') && appV12.includes("initFramelessWindowControls"), "unified Antigravity-style topbar & frameless controls must exist");
  assert(fs.existsSync(path.join(ROOT, "plans/MINIMAL_SYSTEM_GUIDE.md")), "plans/MINIMAL_SYSTEM_GUIDE.md must exist");
  const calSrc = fs.readFileSync(path.join(ROOT, "backend/calibrator.js"), "utf8");
  assert(calSrc.includes("elapsedMs: now - sweepStartMs") && calSrc.includes("targetZ: Number(cmdZ.toFixed(3))"), "calibrator.js progress events must include elapsedMs & live telemetry metric");
  // V1/V2 chassis_cmd_recv compatibility (mode_flags bit0..1 + gimbal_yaw_cdeg * 0.01 deg)
  assert.strictEqual(cal.extractChassisMode({ "chassis_cmd_recv.chassis_mode": 2 }), 2);
  assert.strictEqual(cal.extractChassisMode({ "chassis_cmd_recv.mode_flags": 0x10 }), 0); // ZERO_FORCE + align bit
  assert.strictEqual(cal.extractChassisMode({ "chassis_cmd_recv.mode_flags": 0x1d }), 1); // FOLLOW + leglen=3 + align
  assert.strictEqual(cal.extractChassisMode({ "chassis_cmd_recv.mode_flags": 0x06 }), 2); // ROTATE + leglen=1
  assert.strictEqual(cal.extractChassisMode({}), undefined);
  assert.strictEqual(cal.extractChassisGimbalYawDeg({ "chassis_cmd_recv.gimbal_yaw": -45.5 }), -45.5);
  assert(Math.abs(cal.extractChassisGimbalYawDeg({ "chassis_cmd_recv.gimbal_yaw_cdeg": -9025 }) - (-90.25)) < 1e-6);
  assert.strictEqual(cal.extractChassisGimbalYawDeg({}), undefined);
  assert(appV12.includes("chassis_cmd_recv.gimbal_yaw_cdeg"), "app.js must support V2 gimbal_yaw_cdeg scope fallback");
  console.log("  OK smiling icon assets, dual-mode Youth/Full UI, collapsible sidebar, Task Focus HUD, ocean effect, V2 chassis_cmd_recv compat & DPI launcher checks");

  console.log("=== 12. Startup Wizard, Default Launch Mode, Setup.exe & README Releases Link ===");
  const srvSrc = fs.readFileSync(path.join(ROOT, "backend/server.js"), "utf8");
  const exCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.example.json"), "utf8"));
  const readmeSrc = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert(srvSrc.includes('case "config.savePreferences":'), "server.js must expose config.savePreferences RPC");
  assert.strictEqual(exCfg.defaultUiMode, "full", "config.example.json defaultUiMode should be full");
  assert.strictEqual(exCfg.defaultLang, "zh", "config.example.json defaultLang should be zh");
  assert.strictEqual(exCfg.skipGitHubLogin, true, "config.example.json skipGitHubLogin should default true");
  assert.strictEqual(exCfg.startupConfigured, false, "config.example.json startupConfigured should default false");
  assert(idxV12.includes('id="startupWizardModal"') && idxV12.includes("data-default-mode-opt") && idxV12.includes('id="btnOpenStartupWizard"'), "index.html must include first-run startup wizard & default-mode setting");
  assert(fs.existsSync(path.join(ROOT, "bin/setup_wizard.cs")), "bin/setup_wizard.cs must exist");
  assert(fs.existsSync(path.join(ROOT, "scripts/package_release.ps1")), "scripts/package_release.ps1 must exist");
  assert(readmeSrc.includes("https://github.com/CwaysY/Jellyfish_Tuner/releases/latest"), "README.md must link directly to GitHub Releases");
  const setupCs = fs.readFileSync(path.join(ROOT, "bin/setup_wizard.cs"), "utf8");
  const calBomSrc = fs.readFileSync(path.join(ROOT, "backend/calibrator.js"), "utf8");
  assert(setupCs.includes("new UTF8Encoding(false)"), "setup_wizard.cs must write config.json without UTF-8 BOM");
  assert(setupCs.includes("ShowIcon = false") && setupCs.includes("NormalizeInstallDir"), "setup_wizard.cs must hide title-bar mini icon and auto-create JellyfishTuner subfolder");
  assert(calBomSrc.includes('.replace(/^\\uFEFF/, "")'), "calibrator.js must strip optional UTF-8 BOM before JSON.parse");
  console.log("  OK startup preferences API, first-run wizard, setup_wizard.cs (no-BOM/subfolder/single-icon), package_release.ps1 & README release link");

  console.log("=== 13. Module CAN ID Audit & SEGGER RTT Conflict Detection ===");
  const rttMod = require("./backend/rtt_reader");
  const idMod = require("./backend/can_id_audit");

  // 13a) RTT control block validation & mock SWD ring-buffer wrap-around read + crash parsing
  const fakeCb = Buffer.alloc(48);
  Buffer.from("SEGGER RTT\0", "ascii").copy(fakeCb, 0);
  fakeCb.writeInt32LE(3, 16);
  fakeCb.writeInt32LE(3, 20);
  fakeCb.writeUInt32LE(0x20001000, 28); // pBuffer
  fakeCb.writeUInt32LE(64, 32);         // SizeOfBuffer
  fakeCb.writeUInt32LE(10, 36);         // WrOff (wrapped)
  fakeCb.writeUInt32LE(50, 40);         // RdOff
  const parsedCb = rttMod.parseRttControlBlock(fakeCb);
  assert.strictEqual(parsedCb.valid, true, "Valid SEGGER RTT CB must pass");
  assert.strictEqual(rttMod.parseRttControlBlock(Buffer.alloc(48)).valid, false, "Zeroed CB must fail");

  const ringMsg1 = Buffer.from("E:[bsp_can] CAN id crash ,tx [4] or rx [20]\r\n");
  const ringBuf = Buffer.alloc(128);
  fakeCb.writeUInt32LE(128, 32);
  fakeCb.writeUInt32LE(20, 36);
  fakeCb.writeUInt32LE(103, 40);
  // 25 bytes tail (103..128) + 20 bytes head (0..20) = 45 bytes
  ringMsg1.subarray(0, 25).copy(ringBuf, 103);
  ringMsg1.subarray(25).copy(ringBuf, 0);
  let wroteRdOff = -1;
  const mockSess = {
    connected: true,
    readBytes: async (addr, cnt) => {
      if (addr === 0x20000100) return fakeCb.subarray(0, cnt);
      if (addr >= 0x20001000 && addr + cnt <= 0x20001080) {
        return Buffer.from(ringBuf.subarray(addr - 0x20001000, addr - 0x20001000 + cnt));
      }
      throw new Error(`unexpected read 0x${addr.toString(16)}`);
    },
    writeTyped: async (addr, _t, val) => {
      if (addr === 0x20000100 + 40) wroteRdOff = val;
      return { written: val };
    },
  };
  const rdr = new rttMod.RttReader();
  const pollRes = await rdr.poll(mockSess, 0x20000100);
  assert.strictEqual(pollRes.readBytes, 45, "Expected wrapped 45-byte RTT read");
  assert.strictEqual(wroteRdOff, 20, "RTT reader must advance RdOff to WrOff");
  assert.strictEqual(pollRes.newAlerts.length, 1);
  assert.strictEqual(pollRes.newAlerts[0].kind, "id_crash");
  assert.strictEqual(pollRes.newAlerts[0].rxId, 20);
  // Repeat spam collapses into one line & one alert
  rdr.feedBytes(Buffer.from("E:[bsp_can] CAN id crash ,tx [4] or rx [20]\r\n"));
  rdr.feedBytes(Buffer.from("\x1b[1;31mE:[dji_motor] id [517], can_bus [2]\r\n\x1b[0m"));
  rdr.feedBytes(Buffer.from("\x1b[1;33mW:[bsp_can] CAN1 FAULT: state=ERROR-PASSIVE tx_fail=3 TEC=128 REC=0 LEC=3 free=0 last=[mailbox full]\r\n\x1b[0m"));
  const rttSnap = rdr.getSnapshot();
  assert.strictEqual(rttSnap.crashCount, 2, "Expected 2 unique crash alerts (bsp_can + dji_motor)");
  assert.strictEqual(rttSnap.faultCount, 1, "Expected 1 CAN1 fault alert");
  assert.strictEqual(rttSnap.lines[0].repeat, 2, "Repeated crash lines must collapse");
  assert(!rttSnap.lines[1].text.includes("\x1b"), "ANSI escapes must be stripped");

  // 13b) Real suspension_infantry workspace static CAN ID audit must be clean (0 errors, 0 warnings)
  const realScan = idMod.scanWorkspaceCanIds(cfg.workspaceDir);
  assert.strictEqual(realScan.ok, true, "Real workspace CAN ID scan failed");
  assert(realScan.boards.GIMBAL.length >= 7, `Expected >=7 gimbal CAN entries, got ${realScan.boards.GIMBAL.length}`);
  assert(realScan.boards.CHASSIS.length >= 10, `Expected >=10 chassis CAN entries, got ${realScan.boards.CHASSIS.length}`);
  const realAudit = idMod.buildFullIdAudit({ workspaceDir: cfg.workspaceDir, activeBoard: "GIMBAL", staticScan: realScan });
  assert.strictEqual(realAudit.errorCount, 0, `Unexpected real workspace ID errors: ${JSON.stringify(realAudit.conflicts)}`);
  assert.strictEqual(realAudit.warnCount, 0, `Unexpected real workspace ID warns: ${JSON.stringify(realAudit.conflicts)}`);

  // 13c) Synthetic conflict detection (rx clash, tx clash, tx/rx cross, cross-board CAN2, missing ID, DM echo, source mismatch, RTT merge)
  const syn = idMod.detectCanIdConflicts([
    { key: "m1", label: "M3508 #5", board: "GIMBAL", kind: "dji", bus: "CAN1", txId: 5, rxId: 0x205, wireTxId: 0x1ff, groupTxId: 0x1ff, required: true },
    { key: "m2", label: "GM6020 #1", board: "GIMBAL", kind: "dji", bus: "CAN1", txId: 1, rxId: 0x205, wireTxId: 0x1ff, groupTxId: 0x1ff, required: true },
    { key: "imu", label: "DM-IMU", board: "GIMBAL", kind: "dmImu", bus: "CAN2", txId: 0x06, rxId: 0x14, wireTxId: 0x06, required: true },
    { key: "yaw", label: "Yaw", board: "GIMBAL", kind: "dm", bus: "CAN2", txId: 0x06, rxId: 0x16, wireTxId: 0x06, online: true, echoId: 0x03, required: true },
    { key: "bad", label: "BadMotor", board: "GIMBAL", kind: "dm", bus: "CAN1", txId: 0, rxId: 0, wireTxId: 0, required: true },
    { key: "cross", label: "Pitch", board: "GIMBAL", kind: "dm", bus: "CAN1", txId: 0x205, rxId: 0x19, wireTxId: 0x205, required: true },
  ]);
  const codes = new Set(syn.conflicts.map((c) => c.code));
  assert(codes.has("rx_conflict"), "Must catch M3508 ID5 vs GM6020 ID1 RX conflict");
  assert(codes.has("tx_conflict"), "Must catch DM-IMU vs Yaw TX conflict");
  assert(codes.has("dm_echo_mismatch"), "Must catch DM online feedback echo ID mismatch");
  assert(codes.has("missing_id"), "Must catch missing/zero ID on required motor");
  assert(codes.has("tx_rx_conflict"), "Must catch TX/RX cross collision");

  const crossBad = idMod.detectCanIdConflicts([
    { key: "imu", label: "DM-IMU", board: "GIMBAL", kind: "dmImu", bus: "CAN2", txId: 0x04, rxId: 0x14, wireTxId: 0x04 },
    { key: "chX", label: "ChX", board: "CHASSIS", kind: "dm", bus: "CAN2", txId: 0x14, rxId: 0x24, wireTxId: 0x14 },
    { key: "c1", label: "GComm", board: "GIMBAL", kind: "canComm", bus: "CAN2", txId: 0x312, rxId: 0x311, wireTxId: 0x312 },
    { key: "c2", label: "CComm", board: "CHASSIS", kind: "canComm", bus: "CAN2", txId: 0x311, rxId: 0x312, wireTxId: 0x311 },
  ], { checkCrossBoardCan2: true });
  assert.strictEqual(crossBad.conflicts.length, 1, "Cross-board CAN2 must ignore intended 0x311<->0x312 and catch 0x14 collision");
  assert.strictEqual(crossBad.conflicts[0].code, "cross_board_can2");

  const rttMerged = idMod.buildFullIdAudit({
    workspaceDir: cfg.workspaceDir,
    activeBoard: "GIMBAL",
    connected: true,
    runtimeOk: true,
    runtimeSlots: realScan.boards.GIMBAL.map((x) => x.key === "dmImu" ? { ...x, rxId: 0x19 } : x),
    rttSnapshot: rttSnap,
    staticScan: realScan,
  });
  assert(rttMerged.conflicts.some((c) => c.code === "rtt_id_crash"), "RTT crash alerts must merge into audit conflicts");
  assert(rttMerged.conflicts.some((c) => c.code === "source_runtime_mismatch"), "Source vs runtime ID diff must warn");

  // 13d) UI & RPC wiring checks
  assert(idxV12.includes('id="canIdAuditCard"') && idxV12.includes('id="youthIdAuditStrip"') && idxV12.includes('id="rttLogConsole"'), "index.html missing CAN ID audit / RTT UI elements");
  assert(srvSrc.includes('case "canId.audit":') && srvSrc.includes('case "rtt.clear":'), "server.js missing canId.audit / rtt.clear RPCs");
  assert(appV12.includes("renderIdAuditPanel") && appV12.includes("renderYouthIdStrip") && appV12.includes('addEventListener("id_audit"'), "app.js missing ID audit / RTT handlers");
  console.log(`  OK CAN ID audit & RTT conflict detection (gimbal=${realScan.boards.GIMBAL.length}, chassis=${realScan.boards.CHASSIS.length}, realErr=0, synthetic+wrap+crash OK)`);

  console.log("=== 14. Zero-Login Auto-Update Checker, Mirrors & Global Modal ===");
  const ru = require("./backend/release_updater");
  assert.strictEqual(ru.compareSemver("v0.8.1", "0.8.0"), 1);
  assert.strictEqual(ru.compareSemver("0.10.0", "0.9.9"), 1);
  assert.strictEqual(ru.compareSemver("v0.8.0", "0.8.0"), 0);
  assert.strictEqual(ru.compareSemver("0.7.5", "0.8.0"), -1);
  assert.strictEqual(ru.extractTagFromLocation("https://github.com/CwaysY/Jellyfish_Tuner/releases/tag/v0.8.0"), "v0.8.0");
  assert.strictEqual(ru.extractTagFromLocation("/https://github.com/CwaysY/Jellyfish_Tuner/releases/tag/v0.8.1"), "v0.8.1");
  const expSample = ru.parseExpandedAssetsHtml('<a href="/CwaysY/Jellyfish_Tuner/releases/download/v0.8.0/JellyfishTuner-Setup.exe">Setup</a><a href="/CwaysY/Jellyfish_Tuner/releases/download/v0.8.0/JellyfishTuner-v0.8.0-win64.zip">Zip</a>', "CwaysY/Jellyfish_Tuner");
  assert.strictEqual(expSample.zipName, "JellyfishTuner-v0.8.0-win64.zip");
  assert.strictEqual(expSample.setupName, "JellyfishTuner-Setup.exe");
  const rt = ru.buildDownloadRoutes("CwaysY/Jellyfish_Tuner", "v0.8.0", expSample.zipName, expSample.setupName);
  assert(rt.zipMirrors.length >= 2 && rt.zipMirrors[0].url.includes("gh-proxy.com") && rt.zipMirrors[1].url.includes("ghproxy.net"));
  assert.strictEqual(ru.isAllowedExternalReleaseUrl("https://gh-proxy.com/https://github.com/CwaysY/Jellyfish_Tuner/releases/download/v0.8.0/JellyfishTuner-Setup.exe"), true);
  assert.strictEqual(ru.isAllowedExternalReleaseUrl("https://evil.example.com/a.exe"), false);
  assert.strictEqual(ru.isAllowedExternalReleaseUrl("http://github.com/a"), false);
  assert.strictEqual(ru.isValidZipFile(path.join(ROOT, "VERSION")), false);
  assert(fs.existsSync(path.join(ROOT, "scripts/apply_zip_update.ps1")), "scripts/apply_zip_update.ps1 must exist");
  assert(srvSrc.includes('case "release.checkUpdate":') && srvSrc.includes('case "release.downloadAndApply":') && srvSrc.includes('case "release.openUrl":'), "server.js missing release updater RPCs");
  assert(idxV12.includes('id="appUpdateModal"') && idxV12.includes('id="btnUpdMirrorZip"') && idxV12.includes('id="btnUpdDirectOrGit"') && idxV12.includes('id="btnUpdSkip"'), "index.html missing global update modal controls");
  assert(appV12.includes("checkReleaseUpdateOnStartup({ showModalIfNew: true })") && appV12.includes("openAppUpdateModal"), "app.js must auto-check latest release on startup regardless of GitHub login");
  console.log("  OK zero-login release updater, semver, mirror routes, URL guardrails & global modal wiring");

  console.log("\nALL OFFLINE VERIFICATION CHECKS PASSED!");
}

main().catch((e) => {
  console.error("TEST FAILED:", e);
  process.exit(1);
});
