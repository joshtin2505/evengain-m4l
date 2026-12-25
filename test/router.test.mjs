import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const routerSrc = fs.readFileSync(path.join(__dirname, "..", "evengain_router.js"), "utf8");

function createHarness(scene) {
  const dicts = new Map();
  let nextDictId = 1;
  const tasks = [];
  const outletLog = [];
  const ioLog = [];
  const observers = [];
  let activeIoId = null;

  class MockDict {
    constructor(name) {
      this.name = name !== undefined ? String(name) : `u_mock_${nextDictId++}`;
      if (!dicts.has(this.name)) {
        dicts.set(this.name, "{}");
      }
    }
    parse(jsonStr) {
      dicts.set(this.name, jsonStr);
    }
    stringify() {
      return dicts.get(this.name) || "{}";
    }
  }

  class MockTask {
    constructor(fn) {
      this.fn = fn;
      this.cancelled = false;
      this.delay = null;
      tasks.push(this);
    }
    schedule(ms) {
      this.delay = ms;
    }
    cancel() {
      this.cancelled = true;
    }
  }

  const objectsById = new Map();
  for (const [id, obj] of Object.entries(scene.objects)) {
    objectsById.set(String(id), obj);
  }

  function resolvePath(spec) {
    if (spec.startsWith("id ")) {
      const id = spec.slice(3).trim();
      return objectsById.has(id) ? { id, obj: objectsById.get(id) } : null;
    }
    const id = scene.paths[spec];
    if (id === undefined || !objectsById.has(String(id))) {
      return null;
    }
    return { id: String(id), obj: objectsById.get(String(id)) };
  }

  class MockLiveAPI {
    constructor(cbOrPath, maybePath) {
      let cb = null;
      let spec = cbOrPath;
      if (typeof cbOrPath === "function") {
        cb = cbOrPath;
        spec = maybePath;
      }
      const found = resolvePath(spec);
      this.id = found ? Number(found.id) : 0;
      this.type = found ? found.obj.type : "";
      this._obj = found ? found.obj : null;
      this._cb = cb;
      this._property = "";
      if (cb) {
        observers.push(this);
      }
    }
    get property() {
      return this._property;
    }
    set property(val) {
      this._property = val;
      if (val && this._cb && scene.fireInitialObserver) {
        this._cb([val, "initial"]);
      }
    }
    get(prop) {
      if (!this._obj) return [];
      const v = this._obj[prop];
      return v !== undefined ? v : [];
    }
    getcount(prop) {
      if (!this._obj) return 0;
      return this._obj[`${prop}_count`] ?? 0;
    }
  }

  function sendDict(fnName, payload) {
    const d = new MockDict();
    d.parse(JSON.stringify(payload));
    sandbox[fnName]("dictionary", d.name);
  }

  function handleOutlet(outIdx, ...args) {
    outletLog.push({ outIdx, args });
    if (outIdx === 1 && args[0] === "id") {
      activeIoId = String(args[1]);
    }
    if (outIdx === 0) {
      ioLog.push({ activeIoId, args });
      if (scene.autoRespond !== false) {
        const ioObj = objectsById.get(activeIoId);
        if (args[0] === "get" && args[1] === "available_routing_types") {
          sendDict("available_routing_types", {
            available_routing_types: ioObj.available_routing_types || [],
          });
        } else if (args[0] === "set" && args[1] === "routing_type") {
          const entry = JSON.parse(dicts.get(args[3]));
          ioObj.current_routing_type = scene.rejectTypeSet
            ? { identifier: "rejected", display_name: "No Output" }
            : entry;
        } else if (args[0] === "get" && args[1] === "routing_type") {
          sendDict("routing_type", { routing_type: ioObj.current_routing_type });
        } else if (args[0] === "get" && args[1] === "available_routing_channels") {
          sendDict("available_routing_channels", {
            available_routing_channels: ioObj.available_routing_channels || [],
          });
        } else if (args[0] === "set" && args[1] === "routing_channel") {
          const entry = JSON.parse(dicts.get(args[3]));
          ioObj.current_routing_channel = scene.rejectChanSet
            ? { identifier: "rejected", display_name: "None" }
            : entry;
        } else if (args[0] === "get" && args[1] === "routing_channel") {
          sendDict("routing_channel", { routing_channel: ioObj.current_routing_channel });
        }
      }
    }
  }

  const sandbox = {
    Dict: MockDict,
    Task: MockTask,
    LiveAPI: MockLiveAPI,
    outlet: handleOutlet,
    autowatch: 0,
    inlets: 0,
    outlets: 0,
  };
  vm.runInNewContext(routerSrc, sandbox, { filename: "evengain_router.js" });

  const lastPreValid = () => {
    const pv = outletLog.filter((e) => e.outIdx === 2);
    return pv.length ? pv[pv.length - 1].args[0] : null;
  };
  const lastStatus = () => {
    const st = outletLog.filter((e) => e.outIdx === 3 && e.args[0] === "status");
    return st.length ? st[st.length - 1].args[2] : null;
  };
  const lastMenuItems = () => {
    let items = [];
    for (const e of outletLog) {
      if (e.outIdx !== 3 || e.args[0] !== "tap_menu") continue;
      if (e.args[1] === "clear") items = [];
      if (e.args[1] === "append") items.push(e.args[2]);
    }
    return items;
  };
  const runPendingTasks = (delayMs = null) => {
    const batch = tasks.filter((t) => !t.cancelled && (delayMs === null || t.delay === delayMs));
    for (const t of batch) {
      t.cancelled = true;
      t.fn();
    }
  };
  const triggerObserver = (objId, propName, value = "changed") => {
    for (const o of observers) {
      if (String(o.id) === String(objId) && o.property === propName) {
        o._cb([propName, value]);
      }
    }
  };

  return {
    sandbox,
    outletLog,
    ioLog,
    sendDict,
    lastPreValid,
    lastStatus,
    lastMenuItems,
    runPendingTasks,
    triggerObserver,
    tasks,
  };
}

function baseTrackScene(overrides = {}) {
  const objects = {
    1: { type: "Song", tracks: ["id", 10], return_tracks: [] },
    2: { type: "Track", name: ["Master"] },
    10: { type: "Track", name: ["Vocals"], devices: ["id", 101, "id", 102, "id", 100] },
    100: { type: "MaxDevice", name: ["EvenGain"], canonical_parent: ["id", 10], audio_inputs_count: 2 },
    101: { type: "Device", name: ["EQ Eight"] },
    102: { type: "Device", name: ["EQ Eight"] },
    200: {
      type: "DeviceIO",
      available_routing_types: [
        { identifier: "type_vocals", display_name: "Vocals" },
        { identifier: "type_other", display_name: "Guitar" },
      ],
      available_routing_channels: [
        { identifier: "ch_pre", display_name: "Pre FX" },
        { identifier: "ch_eq1", display_name: "EQ Eight | Post FX" },
        { identifier: "ch_post", display_name: "Post FX" },
        { identifier: "ch_mixer", display_name: "Post Mixer" },
      ],
    },
    ...(overrides.objects || {}),
  };
  const paths = {
    live_set: 1,
    "live_set master_track": 2,
    this_device: 100,
    "this_device audio_inputs 1": 200,
    ...(overrides.paths || {}),
  };
  return { objects, paths, ...overrides };
}

test("Audio track auto-links to own Pre FX, omits device/Post taps, and final-verifies before LINKED", () => {
  const h = createHarness(baseTrackScene());
  h.sandbox.init();

  assert.equal(h.lastPreValid(), 0);
  assert.equal(h.lastStatus(), "WARMING...");
  assert.deepEqual(h.lastMenuItems(), ["Pre FX"]);

  h.runPendingTasks(420);
  assert.equal(h.lastPreValid(), 1);
  assert.equal(h.lastStatus(), "LINKED: Pre FX");
});

test("Initial observer callbacks and unchanged values do NOT cause relink loops", () => {
  const h = createHarness(baseTrackScene({ fireInitialObserver: true }));
  h.sandbox.init();

  assert.equal(h.lastStatus(), "WARMING...");
  // Sending same "initial" value again must not cancel warmup
  h.triggerObserver(10, "name", "initial");
  h.runPendingTasks(420);
  assert.equal(h.lastPreValid(), 1);
  assert.equal(h.lastStatus(), "LINKED: Pre FX");
});

test("External route change during warmup immediately cancels timer and never emits pre_valid=1", () => {
  const scene = baseTrackScene();
  const h = createHarness(scene);
  h.sandbox.init();
  assert.equal(h.lastStatus(), "WARMING...");

  // Simulate user changing routing_type externally before warmup completes
  scene.objects[200].current_routing_type = { identifier: "type_other", display_name: "Guitar" };
  h.triggerObserver(200, "routing_type", "type_other");

  assert.equal(h.lastPreValid(), 0);
  h.runPendingTasks(420);
  assert.equal(h.lastPreValid(), 0, "Stale warmup timer must not fire after external route change");
});

test("Serialized relink discards stale same-selector reply from an earlier request", () => {
  const h = createHarness(baseTrackScene({ autoRespond: false }));
  h.sandbox.init(); // gen 1, inFlightReq = get_types
  h.sandbox.relink(); // queued pendingRelink = true

  // Late response from gen 1 arrives -> must be consumed/discarded and trigger fresh gen 2 instead of advancing
  h.sendDict("available_routing_types", {
    available_routing_types: [{ identifier: "type_other", display_name: "Guitar" }],
  });
  assert.equal(h.lastPreValid(), 0);
  assert.equal(h.lastStatus(), "LINKING...");
  const getTypeCalls = h.ioLog.filter((e) => e.args[0] === "get" && e.args[1] === "available_routing_types");
  assert.equal(getTypeCalls.length, 2, "Must issue a fresh get_types after discarding stale response");
});

test("Full-Set duplicate track names fail closed with DUP TRACK NAME", () => {
  const scene = baseTrackScene();
  scene.objects[1].tracks = ["id", 10, "id", 11];
  scene.objects[11] = { type: "Track", name: ["Vocals"], devices: [] };

  const h = createHarness(scene);
  h.sandbox.init();
  assert.equal(h.lastPreValid(), 0);
  assert.equal(h.lastStatus(), "DUP TRACK NAME");
  assert.equal(h.ioLog.length, 0);
});

test("Device with fewer than 2 audio_inputs fails safely with NO AUX IN", () => {
  const scene = baseTrackScene();
  scene.objects[100].audio_inputs_count = 1;

  const h = createHarness(scene);
  h.sandbox.init();
  assert.equal(h.lastPreValid(), 0);
  assert.equal(h.lastStatus(), "NO AUX IN");
});

test("Readback mismatch on routing_type or routing_channel keeps Match at unity", () => {
  const h1 = createHarness(baseTrackScene({ rejectTypeSet: true }));
  h1.sandbox.init();
  assert.equal(h1.lastPreValid(), 0);
  assert.equal(h1.lastStatus(), "ROUTE FAILED");

  const h2 = createHarness(baseTrackScene({ rejectChanSet: true }));
  h2.sandbox.init();
  assert.equal(h2.lastPreValid(), 0);
  assert.equal(h2.lastStatus(), "TAP FAILED");
});

test("Audio Effect Rack requires unique chain Pre FX tap and rejects homonymous chains", () => {
  const scene = baseTrackScene({
    objects: {
      1: { type: "Song", tracks: ["id", 10], return_tracks: [] },
      2: { type: "Track", name: ["Master"] },
      10: { type: "Track", name: ["Vocals"], devices: ["id", 50] },
      50: { type: "RackDevice", name: ["Vocal Rack"], canonical_parent: ["id", 10], chains: ["id", 51] },
      51: { type: "Chain", name: ["Chain 1"], canonical_parent: ["id", 50], devices: ["id", 100] },
      100: { type: "MaxDevice", name: ["EvenGain"], canonical_parent: ["id", 51], audio_inputs_count: 2 },
      200: {
        type: "DeviceIO",
        available_routing_types: [{ identifier: "type_vocals", display_name: "Vocals" }],
        available_routing_channels: [
          { identifier: "ch_track_pre", display_name: "Pre FX" },
          { identifier: "ch_chain_pre", display_name: "Vocal Rack | Chain 1 | Pre FX" },
        ],
      },
    },
  });

  const h = createHarness(scene);
  h.sandbox.init();
  h.runPendingTasks(420);
  assert.equal(h.lastPreValid(), 1);
  assert.equal(h.lastStatus(), "LINKED: Chain 1 Pre");
  assert.deepEqual(h.lastMenuItems(), ["Vocal Rack | Chain 1 | Pre FX", "Track Pre FX (manual)"]);

  // Duplicate chain label on same track -> fail closed with DUP CHAIN NAME
  scene.objects[50].chains = ["id", 51, "id", 52];
  scene.objects[52] = { type: "Chain", name: ["Chain 1"], canonical_parent: ["id", 50], devices: [] };
  const hDup = createHarness(scene);
  hDup.sandbox.init();
  assert.equal(hDup.lastPreValid(), 0);
  assert.equal(hDup.lastStatus(), "DUP CHAIN NAME");

  // Single chain but missing chain Pre FX tap -> fail auto-Match, allow manual Track Pre FX
  scene.objects[50].chains = ["id", 51];
  scene.objects[200].available_routing_channels = [{ identifier: "ch_track_pre", display_name: "Pre FX" }];
  const hMiss = createHarness(scene);
  hMiss.sandbox.init();
  assert.equal(hMiss.lastPreValid(), 0);
  assert.equal(hMiss.lastStatus(), "NO PRE TAP");
  assert.deepEqual(hMiss.lastMenuItems(), ["Auto: (No Safe Tap)", "Track Pre FX (manual)"]);

  hMiss.sandbox.tap_index(1);
  hMiss.runPendingTasks(420);
  assert.equal(hMiss.lastPreValid(), 1);
  assert.equal(hMiss.lastStatus(), "LINKED: Pre FX");
});

test("DSP off and unsupported sample rate hold Match safely at unity", () => {
  const h = createHarness(baseTrackScene());
  h.sandbox.init();
  h.runPendingTasks(420);
  assert.equal(h.lastPreValid(), 1);

  h.sandbox.dsp_state(0);
  assert.equal(h.lastPreValid(), 0);
  assert.equal(h.lastStatus(), "DSP OFF");

  h.sandbox.dsp_state(1);
  assert.equal(h.lastStatus(), "WARMING...");
  h.runPendingTasks(420);
  assert.equal(h.lastPreValid(), 1);

  h.sandbox.sr_info(0);
  assert.equal(h.lastPreValid(), 0);
  assert.equal(h.lastStatus(), "UNSUPP SR");
  h.runPendingTasks(420);
  assert.equal(h.lastPreValid(), 0);

  h.sandbox.sr_info(1);
  assert.equal(h.lastStatus(), "WARMING...");
  h.runPendingTasks(420);
  assert.equal(h.lastPreValid(), 1);
});

test("Observer notification debounces relink instead of writing synchronously", () => {
  const h = createHarness(baseTrackScene({ fireInitialObserver: true }));
  h.sandbox.init();
  h.runPendingTasks(420);
  const countBefore = h.ioLog.length;

  h.triggerObserver(10, "name", "Lead Vocals");
  assert.equal(h.ioLog.length, countBefore, "Must not write synchronously inside observer callback");

  h.runPendingTasks(150);
  assert.ok(h.ioLog.length > countBefore, "Debounced task must trigger relink");
});
