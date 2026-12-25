import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiSrc = fs.readFileSync(path.join(__dirname, "..", "evengain_ui.js"), "utf8");

function createUiHarness(charWidth = 6) {
  const texts = [];
  const outletLog = [];
  let redrawCount = 0;

  const mg = {
    size: [400, 169],
    relative_coords: 0,
    autofill: 0,
    init() {},
    redraw() {
      redrawCount++;
      sandbox.paint();
    },
    set_source_rgba() {},
    set_line_width() {},
    rectangle() {},
    rectangle_rounded() {},
    fill() {},
    stroke() {},
    new_path() {},
    move_to() {},
    line_to() {},
    arc() {},
    select_font_face() {},
    set_font_size() {},
    text_measure(str) {
      return [String(str).length * charWidth, 10];
    },
    show_text(str) {
      texts.push(String(str));
    },
  };

  const sandbox = {
    mgraphics: mg,
    outlet(...args) {
      outletLog.push(args);
    },
    autowatch: 0,
    inlets: 0,
    outlets: 0,
    Math,
    parseInt,
  };

  vm.runInNewContext(uiSrc, sandbox, { filename: "evengain_ui.js" });

  return {
    sandbox,
    outletLog,
    getRedrawCount: () => redrawCount,
    renderTexts: () => {
      texts.length = 0;
      sandbox.paint();
      return [...texts];
    },
  };
}

test("evengain_ui.js renders clean --.- placeholders during silence and formatted dB/LUFS values when active", () => {
  const h = createUiHarness();
  const silentTexts = h.renderTexts();
  assert.ok(silentTexts.includes("EvenGain"));
  assert.ok(silentTexts.includes("OUTPUT"));
  assert.ok(silentTexts.includes("0.0 dB"));
  assert.ok(silentTexts.includes("--.-"));
  assert.ok(silentTexts.includes("Tap: Pre FX"));
  assert.ok(!silentTexts.some((t) => t.includes("Pasa el cursor")), "bottom tooltip bar should be removed");
  assert.ok(!silentTexts.some((t) => t.includes("-100") || t.includes("-inf")));

  h.sandbox.status("LINKED:", "Pre", "FX");
  h.sandbox.comp(2.34);
  h.sandbox.pre(-19.3);
  h.sandbox.post(-19.3);
  h.sandbox.lufs_s(-18.6);
  h.sandbox.rms(-15.2);
  h.sandbox.tp(-1.4);
  h.sandbox.tp_max(-0.5);

  const activeTexts = h.renderTexts();
  assert.ok(activeTexts.includes("Pre FX"));
  assert.ok(activeTexts.includes("+2.3 dB"));
  assert.ok(activeTexts.includes("-19.3"));
  assert.ok(activeTexts.includes("-18.6"));
  assert.ok(activeTexts.includes("-15.2"));
  assert.ok(activeTexts.includes("-1.4"));
  assert.ok(activeTexts.includes("-0.5"));
});

test("evengain_ui.js renders all states cleanly (Target, Bypass, Hold, Clip)", () => {
  const h = createUiHarness();
  h.sandbox.set_mode(1);
  h.sandbox.set_target(-14.0);
  h.sandbox.set_bypass(1);
  h.sandbox.set_freeze(1);
  h.sandbox.tp(0.4);
  h.sandbox.tp_max(1.2);
  const t = h.renderTexts();
  assert.ok(t.includes("Bypassed"));
  assert.ok(t.includes("Held"));
  assert.ok(t.includes("-14.0"));
  assert.ok(t.includes("0.4"));
  assert.ok(t.includes("1.2"));
});

test("evengain_ui.js tap_clear/tap_append/tap_select/tap_cycle handle single and multi-tap cycling cleanly", () => {
  const h = createUiHarness();

  // No taps loaded -> tap_cycle emits relink
  h.sandbox.tap_cycle();
  assert.deepEqual(h.outletLog.at(-1), [0, "relink"]);

  // Single tap -> still emits relink
  h.sandbox.tap_clear();
  h.sandbox.tap_append("Auto:", "Pre", "FX");
  h.sandbox.tap_select(0);
  assert.ok(h.renderTexts().includes("Tap: Pre FX"));
  h.sandbox.tap_cycle();
  assert.deepEqual(h.outletLog.at(-1), [0, "relink"]);

  // Multiple taps -> emits tap_index without optimistically changing label until router confirms via tap_select
  h.sandbox.tap_clear();
  h.sandbox.tap_append("Auto:", "Pre", "FX");
  h.sandbox.tap_append("Auto:", "Post", "FX");
  h.sandbox.tap_append("Auto:", "Dry", "Tap");
  h.sandbox.tap_select(1);
  assert.ok(h.renderTexts().includes("Tap: Post FX"));

  h.sandbox.tap_cycle();
  assert.deepEqual(h.outletLog.at(-1), [0, "tap_index", 2]);
  assert.ok(h.renderTexts().includes("Tap: Post FX"), "label must stay on confirmed tap until tap_select arrives");
  h.sandbox.tap_select(2);
  assert.ok(h.renderTexts().includes("Tap: Dry Tap"));

  h.sandbox.tap_cycle();
  assert.deepEqual(h.outletLog.at(-1), [0, "tap_index", 0]);
  assert.ok(h.renderTexts().includes("Tap: Dry Tap"), "label must stay on confirmed tap until tap_select arrives");
  h.sandbox.tap_select(0);
  assert.ok(h.renderTexts().includes("Tap: Pre FX"));

  // Legacy tap_menu compatibility
  h.sandbox.tap_menu("set", 2);
  assert.ok(h.renderTexts().includes("Tap: Dry Tap"));
});

test("evengain_ui.js truncates wide status and tap labels by measured pixel width", () => {
  // Simulate wide glyph width (10 px per character)
  const h = createUiHarness(10);
  h.sandbox.status("LINKED:", "WWWWWWWWWWWW");
  h.sandbox.tap_clear();
  h.sandbox.tap_append("WWWWWWWWWWWWWWWW");
  h.sandbox.tap_select(0);

  const texts = h.renderTexts();
  // Status maxPx = 42 -> "WW.." (40 px <= 42 px)
  assert.ok(texts.includes("WW.."), `Expected status truncated to pixel width, got: ${JSON.stringify(texts)}`);
  // Tap maxPx = 112 -> 11 chars * 10 = 110 px <= 112 px ("Tap: WWWW..")
  const tapLabel = texts.find((s) => s.startsWith("Tap: "));
  assert.ok(tapLabel, "Missing Tap label");
  assert.ok(tapLabel.length * 10 <= 112, `Tap label '${tapLabel}' exceeded 112 px budget`);
  assert.ok(tapLabel.endsWith(".."), `Expected ellipsis on '${tapLabel}'`);
});
