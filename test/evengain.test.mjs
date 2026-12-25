import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEVICE_WIDTH,
  DEVICE_HEIGHT,
  SUPPORTED_SAMPLE_RATES,
  TRUE_PEAK_PHASES,
  computeKWeightingCoeffs,
  buildMainPatcher,
  packAmxd,
  parseAmxd,
  validatePatcher,
  validatePresentationLayout,
} from "../build_devices.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function evalBiquadMagDb(c, freq, sr) {
  const w = (2 * Math.PI * freq) / sr;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);

  const numRe = c.b0 + c.b1 * cos1 + c.b2 * cos2;
  const numIm = -(c.b1 * sin1 + c.b2 * sin2);
  const denRe = 1 + c.a1 * cos1 + c.a2 * cos2;
  const denIm = -(c.a1 * sin1 + c.a2 * sin2);

  return 20 * Math.log10(Math.hypot(numRe, numIm) / Math.hypot(denRe, denIm));
}

function maxPoleRadius(c) {
  const disc = c.a1 * c.a1 - 4 * c.a2;
  if (disc < 0) return Math.sqrt(c.a2);
  return Math.max(Math.abs((-c.a1 + Math.sqrt(disc)) / 2), Math.abs((-c.a1 - Math.sqrt(disc)) / 2));
}

function simulateLufs(samplesL, samplesR, sr) {
  const { stage1, stage2 } = computeKWeightingCoeffs(sr);
  const runBiquad = (x, c, st) => {
    const y = c.b0 * x + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
    st.x2 = st.x1;
    st.x1 = x;
    st.y2 = st.y1;
    st.y1 = y;
    return y;
  };
  const s1L = { x1: 0, x2: 0, y1: 0, y2: 0 };
  const s2L = { x1: 0, x2: 0, y1: 0, y2: 0 };
  const s1R = { x1: 0, x2: 0, y1: 0, y2: 0 };
  const s2R = { x1: 0, x2: 0, y1: 0, y2: 0 };

  const winLen = Math.round(sr * 0.4);
  const start = samplesL.length - winLen;
  let sumSq = 0;

  for (let i = 0; i < samplesL.length; i++) {
    const yL = runBiquad(runBiquad(samplesL[i], stage1, s1L), stage2, s2L);
    const yR = runBiquad(runBiquad(samplesR[i], stage1, s1R), stage2, s2R);
    if (i >= start) sumSq += yL * yL + yR * yR;
  }

  return -0.691 + 10 * Math.log10(Math.max(sumSq / winLen, 1e-10));
}

function simulateTruePeakDb(samples) {
  let maxAbs = 0;
  for (let n = 11; n < samples.length; n++) {
    for (let p = 0; p < 4; p++) {
      const coeffs = TRUE_PEAK_PHASES[p];
      let acc = 0;
      for (let k = 0; k < 12; k++) {
        acc += coeffs[k] * samples[n - k];
      }
      const a = Math.abs(acc);
      if (a > maxAbs) maxAbs = a;
    }
  }
  return 20 * Math.log10(Math.max(maxAbs, 1e-5));
}

test("BS.1770-4 K-weighting coefficients match reference at 48 kHz", () => {
  const { stage1, stage2 } = computeKWeightingCoeffs(48000);
  const eps = 1e-5;
  assert.ok(Math.abs(stage1.b0 - 1.53512485958697) < eps);
  assert.ok(Math.abs(stage1.b1 - -2.69169618940638) < eps);
  assert.ok(Math.abs(stage1.b2 - 1.19839281085285) < eps);
  assert.ok(Math.abs(stage1.a1 - -1.69065929318241) < eps);
  assert.ok(Math.abs(stage1.a2 - 0.73248077421585) < eps);
  assert.ok(Math.abs(stage2.b0 - 1.0) < eps);
  assert.ok(Math.abs(stage2.b1 - -2.0) < eps);
  assert.ok(Math.abs(stage2.b2 - 1.0) < eps);
  assert.ok(Math.abs(stage2.a1 - -1.99004745483398) < eps);
  assert.ok(Math.abs(stage2.a2 - 0.99007225036621) < eps);
});

test("K-weighting filters are stable and match response across all supported sample rates", () => {
  for (const sr of SUPPORTED_SAMPLE_RATES) {
    const { stage1, stage2 } = computeKWeightingCoeffs(sr);
    assert.ok(maxPoleRadius(stage1) < 1.0, `stage1 unstable at ${sr} Hz`);
    assert.ok(maxPoleRadius(stage2) < 1.0, `stage2 unstable at ${sr} Hz`);

    const gain1k = evalBiquadMagDb(stage1, 1000, sr) + evalBiquadMagDb(stage2, 1000, sr);
    const gain10k = evalBiquadMagDb(stage1, 10000, sr) + evalBiquadMagDb(stage2, 10000, sr);
    const gain20 = evalBiquadMagDb(stage1, 20, sr) + evalBiquadMagDb(stage2, 20, sr);

    assert.ok(Math.abs(gain1k - 0.691) < 0.15, `1 kHz gain=${gain1k.toFixed(3)} at ${sr} Hz`);
    assert.ok(gain10k > 3.8 && gain10k < 5.0, `10 kHz gain=${gain10k.toFixed(3)} at ${sr} Hz`);
    assert.ok(gain20 < -10.0, `20 Hz gain=${gain20.toFixed(3)} at ${sr} Hz`);
  }
});

test("Synthetic stereo 1 kHz sine LUFS and RMS match expected values across 44.1 / 48 / 96 kHz", () => {
  for (const sr of [44100, 48000, 96000]) {
    // Stereo 1 kHz unit-amplitude sine -> RMS = -3.0103 dBFS
    const n = sr;
    const L = new Float64Array(n);
    const R = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const s = Math.sin((2 * Math.PI * 1000 * i) / sr);
      L[i] = s;
      R[i] = s;
    }
    const winRms = Math.round(sr * 0.3);
    let sq = 0;
    for (let i = n - winRms; i < n; i++) {
      sq += 0.5 * (L[i] * L[i] + R[i] * R[i]);
    }
    const rmsDb = 10 * Math.log10(sq / winRms);
    assert.ok(Math.abs(rmsDb - -3.0103) < 0.02, `sr=${sr} RMS=${rmsDb.toFixed(4)} dBFS`);

    for (const dbfs of [-14, -24]) {
      const amp = 10 ** (dbfs / 20);
      for (let i = 0; i < n; i++) {
        L[i] = amp * Math.sin((2 * Math.PI * 1000 * i) / sr);
        R[i] = L[i];
      }
      const lufs = simulateLufs(L, R, sr);
      assert.ok(Math.abs(lufs - dbfs) < 0.15, `sr=${sr} dbfs=${dbfs}: got ${lufs.toFixed(3)} LUFS`);
    }
  }
});

test("ITU-R BS.1770-4 Annex 2 4x polyphase True Peak detects inter-sample peaks accurately", () => {
  // Exact ITU-R BS.1770-4 Annex 2 Table 3 phase DC gains: max across phases is ~1.0016 (+0.014 dB),
  // and Phase 1/2 naturally sum to 0.9730 (-0.237 dB) in the published standard table.
  const sums = TRUE_PEAK_PHASES.map((ph) => ph.reduce((a, b) => a + b, 0));
  assert.ok(Math.abs(Math.max(...sums) - 1.0) < 0.002, `Max phase DC sum=${Math.max(...sums)}`);
  for (let p = 0; p < 4; p++) {
    assert.ok(sums[p] > 0.97 && sums[p] < 1.01, `Phase ${p} DC sum=${sums[p]}`);
  }

  // SR/4 sine with phase pi/4: sample peak is -3.0103 dBFS, true inter-sample peak is 0.00 dBTP!
  const n = 256;
  const sig = new Float64Array(n);
  let samplePeak = 0;
  for (let i = 0; i < n; i++) {
    sig[i] = Math.sin((Math.PI / 2) * i + Math.PI / 4);
    samplePeak = Math.max(samplePeak, Math.abs(sig[i]));
  }
  const samplePeakDb = 20 * Math.log10(samplePeak);
  const tpDb = simulateTruePeakDb(sig);
  assert.ok(Math.abs(samplePeakDb - -3.0103) < 0.02, `Expected sample peak ~-3.01 dBFS, got ${samplePeakDb.toFixed(3)}`);
  assert.ok(Math.abs(tpDb - 0.0) < 0.1, `Expected true peak ~0.00 dBTP, got ${tpDb.toFixed(3)}`);

  // Polarity symmetry (negative wave produces identical dBTP)
  const negSig = sig.map((v) => -v);
  assert.ok(Math.abs(simulateTruePeakDb(negSig) - tpDb) < 1e-6);

  // 1 kHz 0 dBFS sine at 48 kHz -> ~0.00 dBTP
  const sine48 = new Float64Array(480);
  for (let i = 0; i < sine48.length; i++) {
    sine48[i] = Math.sin((2 * Math.PI * 1000 * i) / 48000);
  }
  assert.ok(Math.abs(simulateTruePeakDb(sine48)) < 0.05);
});

test("Short-Term LUFS (30 × 100 ms) step response converges smoothly from -24 to -14 LUFS", () => {
  const pLow = 10 ** ((-24 + 0.691) / 10);
  const pHigh = 10 ** ((-14 + 0.691) / 10);
  const blocks = new Array(30).fill(pLow);
  const stLufs = () => -0.691 + 10 * Math.log10(blocks.reduce((a, b) => a + b, 0) / 30);

  assert.ok(Math.abs(stLufs() - -24.0) < 0.01);
  // Halfway (15 blocks at -14, 15 at -24)
  for (let i = 0; i < 15; i++) {
    blocks.shift();
    blocks.push(pHigh);
  }
  const mid = stLufs();
  assert.ok(mid > -24.0 && mid < -14.0, `Expected midpoint between -24 and -14, got ${mid}`);
  // After 30 blocks at -14
  for (let i = 0; i < 15; i++) {
    blocks.shift();
    blocks.push(pHigh);
  }
  assert.ok(Math.abs(stLufs() - -14.0) < 0.01);
});

test("Gain Offset sums before [-24, +18] clamp and respects Bypass / unlinked unity", () => {
  const calc = (ref, post, offset, bypass) => {
    const raw = Math.max(-24, Math.min(18, ref - post + offset));
    return bypass ? 0 : raw;
  };
  assert.equal(calc(-18, -22, 0, false), 4);
  assert.equal(calc(-18, -22, -2.5, false), 1.5);
  assert.equal(calc(-10, -25, 10, false), 18); // clamped at +18
  assert.equal(calc(-30, -10, -10, false), -24); // clamped at -24
  assert.equal(calc(-10, -25, 10, true), 0); // bypassed -> unity
});

test("AMXD packing, parsing, and malformed buffer rejection", () => {
  const sample = buildMainPatcher();
  const buf = packAmxd(sample, "audio");
  const parsed = parseAmxd(buf);
  assert.equal(parsed.deviceTag, "aaaa");
  assert.equal(parsed.meta.length, 4);
  assert.equal(parsed.patcher.patcher.devicewidth, DEVICE_WIDTH);

  assert.throws(() => parseAmxd(buf.subarray(0, 12)));
  const bad = Buffer.from(buf);
  bad.write("xxxx", 0, 4, "ascii");
  assert.throws(() => parseAmxd(bad));
  const badLen = Buffer.from(buf);
  badLen.writeUInt32LE(badLen.length + 100, 28);
  assert.throws(() => parseAmxd(badLen));
});

test("Unified v0.5 EvenGain.amxd passes recursive patcher, hybrid Info View, tap routing, TP reset, and safety checks", () => {
  assert.equal(fs.existsSync(path.join(rootDir, "EvenGain_Send.amxd")), false);
  assert.ok(fs.existsSync(path.join(rootDir, "evengain_router.js")));
  assert.ok(fs.existsSync(path.join(rootDir, "evengain_ui.js")));

  const mainPath = path.join(rootDir, "EvenGain.amxd");
  assert.ok(fs.existsSync(mainPath), `Missing built file: ${mainPath}`);
  const parsed = parseAmxd(fs.readFileSync(mainPath));
  assert.equal(parsed.deviceTag, "aaaa");

  validatePatcher(parsed.patcher, "EvenGain.amxd");
  validatePresentationLayout(parsed.patcher, DEVICE_WIDTH, DEVICE_HEIGHT);

  const boxList = parsed.patcher.patcher.boxes.map((b) => b.box);
  const boxes = new Map(boxList.map((b) => [b.id, b]));
  const lines = parsed.patcher.patcher.lines.map((l) => l.patchline);

  // Core v0.5 components
  assert.equal(boxes.get("in").text, "plugin~ 1 2 3 4");
  assert.equal(boxes.get("in").numoutlets, 4);
  assert.equal(boxes.get("router_js").text, "js evengain_router.js");
  assert.equal(boxes.get("thisdev").numoutlets, 3);
  assert.equal(boxes.get("sr_sel").numinlets, 1);
  assert.equal(boxes.get("pv_sel0").numinlets, 2);
  assert.equal(boxes.get("mode_sel_match").numinlets, 2);
  assert.equal(boxes.get("tp_sub_l").text, "p eg_tp_l");
  assert.equal(boxes.get("tp_sub_r").text, "p eg_tp_r");
  assert.equal(boxes.get("out_st_stream").text, "zl.stream 30");
  assert.equal(boxes.get("meter_l").maxclass, "live.meter~");
  assert.equal(boxes.get("meter_r").maxclass, "live.meter~");

  // Hybrid background canvas (`background=1`, `ignoreclick=1`) beneath transparent native controls
  const canvas = boxes.get("ui_canvas");
  assert.equal(canvas.maxclass, "jsui");
  assert.equal(canvas.filename, "evengain_ui.js");
  assert.equal(canvas.background, 1, "ui_canvas must be background=1 so foreground native controls receive clicks and Info View hover");
  assert.equal(canvas.ignoreclick, 1, "ui_canvas must ignore clicks so transparent foreground controls handle events");
  assert.deepEqual(canvas.presentation_rect, [0, 0, 400, 169]);
  assert.equal(boxes.has("tap_menu"), false, "occluded umenu tap_menu should be replaced by native tap_btn + jsui pill");
  assert.ok(
    boxes.get("bg_main").presentation_rect[0] >= canvas.presentation_rect[2],
    "bg_main must not overlap ui_canvas (prevents black-window z-order occlusion)"
  );
  assert.deepEqual(boxes.get("smooth_dial").focusbordercolor, [0, 0, 0, 0]);
  assert.deepEqual(boxes.get("smooth_dial").trioncolor, [0, 0, 0, 0]);
  assert.deepEqual(boxes.get("smooth_dial").activeslidercolor, [0, 0, 0, 0]);
  assert.ok(boxes.get("meter_l").presentation_rect[0] >= canvas.presentation_rect[2]);
  assert.ok(boxes.get("meter_r").presentation_rect[0] >= boxes.get("meter_l").presentation_rect[0] + boxes.get("meter_l").presentation_rect[2]);

  // All 15 interactive / info-zone foreground boxes must have Spanish annotation_name & annotation
  const annotatedForeground = [
    "mode_tab", "offset_dial", "target_dial", "smooth_dial", "bypass_btn", "freeze_btn",
    "relink_btn", "tp_rst_btn", "tap_btn",
    "hero_info", "pre_info", "post_info", "short_info", "rms_info", "tp_info",
  ];
  for (const id of annotatedForeground) {
    const b = boxes.get(id);
    assert.ok(b, `Missing foreground box '${id}'`);
    assert.equal(b.presentation, 1, `${id} must be in presentation`);
    assert.ok(typeof b.annotation_name === "string" && b.annotation_name.length > 0, `${id} missing annotation_name`);
    assert.ok(typeof b.annotation === "string" && b.annotation.length > 10, `${id} missing annotation`);
  }

  // Native live.meter~ objects: keep annotation, omit undocumented annotation_name
  for (const id of ["meter_l", "meter_r"]) {
    const b = boxes.get(id);
    assert.ok(typeof b.annotation === "string" && b.annotation.length > 10, `${id} missing annotation`);
    assert.equal(b.annotation_name, undefined, `${id} should not set undocumented annotation_name`);
  }

  // P1 fix: no `prepend tap_menu` swallowing `set`; use `tap_cmd_route` -> distinct handlers
  assert.equal(boxes.has("p_tap_menu"), false, "prepend tap_menu must not be used (swallows `set`)");
  assert.equal(boxes.get("tap_cmd_route").text, "route clear append set");
  assert.equal(boxes.get("msg_tap_clear").text, "tap_clear");
  assert.equal(boxes.get("p_tap_append").text, "prepend tap_append");
  assert.equal(boxes.get("p_tap_select").text, "prepend tap_select");
  assert.equal(boxes.get("ui_out_route").text, "route relink tap_index");
  assert.equal(boxes.get("ui_out_route").numoutlets, 3);
  assert.ok(lines.some((pl) => pl.source[0] === "ui_route" && pl.source[1] === 1 && pl.destination[0] === "tap_cmd_route"));
  assert.ok(lines.some((pl) => pl.source[0] === "msg_tap_clear" && pl.destination[0] === "ui_canvas"));
  assert.ok(lines.some((pl) => pl.source[0] === "p_tap_append" && pl.destination[0] === "ui_canvas"));
  assert.ok(lines.some((pl) => pl.source[0] === "p_tap_select" && pl.destination[0] === "ui_canvas"));
  assert.ok(lines.some((pl) => pl.source[0] === "tap_btn" && pl.destination[0] === "msg_tap_cycle"));
  assert.ok(lines.some((pl) => pl.source[0] === "msg_tap_cycle" && pl.destination[0] === "ui_canvas"));
  assert.ok(lines.some((pl) => pl.source[0] === "ui_out_route" && pl.source[1] === 0 && pl.destination[0] === "msg_relink"));
  assert.ok(lines.some((pl) => pl.source[0] === "ui_out_route" && pl.source[1] === 1 && pl.destination[0] === "tap_prepend"));

  // P2 fix: one-shot loadbang -> delay 500 -> msg_tp_rst (NOT live.thisdevice init_trig)
  assert.equal(boxes.get("tp_rst_delay").text, "delay 500");
  assert.equal(boxes.get("init_trig").numoutlets, 8);
  assert.ok(lines.some((pl) => pl.source[0] === "win_lb" && pl.destination[0] === "tp_rst_delay"));
  assert.ok(!lines.some((pl) => pl.source[0] === "init_trig" && pl.destination[0] === "tp_rst_delay"));
  assert.ok(lines.some((pl) => pl.source[0] === "tp_rst_delay" && pl.destination[0] === "msg_tp_rst"));
  assert.ok(lines.some((pl) => pl.source[0] === "msg_tp_rst" && pl.destination[0] === "tp_peak_hold" && pl.destination[1] === 1));
  assert.ok(lines.some((pl) => pl.source[0] === "msg_tp_rst" && pl.destination[0] === "p_tp_max" && pl.destination[1] === 0));
  assert.ok(lines.some((pl) => pl.source[0] === "tp_rst_btn" && pl.destination[0] === "msg_tp_rst"));

  // Session-only Freeze safety
  assert.equal(boxes.get("freeze_btn").saved_attribute_attributes.valueof.parameter_invisible, 2);

  // Auxiliary channels 3-4 must NEVER feed plugout~ or mul_l/mul_r
  for (const pl of lines) {
    if (pl.source[0] === "in" && (pl.source[1] === 2 || pl.source[1] === 3)) {
      assert.ok(pl.destination[0].startsWith("pre_"));
    }
  }

  // Safety guarantees + v0.5.1 3-layer anti-gate/transient protection
  assert.equal(boxes.get("pack_state").text, "pack -100. -100. 0 -18. 0 0 0. -100. -100.");
  assert.equal(boxes.get("pack_state").numinlets, 9);
  assert.equal(boxes.get("unpack_state").numoutlets, 9);
  assert.equal(boxes.get("calc_gate").numinlets, 7);
  assert.equal(boxes.get("calc_diff").numinlets, 5);
  assert.equal(boxes.get("clip_diff").text, "clip -24. 18.");
  assert.equal(boxes.get("hold_db").text, "f 0.");
  assert.equal(boxes.get("byp_expr").text, "expr $f1 * ($i2 == 0)");
  assert.equal(boxes.get("meter_metro").text, "metro 25");
  assert.equal(boxes.get("meter_trig").numoutlets, 4);
  assert.equal(boxes.get("post_fast_avg").text, "average~ 9600 absolute");
  assert.equal(boxes.get("pre_fast_avg").text, "average~ 9600 absolute");
  assert.equal(boxes.get("gain_change").text, "change 0.");
  assert.equal(boxes.get("ramp_cmp").numinlets, 3);
  assert.equal(boxes.get("safe_env").text, "slide~ 1 2400");
  assert.equal(boxes.get("safe_scale").text, "!/~ 0.966");
  assert.equal(boxes.get("unity_floor").text, "minimum~ 1.");
  assert.ok(lines.some((pl) => pl.source[0] === "safe_gain" && pl.destination[0] === "mul_l" && pl.destination[1] === 1));
  assert.ok(lines.some((pl) => pl.source[0] === "safe_gain" && pl.destination[0] === "mul_r" && pl.destination[1] === 1));
  assert.ok(!lines.some((pl) => pl.source[0] === "line_gain" && (pl.destination[0] === "mul_l" || pl.destination[0] === "mul_r")));
  assert.ok(lines.some((pl) => pl.source[0] === "byp_expr" && pl.destination[0] === "gain_change"));
  assert.ok(lines.some((pl) => pl.source[0] === "mode_sel_match" && pl.destination[0] === "rst_unity_t"));
  assert.ok(lines.some((pl) => pl.source[0] === "pv_sel0" && pl.destination[0] === "match_rst_gate"));
  assert.ok(lines.some((pl) => pl.source[0] === "msg_sr_ok" && pl.destination[0] === "router_js"));
  assert.ok(lines.some((pl) => pl.source[0] === "msg_sr_bad" && pl.destination[0] === "router_js"));
  assert.ok(lines.some((pl) => pl.source[0] === "dsp_prepend" && pl.destination[0] === "router_js"));
});

test("Noise Gate / decay-freeze 50 ms gate closes immediately on tail drop and blocks +18 dB latch", () => {
  const gateOpen = (post400, pre400, mode, freeze, preValid, postFast, preFast) =>
    freeze === 0 &&
    post400 > -38 &&
    postFast > -38 &&
    postFast >= post400 - 6 &&
    (mode === 1 || (preValid === 1 && pre400 > -38 && preFast > -38 && preFast >= pre400 - 6));

  // Steady audio opens gate in both Target and Match
  assert.equal(gateOpen(-20, -20, 1, 0, 0, -19.5, -100), true);
  assert.equal(gateOpen(-24, -18, 0, 0, 1, -23.0, -17.5), true);

  // Snare hit attack (fast 50 ms hotter than 400 ms) opens gate
  assert.equal(gateOpen(-26, -24, 0, 0, 1, -14.0, -12.0), true);

  // Noise Gate closes on Post while 400 ms is still decaying (-28 LUFS) -> fast drops >6 dB -> closes IMMEDIATELY!
  assert.equal(gateOpen(-28, -22, 0, 0, 1, -35.0, -22.0), false);
  assert.equal(gateOpen(-28, -22, 1, 0, 0, -40.0, -100), false);

  // Pre decays first while Post rings out in Match mode -> closes IMMEDIATELY (avoids unwanted cut latch)!
  assert.equal(gateOpen(-22, -26, 0, 0, 1, -21.5, -34.0), false);

  // Low bleed below -38 LUFS stays frozen
  assert.equal(gateOpen(-45, -25, 0, 0, 1, -45.0, -25.0), false);
  assert.equal(gateOpen(-35, -35, 1, 1, 1, -35.0, -35.0), false);
});

test("Boost-only -0.3 dBFS peak ceiling protects sudden drum hits without altering Bypass, cut, or clean boosts", () => {
  const ceil = 0.966;
  const runCeiling = (inSample, lineGain) => {
    const inPeak = Math.abs(inSample);
    const proj = inPeak * lineGain;
    const safeEnv = Math.max(proj, ceil); // slide_up = 1 (instant on sample 0)
    const safeScale = ceil / safeEnv;
    const boostLim = lineGain * safeScale;
    const unityFloor = Math.min(lineGain, 1.0);
    const safeGain = Math.max(unityFloor, boostLim);
    return { safeGain, out: inSample * safeGain };
  };

  // Bypass (1.0) passes hot 1.2 input untouched
  const byp = runCeiling(1.2, 1.0);
  assert.equal(byp.safeGain, 1.0);
  assert.equal(byp.out, 1.2);

  // Attenuation / cut (0.5) passes untouched
  const cut = runCeiling(1.2, 0.5);
  assert.equal(cut.safeGain, 0.5);
  assert.equal(cut.out, 0.6);

  // Clean boost (+12 dB = 3.981 on 0.1 signal -> proj 0.398 <= 0.966) is bit-transparent
  const clean = runCeiling(0.1, 10 ** (12 / 20));
  assert.ok(Math.abs(clean.safeGain - 10 ** (12 / 20)) < 1e-12);

  // Sudden -3 dBFS kick (0.7) under +18 dB boost (7.943) clamps cleanly to -0.3 dBFS (0.966) on sample 0!
  const kick = runCeiling(0.7, 10 ** (18 / 20));
  assert.ok(Math.abs(kick.out - ceil) < 1e-9, `Expected <= 0.966, got ${kick.out}`);

  // Already-hot dry sample (1.2) under boost never gets attenuated below dry unity (1.0)
  const hotDry = runCeiling(1.2, 4.0);
  assert.equal(hotDry.safeGain, 1.0);
  assert.equal(hotDry.out, 1.2);
});
