/**
 * EvenGain v0.5 for Ableton Live 12 (Max for Live) — Single Unified Device
 *
 * Hybrid shadcn/ui-inspired dark utilitarian UI (432 × 169 px):
 *   - Background Cairo vector canvas (`jsui evengain_ui.js`, background=1, ignoreclick=1)
 *     using the full 169 px height for large, crisp zinc monochrome typography (10.5–24 px)
 *   - 100% transparent native Max/Live foreground controls (`live.tab`, `live.numbox`,
 *     `live.slider`, `live.text`, `live.comment`) providing Ableton Live's native Info View
 *     panel descriptions (`annotation_name` + `annotation`), automation, MIDI mapping,
 *     keyboard entry, and double-click resets
 *   - Native Tap selector pill (fixing `prepend set` swallowing via `tap_cmd_route`)
 *   - One-shot `loadbang` + `delay 500` True Peak reset (eliminates startup Max TP transient
 *     without resetting real peaks on preset save/load)
 *   - 4-channel `plugin~ 1 2 3 4` + `[js evengain_router.js]` own-track Pre-FX auto-routing
 *   - Dual internal multi-SR ITU-R BS.1770-4 K-weighted meters for Match (Pre vs Post)
 *   - Output Metering Suite: LUFS Momentary, LUFS Short-Term (3.0 s), Stereo RMS (300 ms),
 *     4× ITU-R BS.1770-4 Annex 2 True Peak (dBTP + click-to-reset Max TP), & stereo live.meter~
 *
 * 100% pure native Max/MSP + ES5 JS (Max 8.6 & Max 9 compatible — no gen~, no loudness~).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEVICE_WIDTH = 432.0;
export const DEVICE_HEIGHT = 169.0;

export const SUPPORTED_SAMPLE_RATES = [44100, 48000, 88200, 96000, 176400, 192000];
export const MAX_WINDOW_400_SAMPLES = 76800; // 400 ms @ 192 kHz
export const MAX_WINDOW_300_SAMPLES = 57600; // 300 ms @ 192 kHz
export const MAX_WINDOW_100_SAMPLES = 19200; // 100 ms @ 192 kHz
export const MAX_WINDOW_50_SAMPLES = 9600;   // 50 ms @ 192 kHz

// ITU-R BS.1770-4 Annex 2, Table 3 — 48-tap 4-phase FIR interpolating True Peak coefficients
const TP_PHASE_0 = [
  0.001708984375, 0.010986328125, -0.0196533203125, 0.033203125,
  -0.0594482421875, 0.1373291015625, 0.97216796875, -0.102294921875,
  0.047607421875, -0.026611328125, 0.014892578125, -0.00830078125,
];
const TP_PHASE_1 = [
  -0.0291748046875, 0.029296875, -0.0517578125, 0.089111328125,
  -0.16650390625, 0.465087890625, 0.77978515625, -0.2003173828125,
  0.1015625, -0.0582275390625, 0.0330810546875, -0.0189208984375,
];
export const TRUE_PEAK_PHASES = [
  TP_PHASE_0,
  TP_PHASE_1,
  [...TP_PHASE_1].reverse(),
  [...TP_PHASE_0].reverse(),
];

/**
 * Computes exact ITU-R BS.1770-4 K-weighting biquad coefficients for a given sample rate.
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
 * Parses and validates an `.amxd` binary buffer using Ableton maxdevtools rules.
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
 * Recursively validates patcher graph structure (including embedded subpatchers)
 * and Max/MSP `expr` / read-only parameter hygiene.
 */
export function validatePatcher(patcherObj, label = "patcher") {
  const errors = [];
  const p = patcherObj?.patcher;
  if (!p || !Array.isArray(p.boxes) || !Array.isArray(p.lines)) {
    throw new Error(`${label}: missing patcher.boxes or patcher.lines`);
  }

  let totalBoxes = 0;
  let totalLines = 0;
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
    totalBoxes++;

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

    if (b.patcher) {
      const subStats = validatePatcher({ patcher: b.patcher }, `${label}/${b.id}`);
      totalBoxes += subStats.boxCount;
      totalLines += subStats.lineCount;
    }
  }

  for (const entry of p.lines) {
    const pl = entry?.patchline;
    if (!pl) {
      errors.push(`${label}: malformed patchline entry`);
      continue;
    }
    totalLines++;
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
  return { boxCount: totalBoxes, lineCount: totalLines };
}

/**
 * Validates that every presentation box stays within devicewidth × 169 px
 * and that no two foreground (non-background) boxes overlap.
 */
export function validatePresentationLayout(patcherObj, width = DEVICE_WIDTH, height = DEVICE_HEIGHT) {
  const p = patcherObj?.patcher;
  if (!p) throw new Error("Missing patcher");

  const errors = [];
  const fg = [];

  for (const entry of p.boxes) {
    const b = entry?.box;
    if (!b || b.presentation !== 1) continue;
    const rect = b.presentation_rect;
    if (!Array.isArray(rect) || rect.length !== 4) {
      errors.push(`Box '${b.id}' has invalid presentation_rect`);
      continue;
    }
    const [x, y, w, h] = rect;
    if (w <= 0 || h <= 0) {
      errors.push(`Box '${b.id}' has non-positive size [${w}, ${h}]`);
    }
    if (x < 0 || y < 0 || x + w > width || y + h > height) {
      errors.push(`Box '${b.id}' [${x}, ${y}, ${w}, ${h}] exceeds bounds ${width}x${height}`);
    }
    if (!b.background && b.maxclass !== "jsui") {
      fg.push({ id: b.id, x, y, w, h });
    }
  }

  for (let i = 0; i < fg.length; i++) {
    for (let j = i + 1; j < fg.length; j++) {
      const a = fg[i];
      const b = fg[j];
      const overlapX = a.x < b.x + b.w && a.x + a.w > b.x;
      const overlapY = a.y < b.y + b.h && a.y + a.h > b.y;
      if (overlapX && overlapY) {
        errors.push(`Presentation overlap: '${a.id}' [${a.x},${a.y},${a.w},${a.h}] <-> '${b.id}' [${b.x},${b.y},${b.w},${b.h}]`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  return { foregroundCount: fg.length };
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

function makePanel(id, rect, bgColor, { rounded = 0, border = 0, borderColor = null } = {}) {
  const extra = {
    background: 1,
    border,
    rounded,
    bgfillcolor: {
      type: "color",
      color: bgColor,
      color1: bgColor,
      color2: bgColor,
      angle: 270.0,
      proportion: 0.5,
      autogradient: 0.0,
    },
  };
  if (borderColor) {
    extra.bordercolor = borderColor;
  }
  return makeBox(id, "panel", [0, 0, 20, 20], {
    numinlets: 1,
    numoutlets: 0,
    outlettype: [],
    presentation: true,
    presentation_rect: rect,
    extra,
  });
}

function makeHiddenNumbox(id, rect, presRect, longname, shortname, minVal, maxVal, unitstyle, extraOverrides = {}) {
  return makeBox(id, "live.numbox", rect, {
    numinlets: 1,
    numoutlets: 2,
    outlettype: ["", "float"],
    presentation: true,
    presentation_rect: presRect,
    extra: {
      ignoreclick: 1,
      appearance: 0,
      bgcolor: [0.098, 0.106, 0.125, 1.0],
      bordercolor: [0.22, 0.24, 0.29, 1.0],
      textcolor: [0.90, 0.92, 0.96, 1.0],
      parameter_enable: 1,
      saved_attribute_attributes: {
        valueof: {
          parameter_invisible: 2,
          parameter_longname: longname,
          parameter_mmax: maxVal,
          parameter_mmin: minVal,
          parameter_shortname: shortname,
          parameter_type: 0,
          parameter_unitstyle: unitstyle,
        },
      },
      varname: id,
      ...extraOverrides,
    },
  });
}

/**
 * Embedded subpatcher implementing one channel of the ITU-R BS.1770-4 Annex 2
 * 4× polyphase FIR True Peak estimator (max |y[n, p]| across all 4 phases).
 */
export function buildTruePeakChannelSubpatch(id, name, rect) {
  const boxes = [];
  const lines = [];

  boxes.push(
    makeBox("in1", "inlet", [20, 20, 30, 30], {
      numinlets: 0,
      numoutlets: 1,
      outlettype: ["signal"],
      extra: { comment: "", index: 1 },
    })
  );

  // Taps d[0]..d[11]
  const tapIds = ["in1"];
  for (let k = 1; k < 12; k++) {
    const tid = `del_${k}`;
    tapIds.push(tid);
    boxes.push(
      makeBox(tid, "newobj", [20 + k * 70, 70, 62, 22], {
        text: `delay~ 12 ${k}`,
        numinlets: 2,
        numoutlets: 1,
        outlettype: ["signal"],
      })
    );
    lines.push(makeLine("in1", 0, tid, 0));
  }

  // 4 polyphase FIR branches -> balanced adder tree -> abs~
  const absIds = [];
  for (let p = 0; p < 4; p++) {
    const yBase = 120 + p * 120;
    const coeffs = TRUE_PEAK_PHASES[p];
    let layer = [];

    for (let k = 0; k < 12; k++) {
      const mid = `p${p}_m${k}`;
      boxes.push(
        makeBox(mid, "newobj", [20 + k * 90, yBase, 84, 22], {
          text: `*~ ${coeffs[k].toFixed(13)}`,
          numinlets: 2,
          numoutlets: 1,
          outlettype: ["signal"],
        })
      );
      lines.push(makeLine(tapIds[k], 0, mid, 0));
      layer.push(mid);
    }

    let level = 0;
    while (layer.length > 1) {
      const next = [];
      for (let i = 0; i < layer.length; i += 2) {
        if (i + 1 < layer.length) {
          const aid = `p${p}_add_l${level}_${i / 2}`;
          boxes.push(
            makeBox(aid, "newobj", [20 + i * 90, yBase + 26 + level * 22, 36, 22], {
              text: "+~",
              numinlets: 2,
              numoutlets: 1,
              outlettype: ["signal"],
            })
          );
          lines.push(makeLine(layer[i], 0, aid, 0), makeLine(layer[i + 1], 0, aid, 1));
          next.push(aid);
        } else {
          next.push(layer[i]);
        }
      }
      layer = next;
      level++;
    }

    const absId = `p${p}_abs`;
    boxes.push(
      makeBox(absId, "newobj", [20 + p * 120, 620, 40, 22], {
        text: "abs~",
        numinlets: 1,
        numoutlets: 1,
        outlettype: ["signal"],
      })
    );
    lines.push(makeLine(layer[0], 0, absId, 0));
    absIds.push(absId);
  }

  // Max across all 4 phases
  boxes.push(
    makeBox("max_01", "newobj", [80, 660, 66, 22], { text: "maximum~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("max_23", "newobj", [260, 660, 66, 22], { text: "maximum~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("max_all", "newobj", [170, 695, 66, 22], { text: "maximum~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("out1", "outlet", [170, 735, 30, 30], {
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      extra: { comment: "", index: 1 },
    })
  );
  lines.push(
    makeLine(absIds[0], 0, "max_01", 0),
    makeLine(absIds[1], 0, "max_01", 1),
    makeLine(absIds[2], 0, "max_23", 0),
    makeLine(absIds[3], 0, "max_23", 1),
    makeLine("max_01", 0, "max_all", 0),
    makeLine("max_23", 0, "max_all", 1),
    makeLine("max_all", 0, "out1", 0)
  );

  return makeBox(id, "newobj", rect, {
    text: `p ${name}`,
    numinlets: 1,
    numoutlets: 1,
    outlettype: ["signal"],
    extra: {
      patcher: {
        fileversion: 1,
        appversion: { major: 8, minor: 6, revision: 2, architecture: "x64", modernui: 1 },
        classnamespace: "box",
        rect: [100, 100, 1140, 800],
        boxes,
        lines,
      },
    },
  });
}

function addSharedDspState(boxes, lines, x0, y0) {
  boxes.push(
    makeBox("shared_dspstate", "newobj", [x0, y0, 66, 22], {
      text: "dspstate~",
      numinlets: 1,
      numoutlets: 4,
      outlettype: ["int", "float", "int", "int"],
    }),
    // Right-to-left: (6) SR coeffs & sr_info -> (5) clear biquads -> (4) 400ms -> (3) 100ms -> (2) 300ms -> (1) 50ms -> (0) zlclear
    makeBox("sr_trig", "newobj", [x0 + 20, y0 + 28, 86, 22], {
      text: "t b i i i i b i",
      numinlets: 1,
      numoutlets: 7,
      outlettype: ["bang", "int", "int", "int", "int", "bang", "int"],
    }),
    makeBox("sr_sel", "newobj", [x0 + 120, y0 + 28, 290, 22], {
      text: `select ${SUPPORTED_SAMPLE_RATES.join(" ")}`,
      numinlets: 1,
      numoutlets: 7,
      outlettype: ["bang", "bang", "bang", "bang", "bang", "bang", ""],
    }),
    makeBox("k_clear", "message", [x0 + 340, y0 + 88, 38, 22], {
      text: "clear",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("msg_zlclear", "message", [x0 + 382, y0 + 88, 44, 22], {
      text: "zlclear",
      numinlets: 2,
      numoutlets: 1,
      outlettype: [""],
    }),

    // Window calculators: 400 ms (LUFS M), 100 ms (LUFS S hop), 300 ms (RMS)
    makeBox("win400_expr", "newobj", [x0 - 10, y0 + 58, 305, 22], {
      text: "expr ($i1 < 1000) * 19200 + ($i1 >= 1000) * ($i1 * 0.4 + 0.5)",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("win400_int", "newobj", [x0 - 10, y0 + 88, 28, 22], { text: "i", numinlets: 2, numoutlets: 1, outlettype: ["int"] }),
    makeBox("win400_clip", "newobj", [x0 + 22, y0 + 88, 86, 22], {
      text: `clip 100 ${MAX_WINDOW_400_SAMPLES}`,
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),

    makeBox("win100_expr", "newobj", [x0 - 10, y0 + 114, 305, 22], {
      text: "expr ($i1 < 1000) * 4800 + ($i1 >= 1000) * ($i1 * 0.1 + 0.5)",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("win100_int", "newobj", [x0 + 112, y0 + 88, 28, 22], { text: "i", numinlets: 2, numoutlets: 1, outlettype: ["int"] }),
    makeBox("win100_clip", "newobj", [x0 + 144, y0 + 88, 86, 22], {
      text: `clip 100 ${MAX_WINDOW_100_SAMPLES}`,
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),

    makeBox("win300_expr", "newobj", [x0 - 10, y0 + 140, 305, 22], {
      text: "expr ($i1 < 1000) * 14400 + ($i1 >= 1000) * ($i1 * 0.3 + 0.5)",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("win300_int", "newobj", [x0 + 234, y0 + 88, 28, 22], { text: "i", numinlets: 2, numoutlets: 1, outlettype: ["int"] }),
    makeBox("win300_clip", "newobj", [x0 + 266, y0 + 88, 86, 22], {
      text: `clip 100 ${MAX_WINDOW_300_SAMPLES}`,
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),

    makeBox("win50_expr", "newobj", [x0 - 10, y0 + 194, 305, 22], {
      text: "expr ($i1 < 1000) * 2400 + ($i1 >= 1000) * ($i1 * 0.05 + 0.5)",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("win50_int", "newobj", [x0 + 356, y0 + 166, 28, 22], { text: "i", numinlets: 2, numoutlets: 1, outlettype: ["int"] }),
    makeBox("win50_clip", "newobj", [x0 + 388, y0 + 166, 86, 22], {
      text: `clip 100 ${MAX_WINDOW_50_SAMPLES}`,
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),

    makeBox("win_lb", "newobj", [x0 + 305, y0 + 114, 58, 22], { text: "loadbang", numinlets: 1, numoutlets: 1, outlettype: ["bang"] }),
    makeBox("win400_init", "message", [x0 + 305, y0 + 140, 46, 22], { text: "19200", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("win100_init", "message", [x0 + 356, y0 + 140, 42, 22], { text: "4800", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("win300_init", "message", [x0 + 402, y0 + 140, 46, 22], { text: "14400", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("win50_init", "message", [x0 + 305, y0 + 166, 42, 22], { text: "2400", numinlets: 2, numoutlets: 1, outlettype: [""] }),

    makeBox("msg_sr_ok", "message", [x0 - 10, y0 + 166, 62, 22], { text: "sr_info 1", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("msg_sr_bad", "message", [x0 + 60, y0 + 166, 62, 22], { text: "sr_info 0", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("dsp_prepend", "newobj", [x0 + 130, y0 + 166, 112, 22], {
      text: "prepend dsp_state",
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
    })
  );

  SUPPORTED_SAMPLE_RATES.forEach((sr, idx) => {
    const coeffs = computeKWeightingCoeffs(sr);
    const m1 = `k1_msg_${sr}`;
    const m2 = `k2_msg_${sr}`;
    const colX = x0 + 455 + (idx % 2) * 320;
    const rowY = y0 + Math.floor(idx / 2) * 50;
    boxes.push(
      makeBox(m1, "message", [colX, rowY, 310, 20], { text: fmtCoeffs(coeffs.stage1), numinlets: 2, numoutlets: 1, outlettype: [""] }),
      makeBox(m2, "message", [colX, rowY + 22, 310, 20], { text: fmtCoeffs(coeffs.stage2), numinlets: 2, numoutlets: 1, outlettype: [""] })
    );
    lines.push(makeLine("sr_sel", idx, m1, 0), makeLine("sr_sel", idx, m2, 0), makeLine("sr_sel", idx, "msg_sr_ok", 0));
  });

  lines.push(
    makeLine("sr_sel", 6, "k1_msg_48000", 0),
    makeLine("sr_sel", 6, "k2_msg_48000", 0),
    makeLine("sr_sel", 6, "msg_sr_bad", 0),
    makeLine("shared_dspstate", 0, "dsp_prepend", 0),
    makeLine("shared_dspstate", 1, "sr_trig", 0),
    makeLine("sr_trig", 6, "sr_sel", 0),
    makeLine("sr_trig", 5, "k_clear", 0),
    makeLine("sr_trig", 4, "win400_expr", 0),
    makeLine("sr_trig", 3, "win100_expr", 0),
    makeLine("sr_trig", 2, "win300_expr", 0),
    makeLine("sr_trig", 1, "win50_expr", 0),
    makeLine("sr_trig", 0, "msg_zlclear", 0),
    makeLine("win400_expr", 0, "win400_int", 0),
    makeLine("win400_int", 0, "win400_clip", 0),
    makeLine("win100_expr", 0, "win100_int", 0),
    makeLine("win100_int", 0, "win100_clip", 0),
    makeLine("win300_expr", 0, "win300_int", 0),
    makeLine("win300_int", 0, "win300_clip", 0),
    makeLine("win50_expr", 0, "win50_int", 0),
    makeLine("win50_int", 0, "win50_clip", 0),
    makeLine("win_lb", 0, "win400_init", 0),
    makeLine("win_lb", 0, "win100_init", 0),
    makeLine("win_lb", 0, "win300_init", 0),
    makeLine("win_lb", 0, "win50_init", 0)
  );
}

/**
 * Adds a stereo BS.1770-4 K-weighted power chain wired to the shared `dspstate~` dispatcher.
 * Returns { sumSqId, lufsBoxId }.
 */
function addKWeightedChain(boxes, lines, prefix, srcIdL, chL, srcIdR, chR, x0, y0, snapMs = 25) {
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

  boxes.push(
    makeBox(k1L, "newobj", [x0, y0, 330, 22], { text: `biquad~ ${fmtCoeffs(defaultCoeffs.stage1)}`, numinlets: 6, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(k1R, "newobj", [x0 + 340, y0, 330, 22], { text: `biquad~ ${fmtCoeffs(defaultCoeffs.stage1)}`, numinlets: 6, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(k2L, "newobj", [x0, y0 + 28, 330, 22], { text: `biquad~ ${fmtCoeffs(defaultCoeffs.stage2)}`, numinlets: 6, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(k2R, "newobj", [x0 + 340, y0 + 28, 330, 22], { text: `biquad~ ${fmtCoeffs(defaultCoeffs.stage2)}`, numinlets: 6, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(sqL, "newobj", [x0, y0 + 56, 40, 22], { text: "*~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(sqR, "newobj", [x0 + 340, y0 + 56, 40, 22], { text: "*~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(sumSq, "newobj", [x0 + 120, y0 + 82, 40, 22], { text: "+~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox(avg, "newobj", [x0 + 120, y0 + 108, 150, 22], {
      text: `average~ ${MAX_WINDOW_400_SAMPLES} absolute`,
      numinlets: 1,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox(snap, "newobj", [x0 + 120, y0 + 134, 85, 22], {
      text: snapMs === null ? "snapshot~" : `snapshot~ ${snapMs}`,
      numinlets: 2,
      numoutlets: 1,
      outlettype: ["float"],
    }),
    makeBox(floorObj, "newobj", [x0 + 120, y0 + 160, 145, 22], { text: "maximum 0.0000000001", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox(lufsExpr, "newobj", [x0 + 120, y0 + 186, 220, 22], { text: "expr -0.691 + 10. * log10($f1)", numinlets: 1, numoutlets: 1, outlettype: [""] })
  );

  for (const sr of SUPPORTED_SAMPLE_RATES) {
    lines.push(
      makeLine(`k1_msg_${sr}`, 0, k1L, 0),
      makeLine(`k1_msg_${sr}`, 0, k1R, 0),
      makeLine(`k2_msg_${sr}`, 0, k2L, 0),
      makeLine(`k2_msg_${sr}`, 0, k2R, 0)
    );
  }
  lines.push(
    makeLine("k_clear", 0, k1L, 0),
    makeLine("k_clear", 0, k1R, 0),
    makeLine("k_clear", 0, k2L, 0),
    makeLine("k_clear", 0, k2R, 0),
    makeLine("win400_clip", 0, avg, 0),
    makeLine("win400_init", 0, avg, 0),
    makeLine(srcIdL, chL, k1L, 0),
    makeLine(srcIdR, chR, k1R, 0),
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

  return { sumSqId: sumSq, lufsBoxId: lufsExpr, snapId: snap };
}

/**
 * Adds a fast 50 ms K-weighted presence/decay-freeze tap reading an existing chain's sum-of-squares signal.
 */
function addFastPresenceTap(boxes, lines, prefix, sumSqId, x0, y0) {
  const avg = `${prefix}_fast_avg`;
  const snap = `${prefix}_fast_snap`;
  const floorObj = `${prefix}_fast_floor`;
  const lufsExpr = `${prefix}_fast_lufs`;

  boxes.push(
    makeBox(avg, "newobj", [x0, y0, 150, 22], {
      text: `average~ ${MAX_WINDOW_50_SAMPLES} absolute`,
      numinlets: 1,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox(snap, "newobj", [x0, y0 + 26, 68, 22], { text: "snapshot~", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox(floorObj, "newobj", [x0, y0 + 52, 145, 22], { text: "maximum 0.0000000001", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox(lufsExpr, "newobj", [x0, y0 + 78, 220, 22], { text: "expr -0.691 + 10. * log10($f1)", numinlets: 1, numoutlets: 1, outlettype: [""] })
  );

  lines.push(
    makeLine(sumSqId, 0, avg, 0),
    makeLine("win50_clip", 0, avg, 0),
    makeLine("win50_init", 0, avg, 0),
    makeLine(avg, 0, snap, 0),
    makeLine(snap, 0, floorObj, 0),
    makeLine(floorObj, 0, lufsExpr, 0)
  );

  return { snapId: snap, lufsBoxId: lufsExpr };
}

export function buildMainPatcher() {
  const boxes = [];
  const lines = [];

  const outerBg = [0.035, 0.035, 0.043, 1.0];
  const meterBg = [0.094, 0.094, 0.106, 1.0];
  const emerald = [0.204, 0.827, 0.600, 1.0];

  // 4-channel input: 1-2 = Post-FX main insert, 3-4 = auxiliary Pre-FX tap
  boxes.push(
    makeBox("in", "newobj", [20, 210, 92, 22], {
      text: "plugin~ 1 2 3 4",
      numinlets: 2,
      numoutlets: 4,
      outlettype: ["signal", "signal", "signal", "signal"],
    })
  );

  addSharedDspState(boxes, lines, 140, 14);

  // Dual internal LUFS meters for Match (Pre vs Post), synchronized by a single 25 ms tick
  const postMeter = addKWeightedChain(boxes, lines, "post", "in", 0, "in", 1, 140, 214, null);
  const preMeter = addKWeightedChain(boxes, lines, "pre", "in", 2, "in", 3, 140, 440, null);
  const postFast = addFastPresenceTap(boxes, lines, "post", postMeter.sumSqId, 520, 322);
  const preFast = addFastPresenceTap(boxes, lines, "pre", preMeter.sumSqId, 520, 548);

  // Synchronized 25 ms meter clock (enabled on load and gated by DSP state)
  boxes.push(
    makeBox("msg_metro_on", "message", [42, 608, 24, 22], { text: "1", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("meter_metro", "newobj", [42, 634, 62, 22], { text: "metro 25", numinlets: 2, numoutlets: 1, outlettype: ["bang"] }),
    makeBox("meter_trig", "newobj", [42, 662, 66, 22], {
      text: "t b b b b",
      numinlets: 1,
      numoutlets: 4,
      outlettype: ["bang", "bang", "bang", "bang"],
    })
  );

  // Compensated output K-weighted meter (LUFS M + Short-Term 3s)
  const outMeter = addKWeightedChain(boxes, lines, "out", "mul_l", 0, "mul_r", 0, 140, 1080, 50);

  // Short-Term LUFS (3.0 s = 30 × 100 ms blocks)
  boxes.push(
    makeBox("out_avg_100", "newobj", [500, 1188, 150, 22], {
      text: `average~ ${MAX_WINDOW_100_SAMPLES} absolute`,
      numinlets: 1,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox("out_snap_100", "newobj", [500, 1216, 90, 22], { text: "snapshot~ 100", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox("out_st_stream", "newobj", [500, 1244, 82, 22], { text: "zl.stream 30", numinlets: 2, numoutlets: 2, outlettype: ["", ""] }),
    makeBox("out_st_sum", "newobj", [500, 1272, 52, 22], { text: "zl.sum", numinlets: 2, numoutlets: 2, outlettype: ["", ""] }),
    makeBox("out_st_div", "newobj", [500, 1300, 42, 22], { text: "/ 30.", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox("out_floor_s", "newobj", [500, 1328, 145, 22], { text: "maximum 0.0000000001", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox("out_lufs_s", "newobj", [500, 1356, 220, 22], { text: "expr -0.691 + 10. * log10($f1)", numinlets: 1, numoutlets: 1, outlettype: [""] })
  );

  // Stereo RMS (300 ms mean square across L & R)
  boxes.push(
    makeBox("rms_sq_l", "newobj", [760, 1188, 36, 22], { text: "*~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("rms_sq_r", "newobj", [810, 1188, 36, 22], { text: "*~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("rms_sum", "newobj", [760, 1216, 36, 22], { text: "+~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("rms_half", "newobj", [760, 1244, 52, 22], { text: "*~ 0.5", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("out_rms_avg", "newobj", [760, 1272, 150, 22], {
      text: `average~ ${MAX_WINDOW_300_SAMPLES} absolute`,
      numinlets: 1,
      numoutlets: 1,
      outlettype: ["signal"],
    }),
    makeBox("rms_snap", "newobj", [760, 1300, 82, 22], { text: "snapshot~ 50", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox("rms_floor", "newobj", [760, 1328, 145, 22], { text: "maximum 0.0000000001", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox("rms_db", "newobj", [760, 1356, 130, 22], { text: "expr 10. * log10($f1)", numinlets: 1, numoutlets: 1, outlettype: [""] })
  );

  // ITU-R BS.1770-4 Annex 2 4× Polyphase True Peak (dBTP) + Max Hold & Reset
  boxes.push(
    buildTruePeakChannelSubpatch("tp_sub_l", "eg_tp_l", [940, 1188, 66, 22]),
    buildTruePeakChannelSubpatch("tp_sub_r", "eg_tp_r", [1020, 1188, 66, 22]),
    makeBox("tp_max_lr", "newobj", [960, 1218, 66, 22], { text: "maximum~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("tp_peakamp", "newobj", [960, 1246, 82, 22], { text: "peakamp~ 50", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox("tp_floor", "newobj", [960, 1274, 112, 22], { text: "maximum 0.00001", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox("tp_atodb", "newobj", [960, 1302, 46, 22], { text: "atodb", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("tp_peak_hold", "newobj", [1030, 1330, 68, 22], { text: "peak -100.", numinlets: 2, numoutlets: 3, outlettype: ["float", "int", "int"] }),
    makeBox("msg_tp_rst", "message", [1108, 1302, 44, 22], { text: "-100.", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("tp_rst_delay", "newobj", [1108, 1272, 62, 22], { text: "delay 500", numinlets: 2, numoutlets: 1, outlettype: ["bang"] })
  );

  // Recall-safe init via live.thisdevice
  boxes.push(
    makeBox("thisdev", "newobj", [910, 210, 92, 22], {
      text: "live.thisdevice",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["bang", "int", "int"],
    }),
    makeBox("init_trig", "newobj", [910, 240, 140, 22], {
      text: "t b b b b b b b b",
      numinlets: 1,
      numoutlets: 8,
      outlettype: ["bang", "bang", "bang", "bang", "bang", "bang", "bang", "bang"],
    }),
    makeBox("emit_smooth", "message", [910, 274, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_target", "message", [990, 274, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_offset", "message", [1070, 274, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_mode", "message", [910, 302, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_freeze", "message", [990, 302, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("emit_bypass", "message", [1070, 302, 74, 22], { text: "outputvalue", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("init_defer", "newobj", [1150, 302, 56, 22], { text: "deferlow", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("msg_init", "message", [1150, 330, 32, 22], { text: "init", numinlets: 2, numoutlets: 1, outlettype: [""] }),

    // Single-device auto-router ([js evengain_router.js] + [live.object])
    makeBox("router_js", "newobj", [910, 445, 132, 22], { text: "js evengain_router.js", numinlets: 2, numoutlets: 4, outlettype: ["", "", "", ""] }),
    makeBox("io_obj", "newobj", [910, 485, 68, 22], { text: "live.object", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("ui_route", "newobj", [1010, 485, 132, 22], { text: "route status tap_menu", numinlets: 1, numoutlets: 3, outlettype: ["", "", ""] }),
    makeBox("pv_trig", "newobj", [960, 520, 42, 22], { text: "t i i", numinlets: 1, numoutlets: 2, outlettype: ["int", "int"] }),
    makeBox("pv_sel0", "newobj", [910, 555, 42, 22], { text: "sel 0", numinlets: 2, numoutlets: 2, outlettype: ["bang", ""] }),
    makeBox("tap_prepend", "newobj", [1070, 410, 108, 22], { text: "prepend tap_index", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("msg_relink", "message", [990, 410, 44, 22], { text: "relink", numinlets: 2, numoutlets: 1, outlettype: [""] })
  );

  // Mode switching & unity reset
  boxes.push(
    makeBox("mode_trig", "newobj", [850, 595, 48, 22], { text: "t i i i", numinlets: 1, numoutlets: 3, outlettype: ["int", "int", "int"] }),
    makeBox("mode_is_match", "newobj", [850, 628, 40, 22], { text: "== 0", numinlets: 2, numoutlets: 1, outlettype: ["int"] }),
    makeBox("mode_sel_match", "newobj", [900, 628, 42, 22], { text: "sel 0", numinlets: 2, numoutlets: 2, outlettype: ["bang", ""] }),
    makeBox("match_rst_gate", "newobj", [955, 628, 58, 22], { text: "gate 1 1", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("rst_unity_t", "newobj", [955, 662, 46, 22], { text: "t b b", numinlets: 1, numoutlets: 2, outlettype: ["bang", "bang"] }),
    makeBox("msg_unfreeze", "message", [1015, 692, 22, 22], { text: "0", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("msg_unity", "message", [955, 692, 32, 22], { text: "0.", numinlets: 2, numoutlets: 1, outlettype: [""] }),

    // State pack: [post_400, pre_400, mode, target_lufs, freeze, pre_valid, offset_db, post_50, pre_50]
    makeBox("pack_state", "newobj", [260, 690, 276, 22], {
      text: "pack -100. -100. 0 -18. 0 0 0. -100. -100.",
      numinlets: 9,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("unpack_state", "newobj", [260, 720, 176, 22], {
      text: "unpack f f i f i i f f f",
      numinlets: 1,
      numoutlets: 9,
      outlettype: ["float", "float", "int", "float", "int", "int", "float", "float", "float"],
    }),
    makeBox("post_t", "newobj", [240, 754, 42, 22], { text: "t f f", numinlets: 1, numoutlets: 2, outlettype: ["float", "float"] }),
    makeBox("pre_t", "newobj", [295, 754, 48, 22], { text: "t f f f", numinlets: 1, numoutlets: 3, outlettype: ["float", "float", "float"] }),
    makeBox("mode_u_t", "newobj", [355, 754, 48, 22], { text: "t i i i", numinlets: 1, numoutlets: 3, outlettype: ["int", "int", "int"] }),
    makeBox("target_t", "newobj", [415, 754, 42, 22], { text: "t f f", numinlets: 1, numoutlets: 2, outlettype: ["float", "float"] }),

    // Pure Max expr objects — Layer 1: fast 50 ms presence + decay-freeze gate (floor -38 LUFS, drop <= 6 dB)
    makeBox("calc_gate", "newobj", [190, 796, 540, 22], {
      text: "expr ($i4 == 0) && ($f1 > -38.) && ($f6 > -38.) && ($f6 >= ($f1 - 6.)) && (($i3 == 1) || (($i5 == 1) && ($f2 > -38.) && ($f7 > -38.) && ($f7 >= ($f2 - 6.))))",
      numinlets: 7,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("calc_diff", "newobj", [190, 828, 340, 22], {
      text: "expr (($i3 == 0) * $f2 + ($i3 == 1) * $f4) - $f1 + $f5",
      numinlets: 5,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("clip_diff", "newobj", [190, 858, 82, 22], { text: "clip -24. 18.", numinlets: 3, numoutlets: 1, outlettype: [""] }),
    makeBox("calc_ref", "newobj", [570, 796, 240, 22], {
      text: "expr ($i2 == 0) * $f1 + ($i2 == 1) * $f3",
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),

    makeBox("gate_obj", "newobj", [190, 890, 56, 22], { text: "gate 1 0", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("hold_db", "newobj", [190, 922, 40, 22], { text: "f 0.", numinlets: 2, numoutlets: 1, outlettype: ["float"] }),
    makeBox("byp_trig", "newobj", [540, 890, 42, 22], { text: "t b i", numinlets: 1, numoutlets: 2, outlettype: ["bang", "int"] }),
    makeBox("byp_expr", "newobj", [190, 956, 145, 22], { text: "expr $f1 * ($i2 == 0)", numinlets: 2, numoutlets: 1, outlettype: [""] }),

    // Layer 2: asymmetric gain ramp (30 ms fast cut, smooth_dial boost, duplicate-suppressed)
    makeBox("gain_change", "newobj", [190, 982, 66, 22], { text: "change 0.", numinlets: 1, numoutlets: 3, outlettype: ["", "int", "int"] }),
    makeBox("ramp_t", "newobj", [190, 1006, 48, 22], { text: "t f f f", numinlets: 1, numoutlets: 3, outlettype: ["float", "float", "float"] }),
    makeBox("msg_zero_f", "message", [280, 982, 28, 22], { text: "0.", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("ramp_cmp", "newobj", [260, 1006, 240, 22], {
      text: "expr ($f1 < $f2) * 30. + ($f1 >= $f2) * $f3",
      numinlets: 3,
      numoutlets: 1,
      outlettype: [""],
    }),
    makeBox("db2a", "newobj", [190, 1030, 45, 22], { text: "dbtoa", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("pack_ramp", "newobj", [190, 1054, 86, 22], { text: "pack 1. 300.", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("line_gain", "newobj", [190, 1078, 56, 22], { text: "line~ 1.", numinlets: 2, numoutlets: 2, outlettype: ["signal", "bang"] }),

    // Layer 3: zero-latency boost-only transparent peak safety ceiling at -0.3 dBFS (0.966)
    makeBox("in_abs_l", "newobj", [20, 988, 38, 22], { text: "abs~", numinlets: 1, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("in_abs_r", "newobj", [66, 988, 38, 22], { text: "abs~", numinlets: 1, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("in_peak", "newobj", [20, 1012, 66, 22], { text: "maximum~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("proj_peak", "newobj", [20, 1036, 40, 22], { text: "*~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("ceil_floor", "newobj", [20, 1060, 98, 22], { text: "maximum~ 0.966", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("safe_env", "newobj", [20, 1084, 82, 22], { text: "slide~ 1 2400", numinlets: 3, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("safe_scale", "newobj", [110, 1084, 62, 22], { text: "!/~ 0.966", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("boost_lim", "newobj", [110, 1108, 40, 22], { text: "*~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("unity_floor", "newobj", [20, 1108, 86, 22], { text: "minimum~ 1.", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("safe_gain", "newobj", [65, 1132, 66, 22], { text: "maximum~", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),

    makeBox("mul_l", "newobj", [30, 1160, 40, 22], { text: "*~ 1.", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("mul_r", "newobj", [90, 1160, 40, 22], { text: "*~ 1.", numinlets: 2, numoutlets: 1, outlettype: ["signal"] }),
    makeBox("out", "newobj", [30, 1190, 65, 22], { text: "plugout~", numinlets: 2, numoutlets: 2, outlettype: ["signal", "signal"] })
  );

  const T = [0.0, 0.0, 0.0, 0.0];
  const transparentBtnColors = {
    appearance: 0,
    bgcolor: T,
    bgoncolor: T,
    activebgcolor: T,
    activebgoncolor: T,
    bordercolor: T,
    focusbordercolor: T,
    textcolor: T,
    textoncolor: T,
    activetextcolor: T,
    activetextoncolor: T,
  };
  const transparentNumboxColors = {
    appearance: 0,
    bgcolor: T,
    activebgcolor: T,
    bordercolor: T,
    focusbordercolor: T,
    textcolor: T,
    activetextcolor: T,
    tricolor: T,
  };
  const makeInfoZone = (id, rect, presRect, title, body) =>
    makeBox(id, "live.comment", rect, {
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: presRect,
      extra: {
        text: "",
        textcolor: T,
        ignoreclick: 0,
        annotation_name: title,
        annotation: body,
      },
    });
  const makeTransparentButton = (id, rect, presRect, longname, shortname, title, body) =>
    makeBox(id, "live.text", rect, {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", ""],
      presentation: true,
      presentation_rect: presRect,
      extra: {
        mode: 0,
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_enum: ["val1", "val2"],
            parameter_initial: [0.0],
            parameter_initial_enable: 1,
            parameter_invisible: 2,
            parameter_longname: longname,
            parameter_shortname: shortname,
            parameter_type: 2,
          },
        },
        text: "",
        texton: "",
        varname: id,
        annotation_name: title,
        annotation: body,
        ...transparentBtnColors,
      },
    });

  // Non-interactive shadcn/ui background canvas (`background=1`, `ignoreclick=1`)
  boxes.push(
    makeBox("ui_canvas", "jsui", [10, 1420, 400, 169], {
      numinlets: 1,
      numoutlets: 1,
      outlettype: [""],
      presentation: true,
      presentation_rect: [0, 0, 400, 169],
      extra: {
        filename: "evengain_ui.js",
        border: 0,
        background: 1,
        ignoreclick: 1,
      },
    }),
    makeBox("ui_out_route", "newobj", [10, 1600, 170, 22], {
      text: "route relink tap_index",
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["", "", ""],
    }),
    makeBox("tap_cmd_route", "newobj", [1070, 514, 152, 22], {
      text: "route clear append set",
      numinlets: 1,
      numoutlets: 4,
      outlettype: ["", "", "", ""],
    }),
    makeBox("msg_tap_clear", "message", [1070, 544, 62, 22], { text: "tap_clear", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("p_tap_append", "newobj", [1138, 544, 122, 22], { text: "prepend tap_append", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_tap_select", "newobj", [1266, 544, 114, 22], { text: "prepend tap_select", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("msg_tap_cycle", "message", [1200, 410, 62, 22], { text: "tap_cycle", numinlets: 2, numoutlets: 1, outlettype: [""] }),
    makeBox("p_comp", "newobj", [360, 988, 86, 22], { text: "prepend comp", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_pre", "newobj", [570, 830, 76, 22], { text: "prepend pre", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_post", "newobj", [380, 1280, 82, 22], { text: "prepend post", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_lufs_s", "newobj", [500, 1384, 92, 22], { text: "prepend lufs_s", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_rms", "newobj", [760, 1384, 78, 22], { text: "prepend rms", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_tp", "newobj", [960, 1356, 72, 22], { text: "prepend tp", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_tp_max", "newobj", [1030, 1384, 96, 22], { text: "prepend tp_max", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("strip_status_set", "newobj", [1010, 520, 62, 22], { text: "route set", numinlets: 1, numoutlets: 2, outlettype: ["", ""] }),
    makeBox("p_status", "newobj", [1010, 548, 92, 22], { text: "prepend status", numinlets: 1, numoutlets: 1, outlettype: [""] }),

    // Sync Live parameters -> ui_canvas (recall, clicks & automation)
    makeBox("p_set_mode", "newobj", [910, 385, 108, 22], { text: "prepend set_mode", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_set_target", "newobj", [1100, 240, 114, 22], { text: "prepend set_target", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_set_offset", "newobj", [1152, 240, 114, 22], { text: "prepend set_offset", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_set_smooth", "newobj", [1204, 240, 120, 22], { text: "prepend set_smooth", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_set_bypass", "newobj", [1075, 590, 116, 22], { text: "prepend set_bypass", numinlets: 1, numoutlets: 1, outlettype: [""] }),
    makeBox("p_set_freeze", "newobj", [1010, 590, 114, 22], { text: "prepend set_freeze", numinlets: 1, numoutlets: 1, outlettype: [""] }),

    // Transparent native foreground Live parameters (full Info View, automation, MIDI & recall)
    makeBox("mode_tab", "live.tab", [910, 355, 62, 18], {
      numinlets: 1,
      numoutlets: 3,
      outlettype: ["", "", "float"],
      presentation: true,
      presentation_rect: [88, 10, 96, 22],
      extra: {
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
        annotation_name: "Modo (Match / Target)",
        annotation: "Match iguala el volumen Post-FX al nivel de entrada Pre-FX en LUFS usando autoruteo. Target ajusta la salida al objetivo LUFS que definas.",
        ...transparentBtnColors,
      },
    }),
    makeBox("offset_dial", "live.numbox", [1152, 210, 44, 16], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [18, 111, 110, 19],
      extra: {
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_initial: [0.0],
            parameter_initial_enable: 1,
            parameter_longname: "Gain Offset",
            parameter_mmax: 12.0,
            parameter_mmin: -12.0,
            parameter_shortname: "Offset",
            parameter_type: 0,
            parameter_unitstyle: 4,
          },
        },
        varname: "offset_dial",
        annotation_name: "Gain Offset",
        annotation: "Ajuste fino de ganancia (+-12 dB) sumado tras el calculo automatico. Arrastra arriba/abajo o escribe un valor; doble clic reinicia a 0.0 dB.",
        ...transparentNumboxColors,
      },
    }),
    makeBox("target_dial", "live.numbox", [1100, 210, 54, 16], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [136, 111, 110, 19],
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
        annotation_name: "Target LUFS",
        annotation: "Nivel objetivo de sonoridad (-36 a -6 LUFS) usado en modo Target. Arrastra arriba/abajo o escribe un valor; doble clic reinicia a -18 LU.",
        ...transparentNumboxColors,
      },
    }),
    makeBox("smooth_dial", "live.slider", [1204, 210, 102, 16], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", "float"],
      presentation: true,
      presentation_rect: [84, 138, 104, 23],
      extra: {
        appearance: 0,
        orientation: 1,
        showname: 0,
        shownumber: 0,
        bgcolor: T,
        activebgcolor: T,
        bordercolor: T,
        focusbordercolor: T,
        slidercolor: T,
        activeslidercolor: T,
        tribordercolor: T,
        tricolor: T,
        trioncolor: T,
        textcolor: T,
        activetextcolor: T,
        modulationcolor: T,
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_initial: [300.0],
            parameter_initial_enable: 1,
            parameter_longname: "Sensitivity",
            parameter_mmax: 2000.0,
            parameter_mmin: 50.0,
            parameter_shortname: "Sens",
            parameter_type: 0,
            parameter_unitstyle: 2,
          },
        },
        varname: "smooth_dial",
        annotation_name: "Sensitivity",
        annotation: "Velocidad de respuesta y suavizado de la compensacion (50 a 2000 ms). Valores altos producen cambios mas suaves; doble clic reinicia a 300 ms.",
      },
    }),
    makeBox("bypass_btn", "live.text", [1075, 560, 48, 20], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", ""],
      presentation: true,
      presentation_rect: [12, 138, 66, 23],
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
        text: "Bypass",
        texton: "BYP",
        varname: "bypass_btn",
        annotation_name: "Bypass",
        annotation: "Desactiva temporalmente la compensacion de ganancia y la deja en 0.0 dB mientras los medidores siguen funcionando.",
        ...transparentBtnColors,
      },
    }),
    makeBox("freeze_btn", "live.text", [1010, 560, 48, 20], {
      numinlets: 1,
      numoutlets: 2,
      outlettype: ["", ""],
      presentation: true,
      presentation_rect: [194, 138, 58, 23],
      extra: {
        parameter_enable: 1,
        saved_attribute_attributes: {
          valueof: {
            parameter_enum: ["val1", "val2"],
            parameter_initial: [0.0],
            parameter_initial_enable: 1,
            parameter_invisible: 2,
            parameter_longname: "Hold",
            parameter_shortname: "Hold",
            parameter_type: 2,
          },
        },
        text: "Hold",
        texton: "HELD",
        varname: "freeze_btn",
        annotation_name: "Hold (Congelar)",
        annotation: "Congela la ganancia compensada actual para seguir mezclando sin que se mueva. Es solo de sesion y no queda bloqueado al reabrir el proyecto.",
        ...transparentBtnColors,
      },
    }),

    // Transparent momentary buttons for Relink, Max TP Reset, and Tap Cycle
    makeTransparentButton(
      "relink_btn",
      [990, 355, 62, 18],
      [190, 10, 62, 22],
      "Relink",
      "Relink",
      "Estado de enlace Pre-FX",
      "Muestra el estado del autoruteo Pre-FX en modo Match. Haz clic para forzar un re-enlace si cambiaste el ruteo de la pista o rack."
    ),
    makeTransparentButton(
      "tp_rst_btn",
      [1108, 1240, 62, 18],
      [262, 109, 130, 23],
      "Reset Max TP",
      "TP Rst",
      "Max True Peak",
      "Pico True Peak maximo retenido desde el ultimo reinicio (en dBTP 4x). Haz clic aqui para reiniciarlo a --.-."
    ),
    makeTransparentButton(
      "tap_btn",
      [1200, 378, 62, 18],
      [266, 138, 122, 19],
      "Tap Selector",
      "Tap",
      "Punto de escucha Pre-FX",
      "Selecciona que punto de entrada escucha EvenGain en modo Match. Haz clic para cambiar de tap disponible o re-enlazar si solo hay uno."
    ),

    // Transparent read-only Info View hover zones for meters & displays
    makeInfoZone(
      "hero_info",
      [360, 956, 70, 18],
      [56, 36, 152, 28],
      "Ganancia Compensada",
      "Cantidad de ganancia en dB que EvenGain aplica en este instante para igualar el volumen (rango seguro de -24 a +18 dB)."
    ),
    makeInfoZone(
      "pre_info",
      [570, 860, 70, 18],
      [12, 66, 120, 42],
      "Referencia (Pre / Target)",
      "Volumen momentaneo Pre-FX (400 ms) en modo Match, o el nivel Target LUFS seleccionado cuando trabajas en modo Target."
    ),
    makeInfoZone(
      "post_info",
      [380, 1310, 70, 18],
      [132, 66, 120, 42],
      "Salida (Post LUFS)",
      "Volumen momentaneo (400 ms) de la salida ya compensada por EvenGain, medido en LUFS con ponderacion K (ITU-R BS.1770-4)."
    ),
    makeInfoZone(
      "short_info",
      [500, 1414, 70, 18],
      [262, 34, 130, 23],
      "Short-Term LUFS",
      "Sonoridad promedio de los ultimos 3.0 segundos en la salida compensada. Ideal para juzgar el volumen real de una seccion o coro."
    ),
    makeInfoZone(
      "rms_info",
      [760, 1414, 70, 18],
      [262, 59, 130, 23],
      "RMS Estereo",
      "Nivel medio de energia estereo de la salida en una ventana de 300 ms (dBFS)."
    ),
    makeInfoZone(
      "tp_info",
      [960, 1384, 70, 18],
      [262, 84, 130, 23],
      "True Peak (dBTP 4x)",
      "Pico real entre muestras estimado con sobremuestreo 4x ITU-R BS.1770-4 Anexo 2. Se marca en rojo si supera -1.0 dBTP."
    ),

    // Native stereo L/R meters positioned outside ui_canvas (x=405..424)
    makeBox("meter_l", "live.meter~", [110, 1140, 8, 151], {
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [405, 10, 8, 151],
      extra: {
        display_range: [-70.0, 6.0],
        drawpeakhold: 1,
        interval: 35,
        bgcolor: meterBg,
        coldcolor: emerald,
        annotation: "Medidor de nivel de pico de salida del canal izquierdo (L) tras aplicar la compensacion de EvenGain.",
      },
    }),
    makeBox("meter_r", "live.meter~", [124, 1140, 8, 151], {
      numinlets: 1,
      numoutlets: 0,
      outlettype: [],
      presentation: true,
      presentation_rect: [416, 10, 8, 151],
      extra: {
        display_range: [-70.0, 6.0],
        drawpeakhold: 1,
        interval: 35,
        bgcolor: meterBg,
        coldcolor: emerald,
        annotation: "Medidor de nivel de pico de salida del canal derecho (R) tras aplicar la compensacion de EvenGain.",
      },
    }),

    // Background strip ONLY behind the L/R meters (placed after ui_canvas so it never occludes it)
    makePanel("bg_main", [400, 0, 32, DEVICE_HEIGHT], outerBg, { rounded: 0, border: 0 })
  );

  lines.push(
    // Recall-safe init right-to-left: dspstate~ -> smooth -> target -> offset -> mode -> freeze -> bypass -> deferlow(init)
    // (Max TP startup reset is driven once by win_lb loadbang -> delay 500 so preset loads/saves don't erase real peaks.)
    makeLine("thisdev", 0, "init_trig", 0),
    makeLine("init_trig", 7, "shared_dspstate", 0),
    makeLine("init_trig", 6, "emit_smooth", 0),
    makeLine("emit_smooth", 0, "smooth_dial", 0),
    makeLine("init_trig", 5, "emit_target", 0),
    makeLine("emit_target", 0, "target_dial", 0),
    makeLine("init_trig", 4, "emit_offset", 0),
    makeLine("emit_offset", 0, "offset_dial", 0),
    makeLine("init_trig", 3, "emit_mode", 0),
    makeLine("emit_mode", 0, "mode_tab", 0),
    makeLine("init_trig", 2, "emit_freeze", 0),
    makeLine("emit_freeze", 0, "freeze_btn", 0),
    makeLine("init_trig", 1, "emit_bypass", 0),
    makeLine("emit_bypass", 0, "bypass_btn", 0),
    makeLine("init_trig", 0, "init_defer", 0),
    makeLine("init_defer", 0, "msg_init", 0),
    makeLine("msg_init", 0, "router_js", 0),
    makeLine("win_lb", 0, "tp_rst_delay", 0),
    makeLine("tp_rst_delay", 0, "msg_tp_rst", 0),

    // DSP state & supported sample-rate notifications -> router gating
    makeLine("msg_sr_ok", 0, "router_js", 0),
    makeLine("msg_sr_bad", 0, "router_js", 0),
    makeLine("dsp_prepend", 0, "router_js", 0),

    // Router <-> live.object <-> UI
    makeLine("router_js", 0, "io_obj", 0),
    makeLine("router_js", 1, "io_obj", 1),
    makeLine("io_obj", 0, "router_js", 1),
    makeLine("router_js", 3, "ui_route", 0),
    makeLine("ui_route", 0, "strip_status_set", 0),
    makeLine("strip_status_set", 0, "p_status", 0),
    makeLine("p_status", 0, "ui_canvas", 0),
    makeLine("ui_route", 1, "tap_cmd_route", 0),
    makeLine("tap_cmd_route", 0, "msg_tap_clear", 0),
    makeLine("msg_tap_clear", 0, "ui_canvas", 0),
    makeLine("tap_cmd_route", 1, "p_tap_append", 0),
    makeLine("p_tap_append", 0, "ui_canvas", 0),
    makeLine("tap_cmd_route", 2, "p_tap_select", 0),
    makeLine("p_tap_select", 0, "ui_canvas", 0),
    makeLine("tap_prepend", 0, "router_js", 0),
    makeLine("msg_relink", 0, "router_js", 0),

    // Transparent foreground buttons -> router / reset / tap cycle
    makeLine("relink_btn", 0, "msg_relink", 0),
    makeLine("tp_rst_btn", 0, "msg_tp_rst", 0),
    makeLine("tap_btn", 0, "msg_tap_cycle", 0),
    makeLine("msg_tap_cycle", 0, "ui_canvas", 0),

    // Tap cycle / relink emitted by ui_canvas
    makeLine("ui_canvas", 0, "ui_out_route", 0),
    makeLine("ui_out_route", 0, "msg_relink", 0),
    makeLine("ui_out_route", 1, "tap_prepend", 0),

    // Hidden Live parameters -> sync back to jsui canvas (automation & recall)
    makeLine("mode_tab", 0, "p_set_mode", 0),
    makeLine("p_set_mode", 0, "ui_canvas", 0),
    makeLine("target_dial", 0, "p_set_target", 0),
    makeLine("p_set_target", 0, "ui_canvas", 0),
    makeLine("offset_dial", 0, "p_set_offset", 0),
    makeLine("p_set_offset", 0, "ui_canvas", 0),
    makeLine("smooth_dial", 0, "p_set_smooth", 0),
    makeLine("p_set_smooth", 0, "ui_canvas", 0),
    makeLine("bypass_btn", 0, "p_set_bypass", 0),
    makeLine("p_set_bypass", 0, "ui_canvas", 0),
    makeLine("freeze_btn", 0, "p_set_freeze", 0),
    makeLine("p_set_freeze", 0, "ui_canvas", 0),

    // pre_valid flag -> pack_state + safe Match unity reset when 0
    makeLine("router_js", 2, "pv_trig", 0),
    makeLine("pv_trig", 1, "pack_state", 5),
    makeLine("pv_trig", 0, "pv_sel0", 0),
    makeLine("pv_sel0", 0, "match_rst_gate", 1),

    // Mode switching (unconditionally resets Match to unity on entry)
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

    // Synchronized 25 ms meter tick & initial ramp previous-target state
    makeLine("win_lb", 0, "msg_metro_on", 0),
    makeLine("msg_metro_on", 0, "meter_metro", 0),
    makeLine("shared_dspstate", 0, "meter_metro", 0),
    makeLine("meter_metro", 0, "meter_trig", 0),
    makeLine("meter_trig", 3, preFast.snapId, 0),
    makeLine("meter_trig", 2, postFast.snapId, 0),
    makeLine("meter_trig", 1, preMeter.snapId, 0),
    makeLine("meter_trig", 0, postMeter.snapId, 0),
    makeLine("win_lb", 0, "msg_zero_f", 0),
    makeLine("msg_zero_f", 0, "ramp_cmp", 1),

    // Meters & controls -> pack_state / bypass
    makeLine(postMeter.lufsBoxId, 0, "pack_state", 0),
    makeLine(preMeter.lufsBoxId, 0, "pack_state", 1),
    makeLine(postFast.lufsBoxId, 0, "pack_state", 7),
    makeLine(preFast.lufsBoxId, 0, "pack_state", 8),
    makeLine("target_dial", 0, "pack_state", 3),
    makeLine("freeze_btn", 0, "pack_state", 4),
    makeLine("offset_dial", 0, "pack_state", 6),
    makeLine("bypass_btn", 0, "byp_trig", 0),
    makeLine("byp_trig", 1, "byp_expr", 1),
    makeLine("byp_trig", 0, "hold_db", 0),

    // Deterministic right-to-left unpack -> expr chain (fast 50 ms cold inlets first)
    makeLine("pack_state", 0, "unpack_state", 0),
    makeLine("unpack_state", 8, "calc_gate", 6),
    makeLine("unpack_state", 7, "calc_gate", 5),
    makeLine("unpack_state", 6, "calc_diff", 4),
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

    // Gate -> hold -> bypass -> asymmetric ramp (duplicate-suppressed) -> boost-only -0.3 dBFS safety ceiling
    makeLine("calc_gate", 0, "gate_obj", 0),
    makeLine("calc_diff", 0, "clip_diff", 0),
    makeLine("clip_diff", 0, "gate_obj", 1),
    makeLine("gate_obj", 0, "hold_db", 0),
    makeLine("hold_db", 0, "byp_expr", 0),
    makeLine("byp_expr", 0, "gain_change", 0),
    makeLine("gain_change", 0, "ramp_t", 0),
    makeLine("ramp_t", 2, "ramp_cmp", 0),
    makeLine("ramp_cmp", 0, "pack_ramp", 1),
    makeLine("ramp_t", 1, "ramp_cmp", 1),
    makeLine("smooth_dial", 0, "ramp_cmp", 2),
    makeLine("ramp_t", 0, "db2a", 0),
    makeLine("db2a", 0, "pack_ramp", 0),
    makeLine("pack_ramp", 0, "line_gain", 0),

    makeLine("in", 0, "in_abs_l", 0),
    makeLine("in", 1, "in_abs_r", 0),
    makeLine("in_abs_l", 0, "in_peak", 0),
    makeLine("in_abs_r", 0, "in_peak", 1),
    makeLine("in_peak", 0, "proj_peak", 0),
    makeLine("line_gain", 0, "proj_peak", 1),
    makeLine("proj_peak", 0, "ceil_floor", 0),
    makeLine("ceil_floor", 0, "safe_env", 0),
    makeLine("win50_clip", 0, "safe_env", 2),
    makeLine("win50_init", 0, "safe_env", 2),
    makeLine("safe_env", 0, "safe_scale", 0),
    makeLine("line_gain", 0, "boost_lim", 0),
    makeLine("safe_scale", 0, "boost_lim", 1),
    makeLine("line_gain", 0, "unity_floor", 0),
    makeLine("unity_floor", 0, "safe_gain", 0),
    makeLine("boost_lim", 0, "safe_gain", 1),

    makeLine("in", 0, "mul_l", 0),
    makeLine("in", 1, "mul_r", 0),
    makeLine("safe_gain", 0, "mul_l", 1),
    makeLine("safe_gain", 0, "mul_r", 1),
    makeLine("mul_l", 0, "out", 0),
    makeLine("mul_r", 0, "out", 1),

    // Stereo live.meter~ bars on compensated output
    makeLine("mul_l", 0, "meter_l", 0),
    makeLine("mul_r", 0, "meter_r", 0),

    // Output LUFS Short-Term (3.0 s = 30 × 100 ms blocks)
    makeLine(outMeter.sumSqId, 0, "out_avg_100", 0),
    makeLine("win100_clip", 0, "out_avg_100", 0),
    makeLine("win100_init", 0, "out_avg_100", 0),
    makeLine("out_avg_100", 0, "out_snap_100", 0),
    makeLine("out_snap_100", 0, "out_st_stream", 0),
    makeLine("msg_zlclear", 0, "out_st_stream", 0),
    makeLine("out_st_stream", 0, "out_st_sum", 0),
    makeLine("out_st_sum", 0, "out_st_div", 0),
    makeLine("out_st_div", 0, "out_floor_s", 0),
    makeLine("out_floor_s", 0, "out_lufs_s", 0),

    // Output Stereo RMS (300 ms)
    makeLine("mul_l", 0, "rms_sq_l", 0),
    makeLine("mul_l", 0, "rms_sq_l", 1),
    makeLine("mul_r", 0, "rms_sq_r", 0),
    makeLine("mul_r", 0, "rms_sq_r", 1),
    makeLine("rms_sq_l", 0, "rms_sum", 0),
    makeLine("rms_sq_r", 0, "rms_sum", 1),
    makeLine("rms_sum", 0, "rms_half", 0),
    makeLine("rms_half", 0, "out_rms_avg", 0),
    makeLine("win300_clip", 0, "out_rms_avg", 0),
    makeLine("win300_init", 0, "out_rms_avg", 0),
    makeLine("out_rms_avg", 0, "rms_snap", 0),
    makeLine("rms_snap", 0, "rms_floor", 0),
    makeLine("rms_floor", 0, "rms_db", 0),

    // Output True Peak (dBTP) + Max Hold & Reset -> jsui canvas
    makeLine("mul_l", 0, "tp_sub_l", 0),
    makeLine("mul_r", 0, "tp_sub_r", 0),
    makeLine("tp_sub_l", 0, "tp_max_lr", 0),
    makeLine("tp_sub_r", 0, "tp_max_lr", 1),
    makeLine("tp_max_lr", 0, "tp_peakamp", 0),
    makeLine("tp_peakamp", 0, "tp_floor", 0),
    makeLine("tp_floor", 0, "tp_atodb", 0),
    makeLine("tp_atodb", 0, "p_tp", 0),
    makeLine("p_tp", 0, "ui_canvas", 0),
    makeLine("tp_atodb", 0, "tp_peak_hold", 0),
    makeLine("tp_peak_hold", 0, "p_tp_max", 0),
    makeLine("p_tp_max", 0, "ui_canvas", 0),
    makeLine("msg_tp_rst", 0, "tp_peak_hold", 1),
    makeLine("msg_tp_rst", 0, "p_tp_max", 0),

    // Live meters & compensation -> jsui canvas
    makeLine("calc_ref", 0, "p_pre", 0),
    makeLine("p_pre", 0, "ui_canvas", 0),
    makeLine("byp_expr", 0, "p_comp", 0),
    makeLine("p_comp", 0, "ui_canvas", 0),
    makeLine(outMeter.lufsBoxId, 0, "p_post", 0),
    makeLine("p_post", 0, "ui_canvas", 0),
    makeLine("out_lufs_s", 0, "p_lufs_s", 0),
    makeLine("p_lufs_s", 0, "ui_canvas", 0),
    makeLine("rms_db", 0, "p_rms", 0),
    makeLine("p_rms", 0, "ui_canvas", 0)
  );

  return {
    patcher: {
      fileversion: 1,
      appversion: { major: 8, minor: 6, revision: 2, architecture: "x64", modernui: 1 },
      classnamespace: "box",
      rect: [50, 50, 1290, 1540],
      openinpresentation: 1,
      bglocked: 0,
      default_fontsize: 10.0,
      default_fontname: "Ableton Sans Medium",
      gridonopen: 1,
      gridsize: [8.0, 8.0],
      devicewidth: DEVICE_WIDTH,
      boxes,
      lines,
    },
  };
}

function main() {
  const mainPatcher = buildMainPatcher();
  const mainStats = validatePatcher(mainPatcher, "EvenGain");
  const layoutStats = validatePresentationLayout(mainPatcher);
  const mainBuf = packAmxd(mainPatcher, "audio");

  // Round-trip parse verification
  parseAmxd(mainBuf);

  const mainPath = path.join(__dirname, "EvenGain.amxd");
  fs.writeFileSync(mainPath, mainBuf);

  console.log(
    `BUILT EvenGain.amxd: ${mainBuf.length} bytes, ${mainStats.boxCount} boxes (incl. subpatches), ${mainStats.lineCount} patchlines, ${layoutStats.foregroundCount} UI elements`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
