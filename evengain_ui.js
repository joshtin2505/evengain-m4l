/*
 * evengain_ui.js — shadcn/ui dark utilitarian background canvas for EvenGain v0.5 (Ableton Live 12)
 *
 * Pure ES5 JavaScript using Max's built-in Cairo `mgraphics` engine
 * (HiDPI-sharp on Max 8.6 and Max 9, zero external dependencies).
 *
 * Rendered as a non-interactive background layer (400 x 169 px, background=1, ignoreclick=1)
 * beneath transparent native Max/Live foreground controls (`live.tab`, `live.numbox`,
 * `live.slider`, `live.text`, `live.comment`) so Ableton Live's native Info View panel,
 * automation, MIDI mapping, keyboard entry, and double-click resets work natively.
 *
 * Inlet 0:
 *   comp <f> | pre <f> | post <f> | lufs_s <f> | rms <f> | tp <f> | tp_max <f>
 *   status <words...>
 *   tap_clear | tap_append <words...> | tap_select <i> | tap_cycle
 *   tap_menu clear | tap_menu append <words...> | tap_menu set <i>
 *   set_mode <i> | set_target <f> | set_offset <f> | set_smooth <f> | set_bypass <i> | set_freeze <i>
 *
 * Outlet 0 (routed via [route relink tap_index]):
 *   relink | tap_index <i>
 */

autowatch = 1;
inlets = 1;
outlets = 1;

mgraphics.init();
mgraphics.relative_coords = 0;
mgraphics.autofill = 0;

// Design tokens — shadcn/ui Dark Utilitarian (Zinc Monochrome + Restrained Semantics)
var COL_BG        = [0.035, 0.035, 0.043, 1.0]; // #09090B zinc-950 chassis
var COL_CARD      = [0.094, 0.094, 0.106, 1.0]; // #18181B zinc-900 card
var COL_PILL      = [0.153, 0.153, 0.165, 1.0]; // #27272A zinc-800 track
var COL_BORDER    = [0.153, 0.153, 0.165, 1.0]; // #27272A 1px default border
var COL_INK       = [0.980, 0.980, 0.980, 1.0]; // #FAFAFA primary text & inverted fill
var COL_INK_INV   = [0.035, 0.035, 0.043, 1.0]; // #09090B text on inverted white pill
var COL_LABEL     = [0.706, 0.706, 0.741, 1.0]; // #B4B4BD high-contrast labels
var COL_MUTED     = [0.420, 0.420, 0.460, 1.0]; // #6B6B75 dim dividers / inactive

var COL_EMERALD   = [0.204, 0.827, 0.600, 1.0]; // #34D399 linked / matched loudness
var COL_AMBER     = [0.984, 0.749, 0.141, 1.0]; // #FBBF24 held / warming / target dot
var COL_RED       = [0.973, 0.443, 0.443, 1.0]; // #F87171 clip / bypassed / error

// State
var state = {
    mode: 0,           // 0 = Match, 1 = Target
    target: -18.0,     // -36 .. -6 LUFS
    offset: 0.0,       // -12 .. +12 dB
    smooth: 300.0,     // 50 .. 2000 ms
    bypass: 0,         // 0 = Active, 1 = Bypassed
    freeze: 0,         // 0 = Live, 1 = Held
    comp: 0.0,
    pre: -100.0,
    post: -100.0,
    lufs_s: -100.0,
    rms: -100.0,
    tp: -100.0,
    tp_max: -100.0,
    status: "NO PRE TAP"
};

// Native tap selector state (fed from evengain_router.js)
var tapItems = [];
var tapIndex = 0;

// Layout constants (full 400 x 169 px; native L/R live.meter~ sit at x=405..424)
var R_MODE        = [88, 10, 96, 22];
var R_STATUS      = [190, 10, 62, 22];
var R_WELL        = [12, 66, 240, 66];
var R_BYPASS      = [12, 138, 66, 23];
var R_SENS        = [84, 138, 104, 23];
var R_HOLD        = [194, 138, 58, 23];
var R_MTR_CARD    = [260, 10, 134, 151];
var R_TAP         = [266, 138, 122, 19];

function clamp(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

function fmtLevel(v, decimals) {
    var d = decimals === undefined ? 1 : decimals;
    if (typeof v !== "number" || isNaN(v) || v <= -70.0) {
        return "--.-";
    }
    return v.toFixed(d);
}

function fmtSigned(v, decimals) {
    var d = decimals === undefined ? 1 : decimals;
    if (typeof v !== "number" || isNaN(v)) {
        return "0.0";
    }
    if (Math.abs(v) < 0.05) {
        return "0.0";
    }
    return (v > 0 ? "+" : "") + v.toFixed(d);
}

function selectFont(size, bold) {
    mgraphics.select_font_face(bold ? "Ableton Sans Bold" : "Ableton Sans Medium", "normal", "normal");
    mgraphics.set_font_size(size);
}

function truncateToWidth(str, maxPx) {
    var s = String(str || "");
    var ellipsis = "..";
    var hi;
    var candidate;
    if (mgraphics.text_measure(s)[0] <= maxPx) {
        return s;
    }
    if (mgraphics.text_measure(ellipsis)[0] >= maxPx) {
        return "";
    }
    hi = s.length;
    while (hi > 0) {
        candidate = s.slice(0, hi) + ellipsis;
        if (mgraphics.text_measure(candidate)[0] <= maxPx) {
            return candidate;
        }
        hi--;
    }
    return ellipsis;
}

function roundRect(x, y, w, h, r) {
    mgraphics.rectangle_rounded(x, y, w, h, r * 2, r * 2);
}

function fillStrokeRoundRect(x, y, w, h, r, fillCol, borderCol, lineW) {
    mgraphics.set_source_rgba(fillCol[0], fillCol[1], fillCol[2], fillCol[3]);
    roundRect(x, y, w, h, r);
    mgraphics.fill();
    if (borderCol) {
        mgraphics.set_source_rgba(borderCol[0], borderCol[1], borderCol[2], borderCol[3]);
        mgraphics.set_line_width(lineW === undefined ? 1.0 : lineW);
        roundRect(x + 0.5, y + 0.5, w - 1, h - 1, r);
        mgraphics.stroke();
    }
}

function drawText(str, x, y, size, color, align, bold) {
    var ext;
    var tx = x;
    selectFont(size, bold);
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    ext = mgraphics.text_measure(str);
    if (align === "center") {
        tx = x - ext[0] * 0.5;
    } else if (align === "right") {
        tx = x - ext[0];
    }
    mgraphics.move_to(tx, y);
    mgraphics.show_text(str);
}

function statusKind() {
    var s = String(state.status || "");
    if (state.mode === 1) {
        return "target";
    }
    if (s.indexOf("LINKED") === 0) {
        return "linked";
    }
    if (s.indexOf("WARM") === 0 || s.indexOf("LINKING") === 0 || s.indexOf("RELINK") === 0) {
        return "warming";
    }
    return "warn";
}

function statusShortLabel() {
    var s = String(state.status || "");
    if (state.mode === 1) {
        return "Target";
    }
    if (s.indexOf("LINKED:") === 0) {
        return s.slice(7).replace(/^\s+/, "");
    }
    if (s === "WARMING...") return "Warm";
    if (s === "LINKING..." || s === "RELINKING...") return "Linking";
    if (s === "DUP TRACK NAME") return "Dup Trk";
    if (s === "DUP CHAIN NAME") return "Dup Chn";
    if (s === "DSP OFF") return "DSP Off";
    if (s === "UNSUPP SR") return "Bad SR";
    return "No Tap";
}

function activeTapLabel() {
    var raw = "";
    if (tapItems.length > 0 && tapIndex >= 0 && tapIndex < tapItems.length) {
        raw = String(tapItems[tapIndex]);
        raw = raw.replace(/^Auto:\s*/i, "");
        if (raw.length > 0) {
            return raw;
        }
    }
    return "Pre FX";
}

function drawPowerIcon(cx, cy, r, color) {
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    mgraphics.set_line_width(1.4);
    mgraphics.new_path();
    mgraphics.arc(cx, cy, r, -Math.PI * 0.22, Math.PI * 1.22);
    mgraphics.stroke();
    mgraphics.new_path();
    mgraphics.move_to(cx, cy - r - 1.0);
    mgraphics.line_to(cx, cy - 0.8);
    mgraphics.stroke();
}

function drawHoldIcon(cx, cy, h, color) {
    var half = h * 0.5;
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    mgraphics.set_line_width(1.5);
    mgraphics.new_path();
    mgraphics.move_to(cx - 2.4, cy - half);
    mgraphics.line_to(cx - 2.4, cy + half);
    mgraphics.move_to(cx + 2.4, cy - half);
    mgraphics.line_to(cx + 2.4, cy + half);
    mgraphics.stroke();
}

function paint() {
    var sz = mgraphics.size;
    var w = sz[0];
    var h = sz[1];
    var sk = statusKind();
    var dotCol = sk === "linked" ? COL_EMERALD : (sk === "target" ? COL_AMBER : (sk === "warming" ? COL_AMBER : COL_RED));
    var statusText;
    var tapText;
    var compStr;
    var compCol;
    var preStr;
    var postStr;
    var preCol;
    var trackX;
    var trackW;
    var sensNorm;
    var fillW;
    var thumbX;
    var bypBg;
    var bypBorder;
    var bypInk;
    var holdBg;
    var holdBorder;
    var holdInk;
    var tpCol;
    var tpMaxCol;
    var meterRows;
    var i;
    var row;

    // 1. Chassis background (zinc-950)
    mgraphics.set_source_rgba(COL_BG[0], COL_BG[1], COL_BG[2], COL_BG[3]);
    mgraphics.rectangle(0, 0, w, h);
    mgraphics.fill();

    // 2. Header row: Brand | Inverted shadcn segmented control | Status badge
    drawText("EvenGain", 12, 26, 13.5, COL_INK, "left", true);

    fillStrokeRoundRect(R_MODE[0], R_MODE[1], R_MODE[2], R_MODE[3], 4, COL_CARD, COL_BORDER, 1.0);
    if (state.mode === 0) {
        fillStrokeRoundRect(90, 12, 44, 18, 3, COL_INK, null, 0);
    } else {
        fillStrokeRoundRect(138, 12, 44, 18, 3, COL_INK, null, 0);
    }
    drawText("Match", 112, 24.5, 11.0, state.mode === 0 ? COL_INK_INV : COL_LABEL, "center", state.mode === 0);
    drawText("Target", 160, 24.5, 11.0, state.mode === 1 ? COL_INK_INV : COL_LABEL, "center", state.mode === 1);

    fillStrokeRoundRect(R_STATUS[0], R_STATUS[1], R_STATUS[2], R_STATUS[3], 4, COL_CARD, COL_BORDER, 1.0);
    mgraphics.set_source_rgba(dotCol[0], dotCol[1], dotCol[2], dotCol[3]);
    mgraphics.arc(198, 21, 2.8, 0, Math.PI * 2);
    mgraphics.fill();
    selectFont(10.5, false);
    statusText = truncateToWidth(statusShortLabel(), 42);
    drawText(statusText, 205, 24.5, 10.5, COL_INK, "left", false);

    // 3. Hero Gain Compensation readout
    compStr = fmtSigned(state.comp, 1) + " dB";
    compCol = state.bypass === 1 ? COL_MUTED : (state.freeze === 1 ? COL_AMBER : COL_INK);
    drawText(compStr, 132, 59, 24.0, compCol, "center", true);

    // 4. LUFS Card (Pre | Post + inline Offset / Target controls)
    fillStrokeRoundRect(R_WELL[0], R_WELL[1], R_WELL[2], R_WELL[3], 6, COL_CARD, COL_BORDER, 1.0);

    drawText(state.mode === 0 ? "Pre" : "Target", 72, 80, 11.0, COL_LABEL, "center", false);
    drawText("LUFS", 132, 80, 10.0, COL_MUTED, "center", false);
    drawText("Post", 192, 80, 11.0, COL_LABEL, "center", false);

    mgraphics.set_source_rgba(COL_BORDER[0], COL_BORDER[1], COL_BORDER[2], 1.0);
    mgraphics.set_line_width(1.0);
    mgraphics.move_to(132, 84);
    mgraphics.line_to(132, 106);
    mgraphics.stroke();

    preStr = state.mode === 0 ? fmtLevel(state.pre, 1) : state.target.toFixed(1);
    postStr = fmtLevel(state.post, 1);
    preCol = state.mode === 0 ? (sk === "linked" ? COL_INK : COL_MUTED) : COL_AMBER;
    drawText(preStr, 72, 104, 21.0, preCol, "center", true);
    drawText(postStr, 192, 104, 21.0, COL_EMERALD, "center", true);

    mgraphics.set_source_rgba(COL_BORDER[0], COL_BORDER[1], COL_BORDER[2], 1.0);
    mgraphics.move_to(18, 110);
    mgraphics.line_to(246, 110);
    mgraphics.stroke();

    drawText("Offset", 20, 125, 11.0, COL_LABEL, "left", false);
    drawText(fmtSigned(state.offset, 1) + " dB", 125, 125, 11.0, COL_INK, "right", true);

    drawText("Target", 138, 125, 11.0, COL_LABEL, "left", false);
    drawText(state.target.toFixed(0) + " LU", 244, 125, 11.0, COL_INK, "right", true);

    // 5. Bottom Control Row: Bypass button | Sensitivity slider | Hold button
    if (state.bypass === 1) {
        bypBg = COL_RED;
        bypBorder = COL_RED;
        bypInk = COL_INK_INV;
    } else {
        bypBg = COL_CARD;
        bypBorder = COL_BORDER;
        bypInk = COL_INK;
    }
    fillStrokeRoundRect(R_BYPASS[0], R_BYPASS[1], R_BYPASS[2], R_BYPASS[3], 4, bypBg, bypBorder, 1.0);
    if (state.bypass === 0) {
        drawPowerIcon(22, 149.5, 3.8, bypInk);
        drawText("Bypass", 30, 153, 10.5, bypInk, "left", false);
    } else {
        drawText("Bypassed", 45, 153, 10.5, bypInk, "center", true);
    }

    trackX = R_SENS[0] + 4;
    trackW = R_SENS[2] - 8;
    sensNorm = clamp((state.smooth - 50.0) / 1950.0, 0.0, 1.0);
    fillW = Math.max(4, sensNorm * trackW);
    thumbX = trackX + sensNorm * trackW;

    fillStrokeRoundRect(trackX, 142, trackW, 4, 2, COL_PILL, null, 0);
    fillStrokeRoundRect(trackX, 142, fillW, 4, 2, COL_INK, null, 0);
    mgraphics.set_source_rgba(COL_INK[0], COL_INK[1], COL_INK[2], COL_INK[3]);
    mgraphics.arc(thumbX, 144, 4.4, 0, Math.PI * 2);
    mgraphics.fill();
    mgraphics.set_source_rgba(COL_BG[0], COL_BG[1], COL_BG[2], COL_BG[3]);
    mgraphics.set_line_width(1.0);
    mgraphics.arc(thumbX, 144, 4.4, 0, Math.PI * 2);
    mgraphics.stroke();

    drawText("Sensitivity", 136, 159, 10.5, COL_LABEL, "center", false);

    if (state.freeze === 1) {
        holdBg = COL_AMBER;
        holdBorder = COL_AMBER;
        holdInk = COL_INK_INV;
    } else {
        holdBg = COL_CARD;
        holdBorder = COL_BORDER;
        holdInk = COL_INK;
    }
    fillStrokeRoundRect(R_HOLD[0], R_HOLD[1], R_HOLD[2], R_HOLD[3], 4, holdBg, holdBorder, 1.0);
    if (state.freeze === 0) {
        drawHoldIcon(209, 149.5, 8.0, holdInk);
        drawText("Hold", 218, 153, 10.5, holdInk, "left", false);
    } else {
        drawText("Held", 223, 153, 10.5, holdInk, "center", true);
    }

    // 6. Right Output Card (aligned key-value rows + native tap selector pill)
    fillStrokeRoundRect(R_MTR_CARD[0], R_MTR_CARD[1], R_MTR_CARD[2], R_MTR_CARD[3], 6, COL_CARD, COL_BORDER, 1.0);
    drawText("OUTPUT", 268, 25, 10.5, COL_LABEL, "left", true);

    mgraphics.set_source_rgba(COL_BORDER[0], COL_BORDER[1], COL_BORDER[2], 1.0);
    mgraphics.set_line_width(1.0);
    mgraphics.move_to(260, 31);
    mgraphics.line_to(394, 31);
    mgraphics.stroke();

    tpCol = state.tp > -1.0 ? COL_RED : (state.tp > -70.0 ? COL_INK : COL_MUTED);
    tpMaxCol = state.tp_max > -1.0 ? COL_RED : (state.tp_max > -70.0 ? COL_AMBER : COL_MUTED);

    meterRows = [
        { label: "Short",          val: fmtLevel(state.lufs_s, 1), col: state.lufs_s > -70.0 ? COL_EMERALD : COL_MUTED, y: 50 },
        { label: "RMS",            val: fmtLevel(state.rms, 1),    col: state.rms > -70.0 ? COL_INK : COL_MUTED,        y: 75 },
        { label: "True Peak",      val: fmtLevel(state.tp, 1),     col: tpCol,                                            y: 100 },
        { label: "Max TP \u21BA",  val: fmtLevel(state.tp_max, 1), col: tpMaxCol,                                         y: 125 }
    ];

    for (i = 0; i < meterRows.length; i++) {
        row = meterRows[i];
        drawText(row.label, 268, row.y, 11.0, COL_LABEL, "left", false);
        drawText(row.val, 386, row.y, 12.5, row.col, "right", true);
    }

    mgraphics.set_source_rgba(COL_BORDER[0], COL_BORDER[1], COL_BORDER[2], 1.0);
    mgraphics.move_to(260, 134);
    mgraphics.line_to(394, 134);
    mgraphics.stroke();

    // Native Tap Selector Pill (clicked via transparent foreground tap_btn)
    fillStrokeRoundRect(R_TAP[0], R_TAP[1], R_TAP[2], R_TAP[3], 4, COL_BG, COL_BORDER, 1.0);
    selectFont(10.5, false);
    tapText = truncateToWidth("Tap: " + activeTapLabel(), 112);
    drawText(tapText, 272, 151, 10.5, COL_INK, "left", false);
}

// Inlet handlers (meters, tap list & parameter sync from Live)
function comp(v)    { state.comp = Number(v); mgraphics.redraw(); }
function pre(v)     { state.pre = Number(v); mgraphics.redraw(); }
function post(v)    { state.post = Number(v); mgraphics.redraw(); }
function lufs_s(v)  { state.lufs_s = Number(v); mgraphics.redraw(); }
function rms(v)     { state.rms = Number(v); mgraphics.redraw(); }
function tp(v)      { state.tp = Number(v); mgraphics.redraw(); }
function tp_max(v)  { state.tp_max = Number(v); mgraphics.redraw(); }

function status() {
    var parts = [];
    var i;
    for (i = 0; i < arguments.length; i++) {
        parts.push(String(arguments[i]));
    }
    state.status = parts.join(" ");
    mgraphics.redraw();
}

function tap_clear() {
    tapItems = [];
    tapIndex = 0;
    mgraphics.redraw();
}

function tap_append() {
    var parts = [];
    var i;
    for (i = 0; i < arguments.length; i++) {
        parts.push(String(arguments[i]));
    }
    tapItems.push(parts.join(" "));
    if (tapIndex >= tapItems.length) {
        tapIndex = 0;
    }
    mgraphics.redraw();
}

function tap_select(idx) {
    tapIndex = clamp(parseInt(idx, 10) || 0, 0, Math.max(0, tapItems.length - 1));
    mgraphics.redraw();
}

function tap_cycle() {
    var nextTap;
    if (tapItems.length > 1) {
        nextTap = (tapIndex + 1) % tapItems.length;
        outlet(0, "tap_index", nextTap);
    } else {
        outlet(0, "relink");
    }
}

function tap_menu(cmd) {
    var args = [];
    var i;
    if (cmd === "clear") {
        tap_clear();
    } else if (cmd === "append") {
        for (i = 1; i < arguments.length; i++) {
            args.push(arguments[i]);
        }
        tap_append.apply(null, args);
    } else if (cmd === "set") {
        tap_select(arguments[1]);
    }
}

function set_mode(v)   { state.mode = Number(v) ? 1 : 0; mgraphics.redraw(); }
function set_target(v) { state.target = clamp(Number(v), -36.0, -6.0); mgraphics.redraw(); }
function set_offset(v) { state.offset = clamp(Number(v), -12.0, 12.0); mgraphics.redraw(); }
function set_smooth(v) { state.smooth = clamp(Number(v), 50.0, 2000.0); mgraphics.redraw(); }
function set_bypass(v) { state.bypass = Number(v) ? 1 : 0; mgraphics.redraw(); }
function set_freeze(v) { state.freeze = Number(v) ? 1 : 0; mgraphics.redraw(); }
