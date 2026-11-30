// Lantern 🏮 — the built-in gosx Scene3D dev inspector.
//
// Served by the gosx server at /gosx/devtools-lantern.js and auto-injected in
// `gosx dev` (opt out via GOSX_NO_LANTERN=1 / GOSX_DEV_LANTERN=0). Toggle the
// overlay with Shift+D.
//
// Lantern consumes the runtime debug registry and command bus:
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

  var PANEL_ID = "lantern-panel";
  var STYLE_ID = "lantern-style";
  var HUD_ID = "lantern-stats-hud";
  var POLL_MS = 650;

  var state = {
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
    fps: {}, // surfaceID -> { seq, at, value, mode }
    raf: { id: 0, lastAt: 0, samples: [], fps: null },
    interacting: false,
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

  function inspect(id) {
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
      return Array.prototype.slice.call(document.querySelectorAll("[data-gosx-scene3d-backend]"));
    } catch (_e) {
      return [];
    }
  }

  function telemetry(mount) {
    if (typeof window.__gosx_scene3d_telemetry !== "function") return null;
    try {
      return window.__gosx_scene3d_telemetry(mount || null);
    } catch (_e) {
      return null;
    }
  }

  function engineHandle(engineID) {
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

  function dispatchCommands(mount, commands) {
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

  function mountForSnapshot(snap) {
    var mounts = sceneMounts();
    if (!snap) return mounts[0] || null;
    for (var i = 0; i < mounts.length; i++) {
      var el = mounts[i];
      if (el.id && (el.id === snap.mountID || el.id === snap.id)) return el;
    }
    return mounts[0] || null;
  }

  function readCullSurvivors(mount, tel) {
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
    function tick(ts) {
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
  function computeFps(surfaceID, mount, snap) {
    var rec = state.fps[surfaceID] || { seq: null, at: null, value: null, mode: "" };
    var stats = mount && mount.__gosxScene3DWebGPUStats;
    if (stats && typeof stats.frameSeq === "number" && typeof stats.frameAt === "number") {
      if (rec.seq != null && stats.frameAt > rec.at) {
        var df = stats.frameSeq - rec.seq;
        var dt = (stats.frameAt - rec.at) / 1000;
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
    state.fps[surfaceID] = rec;
    return rec;
  }

  // ---- formatting & DOM helpers -------------------------------------------

  function num(v, digits) {
    return v != null && isFinite(v) ? Number(v).toFixed(digits == null ? 0 : digits) : "–";
  }

  function bool(v) {
    return v === true ? "yes" : v === false ? "no" : "–";
  }

  function el(tag, attrs, kids) {
    var node = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        if (k === "class") node.className = attrs[k];
        else if (k === "text") node.textContent = attrs[k];
        else if (k === "value") node.value = attrs[k];
        else if (k === "checked") node.checked = Boolean(attrs[k]);
        else if (k === "onclick") node.addEventListener("click", attrs[k]);
        else if (k === "oninput") node.addEventListener("input", attrs[k]);
        else if (k === "onchange") node.addEventListener("change", attrs[k]);
        else node.setAttribute(k, attrs[k]);
      }
    }
    if (kids) {
      for (var i = 0; i < kids.length; i++) {
        if (kids[i] != null) node.appendChild(kids[i]);
      }
    }
    return node;
  }

  function row(label, value, cls) {
    return el("div", { class: "ln-row" + (cls ? " " + cls : "") }, [
      el("span", { class: "ln-k", text: label }),
      el("span", { class: "ln-v", text: value }),
    ]);
  }

  function section(title, rows) {
    var kids = [el("p", { class: "ln-sec-t", text: title })];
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
      "#" + PANEL_ID + " .ln-empty{color:#8a7558;padding:12px;text-align:center;}",
      "#" + HUD_ID + "{position:fixed;top:12px;left:12px;z-index:2147482999;background:rgba(14,9,3,0.92);",
      "  color:#f5e6d0;border:1px solid rgba(255,184,108,0.28);border-radius:8px;padding:7px 10px;",
      "  font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;pointer-events:none;white-space:pre;}",
    ].join("");
    var style = el("style", { id: STYLE_ID });
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildPanel() {
    ensureStyle();
    state.select = el("select", { title: "scene surface" });
    state.select.addEventListener("change", function () {
      state.selectedSurface = state.select.value || null;
      state.selectedNode = null;
      render();
    });
    var head = el("div", { class: "ln-head" }, [
      el("span", { class: "ln-title", text: "🏮 Lantern" }),
      state.select,
      el("span", { class: "ln-hint", text: "Shift+D" }),
    ]);
    state.body = el("div", { class: "ln-bodywrap" });
    state.panel = el("div", { id: PANEL_ID }, [head, state.body]);
    state.panel.addEventListener("pointerdown", function (e) {
      if (e.target && /^(INPUT|SELECT)$/.test(e.target.tagName || "")) {
        state.interacting = true;
      }
    }, true);
    window.addEventListener("pointerup", function () {
      state.interacting = false;
    }, true);
    document.body.appendChild(state.panel);
  }

  // ---- live scene graph & command bus actions -----------------------------

  function toggleNodeVisibility(mount, surfaceID, item) {
    var sceneState = mount && mount.__gosxScene3DState;
    if (!sceneState) return;
    if (item.type === "mesh") {
      dispatchCommands(mount, [{
        kind: 3,
        objectId: item.id,
        data: { visible: item.visible === false },
      }]);
    } else if (item.type === "model") {
      dispatchCommands(mount, [{
        kind: 16,
        data: { models: [{ id: item.id, visible: item.visible === false }] },
      }]);
    } else if (item.type === "instanced" && Array.isArray(sceneState.instancedMeshes)) {
      var nextInst = sceneState.instancedMeshes.map(function (m, idx) {
        var mid = (m && m.id) || ("scene-instanced-" + idx);
        if (mid !== item.id) return m;
        return Object.assign({}, m, { visible: item.visible === false });
      });
      dispatchCommands(mount, [{ kind: 8, data: { instancedMeshes: nextInst } }]);
    } else if (item.type === "points" && Array.isArray(sceneState.points)) {
      var nextPts = sceneState.points.map(function (p, idx) {
        var pid = (p && p.id) || ("scene-points-" + idx);
        if (pid !== item.id) return p;
        return Object.assign({}, p, { visible: item.visible === false });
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
        dispatchCommands(mount, [{ kind: 4, objectId: item.id, data: { intensity: 0 } }]);
      } else {
        var restored = state.savedLightIntensity[key] || 1;
        dispatchCommands(mount, [{ kind: 4, objectId: item.id, data: { intensity: restored } }]);
      }
    }
    setTimeout(render, 20);
  }

  function toggleWireframeOverride(mount, surfaceID) {
    var sceneState = mount && mount.__gosxScene3DState;
    if (!sceneState || !sceneState.objects || typeof sceneState.objects.forEach !== "function") return;
    state.wireframe = !state.wireframe;
    var cmds = [];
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

  function toggleStatsHud(mount, snap, fps, tel) {
    state.statsHud = !state.statsHud;
    if (mount) {
      var nativeStats = mount.querySelector("[data-gosx-scene3d-stats]");
      if (nativeStats) {
        nativeStats.style.display = state.statsHud ? "" : "none";
      }
    }
    if (state.statsHud) startRafProbe();
    updateStatsHud(mount, snap, fps, tel);
    render();
  }

  function updateStatsHud(mount, snap, fps, tel) {
    if (!state.statsHud) {
      if (state.hud && state.hud.parentNode) state.hud.parentNode.removeChild(state.hud);
      state.hud = null;
      return;
    }
    ensureStyle();
    if (!state.hud) {
      state.hud = el("div", { id: HUD_ID, "data-gosx-lantern-stats": "true" });
      document.body.appendChild(state.hud);
    }
    var counts = (snap && snap.counts) || {};
    var ft = (snap && snap.frameTiming) || {};
    var gpuStr = ft.gpuMS != null ? num(ft.gpuMS, 2) + " ms" : (ft.status || "–");
    var fpsStr = fps && fps.value != null ? num(fps.value, 0) + " fps" + (fps.mode === "rAF" ? " (rAF)" : "") : "–";
    var lines = [
      "Lantern Stats · " + ((snap && snap.renderer) || (tel && tel.backend) || "?"),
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

  function collectSceneNodes(mount) {
    var nodes = [];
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

  function sliderRow(label, value, min, max, step, onChange) {
    var valNum = typeof value === "number" && isFinite(value) ? value : 0;
    var valSpan = el("span", { class: "ln-v", text: num(valNum, step < 0.1 ? 2 : 1) });
    var input = el("input", {
      type: "range",
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(valNum),
      oninput: function (e) {
        var next = parseFloat(e.target.value);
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

  function colorRow(label, value, onChange) {
    var hex = typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value : "#ffffff";
    var valSpan = el("span", { class: "ln-v", text: hex });
    var input = el("input", {
      type: "color",
      value: hex,
      oninput: function (e) {
        valSpan.textContent = e.target.value;
        onChange(e.target.value);
      },
    });
    return el("div", { class: "ln-ctrl" }, [
      el("span", { class: "ln-k", text: label }),
      input,
    ]);
  }

  function buildMaterialControls(mount, node) {
    if (!mount || !node || !node.raw) return null;
    var raw = node.raw;
    var controls = [];

    if (node.type === "mesh") {
      controls.push(sliderRow("roughness", raw.roughness != null ? raw.roughness : 0.5, 0, 1, 0.01, function (v) {
        dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { roughness: v } }]);
      }));
      controls.push(sliderRow("metalness", raw.metalness != null ? raw.metalness : 0, 0, 1, 0.01, function (v) {
        dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { metalness: v } }]);
      }));
      controls.push(sliderRow("opacity", raw.opacity != null ? raw.opacity : 1, 0, 1, 0.01, function (v) {
        dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { opacity: v } }]);
      }));
      controls.push(sliderRow("emissive", raw.emissive != null ? raw.emissive : 0, 0, 5, 0.05, function (v) {
        dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { emissive: v } }]);
      }));
      if (typeof raw.color === "string") {
        controls.push(colorRow("color", raw.color, function (v) {
          dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { color: v } }]);
        }));
      }
      var uniforms = raw.customUniforms;
      if (uniforms && typeof uniforms === "object") {
        Object.keys(uniforms).forEach(function (uName) {
          var uVal = uniforms[uName];
          if (typeof uVal === "number" && isFinite(uVal)) {
            var maxVal = Math.max(2, Math.ceil(Math.abs(uVal) * 3));
            controls.push(sliderRow("uniform · " + uName, uVal, -maxVal, maxVal, 0.01, function (v) {
              var next = Object.assign({}, raw.customUniforms);
              next[uName] = v;
              raw.customUniforms = next;
              dispatchCommands(mount, [{ kind: 3, objectId: node.id, data: { customUniforms: next } }]);
            }));
          }
        });
      }
    } else if (node.type === "light") {
      controls.push(sliderRow("intensity", raw.intensity != null ? raw.intensity : 1, 0, 10, 0.05, function (v) {
        dispatchCommands(mount, [{ kind: 4, objectId: node.id, data: { intensity: v } }]);
      }));
      if (typeof raw.color === "string") {
        controls.push(colorRow("color", raw.color, function (v) {
          dispatchCommands(mount, [{ kind: 4, objectId: node.id, data: { color: v } }]);
        }));
      }
    } else if (node.type === "model") {
      var mUniforms = raw.materialOverride && raw.materialOverride.customUniforms;
      if (mUniforms && typeof mUniforms === "object") {
        Object.keys(mUniforms).forEach(function (uName) {
          var uVal = mUniforms[uName];
          if (typeof uVal === "number" && isFinite(uVal)) {
            var maxVal = Math.max(2, Math.ceil(Math.abs(uVal) * 3));
            controls.push(sliderRow("uniform · " + uName, uVal, -maxVal, maxVal, 0.01, function (v) {
              var patch = {};
              patch[uName] = v;
              dispatchCommands(mount, [{ kind: 16, data: { models: [{ id: node.id, uniforms: patch }] } }]);
            }));
          }
        });
      }
    } else if (node.type === "postfx") {
      if (raw.kind === "toneMapping") {
        controls.push(sliderRow("exposure", raw.exposure != null ? raw.exposure : 1, 0.1, 4, 0.05, function (v) {
          dispatchCommands(mount, [{ kind: 17, data: { effects: [{ kind: "toneMapping", params: { exposure: v } }] } }]);
        }));
      } else if (raw.kind === "dof") {
        controls.push(sliderRow("focusDistance", raw.focusDistance != null ? raw.focusDistance : 5, 0.1, 50, 0.1, function (v) {
          dispatchCommands(mount, [{ kind: 17, data: { effects: [{ kind: "dof", params: { focusDistance: v } }] } }]);
        }));
      }
      if (raw.uniforms && typeof raw.uniforms === "object" && raw.name) {
        Object.keys(raw.uniforms).forEach(function (uName) {
          var uVal = raw.uniforms[uName];
          if (typeof uVal === "number" && isFinite(uVal)) {
            var maxVal = Math.max(2, Math.ceil(Math.abs(uVal) * 3));
            controls.push(sliderRow("uniform · " + uName, uVal, -maxVal, maxVal, 0.01, function (v) {
              var patch = {};
              patch[uName] = v;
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

  function syncSurfaceOptions(surfaces) {
    var sel = state.select;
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
    state.body.innerHTML = "";
    state.body.appendChild(el("div", { class: "ln-empty", text:
      debug() ? "waiting for a scene to mount…" : "no gosx Scene3D runtime on this page" }));
  }

  function activeInputInPanel() {
    if (state.interacting) return true;
    var active = document.activeElement;
    return Boolean(active && state.panel && state.panel.contains(active) && /^(INPUT|SELECT)$/.test(active.tagName || ""));
  }

  function render() {
    if (!state.open || !state.panel) return;
    var surfaces = listSurfaces();
    if (!surfaces.length) { renderEmpty(); return; }
    syncSurfaceOptions(surfaces);

    var id = state.selectedSurface;
    var snap = inspect(id);
    var mount = mountForSnapshot(snap);
    var tel = telemetry(mount);
    var fps = computeFps(id, mount, snap);
    updateStatsHud(mount, snap, fps, tel);

    // Keep live sliders undisturbed while the user is actively dragging/editing.
    if (activeInputInPanel()) return;

    var frag = document.createDocumentFragment();

    // --- Debug View Toggles ---
    frag.appendChild(section("debug views", [
      el("div", { class: "ln-toolbar" }, [
        el("button", {
          type: "button",
          class: "ln-btn" + (state.wireframe ? " is-active" : ""),
          "data-lantern-toggle": "wireframe",
          text: state.wireframe ? "Wireframe: ON" : "Wireframe: OFF",
          onclick: function () { toggleWireframeOverride(mount, id); },
        }),
        el("button", {
          type: "button",
          class: "ln-btn" + (state.statsHud ? " is-active" : ""),
          "data-lantern-toggle": "stats",
          text: state.statsHud ? "Stats HUD: ON" : "Stats HUD: OFF",
          onclick: function () { toggleStatsHud(mount, snap, fps, tel); },
        }),
      ]),
    ]));

    // --- Perf strip ---
    var perfRows = [];
    var fpsTxt = fps.value != null
      ? num(fps.value, 0) + " fps" + (fps.mode === "rAF" ? " (rAF)" : "")
      : "measuring…";
    perfRows.push(row("fps", fpsTxt, fps.value != null && fps.value < 45 ? "ln-warn" : ""));
    if (snap && snap.frameTiming) {
      var ft = snap.frameTiming;
      perfRows.push(row("gpu-ms", ft.gpuMS != null ? num(ft.gpuMS, 2) + " ms" : String(ft.status || "unavailable")));
      if (ft.cpuSubmitMS != null) perfRows.push(row("cpu-submit", num(ft.cpuSubmitMS, 2) + " ms"));
    }
    if (tel) {
      perfRows.push(row("backend", String(tel.backend || "?")));
      perfRows.push(row("tier", String(tel.capabilityTier || "?")));
      perfRows.push(row("quality-ms", num(tel.qualityFrameMs, 1)));
      perfRows.push(row("dpr-cap", num(tel.qualityDprCap, 2)));
      perfRows.push(row("postfx-supp", bool(tel.qualityPostfxSuppressed)));
      perfRows.push(row("in-viewport", bool(tel.inViewport)));
      perfRows.push(row("dropped", String(tel.dropped != null ? tel.dropped : 0), (tel.dropped > 0 ? "ln-warn" : "")));
      perfRows.push(row("device-mem", (tel.deviceMemory > 0 ? tel.deviceMemory + " GB" : "–") + " / " + (tel.hardwareConcurrency > 0 ? tel.hardwareConcurrency + " cores" : "– cores")));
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
            "data-lantern-node": node.id,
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
              "data-lantern-vis": node.id,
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

    // --- Live PBR / Selena Uniform Controls ---
    if (liveNodes.length && state.selectedNode) {
      var activeNode = null;
      for (var si = 0; si < liveNodes.length; si++) {
        if (liveNodes[si].type === state.selectedNode.type && liveNodes[si].id === state.selectedNode.id) {
          activeNode = liveNodes[si];
          break;
        }
      }
      if (activeNode) {
        var ctrlRows = buildMaterialControls(mount, activeNode);
        if (ctrlRows) {
          frag.appendChild(section("inspector · " + activeNode.id, ctrlRows));
        }
      }
    }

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

    state.body.innerHTML = "";
    state.body.appendChild(frag);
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
    state.panel.style.display = "";
    state.open = true;
    startRafProbe();
    startPolling();
  }

  function close() {
    state.open = false;
    stopPolling();
    if (!state.statsHud) stopRafProbe();
    if (state.panel) state.panel.style.display = "none";
  }

  function toggle() {
    if (state.open) close(); else open();
  }

  function onKeyDown(e) {
    if (!e || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    var code = e.code || "";
    var key = (e.key || "").toLowerCase();
    if (code !== "KeyD" && key !== "d") return;
    var t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ""))) return;
    e.preventDefault();
    toggle();
  }

  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("beforeunload", function () {
    stopPolling();
    stopRafProbe();
    document.removeEventListener("keydown", onKeyDown, true);
  }, { once: true });

  window.__gosx_lantern = { open: open, close: close, toggle: toggle, render: render };

  try {
    if (window.console && typeof console.info === "function") {
      console.info("%c🏮 Lantern%c gosx Scene3D inspector ready — press Shift+D",
        "color:#ffb86c;font-weight:700", "color:inherit");
    }
  } catch (_e) { /* ignore */ }
})();
