/*
 * evengain_router.js — Single-device Pre-FX auto-router for EvenGain v0.2 (Ableton Live 12)
 *
 * Pure ES5 JavaScript for full compatibility across Max 8.6 (Live 12.0/12.1)
 * and Max 9 (Live 12.2+). Zero external dependencies.
 *
 * Inlets:
 *   0: init | relink | tap_index <int> | sr_info <0|1> | dsp_state <0|1>
 *   1: Live Object Model responses from [live.object] (io_obj)
 *
 * Outlets:
 *   0: Messages to [live.object] inlet 0 (get/set DeviceIO routing)
 *   1: ["id", ioId] to [live.object] inlet 1
 *   2: pre_valid flag (0 = invalid / warming / unity, 1 = verified & warmed)
 *   3: UI messages routed via [route status tap_menu]
 */

autowatch = 1;
inlets = 2;
outlets = 4;

var WARMUP_MS = 420;
var DEBOUNCE_MS = 150;
var REQUEST_TIMEOUT_MS = 500;

var state = "idle"; // idle | wait_types | verify_type | wait_channels | verify_channel | wait_dsp | warming | final_verify_type | final_verify_channel | linked | failed | dirty
var inFlightReq = null; // null | "get_types" | "verify_type" | "get_channels" | "verify_channel" | "final_verify_type" | "final_verify_channel"
var pendingRelink = false;
var relinkGen = 0;

var dspRunning = true;
var srSupported = true;

var rtDict = null;
var rcDict = null;

var currentCtx = null;
var observerKey = "";
var obsLastValues = {};
var observers = [];

var targetType = null;
var targetChan = null;
var safeChannels = [];
var userSelectedTapId = null;
var pendingTapId = null;

var warmupTask = null;
var debounceTask = null;
var timeoutTask = null;

function ensureDicts() {
    if (!rtDict) {
        rtDict = new Dict();
    }
    if (!rcDict) {
        rcDict = new Dict();
    }
}

function unwrapVal(v) {
    if (v && typeof v === "object" && typeof v.length === "number") {
        return v.length > 0 ? v[0] : "";
    }
    return v;
}

function getIds(api, prop) {
    var raw = api.get(prop);
    var out = [];
    var i;
    if (!raw || typeof raw.length !== "number") {
        return out;
    }
    for (i = 0; i < raw.length - 1; i++) {
        if (raw[i] === "id") {
            if (String(raw[i + 1]) !== "0") {
                out.push(raw[i + 1]);
            }
            i++;
        }
    }
    return out;
}

function setStatus(text) {
    outlet(3, "status", "set", text);
}

function setTapMenu(items, selectedIdx) {
    var i;
    outlet(3, "tap_menu", "clear");
    for (i = 0; i < items.length; i++) {
        outlet(3, "tap_menu", "append", items[i].menuLabel);
    }
    if (items.length > 0 && selectedIdx >= 0 && selectedIdx < items.length) {
        outlet(3, "tap_menu", "set", selectedIdx);
    }
}

function cancelTask(taskObj) {
    if (taskObj) {
        taskObj.cancel();
    }
    return null;
}

function clearObservers() {
    var i;
    for (i = 0; i < observers.length; i++) {
        try {
            observers[i].property = "";
        } catch (e) {
            // ignore teardown error
        }
    }
    observers = [];
    observerKey = "";
    obsLastValues = {};
}

function serializeNotifyVal(args) {
    var i;
    var parts = [];
    for (i = 0; i < args.length; i++) {
        parts.push(String(args[i]));
    }
    return parts.join("|");
}

function invalidateForRelink(statusText) {
    warmupTask = cancelTask(warmupTask);
    outlet(2, 0);
    if (statusText) {
        setStatus(statusText);
    }
    if (inFlightReq !== null) {
        pendingRelink = true;
        return;
    }
    state = "dirty";
    debounceTask = cancelTask(debounceTask);
    debounceTask = new Task(function () {
        debounceTask = null;
        startRelink(userSelectedTapId);
    });
    debounceTask.schedule(DEBOUNCE_MS);
}

function makeObserverCallback(key, isRouteProp) {
    return function (args) {
        var serialized;
        if (!args || args.length < 1 || args[0] === "id") {
            return;
        }
        serialized = serializeNotifyVal(args);
        // Ignore initial subscription callback (store snapshot only)
        if (!obsLastValues.hasOwnProperty(key)) {
            obsLastValues[key] = serialized;
            return;
        }
        // Ignore unchanged values
        if (obsLastValues[key] === serialized) {
            return;
        }
        obsLastValues[key] = serialized;

        // Ignore our own writes while actively negotiating a route
        if (
            isRouteProp &&
            (state === "verify_type" ||
                state === "verify_channel" ||
                state === "final_verify_type" ||
                state === "final_verify_channel")
        ) {
            return;
        }

        invalidateForRelink("RELINKING...");
    };
}

function addObserver(pathOrId, propName, isRouteProp) {
    var key = pathOrId + ":" + propName;
    var obs;
    try {
        obs = new LiveAPI(makeObserverCallback(key, isRouteProp), pathOrId);
        if (obs && String(obs.id) !== "0") {
            obs.property = propName;
            observers.push(obs);
        }
    } catch (e) {
        // ignore unsupported observation on specific Live object
    }
}

function setupObservers(ctx) {
    var newKey;
    if (!ctx) {
        clearObservers();
        return;
    }
    newKey = String(ctx.trackId) + "|" + String(ctx.parentId || "") + "|" + String(ctx.ioId);
    if (newKey === observerKey && observers.length > 0) {
        return;
    }
    clearObservers();
    observerKey = newKey;
    addObserver("id " + ctx.trackId, "name", false);
    addObserver("id " + ctx.trackId, "devices", false);
    if (ctx.parentId && String(ctx.parentId) !== String(ctx.trackId)) {
        addObserver("id " + ctx.parentId, "devices", false);
    }
    addObserver("id " + ctx.ioId, "available_routing_types", true);
    addObserver("id " + ctx.ioId, "routing_type", true);
    addObserver("id " + ctx.ioId, "routing_channel", true);
}

function countChainLabelMatches(containerApi, targetLabel, depth) {
    var devIds;
    var i;
    var dApi;
    var rackName;
    var chainIds;
    var j;
    var cApi;
    var chainName;
    var count = 0;

    if (!containerApi || depth > 4) {
        return 0;
    }
    devIds = getIds(containerApi, "devices");
    for (i = 0; i < devIds.length; i++) {
        dApi = new LiveAPI("id " + devIds[i]);
        if (!dApi || String(dApi.id) === "0") {
            continue;
        }
        if (dApi.type === "RackDevice") {
            rackName = String(unwrapVal(dApi.get("name")));
            chainIds = getIds(dApi, "chains");
            for (j = 0; j < chainIds.length; j++) {
                cApi = new LiveAPI("id " + chainIds[j]);
                if (!cApi || String(cApi.id) === "0") {
                    continue;
                }
                chainName = String(unwrapVal(cApi.get("name")));
                if ((rackName + " | " + chainName + " | Pre FX") === targetLabel) {
                    count++;
                }
                count += countChainLabelMatches(cApi, targetLabel, depth + 1);
            }
        }
    }
    return count;
}

function resolveContext() {
    var dev = new LiveAPI("this_device");
    var devId;
    var inCount;
    var ioApi;
    var ioId;
    var cur;
    var parentIds;
    var immediateParentId = null;
    var trackApi = null;
    var rackChain = null;
    var chainApi;
    var chainName;
    var rackParentIds;
    var rackApi;
    var rackName;
    var hops;
    var trackName;

    if (!dev || String(dev.id) === "0") {
        return { error: "NO DEVICE" };
    }
    devId = dev.id;

    inCount = Number(dev.getcount("audio_inputs"));
    if (isNaN(inCount) || inCount < 2) {
        return { error: "NO AUX IN" };
    }

    ioApi = new LiveAPI("this_device audio_inputs 1");
    if (!ioApi || String(ioApi.id) === "0") {
        return { error: "NO AUX IN" };
    }
    ioId = ioApi.id;

    cur = dev;
    for (hops = 0; hops < 8; hops++) {
        parentIds = getIds(cur, "canonical_parent");
        if (parentIds.length < 1) {
            break;
        }
        cur = new LiveAPI("id " + parentIds[0]);
        if (!cur || String(cur.id) === "0") {
            break;
        }
        if (hops === 0) {
            immediateParentId = cur.id;
        }
        if (cur.type === "Chain" && !rackChain) {
            chainApi = cur;
            chainName = String(unwrapVal(chainApi.get("name")));
            rackParentIds = getIds(chainApi, "canonical_parent");
            if (rackParentIds.length > 0) {
                rackApi = new LiveAPI("id " + rackParentIds[0]);
                if (rackApi && String(rackApi.id) !== "0") {
                    rackName = String(unwrapVal(rackApi.get("name")));
                    rackChain = { rackName: rackName, chainName: chainName };
                }
            }
        }
        if (cur.type === "Track") {
            trackApi = cur;
            break;
        }
    }

    if (!trackApi) {
        return { error: "NO TRACK" };
    }

    trackName = String(unwrapVal(trackApi.get("name")));
    if (!trackName || trackName.length === 0) {
        return { error: "NO TRACK NAME" };
    }

    return {
        devId: devId,
        ioId: ioId,
        parentId: immediateParentId,
        trackId: trackApi.id,
        trackName: trackName,
        rackChain: rackChain
    };
}

function countTrackNameMatches(trackName) {
    var song = new LiveAPI("live_set");
    var count = 0;
    var groups = ["tracks", "return_tracks"];
    var g;
    var ids;
    var i;
    var tApi;
    var master;

    if (!song || String(song.id) === "0") {
        return 0;
    }

    for (g = 0; g < groups.length; g++) {
        ids = getIds(song, groups[g]);
        for (i = 0; i < ids.length; i++) {
            tApi = new LiveAPI("id " + ids[i]);
            if (tApi && String(tApi.id) !== "0" && String(unwrapVal(tApi.get("name"))) === trackName) {
                count++;
            }
        }
    }

    master = new LiveAPI("live_set master_track");
    if (master && String(master.id) !== "0" && String(unwrapVal(master.get("name"))) === trackName) {
        count++;
    }

    return count;
}

function armTimeout() {
    var expectedGen = relinkGen;
    var expectedReq = inFlightReq;
    timeoutTask = cancelTask(timeoutTask);
    timeoutTask = new Task(function () {
        if (expectedGen !== relinkGen || inFlightReq !== expectedReq) {
            return;
        }
        timeoutTask = null;
        inFlightReq = null;
        if (pendingRelink) {
            pendingRelink = false;
            startRelink(userSelectedTapId);
        } else {
            fail("ROUTE TIMEOUT");
        }
    });
    timeoutTask.schedule(REQUEST_TIMEOUT_MS);
}

function clearInFlight() {
    inFlightReq = null;
    timeoutTask = cancelTask(timeoutTask);
}

function consumePendingRelink() {
    if (pendingRelink) {
        pendingRelink = false;
        startRelink(userSelectedTapId);
        return true;
    }
    return false;
}

function fail(statusText, menuLabel) {
    clearInFlight();
    warmupTask = cancelTask(warmupTask);
    pendingRelink = false;
    state = "failed";
    targetType = null;
    targetChan = null;
    safeChannels = [];
    setTapMenu([{ menuLabel: menuLabel || ("Auto: " + statusText), entry: null }], 0);
    setStatus(statusText);
    outlet(2, 0);
}

function parseDictObj(dictName) {
    var d = new Dict(dictName);
    var raw = d.stringify();
    return JSON.parse(raw);
}

function strictSameId(a, b) {
    if (a === undefined || b === undefined || a === null || b === null) {
        return false;
    }
    return a === b && typeof a === typeof b;
}

function shortTapLabel(displayName) {
    var parts;
    if (!displayName) {
        return "";
    }
    parts = String(displayName).split(" | ");
    if (parts.length >= 3 && parts[parts.length - 1] === "Pre FX") {
        return parts[parts.length - 2] + " Pre";
    }
    return String(displayName);
}

function beginWarmupOrWaitDsp() {
    var expectedGen;
    warmupTask = cancelTask(warmupTask);
    outlet(2, 0);

    if (!srSupported) {
        state = "wait_dsp";
        setStatus("UNSUPP SR");
        return;
    }
    if (!dspRunning) {
        state = "wait_dsp";
        setStatus("DSP OFF");
        return;
    }

    state = "warming";
    setStatus("WARMING...");
    expectedGen = relinkGen;
    warmupTask = new Task(function () {
        if (expectedGen !== relinkGen || state !== "warming") {
            return;
        }
        warmupTask = null;
        if (!srSupported) {
            state = "wait_dsp";
            setStatus("UNSUPP SR");
            outlet(2, 0);
            return;
        }
        if (!dspRunning) {
            state = "wait_dsp";
            setStatus("DSP OFF");
            outlet(2, 0);
            return;
        }
        // Final live readback before asserting pre_valid = 1
        state = "final_verify_type";
        inFlightReq = "final_verify_type";
        armTimeout();
        outlet(1, "id", Number(currentCtx.ioId));
        outlet(0, "get", "routing_type");
    });
    warmupTask.schedule(WARMUP_MS);
}

function startRelink(preferredTapId) {
    var ctx;
    var nameCount;

    ensureDicts();
    warmupTask = cancelTask(warmupTask);
    debounceTask = cancelTask(debounceTask);
    pendingTapId = preferredTapId !== undefined ? preferredTapId : null;
    outlet(2, 0);

    // Serialize LiveAPI dictionary requests: queue if one is already in flight
    if (inFlightReq !== null) {
        pendingRelink = true;
        setStatus("LINKING...");
        return;
    }

    pendingRelink = false;
    relinkGen++;
    targetType = null;
    targetChan = null;
    safeChannels = [];
    setStatus("LINKING...");

    ctx = resolveContext();
    if (ctx.error) {
        currentCtx = null;
        clearObservers();
        fail(ctx.error);
        return;
    }

    currentCtx = ctx;
    setupObservers(ctx);

    nameCount = countTrackNameMatches(ctx.trackName);
    if (nameCount > 1) {
        fail("DUP TRACK NAME", "Auto: (Rename Track)");
        return;
    }

    state = "wait_types";
    inFlightReq = "get_types";
    armTimeout();
    outlet(1, "id", Number(ctx.ioId));
    outlet(0, "get", "available_routing_types");
}

function init() {
    userSelectedTapId = null;
    startRelink(null);
}

function relink() {
    startRelink(userSelectedTapId);
}

function tap_index(idx) {
    var i = Number(idx);
    var item;
    if (isNaN(i) || i < 0 || i >= safeChannels.length) {
        return;
    }
    item = safeChannels[i];
    if (!item || !item.entry) {
        return;
    }
    userSelectedTapId = item.entry.identifier;
    startRelink(userSelectedTapId);
}

function dsp_state(val) {
    var running = Number(val) === 1;
    if (running === dspRunning) {
        return;
    }
    dspRunning = running;
    if (!running) {
        warmupTask = cancelTask(warmupTask);
        outlet(2, 0);
        if (state === "linked" || state === "warming" || state === "wait_dsp") {
            state = "wait_dsp";
            setStatus("DSP OFF");
        }
    } else if (state === "wait_dsp" && targetType && targetChan && currentCtx) {
        beginWarmupOrWaitDsp();
    }
}

function sr_info(supportedVal) {
    var supported = Number(supportedVal) === 1;
    srSupported = supported;
    if (state === "linked" || state === "warming" || state === "wait_dsp") {
        if (targetType && targetChan && currentCtx) {
            beginWarmupOrWaitDsp();
        } else {
            outlet(2, 0);
            setStatus(supported ? "NO PRE TAP" : "UNSUPP SR");
        }
    }
}

function available_routing_types(sym, dictName) {
    var parsed;
    var list;
    var matches = [];
    var i;
    var entry;

    if (inFlightReq !== "get_types") {
        return;
    }
    clearInFlight();
    if (consumePendingRelink()) {
        return;
    }
    if (state !== "wait_types" || sym !== "dictionary" || !currentCtx) {
        return;
    }

    try {
        parsed = parseDictObj(dictName);
    } catch (e) {
        fail("ROUTE ERR");
        return;
    }

    list = parsed && parsed.available_routing_types ? parsed.available_routing_types : [];
    for (i = 0; i < list.length; i++) {
        entry = list[i];
        if (entry && String(entry.display_name) === currentCtx.trackName) {
            matches.push(entry);
        }
    }

    if (matches.length === 0) {
        fail("NO PRE TAP");
        return;
    }
    if (matches.length > 1) {
        fail("DUP TRACK NAME", "Auto: (Rename Track)");
        return;
    }

    targetType = matches[0];
    rtDict.parse(JSON.stringify(targetType));
    state = "verify_type";
    inFlightReq = "verify_type";
    armTimeout();
    outlet(0, "set", "routing_type", "dictionary", rtDict.name);
    outlet(0, "get", "routing_type");
}

function routing_type(sym, dictName) {
    var parsed;
    var actual;
    var req = inFlightReq;

    if (req !== "verify_type" && req !== "final_verify_type") {
        return;
    }
    clearInFlight();
    if (consumePendingRelink()) {
        return;
    }
    if (sym !== "dictionary" || !targetType) {
        return;
    }

    try {
        parsed = parseDictObj(dictName);
    } catch (e) {
        fail("ROUTE FAILED");
        return;
    }

    actual = parsed && parsed.routing_type ? parsed.routing_type : parsed;
    if (!actual || !strictSameId(actual.identifier, targetType.identifier)) {
        fail("ROUTE FAILED");
        return;
    }

    if (req === "final_verify_type") {
        state = "final_verify_channel";
        inFlightReq = "final_verify_channel";
        armTimeout();
        outlet(0, "get", "routing_channel");
        return;
    }

    state = "wait_channels";
    inFlightReq = "get_channels";
    armTimeout();
    outlet(0, "get", "available_routing_channels");
}

function available_routing_channels(sym, dictName) {
    var parsed;
    var list;
    var i;
    var entry;
    var dn;
    var autoMatches = [];
    var trackPreMatches = [];
    var expectedAutoName;
    var trackApi;
    var chainCount = 1;
    var menuItems = [];
    var chosenIdx = -1;
    var chosenItem = null;

    if (inFlightReq !== "get_channels") {
        return;
    }
    clearInFlight();
    if (consumePendingRelink()) {
        return;
    }
    if (state !== "wait_channels" || sym !== "dictionary" || !currentCtx) {
        return;
    }

    try {
        parsed = parseDictObj(dictName);
    } catch (e) {
        fail("TAP ERR");
        return;
    }

    list = parsed && parsed.available_routing_channels ? parsed.available_routing_channels : [];
    expectedAutoName = currentCtx.rackChain
        ? (currentCtx.rackChain.rackName + " | " + currentCtx.rackChain.chainName + " | Pre FX")
        : "Pre FX";

    // Guard against homonymous Rack/Chain names on the same track
    if (currentCtx.rackChain) {
        trackApi = new LiveAPI("id " + currentCtx.trackId);
        chainCount = countChainLabelMatches(trackApi, expectedAutoName, 0);
        if (chainCount > 1) {
            fail("DUP CHAIN NAME", "Auto: (Rename Chain)");
            return;
        }
    }

    for (i = 0; i < list.length; i++) {
        entry = list[i];
        if (!entry || !entry.display_name) {
            continue;
        }
        dn = String(entry.display_name);

        // Strictly forbid track-level Post FX / Post Mixer (feedback loop)
        if (dn === "Post FX" || dn === "Post Mixer") {
            continue;
        }

        if (dn === expectedAutoName) {
            autoMatches.push(entry);
        } else if (currentCtx.rackChain && dn === "Pre FX") {
            trackPreMatches.push(entry);
        }
    }

    if (autoMatches.length === 1) {
        menuItems.push({ menuLabel: expectedAutoName, entry: autoMatches[0] });
    } else {
        menuItems.push({ menuLabel: "Auto: (No Safe Tap)", entry: null });
    }

    if (currentCtx.rackChain && trackPreMatches.length === 1) {
        menuItems.push({ menuLabel: "Track Pre FX (manual)", entry: trackPreMatches[0] });
    }

    safeChannels = menuItems;

    // Respect explicit user choice by exact identifier if still present and safe
    if (pendingTapId !== null) {
        for (i = 0; i < safeChannels.length; i++) {
            if (safeChannels[i].entry && strictSameId(safeChannels[i].entry.identifier, pendingTapId)) {
                chosenIdx = i;
                chosenItem = safeChannels[i];
                break;
            }
        }
    }

    if (!chosenItem && autoMatches.length === 1) {
        chosenIdx = 0;
        chosenItem = safeChannels[0];
    }

    if (!chosenItem) {
        warmupTask = cancelTask(warmupTask);
        state = "failed";
        targetChan = null;
        setTapMenu(safeChannels, 0);
        setStatus("NO PRE TAP");
        outlet(2, 0);
        return;
    }

    setTapMenu(safeChannels, chosenIdx);
    targetChan = chosenItem.entry;
    rcDict.parse(JSON.stringify(targetChan));
    state = "verify_channel";
    inFlightReq = "verify_channel";
    armTimeout();
    outlet(0, "set", "routing_channel", "dictionary", rcDict.name);
    outlet(0, "get", "routing_channel");
}

function routing_channel(sym, dictName) {
    var parsed;
    var actual;
    var req = inFlightReq;

    if (req !== "verify_channel" && req !== "final_verify_channel") {
        return;
    }
    clearInFlight();
    if (consumePendingRelink()) {
        return;
    }
    if (sym !== "dictionary" || !targetChan) {
        return;
    }

    try {
        parsed = parseDictObj(dictName);
    } catch (e) {
        fail("TAP FAILED");
        return;
    }

    actual = parsed && parsed.routing_channel ? parsed.routing_channel : parsed;
    if (!actual || !strictSameId(actual.identifier, targetChan.identifier)) {
        fail("TAP FAILED");
        return;
    }

    if (req === "final_verify_channel") {
        if (!srSupported) {
            state = "wait_dsp";
            setStatus("UNSUPP SR");
            outlet(2, 0);
            return;
        }
        if (!dspRunning) {
            state = "wait_dsp";
            setStatus("DSP OFF");
            outlet(2, 0);
            return;
        }
        state = "linked";
        setStatus("LINKED: " + shortTapLabel(targetChan.display_name));
        outlet(2, 1);
        return;
    }

    beginWarmupOrWaitDsp();
}

function notifydeleted() {
    clearInFlight();
    warmupTask = cancelTask(warmupTask);
    debounceTask = cancelTask(debounceTask);
    clearObservers();
}
