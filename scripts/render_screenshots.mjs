/**
 * Renders real 2× HiDPI PNG screenshots directly from the actual `evengain_ui.js`
 * source code using headless Microsoft Edge (zero npm dependencies).
 *
 * Outputs:
 *   docs/assets/evengain-match.png
 *   docs/assets/evengain-target-hold.png
 *   docs/assets/evengain-hero.png
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "docs", "assets");
const uiSource = fs.readFileSync(path.join(rootDir, "evengain_ui.js"), "utf8");

function findEdgeExecutable() {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("Could not locate Microsoft Edge or Chrome executable for screenshot rendering.");
}

function buildHtmlDocument({ width, height, bodyContent, scriptContent }) {
  const safeUiSource = uiSource.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    background: #09090b;
    font-family: "Inter", "Segoe UI", "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    color: #fafafa;
  }
  .stage {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    background: radial-gradient(circle at 50% 0%, #18181b 0%, #09090b 65%);
    padding: 18px;
  }
  .device-frame {
    width: 434px;
    border-radius: 6px;
    overflow: hidden;
    border: 1px solid #27272a;
    background: #09090b;
    box-shadow: 0 18px 42px rgba(0, 0, 0, 0.55);
  }
  .device-header {
    height: 24px;
    background: #303136;
    border-bottom: 1px solid #18181b;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 7px;
  }
  .dh-left {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 600;
    color: #e4e4e7;
    letter-spacing: 0.01em;
  }
  .power-dot {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: #f5a623;
    border: 1.5px solid #18181b;
    box-shadow: 0 0 0 1px rgba(245, 166, 35, 0.35);
  }
  .dh-icons {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .dh-btn {
    width: 14px;
    height: 14px;
    border-radius: 3px;
    background: #3f3f46;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #d4d4d8;
    font-size: 8px;
    line-height: 1;
  }
  .device-body {
    width: 432px;
    height: 169px;
    display: flex;
    background: #09090b;
    position: relative;
  }
  .device-body canvas {
    width: 400px;
    height: 169px;
    display: block;
  }
  .meter-strip {
    width: 32px;
    height: 169px;
    background: #09090b;
    display: flex;
    align-items: flex-start;
    padding: 10px 0 8px 5px;
    gap: 3px;
  }
  .meter-col {
    width: 8px;
    height: 151px;
    background: #18181b;
    border-radius: 1px;
    position: relative;
    overflow: hidden;
    border: 1px solid #27272a;
  }
  .meter-fill {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    background: linear-gradient(to top, #10b981 0%, #34d399 72%, #fbbf24 88%, #f87171 100%);
  }
  .meter-peak {
    position: absolute;
    left: 0;
    right: 0;
    height: 2px;
    background: #34d399;
  }
  .meter-peak.hot {
    background: #f87171;
  }
  .hero-header {
    width: 904px;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-bottom: 14px;
    padding: 0 2px;
  }
  .hero-title {
    font-size: 16px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #fafafa;
  }
  .hero-title span {
    color: #34d399;
    font-weight: 600;
    font-size: 12px;
    margin-left: 8px;
    letter-spacing: 0.02em;
  }
  .hero-sub {
    font-size: 11px;
    color: #a1a1aa;
  }
  .hero-grid {
    display: flex;
    gap: 24px;
    align-items: flex-start;
  }
  .card-wrap {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .card-caption {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 11px;
    color: #a1a1aa;
    padding-left: 2px;
  }
  .cap-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
  }
  .cap-dot.emerald { background: #34d399; }
  .cap-dot.amber { background: #fbbf24; }
  .cap-strong {
    color: #fafafa;
    font-weight: 600;
  }
</style>
</head>
<body>
${bodyContent}
<script>
function createMgraphicsBridge(canvas) {
  var dpr = 2;
  canvas.width = 400 * dpr;
  canvas.height = 169 * dpr;
  var ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  function rgbaStr(r, g, b, a) {
    return "rgba(" + Math.round(r * 255) + "," + Math.round(g * 255) + "," + Math.round(b * 255) + "," + (a === undefined ? 1 : a) + ")";
  }

  var hasPath = false;
  var fontStr = "500 11px 'Segoe UI', 'Inter', Arial, sans-serif";
  var curWeight = "500";
  var curSize = 11;

  function applyFont() {
    fontStr = curWeight + " " + curSize + "px 'Segoe UI', 'Inter', Arial, sans-serif";
    ctx.font = fontStr;
  }

  function ensureFreshPath() {
    if (!hasPath) {
      ctx.beginPath();
      hasPath = true;
    }
  }

  return {
    size: [400, 169],
    relative_coords: 0,
    autofill: 0,
    init: function () {},
    redraw: function () {},
    set_source_rgba: function (r, g, b, a) {
      var col = rgbaStr(r, g, b, a);
      ctx.fillStyle = col;
      ctx.strokeStyle = col;
    },
    set_line_width: function (lw) {
      ctx.lineWidth = lw;
    },
    new_path: function () {
      ctx.beginPath();
      hasPath = true;
    },
    move_to: function (x, y) {
      ensureFreshPath();
      ctx.moveTo(x, y);
    },
    line_to: function (x, y) {
      ensureFreshPath();
      ctx.lineTo(x, y);
    },
    arc: function (cx, cy, r, start, end) {
      ensureFreshPath();
      ctx.arc(cx, cy, r, start, end);
    },
    rectangle: function (x, y, w, h) {
      ctx.beginPath();
      hasPath = true;
      ctx.rect(x, y, w, h);
    },
    rectangle_rounded: function (x, y, w, h, rx, ry) {
      var rad = Math.min(rx * 0.5, ry * 0.5, w * 0.5, h * 0.5);
      ctx.beginPath();
      hasPath = true;
      ctx.moveTo(x + rad, y);
      ctx.arcTo(x + w, y, x + w, y + h, rad);
      ctx.arcTo(x + w, y + h, x, y + h, rad);
      ctx.arcTo(x, y + h, x, y, rad);
      ctx.arcTo(x, y, x + w, y, rad);
      ctx.closePath();
    },
    fill: function () {
      ctx.fill();
      hasPath = false;
      ctx.beginPath();
    },
    stroke: function () {
      ctx.stroke();
      hasPath = false;
      ctx.beginPath();
    },
    select_font_face: function (name) {
      curWeight = String(name).indexOf("Bold") !== -1 ? "700" : "500";
      applyFont();
    },
    set_font_size: function (sz) {
      curSize = sz;
      applyFont();
    },
    text_measure: function (str) {
      applyFont();
      var m = ctx.measureText(String(str));
      return [m.width, curSize];
    },
    show_text: function (str) {
      applyFont();
      ctx.textBaseline = "alphabetic";
      ctx.fillText(String(str), ctx.currentX || 0, ctx.currentY || 0);
    },
    _wrapMoveTo: function () {
      var orig = this.move_to;
      this.move_to = function (x, y) {
        ctx.currentX = x;
        ctx.currentY = y;
        orig.call(this, x, y);
      };
    }
  };
}

function mountEvenGain(canvas, applyState) {
  var mgraphics = createMgraphicsBridge(canvas);
  mgraphics._wrapMoveTo();
  var autowatch = 1, inlets = 1, outlets = 1;
  function outlet() {}
  ${safeUiSource}
  applyState({
    status: status, comp: comp, pre: pre, post: post,
    lufs_s: lufs_s, rms: rms, tp: tp, tp_max: tp_max,
    set_mode: set_mode, set_target: set_target, set_offset: set_offset,
    set_smooth: set_smooth, set_bypass: set_bypass, set_freeze: set_freeze,
    tap_clear: tap_clear, tap_append: tap_append, tap_select: tap_select
  });
  paint();
}
${scriptContent}
</script>
</body>
</html>`;
}

function deviceMarkup(canvasId, { fillL, peakL, fillR, peakR, hotPeak = false }) {
  const peakClass = hotPeak ? "meter-peak hot" : "meter-peak";
  return `<div class="device-frame">
  <div class="device-header">
    <div class="dh-left"><div class="power-dot"></div><span>EvenGain</span></div>
    <div class="dh-icons">
      <div class="dh-btn"><svg width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="1.5" width="9" height="9" rx="1.2"/><path d="M1.5 4.5h9"/></svg></div>
      <div class="dh-btn"><svg width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M2 4.5h7M7 2.5l2 2-2 2M10 7.5H3M5 5.5l-2 2 2 2"/></svg></div>
      <div class="dh-btn"><svg width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M2.5 1.5h6l1.5 1.5v7.5h-7.5z"/><path d="M4 1.5v3h3.5v-3M4 10.5v-3h4v3"/></svg></div>
      <div class="dh-btn"><svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor"><circle cx="2.5" cy="6" r="1.1"/><circle cx="6" cy="6" r="1.1"/><circle cx="9.5" cy="6" r="1.1"/></svg></div>
    </div>
  </div>
  <div class="device-body">
    <canvas id="${canvasId}"></canvas>
    <div class="meter-strip">
      <div class="meter-col">
        <div class="meter-fill" style="height:${fillL}%"></div>
        <div class="${peakClass}" style="bottom:${peakL}%"></div>
      </div>
      <div class="meter-col">
        <div class="meter-fill" style="height:${fillR}%"></div>
        <div class="${peakClass}" style="bottom:${peakR}%"></div>
      </div>
    </div>
  </div>
</div>`;
}

function renderPng(edgeExe, html, width, height, outPath) {
  const tmpHtml = path.join(os.tmpdir(), `evengain_shot_${Date.now()}_${Math.random().toString(16).slice(2)}.html`);
  fs.writeFileSync(tmpHtml, html, "utf8");
  try {
    execFileSync(
      edgeExe,
      [
        "--headless=new",
        "--disable-gpu",
        "--force-device-scale-factor=2",
        "--hide-scrollbars",
        `--window-size=${width},${height}`,
        `--screenshot=${outPath}`,
        pathToFileURL(tmpHtml).href,
      ],
      { stdio: "pipe" }
    );
  } finally {
    try { fs.unlinkSync(tmpHtml); } catch {}
  }
}

function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const edgeExe = findEdgeExecutable();

  const matchApply = `function(api) {
    api.set_mode(0);
    api.set_target(-18.0);
    api.set_offset(0.0);
    api.set_smooth(300.0);
    api.set_bypass(0);
    api.set_freeze(0);
    api.status("LINKED:", "Pre", "FX");
    api.tap_clear();
    api.tap_append("Auto:", "Pre", "FX");
    api.tap_select(0);
    api.comp(2.34);
    api.pre(-19.3);
    api.post(-19.3);
    api.lufs_s(-18.6);
    api.rms(-15.2);
    api.tp(-1.4);
    api.tp_max(-0.5);
  }`;

  const targetApply = `function(api) {
    api.set_mode(1);
    api.set_target(-14.0);
    api.set_offset(0.0);
    api.set_smooth(450.0);
    api.set_bypass(0);
    api.set_freeze(1);
    api.status("LINKED:", "Pre", "FX");
    api.tap_clear();
    api.tap_append("Auto:", "Pre", "FX");
    api.tap_select(0);
    api.comp(-3.4);
    api.pre(-14.0);
    api.post(-14.1);
    api.lufs_s(-14.2);
    api.rms(-11.8);
    api.tp(-0.6);
    api.tp_max(-0.2);
  }`;

  // 1. Match mode standalone screenshot
  renderPng(
    edgeExe,
    buildHtmlDocument({
      width: 472,
      height: 232,
      bodyContent: `<div class="stage">${deviceMarkup("c1", { fillL: 72, peakL: 80, fillR: 68, peakR: 77 })}</div>`,
      scriptContent: `mountEvenGain(document.getElementById("c1"), ${matchApply});`,
    }),
    472,
    232,
    path.join(outDir, "evengain-match.png")
  );

  // 2. Target + Hold + True Peak Alert standalone screenshot
  renderPng(
    edgeExe,
    buildHtmlDocument({
      width: 472,
      height: 232,
      bodyContent: `<div class="stage">${deviceMarkup("c1", { fillL: 86, peakL: 94, fillR: 83, peakR: 92, hotPeak: true })}</div>`,
      scriptContent: `mountEvenGain(document.getElementById("c1"), ${targetApply});`,
    }),
    472,
    232,
    path.join(outDir, "evengain-target-hold.png")
  );

  // 3. Wide hero showcase banner (side-by-side)
  renderPng(
    edgeExe,
    buildHtmlDocument({
      width: 940,
      height: 292,
      bodyContent: `<div class="stage">
  <div class="hero-header">
    <div class="hero-title">EvenGain <span>v0.5.1 · Max for Live</span></div>
    <div class="hero-sub">Free, open-source LUFS auto-gain &amp; metering for Ableton Live 12</div>
  </div>
  <div class="hero-grid">
    <div class="card-wrap">
      ${deviceMarkup("cMatch", { fillL: 72, peakL: 80, fillR: 68, peakR: 77 })}
      <div class="card-caption"><span class="cap-dot emerald"></span><span class="cap-strong">Match Mode</span> · Auto-linked Pre-FX vs Post-FX LUFS matching</div>
    </div>
    <div class="card-wrap">
      ${deviceMarkup("cTarget", { fillL: 86, peakL: 94, fillR: 83, peakR: 92, hotPeak: true })}
      <div class="card-caption"><span class="cap-dot amber"></span><span class="cap-strong">Target + Hold</span> · Standalone target LUFS &amp; 4× True Peak alert</div>
    </div>
  </div>
</div>`,
      scriptContent: `
mountEvenGain(document.getElementById("cMatch"), ${matchApply});
mountEvenGain(document.getElementById("cTarget"), ${targetApply});`,
    }),
    940,
    292,
    path.join(outDir, "evengain-hero.png")
  );

  console.log("Generated screenshots in docs/assets/:");
  for (const f of ["evengain-match.png", "evengain-target-hold.png", "evengain-hero.png"]) {
    const stat = fs.statSync(path.join(outDir, f));
    console.log(`  - ${f} (${stat.size} bytes)`);
  }
}

main();
