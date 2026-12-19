// overlays.ts — the Scene3D stats and inspector overlays.
// @ts-check
//
// Both are development aids. createSceneStatsOverlay draws the frame counter
// and createSceneInspectorOverlay draws the scene-graph inspector. Each stays
// inert unless the scene props enable it.
//
// This file is a gate candidate: a production scene enables neither.

/**
 * @typedef {object} GoSXSceneOverlayController
 * @property {HTMLElement} element
 * @property {(bundle: object, frameStart: number, renderer: object, viewport: object) => void} update
 */
  function createSceneStatsOverlay(mount: any, enabled: any) {
    if (!mount || !enabled || typeof document.createElement !== "function") {
      return null;
    }
    const element = document.createElement("div");
    element.setAttribute("data-gosx-scene3d-stats", "true");
    element.setAttribute("aria-hidden", "true");
    element.style.position = "absolute";
    element.style.left = "8px";
    element.style.top = "8px";
    element.style.zIndex = "8";
    element.style.pointerEvents = "none";
    element.style.font = "11px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    element.style.color = "#d9f7ff";
    element.style.background = "rgba(4, 10, 16, 0.72)";
    element.style.border = "1px solid rgba(141, 225, 255, 0.22)";
    element.style.borderRadius = "6px";
    element.style.padding = "6px 7px";
    element.style.whiteSpace = "pre";
    element.style.backdropFilter = "blur(6px)";
    mount.appendChild(element);
    return {
      element,
      update(bundle: any, frameStart: any, renderer: any, viewport: any) {
        const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
        const frameMS = Math.max(0, now - sceneNumber(frameStart, now));
        const fps = frameMS > 0 ? Math.min(999, 1000 / frameMS) : 0;
        const meshes = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects.length : 0;
        const world = Array.isArray(bundle && bundle.objects) ? bundle.objects.length : 0;
        const points = Array.isArray(bundle && bundle.points) ? bundle.points.length : 0;
        const instanced = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes.length : 0;
        const surfaces = Array.isArray(bundle && bundle.surfaces) ? bundle.surfaces.length : 0;
        const drawCalls = meshes + world + points + instanced + surfaces;
        const materialCount = Array.isArray(bundle && bundle.materials) ? bundle.materials.length : 0;
        element.textContent =
          "fps " + fps.toFixed(0) + "  ms " + frameMS.toFixed(1) + "\n" +
          "draw " + drawCalls + "  mat " + materialCount + "\n" +
          "meshV " + Math.floor(sceneNumber(bundle && bundle.worldMeshVertexCount, 0)) +
          "  lineV " + Math.floor(sceneNumber(bundle && bundle.worldVertexCount, 0)) + "\n" +
          String(renderer && (renderer.type || renderer.kind) || "renderer") +
          "  " + Math.floor(sceneNumber(viewport && viewport.cssWidth, 0)) + "x" + Math.floor(sceneNumber(viewport && viewport.cssHeight, 0));
      },
      dispose() {
        if (element.parentNode === mount) {
          mount.removeChild(element);
        }
      },
    };
  }

  function sceneMountInspector(mount: any, state: any, snapshot: () => any, renderer: () => any,
    pick: () => any, render: () => void, stats: () => any) {
    return createSceneInspectorOverlay(mount, true, snapshot, {
      state, renderer, pick, render, stats,
      patch: (id: string, patch: any) => applySceneObjectPatch(state, id, patch),
    });
  }

  function createSceneInspectorOverlay(mount: any, enabled: any, readSnapshot: any, live?: any) {
    if (!mount || !enabled || typeof document.createElement !== "function") {
      return null;
    }
    const element = document.createElement("div");
    element.setAttribute("data-gosx-scene3d-inspector", "true");
    element.setAttribute("aria-hidden", "true");
    element.style.position = "absolute";
    element.style.right = "8px";
    element.style.top = "8px";
    element.style.zIndex = "9";
    element.style.pointerEvents = "none";
    element.style.font = "11px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    element.style.color = "#edf8f2";
    element.style.background = "rgba(3, 12, 10, 0.78)";
    element.style.border = "1px solid rgba(139, 235, 190, 0.24)";
    element.style.borderRadius = "6px";
    element.style.padding = "7px 8px";
    element.style.whiteSpace = "pre";
    element.style.minWidth = "190px";
    element.style.maxWidth = "280px";
    element.style.backdropFilter = "blur(6px)";
    mount.setAttribute("data-gosx-scene3d-inspector-enabled", "true");
    mount.appendChild(element);

    const controls = live && typeof element.replaceChildren === "function" ? createSceneInspectorControls(element, live) : null;
    if (controls) mount.__gosxScene3DInspector = element;
    const readout = controls?.readout || element;
    let sampledAt = -Infinity;
    let timer: any = null;
    let lastReady = false, sampledPick: any = null, lastRenderer: any = null;
    let disposed = false;
    function update(force = false) {
      if (disposed) return;
      const now = Date.now();
      if (!force && controls && lastReady && sampledPick === live.pick() && lastRenderer === live.renderer() && now >= sampledAt && now - sampledAt < 200) {
        if (timer === null) timer = setTimeout(() => { timer = null; update(true); }, 200 - (now - sampledAt));
        return;
      }
      if (timer !== null) { clearTimeout(timer); timer = null; }
      sampledAt = now;
      const snapshot = typeof readSnapshot === "function" ? readSnapshot() : null;
      if (!snapshot) {
        readout.textContent = "Scene3D\npending";
        return;
      }
      const counts = snapshot.counts || {};
      const viewport = snapshot.viewport || {};
      const resources = snapshot.gpuResources || {};
      const renderLoop = snapshot.renderLoop || {};
      const htmlTextures = resources.htmlTextures || {};
      const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
      let warnCount = 0;
      let errorCount = 0;
      for (let i = 0; i < diagnostics.length; i += 1) {
        const severity = String(diagnostics[i] && diagnostics[i].severity || "").toLowerCase();
        if (severity === "warn" || severity === "warning") {
          warnCount += 1;
        } else if (severity === "error" || severity === "fatal") {
          errorCount += 1;
        }
      }
      const renderer = snapshot.renderer || "unknown";
      const fallback = snapshot.fallbackReason ? " fallback " + snapshot.fallbackReason : "";
      const lastPick = snapshot.lastPick || null;
      const pickTarget = lastPick && (lastPick.targetID || lastPick.objectID || lastPick.hoverID || lastPick.downID || lastPick.id);
      const pickType = lastPick && lastPick.type ? String(lastPick.type) : "pick";
      const meshCount = sceneNumber(counts.meshObjects, 0) + sceneNumber(counts.worldObjects, 0);
      const lines = [
        "Scene3D",
        "backend " + renderer + fallback,
        "ready " + (snapshot.ready ? "yes" : "no") + "  active " + (snapshot.active ? "yes" : "no"),
        "loop " + (renderLoop.active ? "active" : "stopped") + "  " + (renderLoop.reason || "unknown"),
        "view " + Math.floor(sceneNumber(viewport.cssWidth, 0)) + "x" + Math.floor(sceneNumber(viewport.cssHeight, 0)) +
          "  dpr " + sceneNumber(viewport.devicePixelRatio, 1).toFixed(2),
        "draw " + Math.floor(sceneNumber(counts.drawCalls, 0)) + "  mat " + Math.floor(sceneNumber(counts.materials, 0)),
        "mesh " + Math.floor(meshCount) + "  inst " + Math.floor(sceneNumber(counts.instancedMeshes, 0)),
        "html " + Math.floor(sceneNumber(counts.html, 0)) + "  tex " +
          Math.floor(sceneNumber(htmlTextures.ready, 0)) + "/" + Math.floor(sceneNumber(htmlTextures.count, 0)),
        "diag " + diagnostics.length + "  warn " + warnCount + "  err " + errorCount,
      ];
      if (pickTarget) {
        lines.push("pick " + pickType + " " + String(pickTarget));
      }
      if (controls) {
        lastReady = !!snapshot.ready;
        sampledPick = live.pick();
        lastRenderer = live.renderer();
        controls.refresh(snapshot, pickTarget);
      }
      readout.textContent = lines.join("\n");
    }

    update();
    return {
      element,
      update,
      inspectBuffer: controls?.inspectBuffer,
      effects: controls?.effects || ((source: any) => source),
      dispose() {
        disposed = true;
        if (timer !== null) clearTimeout(timer);
        if (mount.__gosxScene3DInspector === element) delete mount.__gosxScene3DInspector;
        controls?.dispose();
        if (element.parentNode === mount) {
          mount.removeChild(element);
        }
      },
    };
  }

  // The inspector edits this mount's live state. Post passes are overridden at
  // bundle construction so the quality ladder keeps its own authored list.
  function createSceneInspectorControls(root: HTMLElement, live: any) {
    const state = live.state;
    const stop = (event: Event) => event.stopPropagation();
    const events = ["pointerdown", "pointermove", "pointerup", "click", "dblclick", "wheel", "keydown", "keyup", "touchstart", "touchmove"];
    for (const name of events) root.addEventListener(name, stop);
    function add(parent: HTMLElement, type: string, text = "", styles = "") {
      const item = document.createElement(type);
      item.style.cssText = styles;
      item.textContent = text;
      parent.appendChild(item);
      return item;
    }
    root.removeAttribute("aria-hidden");
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Scene3D inspector");
    root.style.cssText = "position:absolute;top:10px;right:10px;z-index:9;pointer-events:auto;box-sizing:border-box;width:min(302px,95%);max-height:calc(100% - 20px);overflow:auto;overscroll-behavior:contain;accent-color:#71e8ce;color-scheme:dark;background:#111923f5;color:#edf5fc;font:12px/1.45 system-ui,sans-serif;border:1px solid #3c4d5f;border-radius:10px;box-shadow:0 6px 24px #0004;padding:10px 13px";
    const top = add(root, "details") as HTMLDetailsElement;
    top.open = true;
    const heading = "font-weight:600;cursor:pointer;color:#b1f3e6;padding:4px 0";
    const title = add(top, "summary", "Scene3D", heading);
    const summary = add(top, "div", "", "white-space:pre;font:11px/1.6 ui-monospace,monospace;color:#ccddea");
    summary.setAttribute("aria-label", "Frame statistics");
    const chart = add(top, "div", "", "font:11px/1.65 ui-monospace,monospace;white-space:pre;margin:6px 0 10px");
    chart.setAttribute("aria-label", "Measured GPU pass times");
    const viewRow = add(top, "div", "", "padding:0 0 8px");
    const view = add(viewRow, "select", "", "width:100%;background:#0a1118;border:1px solid #405266;border-radius:4px;padding:5px;color:inherit") as HTMLSelectElement;
    view.setAttribute("aria-label", "Render buffer");
    for (const [key, name] of [["", "Final color"], ["depth", "Camera depth"], ["normal", "World normals"],
      ["rough", "Roughness"], ["albedo", "Diffuse albedo"], ["sss", "Subsurface mask"],
      ["c0", "Shadow cascade 1"], ["c1", "Shadow cascade 2"], ["c2", "Shadow cascade 3"], ["c3", "Shadow cascade 4"],
      ["atlas", "Shadow atlas"], ["vsm", "Virtual shadow pages"], ["ddgi", "DDGI irradiance"], ["meshlets", "Meshlet IDs"], ["triangles", "Triangle IDs"]]) {
      (add(view, "option", name) as HTMLOptionElement).value = key;
    }
    const status = add(viewRow, "div", "", "color:#a2b9ce");
    status.setAttribute("role", "status");
    const inspectBuffer = {
      view: "",
      report(message: string) {
        if (status.textContent !== message) status.textContent = message;
      },
    };
    view.onchange = () => {
      inspectBuffer.view = view.value;
      inspectBuffer.report(view.value ? "Waiting for a frame" : "");
      live.render();
    };
    function section(name: string, open = false) {
      const block = add(top, "details", "", "border-top:1px solid #344453;padding:4px 0") as HTMLDetailsElement;
      block.open = open;
      add(block, "summary", name, heading);
      return block;
    }
    const surface = section("Material", true);
    const choose = add(surface, "input", "", "box-sizing:border-box;width:100%;background:#0a1118;border:1px solid #405266;border-radius:4px;padding:5px 7px;color:inherit;margin-bottom:4px") as HTMLInputElement;
    choose.placeholder = "Pick an object or enter its ID";
    choose.setAttribute("aria-label", "Object ID");
    const note = add(surface, "div", "", "color:#a2b9ce;overflow-wrap:anywhere");
    const passPanel = section("Post effects", true);
    const passes = add(passPanel, "div");
    const readout = add(section("Scene statistics"), "div", "", "white-space:pre-wrap;font:11px/1.5 ui-monospace,monospace;overflow-wrap:anywhere");
    function slider(parent: HTMLElement, label: string, max: number, step: number, write: (value: number) => void, min = 0) {
      const row = add(parent, "label", label, "display:grid;grid-template-columns:76px 1fr 44px;gap:5px;align-items:center;padding:3px 0");
      const input = add(row, "input", "", "min-width:0;width:100%;height:18px;margin:0") as HTMLInputElement;
      const output = add(row, "span", "", "text-align:right;font-variant-numeric:tabular-nums;color:#cee1f7");
      const decimals = step < 0.01 ? 3 : 2;
      input.type = "range";
      input.setAttribute("aria-label", label);
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.oninput = () => {
        const value = input.valueAsNumber;
        if (!Number.isFinite(value)) return;
        output.textContent = value.toFixed(decimals);
        write(value);
        live.render();
      };
      return (value: number, disabled = false) => {
        if (document.activeElement !== input) {
          input.value = String(value);
          output.textContent = Number(value).toFixed(decimals);
        }
        input.disabled = disabled;
      };
    }
    function target() {
      const object = state.objects?.get(choose.value);
      if (object && object.material && Array.isArray(state.materials)) {
        for (let i = state.materials.length - 1; i >= 0; i--) {
          const m = state.materials[i];
          if (m && (m.name === object.material || m.id === object.material)) return m;
        }
      }
      return object;
    }
    function change(key: string) {
      return (value: number) => {
        const material = target();
        if (!material) return;
        if (state.objects.get(choose.value) === material) live.patch(choose.value, { [key]: value });
        else material[key] = value;
      };
    }
    const roughness = slider(surface, "Roughness", 1, 0.01, change("roughness"));
    const metalness = slider(surface, "Metalness", 1, 0.01, change("metalness"));
    const relief = slider(surface, "Parallax", 0.15, 0.001, change("parallaxScale"));
    const exposure = slider(surface, "Exposure", 4, 0.01, (value) => {
      state.environment = { ...state.environment, exposure: value };
    }, 0.01);
    function refreshMaterial() {
      const material = target();
      const obj = state.objects?.get(choose.value);
      note.textContent = !obj ? "Select a mesh to edit" : material === obj ? String(obj.kind || "Mesh") : "Shared · " + obj.material;
      roughness(sceneNumber(material?.roughness, 0.5), !material);
      metalness(sceneNumber(material?.metalness, 0), !material);
      relief(sceneNumber(material?.parallaxScale, 0), !(material?.heightMap || material?.ormMap || obj?.heightMap || obj?.ormMap));
      exposure(sceneNumber(state.environment?.exposure, 1));
    }
    choose.onchange = refreshMaterial;
    let prevPick = "";
    let rows: any[] = [];
    const disabled = new WeakSet<object>();
    const overrides = new WeakMap<object, any>();
    let edited = false;
    function refreshEffects(source: any[]) {
      if (passes.childElementCount && rows.length === source.length && source.every((e, i) => e === rows[i])) return;
      passes.replaceChildren();
      rows = source.slice();
      if (!rows.length) add(passes, "span", "No active post effects", "color:#a2b9ce");
      for (const pass of rows) {
        if (!pass || typeof pass !== "object") continue;
        const row = add(passes, "label", "", "display:flex;align-items:center;gap:6px;min-height:24px");
        const box = add(row, "input") as HTMLInputElement;
        box.type = "checkbox";
        box.checked = !disabled.has(pass);
        add(row, "span", String(pass.name || pass.kind || "Pass"));
        box.onchange = () => {
          if (box.checked) disabled.delete(pass); else disabled.add(pass);
          edited = true;
          live.render();
        };
        const key = pass.kind === "toneMapping" ? "exposure" : "intensity";
        if (typeof pass[key] !== "number" || pass[key] < 0) continue;
        const set = slider(passes, key === "exposure" ? "Exposure" : "Intensity", Math.max(4, pass[key] * 2), 0.01, (value) => {
          overrides.set(pass, { [key]: value });
          edited = true;
        });
        set(overrides.get(pass)?.[key] ?? pass[key]);
      }
    }
    const times = [["Shadow", "shadowMS"], ["Skin", "skinMS"], ["Clusters", "clusterMS"], ["Main", "mainMS"], ["Tail", "tailMS"]];
    return {
      readout, inspectBuffer,
      effects(source: any[]) {
        if (!edited || !source?.length) return source;
        const result = [];
        for (const pass of source) {
          if (disabled.has(pass)) continue;
          const patch = overrides.get(pass);
          result.push(patch ? { ...pass, ...patch } : pass);
        }
        return result;
      },
      refresh(snapshot: any, picked: any) {
        viewRow.hidden = snapshot.renderer !== "webgpu";
        const id = picked != null ? String(picked) : "";
        if (id && id !== prevPick && state.objects?.has(id) && document.activeElement !== choose) choose.value = id;
        prevPick = id;
        if (!choose.value && document.activeElement !== choose && state.objects?.size) choose.value = String(state.objects.keys().next().value);
        refreshMaterial();
        refreshEffects(state.postEffects || []);
        const stats = live.stats?.();
        const sample = snapshot.gpuPasses;
        const total = sample && (sample.frameMS > 0 ? sample.frameMS : sample.sceneMS);
        const measured = total > 0 ? total : stats?.gpuSamples > 0 ? stats.gpuMS : 0;
        title.textContent = "Scene3D · " + (snapshot.renderer || "starting") + (measured > 0 ? " · GPU " + measured.toFixed(2) + " ms" : "");
        summary.textContent = stats && stats.frames > 0
          ? (stats.fps > 0 ? Math.round(stats.fps) + " fps  ·  " : "") + stats.width + " × " + stats.height +
            "  ·  " + (stats.tier || "fixed") + "\nCPU p95  " + stats.cpuP95MS.toFixed(2) + " ms" +
            (stats.gpuSamples > 0 ? "    GPU p95  " + stats.gpuP95MS.toFixed(2) + " ms" : "")
          : "Waiting for the first frame";
        const lines = [];
        if (total > 0) for (const [label, key] of times) {
          const ms = sample[key];
          if (!(ms >= 0) || !Number.isFinite(ms)) continue;
          const width = Math.min(15, Math.round(15 * ms / total));
          lines.push(label.padEnd(9) + "━".repeat(width).padEnd(15) + ms.toFixed(2).padStart(6) + " ms");
        }
        chart.textContent = lines.length ? lines.join("\n") :
          stats?.gpuSamples > 0 ? "GPU mean  " + stats.gpuMS.toFixed(2) + " ms  ·  " + stats.gpuSamples + " frames" :
          stats?.frames < 30 ? "Waiting for GPU timings" : "GPU timestamps unavailable";
      },
      dispose() {
        for (const name of events) root.removeEventListener(name, stop);
        root.replaceChildren();
        rows = [];
      },
    };
  }
