type InspectorSignal = { peek?: () => unknown; get?: () => unknown; value?: unknown } | (() => unknown) | null;
type InspectorSignalStore = Map<string, InspectorSignal> | Record<string, InspectorSignal>;
interface InspectorIslandRecord extends Record<string, unknown> {
  id?: string; component?: string; backend?: string; hydrate?: string; status?: string;
  error?: unknown; mounted?: boolean; hydrated?: boolean;
}
interface EmbeddedRuntime {
  engines?: Map<string, { handle?: InspectorHandle }>;
  scene3d?: { dispatchCommands(mount: InspectorMount | InspectorHandle, commands: InspectorCommand[]): Promise<{ applied?: boolean; ok?: boolean } | void> };
  islands?: Map<string, InspectorIslandRecord> | Record<string, InspectorIslandRecord>;
  sharedSignals?: InspectorSignalStore;
  motion?: MotionRuntime;
  document?: { get?(): { assets?: { runtime?: Record<string, string> } } };
  host?: { controllers?: { pickScene?: unknown } };
}
interface Window { __gosx?: EmbeddedRuntime; }
// The inspector reads optional diagnostics supplied by several renderer versions.
// Unknown extension fields stay visible to the strict ratchet until narrowed.
interface InspectorFrameTiming {
  frameSeq?: number; frameIntervalMS?: number; gpuMS?: number; cpuSubmitMS?: number;
  skinMS?: number; clusterMS?: number; shadowMS?: number; mainMS?: number; tailMS?: number;
  status?: string; passes?: InspectorPass[];
}
interface InspectorPass { name?: string; label?: string; kind?: string; startMS?: number; durationMS?: number; gpuMS?: number; }
interface InspectorSnapshot {
  id?: string; mountID?: string; engineID?: string; renderer?: string; sourceFile?: string; ready?: boolean;
  frameTiming?: InspectorFrameTiming; counts?: Record<string, number>;
  camera?: Record<string, number>; diagnostics?: { message?: string; code?: string; level?: string; type?: string; severity?: string; data?: { message?: string; reason?: string } }[];
  gpuResources?: { canvas?: { width?: number; height?: number }; materials?: number; meshObjects?: number; worldObjects?: number; htmlTextures?: { ready?: number; count?: number; bytes?: number } }; viewport?: Record<string, number>; fallbackReason?: string;
}
interface InspectorTelemetry {
  backend?: string; capabilityTier?: string; deviceMemory?: number; hardwareConcurrency?: number;
  qualityDprCap?: number; qualityFrameMs?: number; qualityPostfxSuppressed?: boolean;
  dropped?: number; inViewport?: boolean;
  cullSurvivors?: Record<string, { survivors?: number; instanceCount?: number }>;
}
interface InspectorNodeData {
  id?: string; kind?: string; name?: string; shaderBackend?: string; sourceFile?: string;
  visible?: boolean; wireframe?: boolean; count?: number;
  roughness?: number; metalness?: number; opacity?: number; emissive?: number; color?: string;
  intensity?: number; exposure?: number; focusDistance?: number;
  x?: number; y?: number; z?: number; position?: number[] | { x?: number; y?: number; z?: number };
  uniforms?: Record<string, unknown>; customUniforms?: Record<string, unknown>; materialOverride?: { customUniforms?: Record<string, unknown> };
}
interface InspectorSceneState {
  objects?: Map<string, InspectorNodeData>; lights?: Map<string, InspectorNodeData>;
  models?: InspectorNodeData[]; instancedMeshes?: InspectorNodeData[]; points?: InspectorNodeData[];
  postEffects?: InspectorNodeData[]; computeParticles?: unknown[]; waterSystems?: unknown[];
}
interface InspectorCommand { kind: number; objectId?: string; data: object; }
interface InspectorHandle {
  applyCommands?(commands: InspectorCommand[]): unknown;
  seekTick?(tick: number): void;
  getCamera?(): Record<string, number>;
  getAnimationClock?(): unknown;
  setAnimationClock?(clock: unknown): void;
}
interface InspectorMount extends HTMLElement {
  __gosxScene3DHandle?: InspectorHandle;
  __gosxScene3DState?: InspectorSceneState;
  __gosxScene3DWebGPUStats?: { frameSeq?: number; frameAt?: number };
}
interface InspectorNode { type: string; id: string; label?: string; visible: boolean; raw: InspectorNodeData; }
interface InspectorFPS { seq: number | null; at: number | null; value: number | null; mode: string; }
interface InspectorReplay {
  tick: number; timeMS: number; fps: number | null; gpuMS: number | null;
  cpuSubmitMS: number | null; drawCalls: number | null; passes: InspectorPass[];
  camera: Record<string, unknown> | null;
  nodes: (InspectorNodeData & { type: string; id: string })[];
}
interface InspectorEdit { surfaceId: string; nodeId: string; nodeType: string; field: string; kind: string; value: unknown; }
interface InspectorState {
  panel: HTMLElement | null; body: HTMLElement | null; select: HTMLSelectElement | null; hud: HTMLElement | null;
  timer: number | null; open: boolean; statsHud: boolean; wireframe: boolean;
  origWireframe: Record<string, boolean>; savedLightIntensity: Record<string, number>;
  selectedSurface: string | null; selectedNode: { type: string; id: string } | null;
  tab: string | null; tabManual: boolean; tabButtons: Record<string, HTMLButtonElement>;
  fps: Record<string, InspectorFPS>; raf: { id: number; lastAt: number; samples: number[]; fps: number | null };
  interacting: boolean; replay: { paused: boolean; cursor: number; buffers: Record<string, InspectorReplay[]> };
  studio: { file: string; pending: Record<string, InspectorEdit>; status: string; statusKind: string; committing: boolean };
  webActions: { type: string; action: string; time: number }[];
}
interface InspectorPublic {
  open(): void; close(): void; toggle(): void; render(): void; state: InspectorState;
  setTab(tab: string): void; getTab(): string; collectWebInspector(): unknown;
  commitEdits(file?: string): Promise<unknown>; discardEdits(): void;
  recordTick(surfaceID?: string, tick?: Partial<InspectorReplay>): InspectorReplay | undefined;
  seekTick(index: number): void; motion?: unknown;
}
interface Window {
  __gosx_scene3d_cull_telemetry?: boolean;
  __gosx_scene3d_debug?: { listSurfaces(): { id: string; [key: string]: unknown }[]; inspect(id: string | null): InspectorSnapshot | null };
  __gosx_scene3d_telemetry?: (mount: InspectorMount | null) => InspectorTelemetry | null;
  __gosx_inspector?: InspectorPublic;
  __gosx_inspector_studio_endpoint?: string;
  __gosxSharedSignals?: InspectorSignalStore;
}
interface InspectorAttrs {
  class?: string; text?: string | number | null; value?: string | number; checked?: boolean;
  onclick?: (event: MouseEvent) => unknown;
  oninput?: (event: Event) => unknown; onchange?: (event: Event) => unknown;
  [attribute: string]: unknown;
}

// Inspector 🏮 — the built-in gosx Scene3D dev inspector.
//
// Served by the gosx server at /gosx/devtools-inspector.js and auto-injected in
// `gosx dev` (opt out via GOSX_NO_INSPECTOR=1 / GOSX_DEV_INSPECTOR=0). Toggle the
// overlay with Shift+D.
//
// Inspector consumes the runtime debug registry and command bus:
//   - window.__gosx_scene3d_debug.listSurfaces() / .inspect(id) — live scene
//     graph, frameTiming, gpuResources, and renderer diagnostics.
//   - window.__gosx_scene3d_telemetry(mount) — backend/tier/quality/cullSurvivors.
//   - mount.__gosxScene3DWebGPUStats — per-frame {frameSeq, frameAt} for WebGPU
//     render FPS; WebGL uses a frame-to-frame requestAnimationFrame sampler.
//   - mount.__gosxScene3DState & window.__gosx.scene3d.dispatchCommands — live
//     scene graph tree, visibility toggles, PBR/Selena uniform controls, and
//     debug view toggles.

// Enable cull survivor-count readback before the scene mounts (zero overhead
// when absent). Harmless on pages with no scene.
window.__gosx_scene3d_cull_telemetry = true;

(function () {
  "use strict";

  var PANEL_ID = "inspector-panel";
  var STYLE_ID = "inspector-style";
  var HUD_ID = "inspector-stats-hud";
  var POLL_MS = 650;
  var MAX_REPLAY_TICKS = 128;

  var state: InspectorState = {
    panel: null,
    body: null,
    select: null,
    hud: null,
    timer: null,
    open: false,
    statsHud: false,
    wireframe: false,
    origWireframe: {}, // surfaceID:nodeID -> bool
    savedLightIntensity: {}, // surfaceID:lightID -> number
    selectedSurface: null,
    selectedNode: null, // { type, id }
    tab: null, // "scene3d" | "web"
    tabManual: false,
    tabButtons: {},
    fps: {}, // surfaceID -> { seq, at, value, mode }
    raf: { id: 0, lastAt: 0, samples: [], fps: null },
    interacting: false,
    replay: { paused: false, cursor: -1, buffers: {} }, // surfaceID -> [{ tick, ... }]
    studio: { file: "", pending: {}, status: "", statusKind: "", committing: false },
    webActions: [], // [{ type, action, status, time }]
  };

  // ---- runtime accessors (all defensive: the page may have no scene) ------

  function debug() {
    return (typeof window.__gosx_scene3d_debug === "object" && window.__gosx_scene3d_debug) || null;
  }

  function listSurfaces() {
    var d = debug();
    if (!d || typeof d.listSurfaces !== "function") return [];
    try {
      var s = d.listSurfaces();
      return Array.isArray(s) ? s : [];
    } catch (_e) {
      return [];
    }
  }

  function inspect(id: string | null) {
    var d = debug();
    if (!d || typeof d.inspect !== "function") return null;
    try {
      return d.inspect(id);
    } catch (_e) {
      return null;
    }
  }

  function sceneMounts() {
    try {
      return Array.prototype.slice.call(document.querySelectorAll("[data-gosx-scene3d-backend]")) as InspectorMount[];
    } catch (_e) {
      return [];
    }
  }

  function telemetry(mount: InspectorMount | null) {
    if (typeof window.__gosx_scene3d_telemetry !== "function") return null;
    try {
      return window.__gosx_scene3d_telemetry(mount || null);
    } catch (_e) {
      return null;
    }
  }

  function engineHandle(engineID: string | undefined) {
    try {
      var reg = window.__gosx && window.__gosx.engines;
      if (!reg || typeof reg.get !== "function" || !engineID) return null;
      var entry = reg.get(engineID);
      return (entry && entry.handle) || null;
    } catch (_e) {
      return null;
    }
  }

  function sceneAPI() {
    return (window.__gosx && window.__gosx.scene3d) || null;
  }

  function dispatchCommands(mount: InspectorMount | null, commands: InspectorCommand[]) {
    if (!mount || !commands || !commands.length) return;
    var api = sceneAPI();
    if (api && typeof api.dispatchCommands === "function") {
      try {
        Promise.resolve(api.dispatchCommands(mount, commands)).catch(function () {});
        return;
      } catch (_e) { /* fall back to mount handle */ }
    }
    var h = mount.__gosxScene3DHandle;
    if (h && typeof h.applyCommands === "function") {
      try {
        Promise.resolve(h.applyCommands(commands)).catch(function () {});
      } catch (_e) { /* ignore */ }
    }
  }

  function mountForSnapshot(snap: InspectorSnapshot | null) {
    var mounts = sceneMounts();
    if (!snap) return mounts[0] || null;
    for (var i = 0; i < mounts.length; i++) {
      var el = mounts[i];
      if (el.id && (el.id === snap.mountID || el.id === snap.id)) return el;
    }
    return mounts[0] || null;
  }

  function readCullSurvivors(mount: InspectorMount | null, tel: InspectorTelemetry | null) {
    if (tel && tel.cullSurvivors && typeof tel.cullSurvivors === "object") {
      return tel.cullSurvivors;
    }
    if (!mount || typeof mount.getAttribute !== "function") return null;
    var raw = mount.getAttribute("data-gosx-scene3d-cull-survivors");
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_e) {
      return null;
    }
  }

  // ---- FPS measurement (WebGPU counter or real frame-to-frame rAF) --------

  function startRafProbe() {
    if (state.raf.id || typeof window.requestAnimationFrame !== "function") return;
    state.raf.lastAt = 0;
    state.raf.samples = [];
    function tick(ts: number) {
      if (!state.open && !state.statsHud) {
        state.raf.id = 0;
        return;
      }
      if (state.raf.lastAt > 0 && ts > state.raf.lastAt) {
        var dt = ts - state.raf.lastAt;
        if (dt > 0 && dt < 1000) {
          state.raf.samples.push(dt);
          if (state.raf.samples.length > 24) state.raf.samples.shift();
          var sum = 0;
          for (var i = 0; i < state.raf.samples.length; i++) sum += state.raf.samples[i];
          var avg = sum / state.raf.samples.length;
          if (avg > 0) state.raf.fps = 1000 / avg;
        }
      }
      state.raf.lastAt = ts;
      state.raf.id = window.requestAnimationFrame(tick);
    }
    state.raf.id = window.requestAnimationFrame(tick);
  }

  function stopRafProbe() {
    if (state.raf.id && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(state.raf.id);
    }
    state.raf.id = 0;
    state.raf.lastAt = 0;
  }

  // Truthful render FPS from the scene's own frame counter when available
  // (WebGPU), else real frame-to-frame rAF FPS for WebGL.
  function computeFps(surfaceID: string | null, mount: InspectorMount | null, snap: InspectorSnapshot | null) {
    var rec: InspectorFPS = state.fps[surfaceID!] || { seq: null, at: null, value: null, mode: "" };
    var stats = mount && mount.__gosxScene3DWebGPUStats;
    if (stats && typeof stats.frameSeq === "number" && typeof stats.frameAt === "number") {
      if (rec.seq != null && stats.frameAt > rec.at!) {
        var df = stats.frameSeq - rec.seq;
        var dt = (stats.frameAt - rec.at!) / 1000;
        if (dt > 0 && df >= 0) rec.value = df / dt;
      }
      rec.seq = stats.frameSeq;
      rec.at = stats.frameAt;
      rec.mode = "render";
    } else {
      startRafProbe();
      rec.mode = "rAF";
      if (state.raf.fps != null && isFinite(state.raf.fps)) {
        rec.value = state.raf.fps;
      } else if (snap && snap.frameTiming && typeof snap.frameTiming.frameIntervalMS === "number" && snap.frameTiming.frameIntervalMS > 0) {
        rec.value = 1000 / snap.frameTiming.frameIntervalMS;
      }
    }
    state.fps[surfaceID!] = rec;
    return rec;
  }

  // ---- formatting & DOM helpers -------------------------------------------

  function num(v: number | null | undefined, digits?: number) {
    return v != null && isFinite(v) ? Number(v).toFixed(digits == null ? 0 : digits) : "–";
  }

  function bool(v: unknown) {
    return v === true ? "yes" : v === false ? "no" : "–";
  }

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: InspectorAttrs, kids?: (Node | null | undefined)[]) {
    var node = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        if (k === "class") node.className = attrs[k] as string;
        else if (k === "text") node.textContent = attrs[k] as string;
        else if (k === "value") (node as HTMLInputElement).value = attrs[k] as string;
        else if (k === "checked") (node as HTMLInputElement).checked = Boolean(attrs[k]);
        else if (k === "onclick") node.addEventListener("click", attrs[k] as EventListener);
        else if (k === "oninput") node.addEventListener("input", attrs[k] as EventListener);
        else if (k === "onchange") node.addEventListener("change", attrs[k] as EventListener);
        else node.setAttribute(k, attrs[k] as string);
      }
    }
    if (kids) {
      for (var i = 0; i < kids.length; i++) {
        if (kids[i] != null) node.appendChild(kids[i]!);
      }
    }
    return node;
  }

  function row(label: string, value: string, cls?: string) {
    return el("div", { class: "ln-row" + (cls ? " " + cls : "") }, [
      el("span", { class: "ln-k", text: label }),
      el("span", { class: "ln-v", text: value }),
    ]);
  }

  function section(title: string, rows: (Node | null)[]) {
    var kids: (Node | null)[] = [el("p", { class: "ln-sec-t", text: title })];
    for (var i = 0; i < rows.length; i++) kids.push(rows[i]);
    return el("div", { class: "ln-sec" }, kids);
  }

  // ---- styles & panel shell -----------------------------------------------

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      "#" + PANEL_ID + "{position:fixed;top:12px;right:12px;width:360px;max-height:86vh;",
      "  overflow:auto;z-index:2147483000;background:rgba(14,9,3,0.95);color:#f5e6d0;",
      "  border:1px solid rgba(255,184,108,0.34);border-radius:10px;",
      "  box-shadow:0 8px 40px rgba(0,0,0,0.55),0 0 0 1px rgba(255,184,108,0.06);",
      "  font:11px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;}",
      "#" + PANEL_ID + " .ln-head{display:flex;align-items:center;gap:8px;padding:9px 12px;",
      "  position:sticky;top:0;z-index:2;background:rgba(20,12,4,0.98);",
      "  border-bottom:1px solid rgba(255,184,108,0.18);}",
      "#" + PANEL_ID + " .ln-title{font-weight:700;color:#ffcf8d;letter-spacing:.04em;}",
      "#" + PANEL_ID + " .ln-hint{margin-left:auto;color:#a08a6c;font-size:10px;}",
      "#" + PANEL_ID + " .ln-tabs{display:flex;gap:4px;padding:6px 12px;border-bottom:1px solid rgba(255,184,108,0.14);background:rgba(18,11,4,0.92);}",
      "#" + PANEL_ID + " .ln-tab{flex:1;background:rgba(255,184,108,0.06);color:#c8b092;border:1px solid rgba(255,184,108,0.2);border-radius:5px;padding:3px 6px;font:inherit;font-size:10.5px;cursor:pointer;text-align:center;}",
      "#" + PANEL_ID + " .ln-tab.is-active{background:rgba(255,184,108,0.24);color:#fff;border-color:#ffb86c;font-weight:600;}",
      "#" + PANEL_ID + " select{flex:1;min-width:0;background:rgba(0,0,0,0.45);color:#f5e6d0;",
      "  border:1px solid rgba(255,184,108,0.25);border-radius:5px;padding:2px 4px;font:inherit;}",
      "#" + PANEL_ID + " .ln-sec{padding:8px 12px;border-bottom:1px solid rgba(255,184,108,0.1);}",
      "#" + PANEL_ID + " .ln-sec-t{color:#ffb86c;text-transform:uppercase;letter-spacing:.08em;",
      "  font-size:9.5px;margin:0 0 6px;opacity:.85;}",
      "#" + PANEL_ID + " .ln-row{display:flex;justify-content:space-between;gap:10px;padding:1px 0;}",
      "#" + PANEL_ID + " .ln-k{color:#a08a6c;}",
      "#" + PANEL_ID + " .ln-v{color:#f5e6d0;text-align:right;word-break:break-word;}",
      "#" + PANEL_ID + " .ln-toolbar{display:flex;flex-wrap:wrap;gap:6px;}",
      "#" + PANEL_ID + " .ln-btn{background:rgba(255,184,108,0.1);color:#f5e6d0;border:1px solid rgba(255,184,108,0.28);",
      "  border-radius:5px;padding:3px 8px;font:inherit;font-size:10.5px;cursor:pointer;}",
      "#" + PANEL_ID + " .ln-btn.is-active{background:rgba(255,184,108,0.28);color:#fff;border-color:#ffb86c;}",
      "#" + PANEL_ID + " .ln-node{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 6px;",
      "  border-radius:5px;cursor:pointer;}",
      "#" + PANEL_ID + " .ln-node:hover{background:rgba(255,184,108,0.08);}",
      "#" + PANEL_ID + " .ln-node.is-selected{background:rgba(255,184,108,0.16);outline:1px solid rgba(255,184,108,0.35);}",
      "#" + PANEL_ID + " .ln-node-main{display:flex;align-items:center;gap:6px;min-width:0;flex:1;}",
      "#" + PANEL_ID + " .ln-tag{color:#ffb86c;font-size:9.5px;background:rgba(255,184,108,0.12);padding:0 4px;border-radius:3px;}",
      "#" + PANEL_ID + " .ln-id{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + PANEL_ID + " .ln-vis{background:transparent;border:1px solid rgba(255,184,108,0.25);color:#f5e6d0;",
      "  border-radius:4px;padding:0 5px;font:inherit;font-size:10px;cursor:pointer;}",
      "#" + PANEL_ID + " .ln-vis.is-off{opacity:.45;text-decoration:line-through;}",
      "#" + PANEL_ID + " .ln-ctrl{display:grid;grid-template-columns:1fr auto;gap:4px 8px;align-items:center;padding:3px 0;}",
      "#" + PANEL_ID + " .ln-ctrl input[type=range]{grid-column:1 / -1;width:100%;accent-color:#ffb86c;margin:0;}",
      "#" + PANEL_ID + " .ln-ctrl input[type=color]{width:38px;height:20px;padding:0;border:1px solid rgba(255,184,108,0.25);background:transparent;}",
      "#" + PANEL_ID + " .ln-ctrl input[type=number]{width:66px;background:rgba(0,0,0,0.45);color:#f5e6d0;border:1px solid rgba(255,184,108,0.25);border-radius:4px;padding:1px 4px;font:inherit;}",
      "#" + PANEL_ID + " .ln-diag{padding:3px 6px;margin:2px 0;border-radius:4px;background:rgba(255,255,255,0.03);word-break:break-word;}",
      "#" + PANEL_ID + " .ln-diag-warn{color:#ffcf8d;border-left:2px solid #ffb86c;}",
      "#" + PANEL_ID + " .ln-diag-err{color:#ff9f8e;border-left:2px solid #f97316;}",
      "#" + PANEL_ID + " .ln-cnt{color:#ffcf8d;font-weight:600;}",
      "#" + PANEL_ID + " .ln-warn{color:#ff9f6e;}",
      "#" + PANEL_ID + " .ln-ok{color:#86efac;}",
      "#" + PANEL_ID + " .ln-empty{color:#8a7558;padding:12px;text-align:center;}",
      "#" + PANEL_ID + " .ln-replay-meta{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;color:#a08a6c;font-size:10px;}",
      "#" + PANEL_ID + " .ln-replay-range{width:100%;accent-color:#ffb86c;margin:6px 0 2px;}",
      "#" + PANEL_ID + " .ln-wf{display:flex;flex-direction:column;gap:4px;}",
      "#" + PANEL_ID + " .ln-wf-row{display:grid;grid-template-columns:76px 1fr 52px;gap:6px;align-items:center;}",
      "#" + PANEL_ID + " .ln-wf-name{color:#d8c3a5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;}",
      "#" + PANEL_ID + " .ln-wf-track{position:relative;height:10px;background:rgba(255,255,255,0.06);border-radius:3px;overflow:hidden;}",
      "#" + PANEL_ID + " .ln-wf-bar{position:absolute;top:1px;bottom:1px;min-width:2px;border-radius:2px;background:#ffb86c;}",
      "#" + PANEL_ID + " .ln-wf-bar.is-compute{background:#67e8f9;}",
      "#" + PANEL_ID + " .ln-wf-bar.is-shadow{background:#f59e0b;}",
      "#" + PANEL_ID + " .ln-wf-bar.is-post{background:#c084fc;}",
      "#" + PANEL_ID + " .ln-wf-ms{color:#f5e6d0;text-align:right;font-size:10px;}",
      "#" + PANEL_ID + " .ln-vec3{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;grid-column:1 / -1;}",
      "#" + PANEL_ID + " .ln-vec3 input{width:100%;box-sizing:border-box;background:rgba(0,0,0,0.45);color:#f5e6d0;border:1px solid rgba(255,184,108,0.25);border-radius:4px;padding:2px 4px;font:inherit;}",
      "#" + PANEL_ID + " .ln-studio-file{width:100%;box-sizing:border-box;background:rgba(0,0,0,0.45);color:#f5e6d0;border:1px solid rgba(255,184,108,0.28);border-radius:4px;padding:3px 6px;font:inherit;margin-bottom:6px;}",
      "#" + PANEL_ID + " .ln-studio-list{display:flex;flex-direction:column;gap:2px;margin:4px 0 6px;font-size:10px;color:#ffcf8d;}",
      "#" + PANEL_ID + " .ln-studio-status{margin-top:4px;font-size:10px;color:#a08a6c;}",
      "#" + HUD_ID + "{position:fixed;top:12px;left:12px;z-index:2147482999;background:rgba(14,9,3,0.92);",
      "  color:#f5e6d0;border:1px solid rgba(255,184,108,0.28);border-radius:8px;padding:7px 10px;",
      "  font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;pointer-events:none;white-space:pre;}",
    ].join("");
    var style = el("style", { id: STYLE_ID });
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function setActiveTab(nextTab: string, manual: boolean) {
    state.tab = nextTab === "web" ? "web" : "scene3d";
    if (manual) state.tabManual = true;
    syncTabUI();
    render();
  }

  function syncTabUI(surfaces?: { id: string; [key: string]: unknown }[]) {
    if (!state.tabManual) {
      var list = Array.isArray(surfaces) ? surfaces : listSurfaces();
      state.tab = list.length > 0 ? "scene3d" : "web";
    }
    var active = state.tab || "web";
    ["scene3d", "web"].forEach(function (k) {
      var btn = state.tabButtons && state.tabButtons[k];
      if (!btn) return;
      btn.className = "ln-tab" + (active === k ? " is-active" : "");
      if (typeof btn.setAttribute === "function") {
        btn.setAttribute("aria-selected", active === k ? "true" : "false");
      }
    });
  }

  function buildPanel() {
    ensureStyle();
    state.select = el("select", { title: "scene surface" });
    state.select!.addEventListener("change", function () {
      state.selectedSurface = state.select!.value || null;
      state.selectedNode = null;
      render();
    });
    var head = el("div", { class: "ln-head" }, [
      el("span", { class: "ln-title", text: "🏮 Inspector" }),
      state.select,
      el("span", { class: "ln-hint", text: "Shift+D" }),
    ]);
    var sceneBtn = el("button", {
      type: "button",
      class: "ln-tab",
      "data-inspector-tab": "scene3d",
      text: "Scene3D",
      onclick: function () { setActiveTab("scene3d", true); },
    });
    var webBtn = el("button", {
      type: "button",
      class: "ln-tab",
      "data-inspector-tab": "web",
      text: "Web Inspector",
      onclick: function () { setActiveTab("web", true); },
    });
    state.tabButtons = { scene3d: sceneBtn, web: webBtn };
    var tabs = el("div", { class: "ln-tabs", role: "tablist" }, [sceneBtn, webBtn]);
    state.body = el("div", { class: "ln-bodywrap" });
    state.panel = el("div", { id: PANEL_ID }, [head, tabs, state.body]);
    state.panel.addEventListener("pointerdown", function (e) {
      if (e.target && /^(INPUT|SELECT)$/.test((e.target as HTMLElement).tagName || "")) {
        state.interacting = true;
      }
    }, true);
    window.addEventListener("pointerup", function () {
      state.interacting = false;
    }, true);
    document.body.appendChild(state.panel);
    syncTabUI();
  }

  // ---- live scene graph & command bus actions -----------------------------

  function toggleNodeVisibility(mount: InspectorMount | null, surfaceID: string | null, item: InspectorNode) {
    var sceneState = mount && mount.__gosxScene3DState;
    if (!sceneState) return;
    var nextVisible = item.visible === false;
    if (item.type === "mesh") {
      item.raw.visible = nextVisible;
      recordStudioEdit(surfaceID, item, "visible", "bool", nextVisible);
      dispatchCommands(mount, [{
        kind: 3,
        objectId: item.id,
        data: { visible: nextVisible },
      }]);
    } else if (item.type === "model") {
      item.raw.visible = nextVisible;
      recordStudioEdit(surfaceID, item, "visible", "bool", nextVisible);
      dispatchCommands(mount, [{
        kind: 16,
        data: { models: [{ id: item.id, visible: nextVisible }] },
      }]);
    } else if (item.type === "instanced" && Array.isArray(sceneState.instancedMeshes)) {
      var nextInst = sceneState.instancedMeshes.map(function (m, idx) {
        var mid = (m && m.id) || ("scene-instanced-" + idx);
        if (mid !== item.id) return m;
        return Object.assign({}, m, { visible: nextVisible });
      });
      dispatchCommands(mount, [{ kind: 8, data: { instancedMeshes: nextInst } }]);
    } else if (item.type === "points" && Array.isArray(sceneState.points)) {
      var nextPts = sceneState.points.map(function (p, idx) {
        var pid = (p && p.id) || ("scene-points-" + idx);
        if (pid !== item.id) return p;
        return Object.assign({}, p, { visible: nextVisible });
      });
      dispatchCommands(mount, [{
        kind: 6,
        data: {
          points: nextPts,
          computeParticles: sceneState.computeParticles || [],
          waterSystems: sceneState.waterSystems || [],
        },
      }]);
    } else if (item.type === "light") {
      var key = surfaceID + ":" + item.id;
      var cur = item.raw && typeof item.raw.intensity === "number" ? item.raw.intensity : 1;
      if (cur > 0) {
        state.savedLightIntensity[key] = cur;
        item.raw.intensity = 0;
        recordStudioEdit(surfaceID, item, "intensity", "float", 0);
        dispatchCommands(mount, [{ kind: 4, objectId: item.id, data: { intensity: 0 } }]);
      } else {
        var restored = state.savedLightIntensity[key] || 1;
        item.raw.intensity = restored;
        recordStudioEdit(surfaceID, item, "intensity", "float", restored);
        dispatchCommands(mount, [{ kind: 4, objectId: item.id, data: { intensity: restored } }]);
      }
    }
    setTimeout(render, 20);
  }

  function toggleWireframeOverride(mount: InspectorMount | null, surfaceID: string | null) {
    var sceneState = mount && mount.__gosxScene3DState;
    if (!sceneState || !sceneState.objects || typeof sceneState.objects.forEach !== "function") return;
    state.wireframe = !state.wireframe;
    var cmds: InspectorCommand[] = [];
    sceneState.objects.forEach(function (obj, id) {
      if (!obj) return;
      var oid = obj.id || id;
      var key = surfaceID + ":" + oid;
      if (state.wireframe) {
        if (!Object.prototype.hasOwnProperty.call(state.origWireframe, key)) {
          state.origWireframe[key] = Boolean(obj.wireframe);
        }
        cmds.push({ kind: 3, objectId: oid, data: { wireframe: true } });
      } else {
        var prev = Object.prototype.hasOwnProperty.call(state.origWireframe, key) ? state.origWireframe[key] : false;
        cmds.push({ kind: 3, objectId: oid, data: { wireframe: prev } });
      }
    });
    if (cmds.length) dispatchCommands(mount, cmds);
    render();
  }

  function toggleStatsHud(mount: InspectorMount | null, snap: InspectorSnapshot | null, fps: InspectorFPS | undefined, tel: InspectorTelemetry | null) {
    state.statsHud = !state.statsHud;
    if (mount) {
      var nativeStats = mount.querySelector<HTMLElement>("[data-gosx-scene3d-stats]");
      if (nativeStats) {
        nativeStats.style.display = state.statsHud ? "" : "none";
      }
    }
    if (state.statsHud) startRafProbe();
    updateStatsHud(mount, snap, fps, tel);
    render();
  }

  function updateStatsHud(mount: InspectorMount | null, snap: InspectorSnapshot | null, fps: InspectorFPS | undefined, tel: InspectorTelemetry | null) {
    if (!state.statsHud) {
      if (state.hud && state.hud.parentNode) state.hud.parentNode.removeChild(state.hud);
      state.hud = null;
      return;
    }
    ensureStyle();
    if (!state.hud) {
      state.hud = el("div", { id: HUD_ID, "data-gosx-inspector-stats": "true" });
      document.body.appendChild(state.hud);
    }
    var counts = (snap && snap.counts) || {};
    var ft = (snap && snap.frameTiming) || {};
    var gpuStr = ft.gpuMS != null ? num(ft.gpuMS, 2) + " ms" : (ft.status || "–");
    var fpsStr = fps && fps.value != null ? num(fps.value, 0) + " fps" + (fps.mode === "rAF" ? " (rAF)" : "") : "–";
    var lines = [
      "Inspector Stats · " + ((snap && snap.renderer) || (tel && tel.backend) || "?"),
      "fps: " + fpsStr + "  gpu: " + gpuStr,
      "draw: " + (counts.drawCalls != null ? counts.drawCalls : "–") + "  mats: " + (counts.materials != null ? counts.materials : "–"),
    ];
    var cull = readCullSurvivors(mount, tel);
    if (cull) {
      var keys = Object.keys(cull);
      if (keys.length) {
        var first = cull[keys[0]];
        lines.push("cull(" + keys[0] + "): " + (first.survivors != null ? first.survivors : "–") + "/" + (first.instanceCount != null ? first.instanceCount : "–"));
      }
    }
    state.hud.textContent = lines.join("\n");
  }

  function collectSceneNodes(mount: InspectorMount | null) {
    var nodes: InspectorNode[] = [];
    var sceneState = mount && mount.__gosxScene3DState;
    if (!sceneState) return nodes;
    if (sceneState.objects && typeof sceneState.objects.forEach === "function") {
      sceneState.objects.forEach(function (obj, id) {
        if (!obj) return;
        nodes.push({
          type: "mesh",
          id: obj.id || String(id),
          label: (obj.kind || "mesh") + (obj.shaderBackend === "selena" ? " · selena" : ""),
          visible: obj.visible !== false,
          raw: obj,
        });
      });
    }
    if (Array.isArray(sceneState.models)) {
      sceneState.models.forEach(function (m, idx) {
        if (!m) return;
        nodes.push({
          type: "model",
          id: m.id || ("scene-model-" + idx),
          label: "model",
          visible: m.visible !== false,
          raw: m,
        });
      });
    }
    if (Array.isArray(sceneState.instancedMeshes)) {
      sceneState.instancedMeshes.forEach(function (m, idx) {
        if (!m) return;
        nodes.push({
          type: "instanced",
          id: m.id || ("scene-instanced-" + idx),
          label: "instanced×" + (m.count || 0),
          visible: m.visible !== false,
          raw: m,
        });
      });
    }
    if (Array.isArray(sceneState.points)) {
      sceneState.points.forEach(function (p, idx) {
        if (!p) return;
        nodes.push({
          type: "points",
          id: p.id || ("scene-points-" + idx),
          label: "points×" + (p.count || 0),
          visible: p.visible !== false,
          raw: p,
        });
      });
    }
    if (sceneState.lights && typeof sceneState.lights.forEach === "function") {
      sceneState.lights.forEach(function (l, id) {
        if (!l) return;
        nodes.push({
          type: "light",
          id: l.id || String(id),
          label: (l.kind || "light"),
          visible: typeof l.intensity !== "number" || l.intensity > 0,
          raw: l,
        });
      });
    }
    if (Array.isArray(sceneState.postEffects)) {
      sceneState.postEffects.forEach(function (fx, idx) {
        if (!fx) return;
        nodes.push({
          type: "postfx",
          id: fx.name || fx.id || ("postfx-" + idx),
          label: fx.kind || "postfx",
          visible: true,
          raw: fx,
        });
      });
    }
    return nodes;
  }

  function sliderRow(label: string, value: number, min: number, max: number, step: number, onChange: (value: number) => void) {
    var valNum = typeof value === "number" && isFinite(value) ? value : 0;
    var valSpan = el("span", { class: "ln-v", text: num(valNum, step < 0.1 ? 2 : 1) });
    var input = el("input", {
      type: "range",
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(valNum),
      oninput: function (e) {
        var next = parseFloat((e.target as HTMLInputElement).value);
        if (!isFinite(next)) return;
        valSpan.textContent = num(next, step < 0.1 ? 2 : 1);
        onChange(next);
      },
    });
    return el("div", { class: "ln-ctrl" }, [
      el("span", { class: "ln-k", text: label }),
      valSpan,
      input,
    ]);
  }

  function colorRow(label: string, value: string, onChange: (value: string) => void) {
    var hex = typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value : "#ffffff";
    var valSpan = el("span", { class: "ln-v", text: hex });
    var input = el("input", {
      type: "color",
      value: hex,
      oninput: function (e) {
        valSpan.textContent = (e.target as HTMLInputElement).value;
        onChange((e.target as HTMLInputElement).value);
      },
    });
    return el("div", { class: "ln-ctrl" }, [
      el("span", { class: "ln-k", text: label }),
      input,
    ]);
  }

  function vector3Value(raw: InspectorNodeData) {
    if (!raw || typeof raw !== "object") return [0, 0, 0];
    if (Array.isArray(raw.position) && raw.position.length >= 3) {
      return [Number(raw.position[0]) || 0, Number(raw.position[1]) || 0, Number(raw.position[2]) || 0];
    }
    if (raw.position && typeof raw.position === "object") {
      return [Number((raw.position as { x?: number }).x) || 0, Number((raw.position as { y?: number }).y) || 0, Number((raw.position as { z?: number }).z) || 0];
    }
    return [Number(raw.x) || 0, Number(raw.y) || 0, Number(raw.z) || 0];
  }

  function vector3Row(label: string, vec: number[], onChange: (value: number[]) => void) {
    var cur = [Number(vec[0]) || 0, Number(vec[1]) || 0, Number(vec[2]) || 0];
    var valSpan = el("span", { class: "ln-v", text: num(cur[0], 2) + ", " + num(cur[1], 2) + ", " + num(cur[2], 2) });
    function makeAxis(idx: number, axisName: string) {
      return el("input", {
        type: "number",
        step: "0.1",
        value: String(cur[idx]),
        title: label + "." + axisName,
        "data-inspector-vec3": label + "." + axisName,
        oninput: function (e) {
          var parsed = parseFloat((e.target as HTMLInputElement).value);
          if (!isFinite(parsed)) return;
          cur[idx] = parsed;
          valSpan.textContent = num(cur[0], 2) + ", " + num(cur[1], 2) + ", " + num(cur[2], 2);
          onChange(cur.slice());
        },
      });
    }
    return el("div", { class: "ln-ctrl" }, [
      el("span", { class: "ln-k", text: label }),
      valSpan,
      el("div", { class: "ln-vec3" }, [makeAxis(0, "x"), makeAxis(1, "y"), makeAxis(2, "z")]),
    ]);
  }

  // ---- Two-way Studio edit staging & HTTP commit ---------------------------

  function recordStudioEdit(surfaceID: string | null, node: InspectorNode, field: string, kind: string, value: unknown) {
    if (!node || !node.id || !field) return;
    var key = node.id + "::" + field;
    state.studio.pending[key] = {
      surfaceId: surfaceID || "",
      nodeId: node.id,
      nodeType: node.type || "",
      field: field,
      kind: kind,
      value: value,
    };
    if (node.raw && typeof node.raw.sourceFile === "string" && node.raw.sourceFile && !state.studio.file) {
      state.studio.file = node.raw.sourceFile;
    }
  }

  function pendingStudioEdits(fileOverride?: string) {
    var keys = Object.keys(state.studio.pending);
    var out = [];
    var file = (fileOverride || state.studio.file || "").trim();
    for (var i = 0; i < keys.length; i++) {
      var item = state.studio.pending[keys[i]];
      out.push({
        file: file,
        nodeId: item.nodeId,
        nodeType: item.nodeType,
        field: item.field,
        kind: item.kind,
        value: item.value,
      });
    }
    return out;
  }

  function studioEndpoint() {
    if (typeof window.__gosx_inspector_studio_endpoint === "string" && window.__gosx_inspector_studio_endpoint) {
      return window.__gosx_inspector_studio_endpoint;
    }
    return "/gosx/dev/studio";
  }

  function commitStudioEdits(fileOverride?: string) {
    var edits = pendingStudioEdits(fileOverride);
    if (!edits.length) {
      state.studio.status = "no pending edits";
      state.studio.statusKind = "";
      render();
      return Promise.resolve({ ok: true, results: [] });
    }
    if (!edits[0].file) {
      state.studio.status = "specify target .go or .gsx file path";
      state.studio.statusKind = "warn";
      render();
      return Promise.resolve({ ok: false, error: "missing file" });
    }
    if (typeof fetch !== "function") {
      state.studio.status = "fetch unavailable in this environment";
      state.studio.statusKind = "warn";
      render();
      return Promise.resolve({ ok: false, error: "fetch unavailable" });
    }
    state.studio.committing = true;
    state.studio.status = "committing " + edits.length + " edit(s)…";
    state.studio.statusKind = "";
    render();

    var payload = edits.length === 1 ? edits[0] : { edits: edits };
    return fetch(studioEndpoint(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).then(function (resp) {
      return resp.json().catch(function () { return {}; }).then(function (data) {
        state.studio.committing = false;
        if (!resp.ok || data.ok === false) {
          state.studio.status = "commit failed: " + (data.error || ("HTTP " + resp.status));
          state.studio.statusKind = "warn";
          render();
          return data;
        }
        state.studio.pending = {};
        var ms = data.durationMs != null ? num(data.durationMs, 2) + " ms" : "ok";
        state.studio.status = "committed " + edits.length + " edit(s) (" + ms + ")";
        state.studio.statusKind = "ok";
        render();
        return data;
      });
    }).catch(function (err) {
      state.studio.committing = false;
      state.studio.status = "commit error: " + (err && err.message ? err.message : String(err));
      state.studio.statusKind = "warn";
      render();
      return { ok: false, error: String(err) };
    });
  }

  function discardStudioEdits() {
    state.studio.pending = {};
    state.studio.status = "discarded staged edits";
    state.studio.statusKind = "";
    render();
  }

  // ---- 128-tick replay ring buffer -----------------------------------------

  function getReplayBuffer(surfaceID: string | null) {
    var key = surfaceID || "_default";
    if (!state.replay.buffers[key]) state.replay.buffers[key] = [];
    return state.replay.buffers[key];
  }

  function captureReplayNodes(mount: InspectorMount | null) {
    var nodes = collectSceneNodes(mount);
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var r = n.raw || {};
      out.push({
        type: n.type,
        id: n.id,
        visible: n.visible,
        roughness: r.roughness,
        metalness: r.metalness,
        opacity: r.opacity,
        emissive: r.emissive,
        color: r.color,
        intensity: r.intensity,
        x: r.x,
        y: r.y,
        z: r.z,
      });
    }
    return out;
  }

  function extractGpuPasses(snap: InspectorSnapshot | null, activeTick: Partial<InspectorReplay> | null) {
    if (activeTick && Array.isArray(activeTick.passes) && activeTick.passes.length) {
      return activeTick.passes;
    }
    var ft = snap && snap.frameTiming;
    if (!ft || typeof ft !== "object") return [];
    if (Array.isArray(ft.passes) && ft.passes.length) {
      var norm = [];
      var cursor = 0;
      for (var i = 0; i < ft.passes.length; i++) {
        var p = ft.passes[i] || {};
        var dur = typeof p.durationMS === "number" ? p.durationMS : (typeof p.gpuMS === "number" ? p.gpuMS : 0);
        if (dur < 0) dur = 0;
        var start = typeof p.startMS === "number" ? p.startMS : cursor;
        norm.push({
          name: String(p.name || p.label || ("pass-" + i)),
          kind: String(p.kind || "render"),
          startMS: start,
          durationMS: dur,
        });
        cursor = Math.max(cursor, start + dur);
      }
      return norm;
    }
    var specs: [string, string, number | undefined][] = [
      ["skin", "compute", ft.skinMS],
      ["cluster", "compute", ft.clusterMS],
      ["shadow", "shadow", ft.shadowMS],
      ["main", "render", ft.mainMS],
      ["post/tail", "post", ft.tailMS],
    ];
    var passes = [];
    var offset = 0;
    for (var si = 0; si < specs.length; si++) {
      var d = specs[si][2];
      if (typeof d === "number" && isFinite(d) && d > 0) {
        passes.push({ name: specs[si][0], kind: specs[si][1], startMS: offset, durationMS: d });
        offset += d;
      }
    }
    if (!passes.length && typeof ft.gpuMS === "number" && isFinite(ft.gpuMS) && ft.gpuMS > 0) {
      passes.push({ name: "frame", kind: "render", startMS: 0, durationMS: ft.gpuMS });
    }
    return passes;
  }

  function recordReplayTick(surfaceID: string | null, mount: InspectorMount | null, snap: InspectorSnapshot | null, fps: InspectorFPS | undefined, explicitTick?: Partial<InspectorReplay>) {
    if (state.replay.paused && !explicitTick) return;
    var buf = getReplayBuffer(surfaceID);
    var ft = (snap && snap.frameTiming) || {};
    var counts = (snap && snap.counts) || {};
    var stats = mount && mount.__gosxScene3DWebGPUStats;
    var tickSeq = explicitTick && explicitTick.tick != null
      ? explicitTick.tick
      : (ft.frameSeq != null ? ft.frameSeq : (stats && stats.frameSeq != null ? stats.frameSeq : (buf.length ? buf[buf.length - 1].tick + 1 : 1)));

    if (!explicitTick && buf.length && (ft.frameSeq != null || (stats && stats.frameSeq != null))) {
      if (buf[buf.length - 1].tick === tickSeq) return;
    }

    var entry = {
      tick: tickSeq,
      timeMS: typeof performance !== "undefined" && performance && typeof performance.now === "function" ? performance.now() : Date.now(),
      fps: fps && fps.value != null ? fps.value : null,
      gpuMS: (explicitTick && explicitTick.gpuMS != null) ? explicitTick.gpuMS : (ft.gpuMS != null ? ft.gpuMS : null),
      cpuSubmitMS: (explicitTick && explicitTick.cpuSubmitMS != null) ? explicitTick.cpuSubmitMS : (ft.cpuSubmitMS != null ? ft.cpuSubmitMS : null),
      drawCalls: (explicitTick && explicitTick.drawCalls != null) ? explicitTick.drawCalls : (counts.drawCalls != null ? counts.drawCalls : null),
      passes: (explicitTick && Array.isArray(explicitTick.passes)) ? explicitTick.passes : extractGpuPasses(snap, null),
      camera: (explicitTick && explicitTick.camera) || (snap && snap.camera ? Object.assign({}, snap.camera) : null),
      nodes: (explicitTick && explicitTick.nodes) || captureReplayNodes(mount),
    };
    buf.push(entry);
    while (buf.length > MAX_REPLAY_TICKS) buf.shift();
    if (!state.replay.paused) {
      state.replay.cursor = buf.length - 1;
    }
    return entry;
  }

  function applyReplayEntry(mount: InspectorMount | null, entry: InspectorReplay) {
    if (!mount || !entry) return;
    var h = mount.__gosxScene3DHandle;
    if (h && typeof h.seekTick === "function") {
      try { h.seekTick(entry.tick); } catch (_e) {}
    }
    var cmds: InspectorCommand[] = [];
    if (Array.isArray(entry.nodes)) {
      for (var i = 0; i < entry.nodes.length; i++) {
        var n = entry.nodes[i];
        if (n.type === "mesh") {
          var data: InspectorNodeData = { visible: n.visible };
          if (n.roughness != null) data.roughness = n.roughness;
          if (n.metalness != null) data.metalness = n.metalness;
          if (n.x != null) data.x = n.x;
          if (n.y != null) data.y = n.y;
          if (n.z != null) data.z = n.z;
          cmds.push({ kind: 3, objectId: n.id, data: data });
        } else if (n.type === "light" && n.intensity != null) {
          cmds.push({ kind: 4, objectId: n.id, data: { intensity: n.intensity } });
        }
      }
    }
    if (cmds.length) dispatchCommands(mount, cmds);
  }

  function seekReplayTick(surfaceID: string | null, mount: InspectorMount | null, index: number) {
    var buf = getReplayBuffer(surfaceID);
    if (!buf.length) return;
    var idx = Math.max(0, Math.min(buf.length - 1, Number(index) || 0));
    state.replay.paused = true;
    state.replay.cursor = idx;
    applyReplayEntry(mount, buf[idx]);
    render();
  }

  function stepReplay(surfaceID: string | null, mount: InspectorMount | null, delta: number) {
    var buf = getReplayBuffer(surfaceID);
    if (!buf.length) return;
    var cur = state.replay.cursor >= 0 && state.replay.cursor < buf.length ? state.replay.cursor : buf.length - 1;
    seekReplayTick(surfaceID, mount, cur + delta);
  }

  function buildReplaySection(surfaceID: string | null, mount: InspectorMount | null) {
    var buf = getReplayBuffer(surfaceID);
    var total = buf.length;
    var cursor = state.replay.cursor >= 0 && state.replay.cursor < total ? state.replay.cursor : Math.max(0, total - 1);
    var active = total ? buf[cursor] : null;
    var maxIdx = Math.max(0, total - 1);

    var toolbar = el("div", { class: "ln-toolbar" }, [
      el("button", {
        type: "button",
        class: "ln-btn" + (state.replay.paused ? " is-active" : ""),
        "data-inspector-replay-toggle": "true",
        text: state.replay.paused ? "Resume" : "Pause",
        onclick: function () {
          state.replay.paused = !state.replay.paused;
          if (!state.replay.paused && total) state.replay.cursor = total - 1;
          render();
        },
      }),
      el("button", {
        type: "button",
        class: "ln-btn",
        "data-inspector-replay-step": "prev",
        text: "◀ -1",
        onclick: function () { stepReplay(surfaceID, mount, -1); },
      }),
      el("button", {
        type: "button",
        class: "ln-btn",
        "data-inspector-replay-step": "next",
        text: "+1 ▶",
        onclick: function () { stepReplay(surfaceID, mount, 1); },
      }),
      el("button", {
        type: "button",
        class: "ln-btn",
        "data-inspector-replay-live": "true",
        text: "Live",
        onclick: function () {
          state.replay.paused = false;
          state.replay.cursor = Math.max(0, buf.length - 1);
          render();
        },
      }),
    ]);

    var scrubber = el("input", {
      type: "range",
      class: "ln-replay-range",
      min: "0",
      max: String(maxIdx),
      step: "1",
      value: String(cursor),
      "data-inspector-replay-scrubber": "true",
      oninput: function (e) {
        seekReplayTick(surfaceID, mount, parseInt((e.target as HTMLInputElement).value, 10));
      },
    });

    var metaText = active
      ? "tick #" + active.tick + " (" + (cursor + 1) + "/" + total + " · max " + MAX_REPLAY_TICKS + ")"
      : "0/" + MAX_REPLAY_TICKS + " ticks";
    var stateText = state.replay.paused ? "PAUSED" : "LIVE";
    var wrap = el("div", { "data-inspector-replay": "true" }, [
      toolbar,
      scrubber,
      el("div", { class: "ln-replay-meta" }, [
        el("span", { text: metaText }),
        el("span", { class: state.replay.paused ? "ln-warn" : "ln-ok", text: stateText }),
      ]),
    ]);
    return section("replay · 128-tick", [wrap]);
  }

  function buildWaterfallSection(snap: InspectorSnapshot | null, activeTick: Partial<InspectorReplay> | null) {
    var passes = extractGpuPasses(snap, activeTick);
    if (!passes.length) return null;
    var maxEnd = 0;
    for (var i = 0; i < passes.length; i++) {
      var end = (passes[i].startMS || 0) + (passes[i].durationMS || 0);
      if (end > maxEnd) maxEnd = end;
    }
    var scaleMS = Math.max(maxEnd, 0.01);
    var rows = [];
    for (var pi = 0; pi < passes.length; pi++) {
      var p = passes[pi];
      var leftPct = Math.max(0, Math.min(100, ((p.startMS || 0) / scaleMS) * 100));
      var widthPct = Math.max(2, Math.min(100 - leftPct, ((p.durationMS || 0) / scaleMS) * 100));
      var kindCls = p.kind === "compute" ? " is-compute" : (p.kind === "shadow" ? " is-shadow" : (p.kind === "post" ? " is-post" : ""));
      var bar = el("div", { class: "ln-wf-bar" + kindCls });
      bar.style.left = leftPct.toFixed(1) + "%";
      bar.style.width = widthPct.toFixed(1) + "%";
      rows.push(el("div", { class: "ln-wf-row", "data-inspector-pass": p.name }, [
        el("span", { class: "ln-wf-name", text: p.name }),
        el("div", { class: "ln-wf-track" }, [bar]),
        el("span", { class: "ln-wf-ms", text: num(p.durationMS, 2) + " ms" }),
      ]));
    }
    var wfBox = el("div", { class: "ln-wf", "data-inspector-waterfall": "true" }, rows);
    return section("gpu pass waterfall · " + num(maxEnd, 2) + " ms", [wfBox]);
  }

  function buildStudioCommitSection(mount: InspectorMount | null, snap: InspectorSnapshot | null, activeNode: InspectorNode | null) {
    var defaultFile = state.studio.file
      || (activeNode && activeNode.raw && activeNode.raw.sourceFile)
      || (snap && snap.sourceFile)
      || (mount && typeof mount.getAttribute === "function" && mount.getAttribute("data-gosx-source-file"))
      || "";
    if (defaultFile && !state.studio.file) state.studio.file = defaultFile;

    var fileInput = el("input", {
      type: "text",
      class: "ln-studio-file",
      placeholder: "target .go / .gsx path (e.g. app/scene.gsx)",
      value: state.studio.file,
      "data-inspector-studio-file": "true",
      oninput: function (e) {
        state.studio.file = (e.target as HTMLInputElement).value;
      },
    });

    var keys = Object.keys(state.studio.pending);
    var pendingList = [];
    for (var i = 0; i < keys.length; i++) {
      var item = state.studio.pending[keys[i]];
      var valText = Array.isArray(item.value)
        ? "(" + item.value.map(function (v) { return num(v, 2); }).join(", ") + ")"
        : String(item.value);
      pendingList.push(el("div", { text: item.nodeId + "." + item.field + " = " + valText }));
    }
    var pendingEl = el("div", {
      class: "ln-studio-list",
      "data-inspector-studio-pending": "true",
    }, pendingList.length ? pendingList : [el("span", { class: "ln-k", text: "no staged edits — adjust a slider, color, or vec3" })]);

    var toolbar = el("div", { class: "ln-toolbar" }, [
      el("button", {
        type: "button",
        class: "ln-btn" + (keys.length ? " is-active" : ""),
        "data-inspector-studio-commit": "true",
        text: state.studio.committing ? "Committing…" : ("Commit to Source (" + keys.length + ")"),
        onclick: function () { commitStudioEdits(fileInput.value); },
      }),
      el("button", {
        type: "button",
        class: "ln-btn",
        "data-inspector-studio-discard": "true",
        text: "Discard",
        onclick: function () { discardStudioEdits(); },
      }),
    ]);

    var statusEl = state.studio.status
      ? el("div", {
          class: "ln-studio-status" + (state.studio.statusKind === "warn" ? " ln-warn" : (state.studio.statusKind === "ok" ? " ln-ok" : "")),
          "data-inspector-studio-status": "true",
          text: state.studio.status,
        })
      : null;

    var wrap = el("div", { "data-inspector-studio": "true" }, [
      fileInput,
      pendingEl,
      toolbar,
      statusEl,
    ]);
    return section("commit to source", [wrap]);
  }

  function buildMaterialControls(mount: InspectorMount | null, node: InspectorNode, surfaceID: string | null) {
    if (!mount || !node || !node.raw) return null;
    var raw = node.raw;
    var controls = [];

    if (node.type === "mesh") {
      controls.push(sliderRow("roughness", raw.roughness != null ? raw.roughness : 0.5, 0, 1, 0.01, function (v) {
        raw.roughness = v;
        recordStudioEdit(surfaceID, node, "roughness", "float", v);
        dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { roughness: v } }]);
      }));
      controls.push(sliderRow("metalness", raw.metalness != null ? raw.metalness : 0, 0, 1, 0.01, function (v) {
        raw.metalness = v;
        recordStudioEdit(surfaceID, node, "metalness", "float", v);
        dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { metalness: v } }]);
      }));
      controls.push(sliderRow("opacity", raw.opacity != null ? raw.opacity : 1, 0, 1, 0.01, function (v) {
        raw.opacity = v;
        recordStudioEdit(surfaceID, node, "opacity", "float", v);
        dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { opacity: v } }]);
      }));
      controls.push(sliderRow("emissive", raw.emissive != null ? raw.emissive : 0, 0, 5, 0.05, function (v) {
        raw.emissive = v;
        recordStudioEdit(surfaceID, node, "emissive", "float", v);
        dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { emissive: v } }]);
      }));
      if (typeof raw.color === "string") {
        controls.push(colorRow("color", raw.color, function (v) {
          raw.color = v;
          recordStudioEdit(surfaceID, node, "color", "string", v);
          dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { color: v } }]);
        }));
      }
      if (raw.position != null || raw.x != null || raw.y != null || raw.z != null) {
        controls.push(vector3Row("position", vector3Value(raw), function (vec) {
          raw.x = vec[0]; raw.y = vec[1]; raw.z = vec[2];
          recordStudioEdit(surfaceID, node, "position", "vector3", vec);
          dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { x: vec[0], y: vec[1], z: vec[2] } }]);
        }));
      }
      var uniforms = raw.customUniforms;
      if (uniforms && typeof uniforms === "object") {
        Object.keys(uniforms).forEach(function (uName) {
          var uVal = uniforms![uName];
          if (typeof uVal === "number" && isFinite(uVal)) {
            var maxVal = Math.max(2, Math.ceil(Math.abs(uVal) * 3));
            controls.push(sliderRow("uniform · " + uName, uVal, -maxVal, maxVal, 0.01, function (v) {
              var next = Object.assign({}, raw.customUniforms);
              next[uName] = v;
              raw.customUniforms = next;
              recordStudioEdit(surfaceID, node, uName, "float", v);
              dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { customUniforms: next } }]);
            }));
          }
        });
      }
    } else if (node.type === "light") {
      controls.push(sliderRow("intensity", raw.intensity != null ? raw.intensity : 1, 0, 10, 0.05, function (v) {
        raw.intensity = v;
        recordStudioEdit(surfaceID, node, "intensity", "float", v);
        dispatchCommands(mount, [{ kind: 4, objectId: node.id, data: { intensity: v } }]);
      }));
      if (typeof raw.color === "string") {
        controls.push(colorRow("color", raw.color, function (v) {
          raw.color = v;
          recordStudioEdit(surfaceID, node, "color", "string", v);
          dispatchCommands(mount, [{ kind: 4, objectId: node.id, data: { color: v } }]);
        }));
      }
      if (raw.position != null || raw.x != null || raw.y != null || raw.z != null) {
        controls.push(vector3Row("position", vector3Value(raw), function (vec) {
          raw.x = vec[0]; raw.y = vec[1]; raw.z = vec[2];
          recordStudioEdit(surfaceID, node, "position", "vector3", vec);
          dispatchCommands(mount, [{ kind: 4, objectId: node.id, data: { x: vec[0], y: vec[1], z: vec[2] } }]);
        }));
      }
    } else if (node.type === "model") {
      var mUniforms = raw.materialOverride && raw.materialOverride.customUniforms;
      if (mUniforms && typeof mUniforms === "object") {
        Object.keys(mUniforms).forEach(function (uName) {
          var uVal = (mUniforms as Record<string, unknown>)[uName];
          if (typeof uVal === "number" && isFinite(uVal)) {
            var maxVal = Math.max(2, Math.ceil(Math.abs(uVal) * 3));
            controls.push(sliderRow("uniform · " + uName, uVal, -maxVal, maxVal, 0.01, function (v) {
              var patch: Record<string, number> = {};
              patch[uName] = v;
              recordStudioEdit(surfaceID, node, uName, "float", v);
              dispatchCommands(mount, [{ kind: 16, data: { models: [{ id: node.id, uniforms: patch }] } }]);
            }));
          }
        });
      }
    } else if (node.type === "postfx") {
      if (raw.kind === "toneMapping") {
        controls.push(sliderRow("exposure", raw.exposure != null ? raw.exposure : 1, 0.1, 4, 0.05, function (v) {
          raw.exposure = v;
          recordStudioEdit(surfaceID, node, "exposure", "float", v);
          dispatchCommands(mount, [{ kind: 17, data: { effects: [{ kind: "toneMapping", params: { exposure: v } }] } }]);
        }));
      } else if (raw.kind === "dof") {
        controls.push(sliderRow("focusDistance", raw.focusDistance != null ? raw.focusDistance : 5, 0.1, 50, 0.1, function (v) {
          raw.focusDistance = v;
          recordStudioEdit(surfaceID, node, "focusDistance", "float", v);
          dispatchCommands(mount, [{ kind: 17, data: { effects: [{ kind: "dof", params: { focusDistance: v } }] } }]);
        }));
      }
      if (raw.uniforms && typeof raw.uniforms === "object" && raw.name) {
        Object.keys(raw.uniforms).forEach(function (uName) {
          var uVal = raw.uniforms![uName];
          if (typeof uVal === "number" && isFinite(uVal)) {
            var maxVal = Math.max(2, Math.ceil(Math.abs(uVal) * 3));
            controls.push(sliderRow("uniform · " + uName, uVal, -maxVal, maxVal, 0.01, function (v) {
              var patch: Record<string, number> = {};
              patch[uName] = v;
              recordStudioEdit(surfaceID, node, uName, "float", v);
              dispatchCommands(mount, [{ kind: 15, data: { effects: [{ name: raw.name, uniforms: patch }] } }]);
            }));
          }
        });
      }
    }
    return controls.length ? controls : null;
  }

  // ---- rendering ----------------------------------------------------------

  var NODE_ROWS = [
    ["meshObjects", "△ meshes"],
    ["instancedMeshes", "▦ instanced"],
    ["instancedGLBMeshes", "▦ instanced GLB"],
    ["points", "∴ points"],
    ["computeParticles", "✦ compute particles"],
    ["lines", "╱ lines"],
    ["sprites", "◈ sprites"],
    ["labels", "T labels"],
    ["html", "⌗ html"],
    ["lights", "☀ lights"],
    ["postEffects", "❂ post FX"],
    ["materials", "◐ materials"],
  ];

  function syncSurfaceOptions(surfaces: { id: string; [key: string]: unknown }[]) {
    var sel = state.select!;
    var want = surfaces.map(function (s) { return s.id; }).join("|");
    if (sel.getAttribute("data-keys") === want) return;
    sel.setAttribute("data-keys", want);
    sel.innerHTML = "";
    for (var i = 0; i < surfaces.length; i++) {
      var s = surfaces[i];
      var label = (s.component || s.id || "scene") + (s.mountID ? " #" + s.mountID : "");
      sel.appendChild(el("option", { value: s.id, text: label }));
    }
    if (!state.selectedSurface || want.indexOf(state.selectedSurface) === -1) {
      state.selectedSurface = surfaces.length ? surfaces[0].id : null;
    }
    sel.value = state.selectedSurface || "";
  }

  function renderEmpty() {
    state.body!.innerHTML = "";
    state.body!.appendChild(el("div", { class: "ln-empty", text:
      debug() ? "waiting for a scene to mount…" : "no gosx Scene3D runtime on this page" }));
  }

  function activeInputInPanel() {
    if (state.interacting) return true;
    var active = document.activeElement;
    return Boolean(active && state.panel && state.panel.contains(active) && /^(INPUT|SELECT)$/.test(active.tagName || ""));
  }

  function safeQueryAll(sel: string) {
    if (!document || typeof document.querySelectorAll !== "function") return [];
    try { return Array.prototype.slice.call(document.querySelectorAll(sel) || []); } catch (_e) { return []; }
  }

  function safeAttr(node: Element | null, name: string) {
    if (!node || typeof node.getAttribute !== "function") return null;
    try { return node.getAttribute(name); } catch (_e) { return null; }
  }

  function formatShortVal(val: unknown) {
    if (val === undefined) return "undefined";
    if (val === null) return "null";
    if (typeof val === "string") return JSON.stringify(val.length > 48 ? val.slice(0, 45) + "…" : val);
    if (typeof val === "number" || typeof val === "boolean") return String(val);
    try {
      var s = JSON.stringify(val);
      return s.length > 56 ? s.slice(0, 53) + "…" : s;
    } catch (_e) { return String(val); }
  }

  function classifyIslandBackend(rec: Record<string, unknown> | null, node: Element | null) {
    var rawBackend = rec && rec.backend ? String(rec.backend).toLowerCase() : "";
    if (rawBackend === "aot-esm" || rawBackend === "aot_esm" || safeAttr(node, "data-gosx-aot-esm") !== null) {
      return "AOT (ESM)";
    }
    if (rawBackend === "aot" || rawBackend === "aot-wasm" || (rec && (rec.aot || rec.aotUrl)) || safeAttr(node, "data-gosx-aot") !== null) {
      return "AOT";
    }
    if (rawBackend === "wasm" || rawBackend === "vm") {
      return "WASM";
    }
    return rawBackend ? rawBackend.toUpperCase() : "WASM";
  }

  function collectWebIslands() {
    var byId = Object.create(null);
    var order: { id: string; component: string; backend: string; strategy: string; status: string }[] = [];
    function ensureItem(id: string) {
      if (!byId[id]) {
        byId[id] = { id: id, component: "?", backend: "WASM", strategy: "load", status: "mounted" };
        order.push(byId[id]);
      }
      return byId[id];
    }

    var g = window.__gosx;
    var registry = g && g.islands;
    if (registry && typeof registry.forEach === "function") {
      (registry as Map<string, InspectorIslandRecord>).forEach(function (rec, key) {
        var id = String((rec && rec.id) || key || "");
        if (!id) return;
        var item = ensureItem(id);
        if (rec && rec.component) item.component = String(rec.component);
        item.backend = classifyIslandBackend(rec, null);
        if (rec && rec.hydrate) item.strategy = String(rec.hydrate);
        if (rec && rec.status) item.status = String(rec.status);
        else if (rec && rec.error) item.status = "error";
        else if (rec && (rec.mounted || rec.hydrated)) item.status = "hydrated";
      });
    } else if (registry && typeof registry === "object") {
      Object.keys(registry).forEach(function (key) {
        var rec = (registry as Record<string, InspectorIslandRecord>)[key];
        var item = ensureItem(key);
        if (rec && rec.component) item.component = String(rec.component);
        item.backend = classifyIslandBackend(rec, null);
        if (rec && rec.hydrate) item.strategy = String(rec.hydrate);
        if (rec && rec.status) item.status = String(rec.status);
      });
    }

    safeQueryAll("[data-gosx-island]").concat(safeQueryAll("[data-gosx-hydrate]")).forEach(function (elNode) {
      var id = safeAttr(elNode, "data-gosx-island") || elNode.id || "";
      if (!id) return;
      var item = ensureItem(id);
      var comp = safeAttr(elNode, "data-gosx-component");
      if (comp) item.component = comp;
      if (safeAttr(elNode, "data-gosx-aot") !== null || safeAttr(elNode, "data-gosx-aot-esm") !== null) {
        item.backend = classifyIslandBackend(null, elNode);
      }
      var strat = safeAttr(elNode, "data-gosx-hydrate");
      if (strat) item.strategy = strat;
      var hState = safeAttr(elNode, "data-gosx-hydrate-state");
      if (hState) item.status = hState;
    });
    return order;
  }

  function readSignalValue(sig: { peek?: () => unknown; get?: () => unknown; value?: unknown } | (() => unknown) | null) {
    if (sig && typeof sig === "object") {
      if (typeof sig.peek === "function") { try { return sig.peek(); } catch (_e) {} }
      if (typeof sig.get === "function") { try { return sig.get(); } catch (_e) {} }
      if ("value" in sig) return sig.value;
    }
    if (typeof sig === "function") { try { return sig(); } catch (_e) {} }
    return sig;
  }

  function collectWebSignals() {
    var byName: Record<string, { name: string; value: unknown; source: string }> = Object.create(null);
    var out: { name: string; value: unknown; source: string }[] = [];
    function upsert(name: string, val: unknown, source: string) {
      var k = String(name || "");
      if (!k) return;
      if (!byName[k]) {
        byName[k] = { name: k, value: val, source: source };
        out.push(byName[k]);
      } else if (val !== undefined) {
        byName[k].value = val;
        if (source) byName[k].source = source;
      }
    }

    var stores = [
      { store: window.__gosx && window.__gosx.sharedSignals, src: "shared" },
      { store: window.__gosxSharedSignals, src: "aot" },
    ];
    stores.forEach(function (entry) {
      var st = entry.store;
      if (!st) return;
      if (typeof st.forEach === "function") {
        (st as Map<string, InspectorSignal>).forEach(function (sig, k) { upsert(k, readSignalValue(sig), entry.src); });
      } else if (typeof st === "object") {
        Object.keys(st).forEach(function (k) { upsert(k, readSignalValue((st as Record<string, InspectorSignal>)[k]), entry.src); });
      }
    });

    ["data-gosx-signal", "data-gosx-set", "data-gosx-action-signal"].forEach(function (attr) {
      safeQueryAll("[" + attr + "]").forEach(function (node) {
        var name = safeAttr(node, attr);
        if (name && !byName[name]) upsert(name, undefined, "dom");
      });
    });
    return out;
  }

  function collectWebRoutes() {
    var current = "/";
    try {
      if (window.location) {
        current = (window.location.pathname || "/") + (window.location.search || "");
      }
    } catch (_e) {}

    var contract: { routes?: (string | { pattern?: string })[]; pattern?: string; routePattern?: string; route?: string; layer?: string; enhancementLayer?: string } | null = null;
    var contractNodes = safeQueryAll("[data-gosx-document-contract]");
    if (!contractNodes.length && document && typeof document.getElementById === "function") {
      var byDoc = document.getElementById("gosx-document") || document.getElementById("gosx-manifest");
      if (byDoc) contractNodes = [byDoc];
    }
    if (contractNodes.length && contractNodes[0].textContent) {
      try { contract = JSON.parse(contractNodes[0].textContent); } catch (_e) {}
    }

    var seen = Object.create(null);
    var links: { path: string; kind: string }[] = [];
    function addRoute(path: string, kind: string) {
      if (!path || seen[path]) return;
      seen[path] = true;
      links.push({ path: path, kind: kind });
    }
    addRoute(current, "active");

    if (contract && Array.isArray(contract.routes)) {
      contract.routes.forEach(function (r) {
        if (typeof r === "string") addRoute(r, "manifest");
        else if (r && r.pattern) addRoute(String(r.pattern), "manifest");
      });
    }
    safeQueryAll("[data-gosx-link]").forEach(function (node) {
      var p = safeAttr(node, "href") || safeAttr(node, "data-gosx-link");
      if (p) addRoute(p, "link");
    });
    if (document && typeof document.querySelectorAll === "function") {
      try {
        var anchors = document.querySelectorAll("a[href]");
        for (var i = 0; i < anchors.length && links.length < 32; i++) {
          var href = safeAttr(anchors[i], "href");
          if (href && href.charAt(0) === "/") addRoute(href, "anchor");
        }
      } catch (_e) {}
    }
    return {
      current: current,
      pattern: (contract && (contract.pattern || contract.routePattern || contract.route)) || current,
      layer: (contract && (contract.layer || contract.enhancementLayer)) || "",
      routes: links,
    };
  }

  function collectWebActions() {
    var declared: { spec: string; signal: string; target: string }[] = [];
    safeQueryAll("[data-gosx-action]").forEach(function (node) {
      var spec = safeAttr(node, "data-gosx-action") || "";
      var sig = safeAttr(node, "data-gosx-action-signal") || "";
      var target = safeAttr(node, "data-gosx-action-target") || "";
      declared.push({ spec: spec || "submit", signal: sig, target: target });
    });
    return {
      declared: declared,
      recent: state.webActions.slice(-12).reverse(),
    };
  }

  function renderWebInspector() {
    state.body!.innerHTML = "";
    var frag = document.createDocumentFragment();
    var islands = collectWebIslands();
    var signals = collectWebSignals();
    var routeInfo = collectWebRoutes();
    var actionInfo = collectWebActions();

    // 1. Islands
    var islandRows = [
      row("mounted", String(islands.length), islands.length ? "ln-cnt" : ""),
    ];
    if (!islands.length) {
      islandRows.push(row("status", "no mounted islands", "ln-k"));
    } else {
      islands.forEach(function (isl) {
        var meta = isl.backend + " · " + isl.strategy + " · " + isl.status;
        islandRows.push(el("div", { class: "ln-node", "data-inspector-island": isl.id }, [
          el("div", { class: "ln-node-main" }, [
            el("span", { class: "ln-tag", text: isl.backend }),
            el("span", { class: "ln-id", text: isl.component + " (#" + isl.id + ")" }),
          ]),
          el("span", { class: isl.status === "error" ? "ln-warn" : "ln-ok", text: meta }),
        ]));
      });
    }
    frag.appendChild(section("islands", islandRows));

    // 2. Signals
    var signalRows = [row("active", String(signals.length), signals.length ? "ln-cnt" : "")];
    if (!signals.length) {
      signalRows.push(row("signals", "none registered", "ln-k"));
    } else {
      signals.forEach(function (sig) {
        var label = sig.source ? (sig.name + " [" + sig.source + "]") : sig.name;
        signalRows.push(row(label, sig.value !== undefined ? formatShortVal(sig.value) : "dom-ref"));
      });
    }
    frag.appendChild(section("signals", signalRows));

    // 3. Routes
    var routeRows = [
      row("current", routeInfo.current),
      row("pattern", routeInfo.pattern),
    ];
    if (routeInfo.layer) routeRows.push(row("layer", routeInfo.layer));
    routeInfo.routes.slice(0, 12).forEach(function (r) {
      if (r.path !== routeInfo.current || r.kind !== "active") {
        routeRows.push(row(r.kind, r.path));
      }
    });
    frag.appendChild(section("routes", routeRows));

    // 4. Actions
    var actionRows = [
      row("declared", String(actionInfo.declared.length)),
      row("recent events", String(actionInfo.recent.length)),
    ];
    actionInfo.declared.forEach(function (act) {
      var rhs = [act.signal ? ("-> " + act.signal) : "", act.target ? ("@" + act.target) : ""].filter(Boolean).join(" ") || "declarative";
      actionRows.push(row(act.spec, rhs));
    });
    actionInfo.recent.forEach(function (ev) {
      actionRows.push(row(ev.type.replace(/^gosx:action:/, ""), ev.action || "ok", ev.type.indexOf("error") >= 0 || ev.type.indexOf("rollback") >= 0 ? "ln-warn" : "ln-ok"));
    });
    frag.appendChild(section("actions", actionRows));

    state.body!.appendChild(frag);
  }

  function render() {
    if (!state.open || !state.panel) return;
    var surfaces = listSurfaces();
    syncTabUI(surfaces);
    if (state.tab === "web") {
      if (state.select) {
        state.select!.style.display = surfaces.length ? "" : "none";
      }
      renderWebInspector();
      return;
    }
    if (state.select) state.select!.style.display = "";
    if (!surfaces.length) { renderEmpty(); return; }
    syncSurfaceOptions(surfaces);

    var id = state.selectedSurface;
    var snap = inspect(id);
    var mount = mountForSnapshot(snap);
    var tel = telemetry(mount);
    var fps = computeFps(id, mount, snap);
    recordReplayTick(id, mount, snap, fps);
    updateStatsHud(mount, snap, fps, tel);

    // Keep live sliders undisturbed while the user is actively dragging/editing.
    if (activeInputInPanel()) return;

    var replayBuf = getReplayBuffer(id);
    var activeTick = state.replay.paused && replayBuf.length
      ? replayBuf[Math.max(0, Math.min(replayBuf.length - 1, state.replay.cursor))]
      : null;

    var frag = document.createDocumentFragment();

    // --- Debug View Toggles ---
    frag.appendChild(section("debug views", [
      el("div", { class: "ln-toolbar" }, [
        el("button", {
          type: "button",
          class: "ln-btn" + (state.wireframe ? " is-active" : ""),
          "data-inspector-toggle": "wireframe",
          text: state.wireframe ? "Wireframe: ON" : "Wireframe: OFF",
          onclick: function () { toggleWireframeOverride(mount, id); },
        }),
        el("button", {
          type: "button",
          class: "ln-btn" + (state.statsHud ? " is-active" : ""),
          "data-inspector-toggle": "stats",
          text: state.statsHud ? "Stats HUD: ON" : "Stats HUD: OFF",
          onclick: function () { toggleStatsHud(mount, snap, fps, tel); },
        }),
      ]),
    ]));

    // --- 128-tick Replay Scrubber ---
    frag.appendChild(buildReplaySection(id, mount));

    // --- Perf strip ---
    var perfRows = [];
    var fpsTxt = fps.value != null
      ? num(fps.value, 0) + " fps" + (fps.mode === "rAF" ? " (rAF)" : "")
      : "measuring…";
    perfRows.push(row("fps", fpsTxt, fps.value != null && fps.value < 45 ? "ln-warn" : ""));
    if (snap && snap.frameTiming) {
      var ft = snap.frameTiming;
      var gpuVal = activeTick && activeTick.gpuMS != null ? activeTick.gpuMS : ft.gpuMS;
      var cpuVal = activeTick && activeTick.cpuSubmitMS != null ? activeTick.cpuSubmitMS : ft.cpuSubmitMS;
      perfRows.push(row("gpu-ms", gpuVal != null ? num(gpuVal, 2) + " ms" : String(ft.status || "unavailable")));
      if (cpuVal != null) perfRows.push(row("cpu-submit", num(cpuVal, 2) + " ms"));
    }
    if (tel) {
      perfRows.push(row("backend", String(tel.backend || "?")));
      perfRows.push(row("tier", String(tel.capabilityTier || "?")));
      perfRows.push(row("quality-ms", num(tel.qualityFrameMs, 1)));
      perfRows.push(row("dpr-cap", num(tel.qualityDprCap, 2)));
      perfRows.push(row("postfx-supp", bool(tel.qualityPostfxSuppressed)));
      perfRows.push(row("in-viewport", bool(tel.inViewport)));
      perfRows.push(row("dropped", String(tel.dropped != null ? tel.dropped : 0), (tel.dropped! > 0 ? "ln-warn" : "")));
      perfRows.push(row("device-mem", (tel.deviceMemory! > 0 ? tel.deviceMemory + " GB" : "–") + " / " + (tel.hardwareConcurrency! > 0 ? tel.hardwareConcurrency + " cores" : "– cores")));
    } else if (snap) {
      perfRows.push(row("renderer", String(snap.renderer || "?")));
      perfRows.push(row("ready", bool(snap.ready)));
    }
    var cull = readCullSurvivors(mount, tel);
    if (cull) {
      var cullKeys = Object.keys(cull);
      for (var ci = 0; ci < cullKeys.length; ci++) {
        var ck = cullKeys[ci];
        var cv = cull[ck] || {};
        perfRows.push(row("cull · " + ck, (cv.survivors != null ? cv.survivors : "–") + " / " + (cv.instanceCount != null ? cv.instanceCount : "–")));
      }
    }
    frag.appendChild(section("performance", perfRows));

    // --- GPU Pass Timestamp Waterfall ---
    var wfSec = buildWaterfallSection(snap, activeTick);
    if (wfSec) frag.appendChild(wfSec);

    // --- Scene Graph Tree ---
    var liveNodes = collectSceneNodes(mount);
    var nodeKids = [];
    if (liveNodes.length) {
      if (!state.selectedNode) {
        state.selectedNode = { type: liveNodes[0].type, id: liveNodes[0].id };
      }
      for (var ni = 0; ni < liveNodes.length; ni++) {
        (function (node) {
          var isSel = state.selectedNode && state.selectedNode.type === node.type && state.selectedNode.id === node.id;
          nodeKids.push(el("div", {
            class: "ln-node" + (isSel ? " is-selected" : ""),
            "data-inspector-node": node.id,
            onclick: function () {
              state.selectedNode = { type: node.type, id: node.id };
              render();
            },
          }, [
            el("span", { class: "ln-node-main" }, [
              el("span", { class: "ln-tag", text: node.label }),
              el("span", { class: "ln-id", text: node.id }),
            ]),
            node.type !== "postfx" ? el("button", {
              type: "button",
              class: "ln-vis" + (node.visible ? "" : " is-off"),
              "data-inspector-vis": node.id,
              title: "Toggle visibility",
              text: node.visible ? "vis" : "off",
              onclick: function (e) {
                e.stopPropagation();
                toggleNodeVisibility(mount, id, node);
              },
            }) : null,
          ]));
        })(liveNodes[ni]);
      }
    } else {
      var counts = (snap && snap.counts) || {};
      for (var i = 0; i < NODE_ROWS.length; i++) {
        var key = NODE_ROWS[i][0], lbl = NODE_ROWS[i][1];
        var c = counts[key];
        if (!c) continue;
        nodeKids.push(el("div", { class: "ln-node" }, [
          el("span", { class: "ln-k", text: lbl }),
          el("span", { class: "ln-cnt", text: String(c) }),
        ]));
      }
    }
    if (!nodeKids.length) nodeKids.push(el("div", { class: "ln-empty", text: "empty scene graph" }));
    frag.appendChild(section("scene graph" + (id ? " · " + id : ""), nodeKids));

    // --- Live PBR / Selena Uniform Controls & Studio Commit ---
    var selectedActiveNode = null;
    if (liveNodes.length && state.selectedNode) {
      for (var si = 0; si < liveNodes.length; si++) {
        if (liveNodes[si].type === state.selectedNode.type && liveNodes[si].id === state.selectedNode.id) {
          selectedActiveNode = liveNodes[si];
          break;
        }
      }
      if (selectedActiveNode) {
        var ctrlRows = buildMaterialControls(mount, selectedActiveNode, id);
        if (ctrlRows) {
          frag.appendChild(section("inspector · " + selectedActiveNode.id, ctrlRows));
        }
      }
    }
    frag.appendChild(buildStudioCommitSection(mount, snap, selectedActiveNode));

    // --- GPU Resources & Render detail ---
    if (snap) {
      var counts2 = snap.counts || {};
      var detRows = [];
      detRows.push(row("draw calls", String(counts2.drawCalls != null ? counts2.drawCalls : "–")));
      if (counts2.worldVertexCount != null) detRows.push(row("vertices", String(counts2.worldVertexCount)));
      if (snap.fallbackReason) detRows.push(row("fallback", String(snap.fallbackReason), "ln-warn"));
      if (snap.viewport) detRows.push(row("viewport", num(snap.viewport.cssWidth, 0) + "×" + num(snap.viewport.cssHeight, 0) + " @" + num(snap.viewport.devicePixelRatio, 2) + "x"));
      var cam = snap.camera;
      if (cam) {
        detRows.push(row("camera", num(cam.x, 1) + ", " + num(cam.y, 1) + ", " + num(cam.z, 1)));
        if (cam.fov != null) detRows.push(row("fov", num(cam.fov, 0) + "°"));
      } else {
        var h = engineHandle(snap.engineID);
        if (h && typeof h.getCamera === "function") {
          try {
            var lc = h.getCamera();
            if (lc) detRows.push(row("camera", num(lc.x, 1) + ", " + num(lc.y, 1) + ", " + num(lc.z, 1)));
          } catch (_e) { /* ignore */ }
        }
      }
      var res = snap.gpuResources;
      if (res && typeof res === "object") {
        if (res.canvas) {
          detRows.push(row("backing", String(res.canvas.width || 0) + "×" + String(res.canvas.height || 0)));
        }
        detRows.push(row("gpu mats / meshes", String(res.materials != null ? res.materials : "–") + " / " + String((res.meshObjects || 0) + (res.worldObjects || 0))));
        if (res.htmlTextures && res.htmlTextures.count) {
          detRows.push(row("html textures", String(res.htmlTextures.ready || 0) + "/" + String(res.htmlTextures.count) + " (" + String(res.htmlTextures.bytes || 0) + " B)"));
        }
      }
      frag.appendChild(section("gpu resources & render", detRows));

      // --- Full Diagnostics ---
      var diags = Array.isArray(snap.diagnostics) ? snap.diagnostics : [];
      if (diags.length) {
        var diagRows = [];
        for (var di = 0; di < diags.length; di++) {
          var d = diags[di] || {};
          var sev = String(d.severity || "info").toLowerCase();
          var cls = sev === "error" || sev === "fatal" ? "ln-diag ln-diag-err" : (sev === "warn" || sev === "warning" ? "ln-diag ln-diag-warn" : "ln-diag");
          var txt = "[" + sev + "] " + (d.code ? d.code + ": " : "") + (d.message || "");
          if (d.data && d.data.reason) txt += " (" + d.data.reason + ")";
          diagRows.push(el("div", { class: cls, text: txt }));
        }
        frag.appendChild(section("diagnostics (" + diags.length + ")", diagRows));
      }
    }

    state.body!.innerHTML = "";
    state.body!.appendChild(frag);
  }

  // ---- lifecycle ----------------------------------------------------------

  function startPolling() {
    if (state.timer) return;
    render();
    state.timer = setInterval(render, POLL_MS);
  }

  function stopPolling() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
  }

  function open() {
    if (!state.panel) buildPanel();
    state.panel!.style.display = "";
    state.open = true;
    startRafProbe();
    startPolling();
  }

  function close() {
    state.open = false;
    stopPolling();
    if (!state.statsHud) stopRafProbe();
    if (state.panel) state.panel!.style.display = "none";
  }

  function toggle() {
    if (state.open) close(); else open();
  }

  function onKeyDown(e: KeyboardEvent) {
    if (!e || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    var code = e.code || "";
    var key = (e.key || "").toLowerCase();
    if (code !== "KeyD" && key !== "d") return;
    var t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ""))) return;
    e.preventDefault();
    toggle();
  }

  var actionEvents = [
    "gosx:action:optimistic",
    "gosx:action:commit",
    "gosx:action:rollback",
    "gosx:action:result",
    "gosx:action:error",
    "gosx:action:invalidate",
  ];
  function onActionEvent(e: Event & { detail?: Record<string, unknown> }) {
    var detail = (e && e.detail) || {};
    var act = detail.url || detail.action || detail.signal || detail.name || "";
    state.webActions.push({
      type: (e && e.type) || "gosx:action",
      action: act ? String(act) : "",
      time: Date.now(),
    });
    if (state.webActions.length > 20) state.webActions.shift();
    if (state.open && state.tab === "web") render();
  }

  document.addEventListener("keydown", onKeyDown, true);
  if (typeof window.addEventListener === "function") {
    actionEvents.forEach(function (evName) {
      window.addEventListener(evName, onActionEvent);
    });
  }
  window.addEventListener("beforeunload", function () {
    stopPolling();
    stopRafProbe();
    document.removeEventListener("keydown", onKeyDown, true);
    if (typeof window.removeEventListener === "function") {
      actionEvents.forEach(function (evName) {
        window.removeEventListener(evName, onActionEvent);
      });
    }
  }, { once: true });

  window.__gosx_inspector = {
    open: open,
    close: close,
    toggle: toggle,
    render: render,
    state: state,
    setTab: function (tab) { setActiveTab(tab, true); },
    getTab: function () { return state.tab || (listSurfaces().length > 0 ? "scene3d" : "web"); },
    collectWebInspector: function () {
      return {
        islands: collectWebIslands(),
        signals: collectWebSignals(),
        routes: collectWebRoutes(),
        actions: collectWebActions(),
      };
    },
    commitEdits: commitStudioEdits,
    discardEdits: discardStudioEdits,
    recordTick: function (surfaceID, tickObj) {
      var sid = surfaceID || state.selectedSurface || "_default";
      var snap = inspect(sid);
      var mount = mountForSnapshot(snap);
      return recordReplayTick(sid, mount, snap, state.fps[sid], tickObj);
    },
    seekTick: function (index) {
      var sid = state.selectedSurface || "_default";
      var snap = inspect(sid);
      var mount = mountForSnapshot(snap);
      seekReplayTick(sid, mount, index);
    },
  };

  try {
    if (window.console && typeof console.info === "function") {
      console.info("%c🏮 Inspector%c gosx Scene3D inspector ready — press Shift+D",
        "color:#ffb86c;font-weight:700", "color:inherit");
    }
  } catch (_e) { /* ignore */ }
})();
