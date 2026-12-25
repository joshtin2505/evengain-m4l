import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SUPPORTED_SAMPLE_RATES,
  computeKWeightingCoeffs,
  buildSenderPatcher,
  buildMainPatcher,
  packAmxd,
  parseAmxd,
  validatePatcher,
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

  const mag = Math.hypot(numRe, numIm) / Math.hypot(denRe, denIm);
  return 20 * Math.log10(mag);
}

function maxPoleRadius(c) {
  // Roots of z^2 + a1*z + a2 = 0
  const disc = c.a1 * c.a1 - 4 * c.a2;
  if (disc < 0) {
    return Math.sqrt(c.a2);
  }
  const r1 = Math.abs((-c.a1 + Math.sqrt(disc)) / 2);
  const r2 = Math.abs((-c.a1 - Math.sqrt(disc)) / 2);
  return Math.max(r1, r2);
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
    if (i >= start) {
      sumSq += yL * yL + yR * yR;
    }
  }

  const meanSq = Math.max(sumSq / winLen, 1e-10);
  return -0.691 + 10 * Math.log10(meanSq);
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

test("Synthetic stereo 1 kHz sine LUFS matches target across 44.1 / 48 / 96 kHz", () => {
  for (const sr of [44100, 48000, 96000]) {
    for (const dbfs of [-14, -24]) {
      const amp = 10 ** (dbfs / 20);
      const n = sr; // 1 second so filter settles before final 400 ms window
      const L = new Float64Array(n);
      const R = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const s = amp * Math.sin((2 * Math.PI * 1000 * i) / sr);
        L[i] = s;
        R[i] = s;
      }
      const lufs = simulateLufs(L, R, sr);
      // Stereo sine wave at peak amplitude A: mean(L^2)+mean(R^2)=A^2 => ~dBFS - 0.691 + 0.691 (1kHz shelf)
      assert.ok(
        Math.abs(lufs - dbfs) < 0.15,
        `sr=${sr} dbfs=${dbfs}: got ${lufs.toFixed(3)} LUFS`
      );
    }
  }
});

test("AMXD packing, parsing, and malformed buffer rejection", () => {
  const sample = buildSenderPatcher();
  const buf = packAmxd(sample, "audio");
  const parsed = parseAmxd(buf);
  assert.equal(parsed.deviceTag, "aaaa");
  assert.equal(parsed.meta.length, 4);
  assert.equal(parsed.patcher.patcher.devicewidth, 140.0);

  // Truncated buffer
  assert.throws(() => parseAmxd(buf.subarray(0, 12)));
  // Bad chunk tag
  const bad = Buffer.from(buf);
  bad.write("xxxx", 0, 4, "ascii");
  assert.throws(() => parseAmxd(bad));
  // Declared ptch size exceeds buffer
  const badLen = Buffer.from(buf);
  badLen.writeUInt32LE(badLen.length + 100, 28);
  assert.throws(() => parseAmxd(badLen));
});

test("Both built .amxd files on disk pass validation and patcher hygiene checks", () => {
  const files = [
    { name: "EvenGain_Send.amxd", builder: buildSenderPatcher },
    { name: "EvenGain.amxd", builder: buildMainPatcher },
  ];

  for (const { name } of files) {
    const filePath = path.join(rootDir, name);
    assert.ok(fs.existsSync(filePath), `Missing built file: ${filePath}`);
    const parsed = parseAmxd(fs.readFileSync(filePath));
    assert.equal(parsed.deviceTag, "aaaa");
    validatePatcher(parsed.patcher, name);

    const boxes = new Map(parsed.patcher.patcher.boxes.map((b) => [b.box.id, b.box]));
    assert.ok(boxes.has("thisdev"), `${name} must use live.thisdevice for recall-safe init`);
    assert.equal(boxes.get("thisdev").text, "live.thisdevice");

    // Ensure no loadbang transitively reaches bus_menu
    const adj = new Map();
    for (const { patchline } of parsed.patcher.patcher.lines) {
      const [s] = patchline.source;
      const [d] = patchline.destination;
      if (!adj.has(s)) adj.set(s, []);
      adj.get(s).push(d);
    }
    for (const [id, box] of boxes) {
      if (box.text === "loadbang") {
        const visited = new Set([id]);
        const queue = [id];
        while (queue.length > 0) {
          const cur = queue.shift();
          assert.notEqual(cur, "bus_menu", `${name} must not reach bus_menu from loadbang '${id}'`);
          for (const next of adj.get(cur) || []) {
            if (!visited.has(next)) {
              visited.add(next);
              queue.push(next);
            }
          }
        }
      }
    }
    assert.equal(boxes.get("thisdev").numoutlets, 3, `${name} live.thisdevice must declare 3 outlets`);
    const selBox = [...boxes.values()].find((b) => typeof b.text === "string" && b.text.startsWith("select "));
    assert.equal(selBox.numinlets, 1, `${name} multi-arg select must declare 1 inlet`);
  }

  // Main device safety guarantees
  const mainParsed = parseAmxd(fs.readFileSync(path.join(rootDir, "EvenGain.amxd")));
  const mainBoxes = new Map(mainParsed.patcher.patcher.boxes.map((b) => [b.box.id, b.box]));
  const mainLines = mainParsed.patcher.patcher.lines.map((l) => l.patchline);
  assert.equal(mainBoxes.get("pack_state").text, "pack -100. -100. 0 -18. 0 0");
  assert.equal(mainBoxes.get("watchdog").text, "delay 1500");
  assert.equal(mainBoxes.get("clip_diff").text, "clip -24. 18.");
  assert.equal(mainBoxes.get("hold_db").text, "f 0.");
  assert.equal(mainBoxes.get("link_disp").text, "NO SEND");
  assert.equal(mainBoxes.get("byp_expr").text, "expr $f1 * ($i2 == 0)");
  assert.equal(
    mainBoxes.get("freeze_btn").saved_attribute_attributes.valueof.parameter_invisible,
    2,
    "freeze_btn must be session-only (parameter_invisible=2) in v0.1 until hold_db persistence ships"
  );
  assert.ok(
    mainLines.some((pl) => pl.source[0] === "mode_sel_match" && pl.destination[0] === "rst_unity_t"),
    "Switching to Match must unconditionally reset hold_db to unity until a usable reading arrives"
  );
  assert.equal(mainBoxes.get("mode_sel_match").numinlets, 1);
});
