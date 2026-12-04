package server

import (
	"bytes"
	"os/exec"
	"testing"

	"m31labs.dev/gosx/runtimetest"
)

func TestDevtoolsInspectorWave3ReplayWaterfallAndStudioCommitWithNode(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed; skipping JS Wave 3 runtime test")
	}

	script := `
const assert = require("assert");
const vm = require("vm");

function makeNode(tag) {
  const n = {
    tagName: String(tag || "DIV").toUpperCase(),
    id: "",
    className: "",
    textContent: "",
    value: "",
    checked: false,
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    parentNode: null,
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === "id") this.id = String(v);
    },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); c.parentNode = null; } },
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); },
    removeEventListener() {},
    contains(target) {
      if (target === this) return true;
      return this.children.some((c) => c.contains && c.contains(target));
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const attrMatch = sel.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
      const walk = (node) => {
        if (!node || !node.children) return;
        for (const ch of node.children) {
          if (attrMatch) {
            const val = ch.getAttribute && ch.getAttribute(attrMatch[1]);
            if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) out.push(ch);
          }
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
  };
  let html = "";
  Object.defineProperty(n, "innerHTML", {
    get() { return html; },
    set(v) { html = String(v); if (v === "") n.children = []; },
  });
  return n;
}

function findById(root, id) {
  if (!root) return null;
  if (root.id === id) return root;
  for (const ch of (root.children || [])) {
    const hit = findById(ch, id);
    if (hit) return hit;
  }
  return null;
}

function collectText(node) {
  if (!node) return "";
  let s = node.textContent || "";
  for (const ch of (node.children || [])) s += " " + collectText(ch);
  return s;
}

const head = makeNode("head");
const body = makeNode("body");
const docEl = makeNode("html");
docEl.appendChild(head);
docEl.appendChild(body);

const mount = makeNode("div");
mount.id = "scene-mount";
mount.setAttribute("data-gosx-scene3d-backend", "webgpu");
mount.setAttribute("data-gosx-source-file", "app/scene.gsx");
mount.__gosxScene3DState = {
  objects: new Map([
    ["hero-mesh", {
      id: "hero-mesh",
      kind: "sphere",
      visible: true,
      roughness: 0.4,
      metalness: 0.8,
      opacity: 1,
      emissive: 0,
      color: "#ffaa00",
      x: 1, y: 2, z: 3,
      wireframe: false,
      shaderBackend: "selena",
      customUniforms: { glow: 1.5 },
    }],
  ]),
  lights: new Map([
    ["key", { id: "key", kind: "directional", intensity: 2.0, color: "#ffffff", x: 5, y: 8, z: 4 }],
  ]),
  models: [],
  instancedMeshes: [],
  points: [],
  postEffects: [],
};
body.appendChild(mount);

const dispatched = [];
const fetchCalls = [];
let frameSeq = 100;

const sandbox = {
  window: null,
  addEventListener() {},
  removeEventListener() {},
  document: {
    head,
    body,
    documentElement: docEl,
    activeElement: null,
    createElement: makeNode,
    createDocumentFragment: () => makeNode("fragment"),
    getElementById: (id) => findById(docEl, id),
    querySelectorAll: (sel) => docEl.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  },
  performance: { now: () => 2000 },
  console: { info() {}, warn() {}, error() {}, debug() {} },
  setInterval: () => 1,
  clearInterval() {},
  setTimeout: (fn) => { fn(); return 1; },
  requestAnimationFrame: () => 1,
  cancelAnimationFrame() {},
  fetch: (url, opts) => {
    fetchCalls.push({ url, opts });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ ok: true, durationMs: 3.4 }),
    });
  },
};
sandbox.window = sandbox;
sandbox.__gosx_scene3d_debug = {
  listSurfaces: () => [{ id: "scene-mount", mountID: "scene-mount", component: "Scene3D" }],
  inspect: () => ({
    id: "scene-mount",
    mountID: "scene-mount",
    engineID: "eng-1",
    renderer: "webgpu",
    ready: true,
    frameTiming: {
      status: "ok",
      frameSeq,
      gpuMS: 4.25,
      cpuSubmitMS: 0.55,
      skinMS: 0.40,
      shadowMS: 1.10,
      mainMS: 2.15,
      tailMS: 0.60,
    },
    counts: { drawCalls: 12, meshObjects: 1, lights: 1 },
    gpuResources: { canvas: { width: 1280, height: 720 }, materials: 2, meshObjects: 1, worldObjects: 0 },
    diagnostics: [],
  }),
};
sandbox.__gosx = {
  scene3d: {
    dispatchCommands: (_m, cmds) => { dispatched.push(...cmds); return Promise.resolve({ applied: true }); },
  },
};

vm.runInNewContext(devtoolsSource, sandbox);
sandbox.__gosx_inspector.open();

// 1. Record 140 ticks and assert 128-tick ring buffer cap.
for (let i = 1; i <= 140; i++) {
  frameSeq = i;
  sandbox.__gosx_inspector.recordTick("scene-mount", {
    tick: i,
    gpuMS: 2.0 + (i % 5) * 0.1,
    passes: [
      { name: "shadow", kind: "shadow", startMS: 0, durationMS: 0.8 },
      { name: "main", kind: "render", startMS: 0.8, durationMS: 1.4 },
    ],
  });
}
const buf = sandbox.__gosx_inspector.state.replay.buffers["scene-mount"];
assert.strictEqual(buf.length, 128, "replay ring buffer must be capped at 128 ticks");
assert.strictEqual(buf[0].tick, 13, "oldest retained tick must be #13");
assert.strictEqual(buf[127].tick, 140, "newest retained tick must be #140");

// Seek to tick index 10 and verify replay pause + step + UI.
sandbox.__gosx_inspector.seekTick(10);
let panel = findById(docEl, "inspector-panel");
let panelText = collectText(panel);
assert.ok(panelText.includes("tick #23 (11/128 · max 128)"), "expected replay scrubber readout, got: " + panelText);
assert.ok(panelText.includes("PAUSED"), "expected PAUSED state after seeking");
assert.ok(panel.querySelectorAll('[data-inspector-replay-scrubber="true"]').length === 1, "expected scrubber range input");

// Step +1
const stepNextBtn = panel.querySelectorAll('[data-inspector-replay-step="next"]')[0];
stepNextBtn.listeners.click[0]({});
assert.ok(collectText(panel).includes("tick #24 (12/128 · max 128)"), "expected step +1 to advance tick");

// 2. Verify GPU pass timestamp waterfall bars.
const wf = panel.querySelectorAll('[data-inspector-waterfall="true"]')[0];
assert.ok(wf, "expected GPU pass waterfall container");
assert.ok(panel.querySelectorAll('[data-inspector-pass="shadow"]').length === 1, "expected shadow pass bar");
assert.ok(panel.querySelectorAll('[data-inspector-pass="main"]').length === 1, "expected main pass bar");
const shadowBar = panel.querySelectorAll('[data-inspector-pass="shadow"]')[0].children[1].children[0];
assert.ok(shadowBar.style.width && shadowBar.style.left !== undefined, "expected waterfall bar geometry styles");

// Also verify WebGPU pass timing fields from snap.frameTiming when live.
const liveBtn = panel.querySelectorAll('[data-inspector-replay-live="true"]')[0];
liveBtn.listeners.click[0]({});
panel = findById(docEl, "inspector-panel");
assert.ok(panel.querySelectorAll('[data-inspector-pass="skin"]').length === 1, "expected skin pass from live frameTiming");
assert.ok(panel.querySelectorAll('[data-inspector-pass="post/tail"]').length === 1, "expected post/tail pass from live frameTiming");

// 3. Verify live edits stage Vector3 & float values and commit to /gosx/dev/studio.
const vecX = panel.querySelectorAll('[data-inspector-vec3="position.x"]')[0];
assert.ok(vecX, "expected position.x vector3 input");
vecX.listeners.input[0]({ target: { value: "4.5" } });

const commitBtn = panel.querySelectorAll('[data-inspector-studio-commit="true"]')[0];
assert.ok(commitBtn, "expected commit button");

(async () => {
  await sandbox.__gosx_inspector.commitEdits();
  assert.strictEqual(fetchCalls.length, 1, "expected 1 fetch call to studio commit endpoint");
  assert.strictEqual(fetchCalls[0].url, "/gosx/dev/studio");
  assert.strictEqual(fetchCalls[0].opts.method, "POST");
  const sent = JSON.parse(fetchCalls[0].opts.body);
  assert.strictEqual(sent.file, "app/scene.gsx");
  assert.strictEqual(sent.nodeId, "hero-mesh");
  assert.strictEqual(sent.field, "position");
  assert.strictEqual(sent.kind, "vector3");
  assert.deepStrictEqual(sent.value, [4.5, 2, 3]);
  const statusEl = findById(docEl, "inspector-panel").querySelectorAll('[data-inspector-studio-status="true"]')[0];
  assert.ok(statusEl && statusEl.textContent.includes("committed 1 edit(s)"), "expected commit status message");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`

	fullScript := "const devtoolsSource = " + quoteJSString(string(runtimetest.ReadFile(t, "devtools_inspector.js"))) + ";\n" + script
	cmd := exec.Command(nodeBin, "-e", fullScript)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		t.Fatalf("node inspector wave3 runtime test failed: %v\n%s", err, out.String())
	}
}
