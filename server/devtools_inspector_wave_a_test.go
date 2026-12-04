package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"

	"m31labs.dev/gosx/runtimetest"
)

func TestDevtoolsInspectorWaveAFeaturesAndPerformance(t *testing.T) {
	app := newRuntimeTestApp(t)
	handler := app.Build()

	req := httptest.NewRequest(http.MethodGet, DevtoolsInspectorPath, nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}

	source, err := os.ReadFile("devtools_inspector.ts")
	if err != nil {
		t.Fatal(err)
	}
	body := string(source)
	// Implementation names live in the authored TypeScript; the served JS is minified.
	// Must NOT use backdrop-filter: blur over the 3D canvas.
	if strings.Contains(body, "backdrop-filter") {
		t.Fatalf("inspector CSS must not apply backdrop-filter blur over the 3D canvas")
	}

	// Must NOT render bare "(rAF)" placeholder without computing real rAF FPS.
	if strings.Contains(body, `fps.mode === "rAF" ? "(rAF)"`) {
		t.Fatalf("inspector WebGL FPS must measure frame-to-frame rAF FPS rather than displaying bare (rAF)")
	}
	for _, want := range []string{
		"requestAnimationFrame",
		"cullSurvivors",
		"frameTiming",
		"gpuMS",
		"gpuResources",
		"diagnostics",
		"__gosxScene3DState",
		"dispatchCommands",
		"toggleNodeVisibility",
		"toggleWireframeOverride",
		"toggleStatsHud",
		"buildMaterialControls",
		"roughness",
		"metalness",
		"customUniforms",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("inspector asset missing %q", want)
		}
	}
}

func TestServeDevtoolsInspectorExportedHandler(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, DevtoolsInspectorPath, nil)
	w := httptest.NewRecorder()
	ServeDevtoolsInspector(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}
	if !strings.Contains(w.Body.String(), "Inspector") {
		t.Fatalf("expected Inspector JS body, got %q", w.Body.String()[:min(len(w.Body.String()), 80)])
	}
}

func TestDevtoolsInspectorRuntimeBehaviorWithNode(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed; skipping JS runtime behavior test")
	}

	script := `
const assert = require("assert");
const fs = require("fs");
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
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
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
mount.setAttribute("data-gosx-scene3d-backend", "webgl");
mount.setAttribute("data-gosx-scene3d-cull-survivors", JSON.stringify({ rocks: { instanceCount: 100, survivors: 42 } }));
mount.__gosxScene3DState = {
  objects: new Map([
    ["hero-mesh", { id: "hero-mesh", kind: "sphere", visible: true, roughness: 0.4, metalness: 0.8, opacity: 1, emissive: 0, color: "#ffaa00", wireframe: false, shaderBackend: "selena", customUniforms: { glow: 1.5 } }],
  ]),
  lights: new Map([
    ["key", { id: "key", kind: "directional", intensity: 2.0, color: "#ffffff" }],
  ]),
  models: [],
  instancedMeshes: [],
  points: [],
  postEffects: [],
};
body.appendChild(mount);

const dispatched = [];
let rafCallbacks = [];
let nowMs = 1000;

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
  performance: { now: () => nowMs },
  console: { info() {}, warn() {}, error() {}, debug() {} },
  setInterval: () => 1,
  clearInterval() {},
  setTimeout: (fn) => { fn(); return 1; },
  requestAnimationFrame: (fn) => { rafCallbacks.push(fn); return rafCallbacks.length; },
  cancelAnimationFrame() {},
};
sandbox.window = sandbox;
sandbox.__gosx_scene3d_debug = {
  listSurfaces: () => [{ id: "scene-mount", mountID: "scene-mount", component: "Scene3D" }],
  inspect: () => ({
    id: "scene-mount",
    mountID: "scene-mount",
    engineID: "eng-1",
    renderer: "webgl",
    ready: true,
    frameTiming: { status: "ok", gpuMS: 1.75, cpuSubmitMS: 0.45, frameIntervalMS: 16.67 },
    counts: { drawCalls: 3, meshObjects: 1, lights: 1 },
    gpuResources: { canvas: { width: 1280, height: 720 }, materials: 2, meshObjects: 1, worldObjects: 0 },
    diagnostics: [{ severity: "warn", code: "scene.test.note", message: "Full diagnostic message here" }],
  }),
};
sandbox.__gosx_scene3d_telemetry = () => ({
  backend: "webgl",
  capabilityTier: "high",
  qualityFrameMs: 16.6,
  qualityDprCap: 2,
  qualityPostfxSuppressed: false,
  inViewport: true,
  dropped: 0,
  deviceMemory: 8,
  hardwareConcurrency: 8,
  cullSurvivors: { rocks: { instanceCount: 100, survivors: 42 } },
});
sandbox.__gosx = {
  scene3d: {
    dispatchCommands: (_m, cmds) => { dispatched.push(...cmds); return Promise.resolve({ applied: true }); },
  },
};

vm.runInNewContext(devtoolsSource, sandbox);
assert.strictEqual(sandbox.__gosx_scene3d_cull_telemetry, true);

// Drive two rAF ticks 16.67ms apart for WebGL FPS measurement.
sandbox.__gosx_inspector.open();
while (rafCallbacks.length && nowMs < 1060) {
  const cb = rafCallbacks.shift();
  nowMs += 16.6667;
  cb(nowMs);
}
sandbox.__gosx_inspector.render();

const panel = findById(docEl, "inspector-panel");
assert.ok(panel, "panel rendered");
const panelText = collectText(panel);
assert.ok(panelText.includes("60 fps (rAF)"), "expected measured WebGL rAF FPS, got: " + panelText);
assert.ok(panelText.includes("1.75 ms"), "expected gpuMS readout");
assert.ok(panelText.includes("42 / 100"), "expected cullSurvivors readout");
assert.ok(panelText.includes("1280×720"), "expected gpuResources canvas backing size");
assert.ok(panelText.includes("Full diagnostic message here"), "expected full diagnostic message");

// Trigger visibility toggle on hero-mesh.
const visBtn = panel.querySelectorAll('[data-inspector-vis="hero-mesh"]')[0];
assert.ok(visBtn, "visibility toggle present");
visBtn.listeners.click[0]({ stopPropagation() {} });
assert.ok(dispatched.some((c) => c.kind === 3 && c.objectId === "hero-mesh" && c.data.visible === false), "visibility command dispatched");

// Trigger wireframe debug toggle.
const wireBtn = panel.querySelectorAll('[data-inspector-toggle="wireframe"]')[0];
assert.ok(wireBtn, "wireframe toggle present");
wireBtn.listeners.click[0]({});
assert.ok(dispatched.some((c) => c.kind === 3 && c.objectId === "hero-mesh" && c.data.wireframe === true), "wireframe command dispatched");

// Trigger stats HUD toggle.
const statsBtn = panel.querySelectorAll('[data-inspector-toggle="stats"]')[0];
assert.ok(statsBtn, "stats toggle present");
statsBtn.listeners.click[0]({});
const hud = findById(docEl, "inspector-stats-hud");
assert.ok(hud && collectText(hud).includes("Inspector Stats"), "stats HUD rendered");
`

	fullScript := "const devtoolsSource = " + quoteJSString(string(runtimetest.ReadFile(t, "devtools_inspector.js"))) + ";\n" + script
	cmd := exec.Command(nodeBin, "-e", fullScript)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		t.Fatalf("node inspector runtime test failed: %v\n%s", err, out.String())
	}
}

func quoteJSString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '"':
			b.WriteString(`\"`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}
