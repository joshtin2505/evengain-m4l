/**
 * EvenGain v0.1 for Ableton Live 12 (Max for Live)
 * Free, open-source LUFS auto-gain audio effects using pure native Max/MSP objects
 * (no gen~, no external .js files — editable & saveable in Live 12 Suite without a Max license).
 *
 * Generates:
 *   - EvenGain_Send.amxd  : Bit-transparent Pre-FX LUFS meter & sender (Bus 1..8)
 *   - EvenGain.amxd       : Auto-gain LUFS matcher (Match + Target + Freeze + Bypass + Watchdog)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SUPPORTED_SAMPLE_RATES = [44100, 48000, 88200, 96000, 176400, 192000];
export const MAX_WINDOW_SAMPLES = 76800; // 400 ms @ 192 kHz

/**
 * Computes exact ITU-R BS.1770-4 K-weighting biquad coefficients for a given sample rate.
 * Returns { stage1: { b0, b1, b2, a1, a2 }, stage2: { b0, b1, b2, a1, a2 } }.
 * Coefficient convention matches Max `biquad~`:
 *   y[n] = b0*x[n] + b1*x[n-1] + b2*x[n-2] - a1*y[n-1] - a2*y[n-2]
 */
export function computeKWeightingCoeffs(fsRate) {
  if (!Number.isFinite(fsRate) || fsRate <= 0) {
    throw new Error(`Invalid sample rate: ${fsRate}`);
  }

  // Stage 1: Acoustic head-modeling high-shelf filter
  const f0_1 = 1681.9744509555319;
  const G = 3.99984385397;
  const Q_1 = 0.7071752369554193;
  const K_1 = Math.tan((Math.PI * f0_1) / fsRate);
  const Vh = 10 ** (G / 20);
  const Vb = Vh ** 0.499666774155;
  const a0_1 = 1 + K_1 / Q_1 + K_1 * K_1;

  const stage1 = {
    b0: (Vh + (Vb * K_1) / Q_1 + K_1 * K_1) / a0_1,
    b1: (2 * (K_1 * K_1 - Vh)) / a0_1,
    b2: (Vh - (Vb * K_1) / Q_1 + K_1 * K_1) / a0_1,
    a1: (2 * (K_1 * K_1 - 1)) / a0_1,
    a2: (1 - K_1 / Q_1 + K_1 * K_1) / a0_1,
  };

  // Stage 2: RLB weighting high-pass filter
  const f0_2 = 38.13547087613982;
  const Q_2 = 0.5003270373253953;
  const K_2 = Math.tan((Math.PI * f0_2) / fsRate);
  const a0_2 = 1 + K_2 / Q_2 + K_2 * K_2;

  const stage2 = {
    b0: 1.0,
    b1: -2.0,
    b2: 1.0,
    a1: (2 * (K_2 * K_2 - 1)) / a0_2,
    a2: (1 - K_2 / Q_2 + K_2 * K_2) / a0_2,
  };

  return { stage1, stage2 };
}

function fmtCoeffs(c) {
  return [c.b0, c.b1, c.b2, c.a1, c.a2].map((v) => v.toFixed(10)).join(" ");
}

/**
 * Packs a Max patcher JSON object into an Ableton `.amxd` binary container.
 * Format verified against Ableton/maxdevtools/maxdiff/amxd_textconv.py:
 *   ampf (4) + len=4 (4 LE) + deviceTag (4)
 *   meta (4) + len=4 (4 LE) + version=0 (4 LE)
 *   ptch (4) + len (4 LE) + UTF-8 JSON ending in "\n\0"
 */
export function packAmxd(patcherObj, deviceType = "audio") {
  const typeMap = { audio: "aaaa", midi: "mmmm", instrument: "iiii" };
  const deviceTag = typeMap[deviceType];
  if (!deviceTag) {
    throw new Error(`Unsupported deviceType: ${deviceType}`);
  }

  const jsonBuf = Buffer.from(JSON.stringify(patcherObj, null, "\t") + "\n\0", "utf8");
  const header = Buffer.alloc(32);
  header.write("ampf", 0, 4, "ascii");
  header.writeUInt32LE(4, 4);
  header.write(deviceTag, 8, 4, "ascii");
  header.write("meta", 12, 4, "ascii");
  header.writeUInt32LE(4, 16);
  header.writeUInt32LE(0, 20);
  header.write("ptch", 24, 4, "ascii");
  header.writeUInt32LE(jsonBuf.length, 28);

  return Buffer.concat([header, jsonBuf]);
}

/**
 * Parses and validates an `.amxd` binary buffer using the same chunk rules as
 * Ableton/maxdevtools/maxdiff/amxd_textconv.py.
 */
export function parseAmxd(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) {
    throw new Error("AMXD buffer is too short");
  }

  let offset = 0;
  let deviceTag = null;
  let meta = null;
  let patcher = null;

  while (offset < buf.length) {
    if (offset + 8 > buf.length) {
      throw new Error(`Truncated chunk header at offset ${offset}`);
    }
    const field = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    offset += 8;

    if (offset + size > buf.length) {
      throw new Error(`Chunk '${field}' declares ${size} bytes, exceeding buffer length`);
    }
    const data = buf.subarray(offset, offset + size);
    offset += size;

    if (field === "ampf") {
      if (size !== 4) {
        throw new Error(`Invalid ampf chunk size: ${size}`);
      }
      deviceTag = data.toString("ascii");
    } else if (field === "meta") {
      meta = data;
    } else if (field === "ptch") {
      const payload = size > 0 && data[size - 1] === 0 ? data.subarray(0, size - 1) : data;
      patcher = JSON.parse(payload.toString("utf8"));
    } else {
      throw new Error(`Unknown AMXD chunk '${field}'`);
    }
  }

  if (!deviceTag || !meta || !patcher) {
    throw new Error("Missing required AMXD chunk (ampf, meta, or ptch)");
  }

  return { deviceTag, meta, patcher };
}

/**
 * Validates patcher graph structure and Max/MSP `expr` / parameter hygiene.
 */
export function validatePatcher(patcherObj, label = "patcher") {
  const errors = [];
  const p = patcherObj?.patcher;
  if (!p || !Array.isArray(p.boxes) || !Array.isArray(p.lines)) {
    throw new Error(`${label}: missing patcher.boxes or patcher.lines`);
  }

  const boxMap = new Map();
  for (const entry of p.boxes) {
    const b = entry?.box;
    if (!b || !b.id) {
      errors.push(`${label}: box missing id`);
      continue;
    }
    if (boxMap.has(b.id)) {
      errors.push(`${label}: duplicate box id '${b.id}'`);
    }
    boxMap.set(b.id, b);

    if (typeof b.text === "string" && b.text.startsWith("expr ")) {
      const body = b.text.slice(5);
      if (/\bif\s*\(/.test(body)) {
        errors.push(`${label}: box '${b.id}' uses unsupported if() inside expr: ${b.text}`);
      }
      if (/\b(max|min)\s*\(/.test(body)) {
        errors.push(`${label}: box '${b.id}' uses max()/min() inside expr (use maximum/clip): ${b.text}`);
      }
      if (body.includes(",")) {
        errors.push(`${label}: box '${b.id}' uses unescaped comma inside expr: ${b.text}`);
      }
      const indices = [...body.matchAll(/\$[fi](\d+)/g)].map((m) => Number(m[1]));
      const maxIdx = indices.length ? Math.max(...indices) : 1;
      if (b.numinlets !== maxIdx) {
        errors.push(`${label}: expr box '${b.id}' declares numinlets=${b.numinlets}, expected ${maxIdx}`);
      }
    }

    if (b.maxclass === "live.numbox" && b.ignoreclick === 1) {
      const inv = b.saved_attribute_attributes?.valueof?.parameter_invisible;
      if (inv !== 2) {
        errors.push(`${label}: read-only live.numbox '${b.id}' must set parameter_invisible=2 (got ${inv})`);
      }
    }
  }

  for (const entry of p.lines) {
    const pl = entry?.patchline;
    if (!pl) {
      errors.push(`${label}: malformed patchline entry`);
      continue;
    }
    const [srcId, srcOut] = pl.source;
    const [dstId, dstIn] = pl.destination;
    const src = boxMap.get(srcId);
    const dst = boxMap.get(dstId);
    if (!src) errors.push(`${label}: missing source box '${srcId}'`);
    if (!dst) errors.push(`${label}: missing destination box '${dstId}'`);
    if (src && (srcOut < 0 || srcOut >= src.numoutlets)) {
      errors.push(`${label}: invalid outlet ${srcOut} on '${srcId}' (numoutlets=${src.numoutlets})`);
    }
    if (dst && (dstIn < 0 || dstIn >= dst.numinlets)) {
      errors.push(`${label}: invalid inlet ${dstIn} on '${dstId}' (numinlets=${dst.numinlets})`);
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  return { boxCount: boxMap.size, lineCount: p.lines.length };
}

function makeBox(
  id,
  maxclass,
  rect,
  {
    text = undefined,
    numinlets = 1,
    numoutlets = 1,
    outlettype = undefined,
    presentation = false,
    presentation_rect = undefined,
    extra = {},
  } = {}
) {
  const b = { id, maxclass, numinlets, numoutlets, patching_rect: rect };
  if (outlettype !== undefined) b.outlettype = outlettype;
  if (text !== undefined) b.text = text;
  if (presentation) {
    b.presentation = 1;
    if (presentation_rect) b.presentation_rect = presentation_rect;
  }
  Object.assign(b, extra);
  return { box: b };
}

function makeLine(srcId, srcOutlet, dstId, dstInlet) {
  return {
    patchline: {
      source: [srcId, srcOutlet],
      destination: [dstId, dstInlet],
    },
  };
}

/**
 * Adds a multi-sample-rate ITU-R BS.1770-4 K-weighted stereo 400 ms rectangular
 * Momentary LUFS meter chain reading from `srcId` outlets 0 (L) and 1 (R).
 * Returns { lufsBoxId, dspStateBoxId }.
 */
function addLufsMeterChain(boxes, lines, prefix, srcId, x0, y0) {
  const defaultCoeffs = computeKWeightingCoeffs(48000);
  const k1L = `${prefix}_k1_l`;
  const k1R = `${prefix}_k1_r`;
  const k2L = `${prefix}_k2_l`;
  const k2R = `${prefix}_k2_r`;
  const sqL = `${prefix}_sq_l`;
  const sqR = `${prefix}_sq_r`;
  const sumSq = `${prefix}_sum`;
  const avg = `${prefix}_avg`;
  const snap = `${prefix}_snap`;
  const floorObj = `${prefix}_floor`;
  const lufsExpr = `${prefix}_lufs`;

  const dspState = `${prefix}_dspstate`;
  const srTrig = `${prefix}_sr_trig`;
  const srSel = `${prefix}_sr_sel`;
  const clearMsg = `${prefix}_k_clear`;
  const winExpr = `${prefix}_win_expr`;
  const winInt = `${prefix}_win_int`;
  const winClip = `${prefix}_win_clip`;
  const winLoadb = `${prefix}_win_lb`;
  const winInitMsg = `${prefix}_win_init`;

  boxes.push(
    makeBox(dspState, "newobj", [x0, y0 - 150, 62, 22], {
      text: "dspstate~",
      numinlets: 1,
      numoutlets: 4,
      outlettype: ["int", "float", "int", "int"],
    }),
    makeBox(srTrig, "newobj", [x0 + 20, y0 - 122, 48, 22], {
      text: "t i b i",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["int", "bang", "int"],
    }),
    makeBox(srSel, "newobj", [x0 + 110, y0 - 122, 290, 22], {
      text: `select ${SUPPORTED_SAMPLE_RATES.join(" ")}`,
      numinlets: 1,
      numoutlets: 7,
      outlettype: ["bang", "bang", "bang", "bang", "bang", "bang", ""],
    }),
    makeBox(clearMsg, "message", [x0 + 50, y0 - 60, 38, 22], {
      text: "clear",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox(winExpr, "newobj", [x0 - 10, y0 - 94, 310, 22], {
      text: "expr ($i1 < 1000) * 19200 + ($i1 >= 1000) * ($i1 * 0.4 + 0.5)",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox(winInt, "newobj", [x0 - 10, y0 - 64, 30, 22], {
      text: "i",
      numinlets: 2,
      numoutlets: 1,
      outlettype: ["int"],
    }),
    makeBox(winClip, "newobj", [x0 - 10, y0 - 34, 90, 22], {
      text: `clip 100 ${MAX_WINDOW_SAMPLES}`,
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox(winLoadb, "newobj", [x0 + 520, y0 + 110, 58, 22], {
      text: "loadbang",
      numinlets: 1,
      numoutlets: 1,
      outlettype: ["bang"],
    }),
    makeBox(winInitMsg, "message", [x0 + 520, y0 + 138, 46, 22], {
      text: "19200",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),

    makeBox(k1L, "newobj", [x0, y0, 340, 22], {
      text: `biquad~ ${fmtCoeffs(defaultCoeffs.stage1)}`,
      numinlets: 6,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox(k1R, "newobj", [x0 + 355, y0, 340, 22], {
      text: `biquad~ ${fmtCoeffs(defaultCoeffs.stage1)}`,
      numinlets: 6,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox(k2L, "newobj", [x0, y0 + 35, 340, 22], {
      text: `biquad~ ${fmtCoeffs(defaultCoeffs.stage2)}`,
      numinlets: 6,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox(k2R, "newobj", [x0 + 355, y0 + 35, 340, 22], {
      text: `biquad~ ${fmtCoeffs(defaultCoeffs.stage2)}`,
      numinlets: 6,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox(sqL, "newobj", [x0, y0 + 70, 40, 22], { text: "*~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(sqR, "newobj", [x0 + 355, y0 + 70, 40, 22], { text: "*~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(sumSq, "newobj", [x0 + 120, y0 + 105, 40, 22], { text: "+~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(avg, "newobj", [x0 + 120, y0 + 140, 150, 22], {
      text: `average~ ${MAX_WINDOW_SAMPLES} absolute`,
      numinlets: 1,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox(snap, "newobj", [x0 + 120, y0 + 175, 85, 22], {
      text: "snapshot~ 25",
      numinlets: 2,
      numoutlets: 1,
      outlettype: ["float"],
    }),
    makeBox(floorObj, "newobj", [x0 + 120, y0 + 205, 145, 22], {
      text: "maximum 0.0000000001",
      numinlets: 2,
      numoutlets: 1,
      outlettype: ["float"],
    }),
    makeBox(lufsExpr, "newobj", [x0 + 120, y0 + 235, 220, 22], {
      text: "expr -0.691 + 10. * log10($f1)",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    })
  );

  // Per-sample-rate coefficient message boxes
  SUPPORTED_SAMPLE_RATES.forEach((sr, idx) => {
    const coeffs = computeKWeightingCoeffs(sr);
    const m1 = `${prefix}_k1_${sr}`;
    const m2 = `${prefix}_k2_${sr}`;
    const colX = x0 + 410 + (idx % 2) * 320;
    const rowY = y0 - 150 + Math.floor(idx / 2) * 52;
    boxes.push(
      makeBox(m1, "message", [colX, rowY, 310, 20], {
        text: fmtCoeffs(coeffs.stage1),
        numinlets: 2,
        numoutlets: 1,
        outlettype: [""],
      }),
      makeBox(m2, "message", [colX, rowY + 22, 310, 20], {
        text: fmtCoeffs(coeffs.stage2),
        numinlets: 2,
        numoutlets: 1,
        outlettype: [""],
      })
    );
    lines.push(
      makeLine(srSel, idx, m1, 0),
      makeLine(srSel, idx, m2, 0),
      makeLine(m1, 0, k1L, 0),
      makeLine(m1, 0, k1R, 0),
      makeLine(m2, 0, k2L, 0),
      makeLine(m2, 0, k2R, 0)
    );
  });

  // Fallback for unsupported sample rates -> 48 kHz coefficients
  lines.push(
    makeLine(srSel, 6, `${prefix}_k1_48000`, 0),
    makeLine(srSel, 6, `${prefix}_k2_48000`, 0),
    // Right-to-left: (2) select & load coeffs -> (1) clear biquad states -> (0) set 400 ms window
    makeLine(dspState, 1, srTrig, 0),
    makeLine(srTrig, 2, srSel, 0),
    makeLine(srTrig, 1, clearMsg, 0),
    makeLine(clearMsg, 0, k1L, 0),
    makeLine(clearMsg, 0, k1R, 0),
    makeLine(clearMsg, 0, k2L, 0),
    makeLine(clearMsg, 0, k2R, 0),
    makeLine(srTrig, 0, winExpr, 0),
    makeLine(winExpr, 0, winInt, 0),
    makeLine(winInt, 0, winClip, 0),
    makeLine(winClip, 0, avg, 0),
    makeLine(winLoadb, 0, winInitMsg, 0),
    makeLine(winInitMsg, 0, avg, 0),
    // Audio metering chain
    makeLine(srcId, 0, k1L, 0),
    makeLine(srcId, 1, k1R, 0),
    makeLine(k1L, 0, k2L, 0),
    makeLine(k1R, 0, k2R, 0),
    makeLine(k2L, 0, sqL, 0),
    makeLine(k2L, 0, sqL, 1),
    makeLine(k2R, 0, sqR, 0),
    makeLine(k2R, 0, sqR, 1),
    makeLine(sqL, 0, sumSq, 0),
    makeLine(sqR, 0, sumSq, 1),
    makeLine(sumSq, 0, avg, 0),
    makeLine(avg, 0, snap, 0),
    makeLine(snap, 0, floorObj, 0),
    makeLine(floorObj, 0, lufsExpr, 0)
  );

  return { lufsBoxId: lufsExpr, dspStateBoxId: dspState };
}

export function buildSenderPatcher() {
  const boxes = [];
  const lines = [];

  // Bit-transparent stereo passthrough
  boxes.push(
    makeBox("in", "newobj", [30, 180, 60, 22], {
      text: "plugin~",
      numinlets: 2,
      numoutlets: 2,
      outlettype: ["signal", "signal"],
    }),
    makeBox("out", "newobj", [30, 480, 65, 22], {
      text: "plugout~",
      numinlets: 2,
      numoutlets: 2,
      outlettype: ["signal", "signal"],
    })
  );
  lines.push(makeLine("in", 0, "out", 0), makeLine("in", 1, "out", 1));

  const { lufsBoxId, dspStateBoxId } = addLufsMeterChain(boxes, lines, "pre", "in", 150, 200);

  boxes.push(
    // Recall-safe init via live.thisdevice
    makeBox("thisdev", "newobj", [750, 260, 90, 22], {
      text: "live.thisdevice",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["bang", "int", "int"],
    }),
    makeBox("init_trig", "newobj", [750, 290, 46, 22], {
      text: "t b b",
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["bang", "bang"],
    }),
    makeBox("emit_bus", "message", [750, 320, 74, 22], {
      text: "outputvalue",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("bus_menu", "live.menu", [750, 355, 80, 15], {
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["", "", "float"],
      presentation: true,
      presentation_rect: [14, 68, 112, 16],
      extra: {
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_enum: ["Bus 1", "Bus 2", "Bus 3", "Bus 4", "Bus 5", "Bus 6", "Bus 7", "Bus 8"],
            parameter_initial: [0.0],
            parameter_initial_enable: 1,
            parameter_longname: "Bus",
            parameter_shortname: "Bus",
            parameter_type: 2,
          },
        },
        varname: "bus_menu",
      },
    }),
    makeBox("bus_add1", "newobj", [750, 385, 35, 22], { text: "+ 1", numinlets: 2, numoutlets: 1, outlettype: ["int"] }),
    makeBox("bus_sym", "newobj", [750, 415, 130, 22], {
      text: "sprintf send eg_lufs_%d",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("fwd", "newobj", [270, 495, 60, 22], { text: "forward", numinlets: 1, numoutlets: 0, outlettype: [] }),
    makeBox("set_disp", "newobj", [360, 470, 72, 22], {
      text: "prepend set",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("lufs_disp", "live.numbox", [360, 500, 60, 15], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [30, 114, 80, 18],
      extra: {
        ignoreclick: 1,
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_invisible: 2,
            parameter_longname: "Pre LUFS",
            parameter_mmax: 6.0,
            parameter_mmin: -100.0,
            parameter_shortname: "Pre",
            parameter_type: 0,
            parameter_unitstyle: 4,
          },
        },
        varname: "lufs_disp",
      },
    }),

    // Presentation labels
    makeBox("title", "live.comment", [10, 540, 120, 18], {
      text: "EvenGain SEND",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [10, 8, 120, 18],
      extra: { fontface: 1, fontsize: 11.0, textjustification: 1 },
    }),
    makeBox("subtitle", "live.comment", [10, 560, 120, 16], {
      text: "Pre-FX LUFS Tap (v0.1)",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [8, 24, 124, 16],
      extra: { fontsize: 9.0, textjustification: 1 },
    }),
    makeBox("bus_lbl", "live.comment", [10, 580, 50, 16], {
      text: "Bus",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [14, 52, 40, 16],
      extra: { fontsize: 9.5 },
    }),
    makeBox("lufs_lbl", "live.comment", [10, 600, 112, 16], {
      text: "Pre LUFS (M, ~dB)",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [10, 96, 120, 16],
      extra: { fontsize: 9.0, textjustification: 1 },
    })
  );

  lines.push(
    makeLine("thisdev", 0, "init_trig", 0),
    makeLine("init_trig", 1, dspStateBoxId, 0),
    makeLine("init_trig", 0, "emit_bus", 0),
    makeLine("emit_bus", 0, "bus_menu", 0),
    makeLine("bus_menu", 0, "bus_add1", 0),
    makeLine("bus_add1", 0, "bus_sym", 0),
    makeLine("bus_sym", 0, "fwd", 0),
    makeLine(lufsBoxId, 0, "fwd", 0),
    makeLine(lufsBoxId, 0, "set_disp", 0),
    makeLine("set_disp", 0, "lufs_disp", 0)
  );

  return {
    patcher: {
      fileversion: 1,
      appversion: { major: 8, minor: 6, revision: 2, architecture: "x64", modernui: 1 },
      classnamespace: "box",
      rect: [80, 80, 1220, 640],
      openinpresentation: 1,
      bglocked: 0,
      default_fontsize: 10.0,
      default_fontname: "Ableton Sans Medium",
      gridonopen: 1,
      gridsize: [8.0, 8.0],
      devicewidth: 140.0,
      boxes,
      lines,
    },
  };
}

export function buildMainPatcher() {
  const boxes = [];
  const lines = [];

  boxes.push(
    makeBox("in", "newobj", [30, 180, 60, 22], {
      text: "plugin~",
      numinlets: 2,
      numoutlets: 2,
      outlettype: ["signal", "signal"],
    })
  );

  // Feedforward Post-FX LUFS meter (measured BEFORE output gain stage)
  const { lufsBoxId: postLufs, dspStateBoxId } = addLufsMeterChain(boxes, lines, "post", "in", 140, 200);

  boxes.push(
    // Recall-safe init via live.thisdevice
    makeBox("thisdev", "newobj", [930, 20, 90, 22], {
      text: "live.thisdevice",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["bang", "int", "int"],
    }),
    makeBox("init_trig", "newobj", [930, 50, 110, 22], {
      text: "t b b b b b b b",
      numinlets: 1,
      numoutlets: 7,
      outlettype: ["bang", "bang", "bang", "bang", "bang", "bang", "bang"],
    }),
    makeBox("emit_bus", "message", [930, 90, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_smooth", "message", [1010, 90, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_target", "message", [1090, 90, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_mode", "message", [930, 120, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_freeze", "message", [1010, 120, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_bypass", "message", [1090, 120, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),

    // Controls
    makeBox("bus_menu", "live.menu", [930, 165, 80, 15], {
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["", "", "float"],
      presentation: true,
      presentation_rect: [12, 76, 92, 16],
      extra: {
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_enum: ["Bus 1", "Bus 2", "Bus 3", "Bus 4", "Bus 5", "Bus 6", "Bus 7", "Bus 8"],
            parameter_initial: [0.0],
            parameter_initial_enable: 1,
            parameter_longname: "Bus",
            parameter_shortname: "Bus",
            parameter_type: 2,
          },
        },
        varname: "bus_menu",
      },
    }),
    makeBox("mode_tab", "live.tab", [1025, 165, 92, 22], {
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["", "", "float"],
      presentation: true,
      presentation_rect: [12, 34, 92, 22],
      extra: {
        num_lines_patching: 1,
        num_lines_presentation: 1,
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_enum: ["Match", "Target"],
            parameter_initial: [0.0],
            parameter_initial_enable: 1,
            parameter_longname: "Mode",
            parameter_shortname: "Mode",
            parameter_type: 2,
          },
        },
        varname: "mode_tab",
      },
    }),
    makeBox("target_dial", "live.dial", [1125, 165, 44, 48], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [116, 34, 48, 48],
      extra: {
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_initial: [-18.0],
            parameter_initial_enable: 1,
            parameter_longname: "Target LUFS",
            parameter_mmax: -6.0,
            parameter_mmin: -36.0,
            parameter_shortname: "Target",
            parameter_type: 0,
            parameter_unitstyle: 4,
          },
        },
        varname: "target_dial",
      },
    }),
    makeBox("smooth_dial", "live.dial", [1178, 165, 44, 48], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [170, 34, 48, 48],
      extra: {
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_initial: [300.0],
            parameter_initial_enable: 1,
            parameter_longname: "Smooth",
            parameter_mmax: 2000.0,
            parameter_mmin: 50.0,
            parameter_shortname: "Smooth",
            parameter_type: 0,
            parameter_unitstyle: 2,
          },
        },
        varname: "smooth_dial",
      },
    }),
    makeBox("freeze_btn", "live.text", [930, 225, 56, 20], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", ""],
      presentation: true,
      presentation_rect: [12, 108, 92, 20],
      extra: {
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_enum: ["val1", "val2"],
            parameter_initial: [0.0],
            parameter_initial_enable: 1,
            parameter_invisible: 2,
            parameter_longname: "Freeze",
            parameter_shortname: "Freeze",
            parameter_type: 2,
          },
        },
        text: "Freeze",
        texton: "FROZEN",
        varname: "freeze_btn",
      },
    }),
    makeBox("bypass_btn", "live.text", [995, 225, 56, 20], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", ""],
      presentation: true,
      presentation_rect: [12, 134, 92, 20],
      extra: {
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_enum: ["val1", "val2"],
            parameter_initial: [0.0],
            parameter_initial_enable: 1,
            parameter_longname: "Bypass",
            parameter_shortname: "Bypass",
            parameter_type: 2,
          },
        },
        text: "Active",
        texton: "BYPASSED",
        varname: "bypass_btn",
      },
    }),

    // Bus switching + reset
    makeBox("bus_trig", "newobj", [930, 270, 42, 22], {
      text: "t i b",
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["int", "bang"],
    }),
    makeBox("bus_add1", "newobj", [930, 300, 35, 22], { text: "+ 1", numinlets: 2, numoutlets: 1, outlettype: ["int"] }),
    makeBox("bus_set", "newobj", [930, 330, 136, 22], {
      text: "sprintf set eg_lufs_%d",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("recv_pre", "newobj", [930, 365, 52, 22], { text: "receive", numinlets: 1, numoutlets: 1, outlettype: [""] }),

    // Incoming Pre-FX LUFS handler + 1.5s sender watchdog
    makeBox("recv_trig", "newobj", [930, 395, 50, 22], {
      text: "t f 1 b",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["float", "int", "bang"],
    }),
    makeBox("watchdog", "newobj", [1010, 395, 72, 22], {
      text: "delay 1500",
      numinlets: 2,
      numoutlets: 1,
      outlettype: ["bang"],
    }),
    makeBox("stop_wd", "message", [1095, 395, 34, 22], {
      text: "stop",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("reset_link", "newobj", [1010, 430, 82, 22], {
      text: "t b b b b b",
      numinlets: 1,
      numoutlets: 5,
      outlettype: ["bang", "bang", "bang", "bang", "bang"],
    }),
    makeBox("msg_nosend", "message", [1095, 465, 78, 22], {
      text: "set NO SEND",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("msg_linked", "message", [1095, 492, 74, 22], {
      text: "set LINKED",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("msg_inv0", "message", [1025, 465, 22, 22], { text: "0", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("msg_pre_rst", "message", [965, 465, 42, 22], { text: "-100.", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("mode_trig", "newobj", [740, 260, 48, 22], {
      text: "t i i i",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["int", "int", "int"],
    }),
    makeBox("mode_is_match", "newobj", [740, 295, 40, 22], {
      text: "== 0",
      numinlets: 2,
      numoutlets: 1,
      outlettype: ["int"],
    }),
    makeBox("mode_sel_match", "newobj", [790, 295, 42, 22], {
      text: "sel 0",
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["bang", ""],
    }),
    makeBox("match_rst_gate", "newobj", [890, 500, 58, 22], {
      text: "gate 1 1",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("rst_unity_t", "newobj", [890, 535, 46, 22], {
      text: "t b b",
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["bang", "bang"],
    }),
    makeBox("msg_unfreeze", "message", [950, 565, 22, 22], { text: "0", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("msg_unity", "message", [890, 565, 32, 22], { text: "0.", numinlets: 2, numoutlets: 1, outlettype: [""] }),

    // Safe state pack: [post_lufs, pre_lufs, mode, target_lufs, freeze, pre_valid]
    makeBox("pack_state", "newobj", [260, 480, 200, 22], {
      text: "pack -100. -100. 0 -18. 0 0",
      numinlets: 6,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("unpack_state", "newobj", [260, 510, 120, 22], {
      text: "unpack f f i f i i",
      numinlets: 1,
      numoutlets: 6,
      outlettype: ["float", "float", "int", "float", "int", "int"],
    }),
    makeBox("post_t", "newobj", [240, 545, 42, 22], {
      text: "t f f",
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["float", "float"],
    }),
    makeBox("pre_t", "newobj", [295, 545, 48, 22], {
      text: "t f f f",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["float", "float", "float"],
    }),
    makeBox("mode_u_t", "newobj", [355, 545, 48, 22], {
      text: "t i i i",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["int", "int", "int"],
    }),
    makeBox("target_t", "newobj", [415, 545, 42, 22], {
      text: "t f f",
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["float", "float"],
    }),

    // Pure Max expr objects (no if(), no max/min(), no commas; exact inlet arity)
    makeBox("calc_gate", "newobj", [190, 595, 360, 22], {
      text: "expr ($i4 == 0) && ($f1 > -55.) && (($i3 == 1) || (($i5 == 1) && ($f2 > -55.)))",
      numinlets: 5,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("calc_diff", "newobj", [190, 628, 300, 22], {
      text: "expr (($i3 == 0) * $f2 + ($i3 == 1) * $f4) - $f1",
      numinlets: 4,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("clip_diff", "newobj", [190, 660, 82, 22], {
      text: "clip -24. 18.",
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("calc_ref", "newobj", [570, 595, 240, 22], {
      text: "expr ($i2 == 0) * $f1 + ($i2 == 1) * $f3",
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),

    makeBox("gate_obj", "newobj", [190, 692, 56, 22], {
      text: "gate 1 0",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("hold_db", "newobj", [190, 725, 40, 22], {
      text: "f 0.",
      numinlets: 2,
      numoutlets: 1,
      outlettype: ["float"],
    }),
    makeBox("byp_trig", "newobj", [540, 690, 42, 22], {
      text: "t b i",
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["bang", "int"],
    }),
    makeBox("byp_expr", "newobj", [190, 760, 145, 22], {
      text: "expr $f1 * ($i2 == 0)",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("db2a", "newobj", [190, 795, 45, 22], { text: "dbtoa", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("pack_ramp", "newobj", [190, 828, 86, 22], {
      text: "pack 1. 300.",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("line_gain", "newobj", [190, 860, 56, 22], {
      text: "line~ 1.",
      numinlets: 2,
      numoutlets: 2,
      outlettype: ["signal", "bang"],
    }),
    makeBox("mul_l", "newobj", [30, 895, 40, 22], { text: "*~ 1.", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("mul_r", "newobj", [90, 895, 40, 22], { text: "*~ 1.", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("out", "newobj", [30, 935, 65, 22], {
      text: "plugout~",
      numinlets: 2,
      numoutlets: 2,
      outlettype: ["signal", "signal"],
    }),

    // UI Presentation labels & hidden read-only displays
    makeBox("title", "live.comment", [10, 980, 206, 18], {
      text: "EvenGain v0.1  |  LUFS Auto-Gain",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [12, 8, 206, 18],
      extra: { fontface: 1, fontsize: 10.5, textjustification: 0 },
    }),
    makeBox("bus_lbl", "live.comment", [10, 1000, 80, 16], {
      text: "Match Bus",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [12, 60, 92, 15],
      extra: { fontsize: 9.0 },
    }),
    makeBox("link_disp", "comment", [1095, 525, 80, 18], {
      text: "NO SEND",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [12, 92, 92, 16],
      extra: { fontface: 1, fontsize: 8.5, textjustification: 1 },
    }),
    makeBox("ref_lbl", "live.comment", [240, 980, 48, 16], {
      text: "Ref",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [116, 94, 42, 16],
      extra: { fontsize: 9.5 },
    }),
    makeBox("set_ref", "newobj", [570, 628, 72, 22], { text: "prepend set", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("ref_disp", "live.numbox", [570, 658, 62, 16], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [156, 94, 62, 16],
      extra: {
        ignoreclick: 1,
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_invisible: 2,
            parameter_longname: "Ref LUFS",
            parameter_mmax: 6.0,
            parameter_mmin: -100.0,
            parameter_shortname: "Ref",
            parameter_type: 0,
            parameter_unitstyle: 4,
          },
        },
        varname: "ref_disp",
      },
    }),
    makeBox("in_lbl", "live.comment", [240, 1000, 48, 16], {
      text: "Post",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [116, 114, 42, 16],
      extra: { fontsize: 9.5 },
    }),
    makeBox("set_in", "newobj", [430, 760, 72, 22], { text: "prepend set", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("in_disp", "live.numbox", [430, 790, 62, 16], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [156, 114, 62, 16],
      extra: {
        ignoreclick: 1,
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_invisible: 2,
            parameter_longname: "Post LUFS",
            parameter_mmax: 6.0,
            parameter_mmin: -100.0,
            parameter_shortname: "Post",
            parameter_type: 0,
            parameter_unitstyle: 4,
          },
        },
        varname: "in_disp",
      },
    }),
    makeBox("comp_lbl", "live.comment", [240, 1020, 48, 16], {
      text: "Gain",
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [116, 136, 42, 16],
      extra: { fontface: 1, fontsize: 9.5 },
    }),
    makeBox("set_comp", "newobj", [360, 795, 72, 22], { text: "prepend set", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("comp_disp", "live.numbox", [360, 825, 62, 16], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [156, 136, 62, 16],
      extra: {
        ignoreclick: 1,
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_invisible: 2,
            parameter_longname: "Comp Gain",
            parameter_mmax: 18.0,
            parameter_mmin: -24.0,
            parameter_shortname: "Gain",
            parameter_type: 0,
            parameter_unitstyle: 4,
          },
        },
        varname: "comp_disp",
      },
    })
  );

  lines.push(
    // Recall-safe init right-to-left: dspstate~ -> bus -> smooth -> target -> mode -> freeze -> bypass
    makeLine("thisdev", 0, "init_trig", 0),
    makeLine("init_trig", 6, dspStateBoxId, 0),
    makeLine("init_trig", 5, "emit_bus", 0),
    makeLine("emit_bus", 0, "bus_menu", 0),
    makeLine("init_trig", 4, "emit_smooth", 0),
    makeLine("emit_smooth", 0, "smooth_dial", 0),
    makeLine("init_trig", 3, "emit_target", 0),
    makeLine("emit_target", 0, "target_dial", 0),
    makeLine("init_trig", 2, "emit_mode", 0),
    makeLine("emit_mode", 0, "mode_tab", 0),
    makeLine("init_trig", 1, "emit_freeze", 0),
    makeLine("emit_freeze", 0, "freeze_btn", 0),
    makeLine("init_trig", 0, "emit_bypass", 0),
    makeLine("emit_bypass", 0, "bypass_btn", 0),

    // Bus switching (reset link first, then switch receive name)
    makeLine("bus_menu", 0, "bus_trig", 0),
    makeLine("bus_trig", 1, "reset_link", 0),
    makeLine("bus_trig", 0, "bus_add1", 0),
    makeLine("bus_add1", 0, "bus_set", 0),
    makeLine("bus_set", 0, "recv_pre", 0),

    // Sender readings + watchdog
    makeLine("recv_pre", 0, "recv_trig", 0),
    makeLine("recv_trig", 2, "watchdog", 0),
    makeLine("recv_trig", 1, "pack_state", 5),
    makeLine("recv_trig", 1, "msg_linked", 0),
    makeLine("msg_linked", 0, "link_disp", 0),
    makeLine("recv_trig", 0, "pack_state", 1),

    makeLine("watchdog", 0, "reset_link", 0),
    makeLine("reset_link", 4, "stop_wd", 0),
    makeLine("stop_wd", 0, "watchdog", 0),
    makeLine("reset_link", 3, "msg_nosend", 0),
    makeLine("msg_nosend", 0, "link_disp", 0),
    makeLine("reset_link", 2, "msg_inv0", 0),
    makeLine("msg_inv0", 0, "pack_state", 5),
    makeLine("reset_link", 1, "msg_pre_rst", 0),
    makeLine("msg_pre_rst", 0, "pack_state", 1),
    makeLine("reset_link", 0, "match_rst_gate", 1),

    // Mode switching (unconditionally resets Match to unity on mode entry so Target gain never latches on silent Pre)
    makeLine("mode_tab", 0, "mode_trig", 0),
    makeLine("mode_trig", 2, "mode_is_match", 0),
    makeLine("mode_is_match", 0, "match_rst_gate", 0),
    makeLine("mode_trig", 1, "pack_state", 2),
    makeLine("mode_trig", 0, "mode_sel_match", 0),
    makeLine("mode_sel_match", 0, "rst_unity_t", 0),
    makeLine("match_rst_gate", 0, "rst_unity_t", 0),
    makeLine("rst_unity_t", 1, "msg_unfreeze", 0),
    makeLine("msg_unfreeze", 0, "freeze_btn", 0),
    makeLine("rst_unity_t", 0, "msg_unity", 0),
    makeLine("msg_unity", 0, "hold_db", 0),

    // Other controls -> pack_state / bypass
    makeLine(postLufs, 0, "pack_state", 0),
    makeLine("target_dial", 0, "pack_state", 3),
    makeLine("freeze_btn", 0, "pack_state", 4),
    makeLine("bypass_btn", 0, "byp_trig", 0),
    makeLine("byp_trig", 1, "byp_expr", 1),
    makeLine("byp_trig", 0, "hold_db", 0),

    // Deterministic right-to-left unpack -> expr chain
    makeLine("pack_state", 0, "unpack_state", 0),
    makeLine("unpack_state", 5, "calc_gate", 4),
    makeLine("unpack_state", 4, "calc_gate", 3),
    makeLine("unpack_state", 3, "target_t", 0),
    makeLine("target_t", 1, "calc_diff", 3),
    makeLine("target_t", 0, "calc_ref", 2),
    makeLine("unpack_state", 2, "mode_u_t", 0),
    makeLine("mode_u_t", 2, "calc_gate", 2),
    makeLine("mode_u_t", 1, "calc_diff", 2),
    makeLine("mode_u_t", 0, "calc_ref", 1),
    makeLine("unpack_state", 1, "pre_t", 0),
    makeLine("pre_t", 2, "calc_gate", 1),
    makeLine("pre_t", 1, "calc_diff", 1),
    makeLine("pre_t", 0, "calc_ref", 0),
    makeLine("unpack_state", 0, "post_t", 0),
    makeLine("post_t", 1, "calc_gate", 0),
    makeLine("post_t", 0, "calc_diff", 0),

    // Gate -> hold -> bypass -> gain ramp -> stereo out
    makeLine("calc_gate", 0, "gate_obj", 0),
    makeLine("calc_diff", 0, "clip_diff", 0),
    makeLine("clip_diff", 0, "gate_obj", 1),
    makeLine("gate_obj", 0, "hold_db", 0),
    makeLine("hold_db", 0, "byp_expr", 0),
    makeLine("byp_expr", 0, "db2a", 0),
    makeLine("db2a", 0, "pack_ramp", 0),
    makeLine("smooth_dial", 0, "pack_ramp", 1),
    makeLine("pack_ramp", 0, "line_gain", 0),

    makeLine("in", 0, "mul_l", 0),
    makeLine("in", 1, "mul_r", 0),
    makeLine("line_gain", 0, "mul_l", 1),
    makeLine("line_gain", 0, "mul_r", 1),
    makeLine("mul_l", 0, "out", 0),
    makeLine("mul_r", 0, "out", 1),

    // Read-only displays
    makeLine("calc_ref", 0, "set_ref", 0),
    makeLine("set_ref", 0, "ref_disp", 0),
    makeLine(postLufs, 0, "set_in", 0),
    makeLine("set_in", 0, "in_disp", 0),
    makeLine("byp_expr", 0, "set_comp", 0),
    makeLine("set_comp", 0, "comp_disp", 0)
  );

  return {
    patcher: {
      fileversion: 1,
      appversion: { major: 8, minor: 6, revision: 2, architecture: "x64", modernui: 1 },
      classnamespace: "box",
      rect: [60, 60, 1280, 1060],
      openinpresentation: 1,
      bglocked: 0,
      default_fontsize: 10.0,
      default_fontname: "Ableton Sans Medium",
      gridonopen: 1,
      gridsize: [8.0, 8.0],
      devicewidth: 232.0,
      boxes,
      lines,
    },
  };
}

function main() {
  const sendPatcher = buildSenderPatcher();
  const mainPatcher = buildMainPatcher();

  const sendStats = validatePatcher(sendPatcher, "EvenGain_Send");
  const mainStats = validatePatcher(mainPatcher, "EvenGain");

  const sendBuf = packAmxd(sendPatcher, "audio");
  const mainBuf = packAmxd(mainPatcher, "audio");

  // Round-trip parse verification
  parseAmxd(sendBuf);
  parseAmxd(mainBuf);

  const sendPath = path.join(__dirname, "EvenGain_Send.amxd");
  const mainPath = path.join(__dirname, "EvenGain.amxd");
  fs.writeFileSync(sendPath, sendBuf);
  fs.writeFileSync(mainPath, mainBuf);

  console.log(`BUILT EvenGain_Send.amxd: ${sendBuf.length} bytes, ${sendStats.boxCount} boxes, ${sendStats.lineCount} patchlines`);
  console.log(`BUILT EvenGain.amxd: ${mainBuf.length} bytes, ${mainStats.boxCount} boxes, ${mainStats.lineCount} patchlines`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
