// Applies "elio" events (rebuilt compute kernels) and "elio-uniforms" events
// (live values) to every mounted Scene3D through the command bus. dev/elio.go
// puts this script after the reload script, whose event stream it shares.

/** What an event applies to, and the values it carries. */
interface ElioTarget {
  targetId?: string; graphId?: string; material?: string; name?: string; source?: string;
  params?: DevUniforms; uniforms?: DevUniforms;
}
interface ElioPayload extends ElioTarget {
  sha256?: string; compileMs?: number; module?: DevComputeGraph["module"];
  computeWGSL?: string; computeEntry?: string; kernels?: Partial<Record<DevWaterKernel, string>>;
}
interface Window {
  __gosx_dev_elio_swap?: (payload: ElioPayload) => number;
  __gosx_dev_elio_patch_uniforms?: (payload: ElioTarget) => number;
}

(function() {
  if (window.__gosxDevElio) {
    return;
  }
  window.__gosxDevElio = true;

  function mergeMissing(prev: DevUniforms | null | undefined, defaults: DevUniforms) {
    if (!defaults || typeof defaults !== "object") {
      return prev;
    }
    var out: DevUniforms = Object.assign({}, prev || {});
    var changed = false;
    Object.keys(defaults).forEach(function(k) {
      if (!Object.prototype.hasOwnProperty.call(out, k)) {
        out[k] = defaults[k];
        changed = true;
      }
    });
    return changed ? out : prev;
  }

  function matchGraph(g: DevComputeGraph, p: ElioTarget) {
    if (!g || typeof g !== "object") {
      return false;
    }
    if (p.graphId && g.id === p.graphId) {
      return true;
    }
    if (p.targetId && g.id === p.targetId) {
      return true;
    }
    if (p.name && g.module && g.module.name === p.name) {
      return true;
    }
    return !p.graphId && !p.targetId && !p.name && !p.material;
  }

  function matchParticle(cp: DevParticles, p: ElioTarget) {
    if (!cp || typeof cp !== "object") {
      return false;
    }
    if (p.targetId && cp.id === p.targetId) {
      return true;
    }
    if (p.graphId && cp.id === p.graphId) {
      return true;
    }
    if (p.name && cp.id === p.name) {
      return true;
    }
    return !p.targetId && !p.graphId && !p.name && !p.material && cp.computeBackend === "elio";
  }

  function matchWater(w: DevWaterSystem, p: ElioTarget) {
    if (!w || typeof w !== "object") {
      return false;
    }
    if (p.targetId && w.id === p.targetId) {
      return true;
    }
    if (p.graphId && w.id === p.graphId) {
      return true;
    }
    if (p.source && w.computeSource === p.source) {
      return true;
    }
    if (p.source && w.computeSourceFiles && typeof w.computeSourceFiles === "object") {
      var hit = false;
      Object.keys(w.computeSourceFiles).forEach(function(k) {
        if (w.computeSourceFiles![k] === p.source) {
          hit = true;
        }
      });
      if (hit) {
        return true;
      }
    }
    return !p.targetId && !p.graphId && !p.source && w.computeBackend === "elio";
  }

  function swapElio(payload: ElioPayload) {
    var api = (window.__gosx && window.__gosx.scene3d) as DevSceneAPI | undefined;
    if (!api || typeof api.dispatchCommands !== "function" || !payload) {
      return 0;
    }
    var swapped = 0;
    var defaults: DevUniforms = Object.assign({}, payload.uniforms || {}, payload.params || {});
    var hasDefaults = Object.keys(defaults).length > 0;
    document.querySelectorAll<DevSceneMount>("[data-gosx-scene3d-mounted]").forEach(function(mount) {
      var state = mount.__gosxScene3DState;
      if (!state) {
        return;
      }
      var prevGraphs = Array.isArray(state.computeGraphs) ? state.computeGraphs.slice() : void 0;
      var prevCp = Array.isArray(state.computeParticles) ? state.computeParticles.slice() : [];
      var prevWater = Array.isArray(state.waterSystems) ? state.waterSystems.slice() : [];
      var graphHits = 0;
      var nextGraphs = Array.isArray(state.computeGraphs) ? state.computeGraphs.map(function(g) {
        if (!payload.module || !matchGraph(g, payload)) {
          return g;
        }
        graphHits++;
        var mod = Object.assign({}, g.module || {}, payload.module);
        if (payload.sha256) {
          mod.sha256 = payload.sha256;
        }
        var nextG = Object.assign({}, g, { module: mod });
        if (hasDefaults) {
          nextG.params = mergeMissing(g.params, defaults);
        }
        return nextG;
      }) : state.computeGraphs;
      var cpHits = 0;
      var nextCp = Array.isArray(state.computeParticles) ? state.computeParticles.map(function(cp) {
        if (!payload.computeWGSL || !matchParticle(cp, payload)) {
          return cp;
        }
        cpHits++;
        var nextC = Object.assign({}, cp, { computeWGSL: payload.computeWGSL });
        if (payload.computeEntry) {
          nextC.computeEntry = payload.computeEntry;
        }
        if (hasDefaults) {
          nextC.renderUniforms = mergeMissing(cp.renderUniforms, defaults);
        }
        return nextC;
      }) : [];
      var waterHits = 0;
      var kernelFields: DevWaterKernel[] = ["simulationWGSL", "normalWGSL", "causticsWGSL", "seedWGSL", "dropWGSL", "displacementWGSL", "objectShadowWGSL"];
      var nextWater = Array.isArray(state.waterSystems) ? state.waterSystems.map(function(w) {
        if (!payload.kernels || typeof payload.kernels !== "object" || !matchWater(w, payload)) {
          return w;
        }
        var changed = false;
        var nextW = Object.assign({}, w);
        kernelFields.forEach(function(f) {
          if (typeof payload.kernels![f] === "string" && payload.kernels![f]) {
            nextW[f] = payload.kernels![f];
            changed = true;
          }
        });
        if (changed) {
          waterHits++;
          return nextW;
        }
        return w;
      }) : [];
      if (graphHits || cpHits || waterHits) {
        swapped += graphHits + cpHits + waterHits;
        var prevData: DevSceneState = { points: state.points || [], computeParticles: prevCp, waterSystems: prevWater };
        if (Array.isArray(prevGraphs)) {
          prevData.computeGraphs = prevGraphs;
        }
        var data: DevSceneState = { points: state.points || [], computeParticles: nextCp, waterSystems: nextWater };
        if (Array.isArray(nextGraphs)) {
          data.computeGraphs = nextGraphs;
        }
        api!.dispatchCommands(mount, [{ kind: 6, data }]).catch(function(err) {
          console.error("[gosx dev] elio hot-swap failed, rolling back:", err);
          api!.dispatchCommands(mount, [{ kind: 6, data: prevData }]).catch(function() {});
          if (typeof window.__gosxDevShowError === "function") {
            window.__gosxDevShowError({ subsystem: "elio", error: String(err && err.message ? err.message : err), rolledBack: true, preserveLiveScene: true, diagnostics: [{ subsystem: "elio", file: payload.source || "", severity: "error", message: "Compute graph/kernel compilation failed; rolled back to previous valid state: " + String(err && err.message ? err.message : err) }] });
          }
        });
      }
    });
    return swapped;
  }

  function patchUniforms(payload: ElioTarget) {
    var api = (window.__gosx && window.__gosx.scene3d) as DevSceneAPI | undefined;
    if (!api || typeof api.dispatchCommands !== "function" || !payload) {
      return 0;
    }
    var patch: DevUniforms = Object.assign({}, payload.uniforms || {}, payload.params || {});
    if (!Object.keys(patch).length) {
      return 0;
    }
    var patched = 0;
    document.querySelectorAll<DevSceneMount>("[data-gosx-scene3d-mounted]").forEach(function(mount) {
      var state = mount.__gosxScene3DState;
      if (!state) {
        return;
      }
      var commands: InspectorCommand[] = [];
      var graphHits = 0;
      var nextGraphs = Array.isArray(state.computeGraphs) ? state.computeGraphs.map(function(g) {
        if (!matchGraph(g, payload)) {
          return g;
        }
        graphHits++;
        return Object.assign({}, g, { params: Object.assign({}, g.params || {}, patch) });
      }) : state.computeGraphs;
      var cpHits = 0;
      var nextCp = Array.isArray(state.computeParticles) ? state.computeParticles.map(function(cp) {
        if (!matchParticle(cp, payload)) {
          return cp;
        }
        cpHits++;
        return Object.assign({}, cp, { renderUniforms: Object.assign({}, cp.renderUniforms || {}, patch) });
      }) : [];
      if (graphHits || cpHits) {
        patched += graphHits + cpHits;
        var data: DevSceneState = { points: state.points || [], computeParticles: nextCp, waterSystems: state.waterSystems || [] };
        if (Array.isArray(nextGraphs)) {
          data.computeGraphs = nextGraphs;
        }
        commands.push({ kind: 6, data });
      }
      if (state.objects && typeof state.objects.forEach === "function") {
        state.objects.forEach(function(obj, id) {
          if (!obj) {
            return;
          }
          var matchId = payload.targetId && (obj.id === payload.targetId || id === payload.targetId);
          var matchMat = payload.material && obj.shaderLayout && obj.shaderLayout.material === payload.material;
          if (!matchId && !matchMat) {
            return;
          }
          patched++;
          commands.push({ kind: 3, objectId: obj.id || id, data: { customUniforms: Object.assign({}, obj.customUniforms || {}, patch) } });
        });
      }
      if (Array.isArray(state.postEffects) && state.postEffects.length) {
        var fxHits = 0;
        var nextFx = state.postEffects.map(function(fx) {
          if (!fx) {
            return fx;
          }
          var matchId = payload.targetId && fx.id === payload.targetId;
          var matchMat = payload.material && fx.shaderLayout && fx.shaderLayout.material === payload.material;
          if (!matchId && !matchMat) {
            return fx;
          }
          fxHits++;
          return Object.assign({}, fx, { uniforms: Object.assign({}, fx.uniforms || {}, patch) });
        });
        if (fxHits) {
          patched += fxHits;
          commands.push({ kind: 7, data: { postEffects: nextFx, postFXMaxPixels: state.postFXMaxPixels || 0 } });
        }
      }
      if (commands.length) {
        api!.dispatchCommands(mount, commands).catch(function(err) {
          console.error("[gosx dev] elio uniform live-patch failed:", err);
        });
      }
    });
    return patched;
  }

  window.__gosx_dev_elio_swap = swapElio;

  window.__gosx_dev_elio_patch_uniforms = patchUniforms;
  var source = window.__gosxDevEvents || new EventSource("/gosx/dev/events");

  source.addEventListener("elio", function(event) {
    var payload: ElioPayload;
    try {
      payload = JSON.parse(event.data || "{}");
    } catch (_) {
      console.error("[gosx dev] bad elio payload");
      return;
    }
    var n = swapElio(payload);
    if (console.debug) {
      console.debug("[gosx dev] elio " + payload.source + ": swapped " + n + " compute target(s) in " + (payload.compileMs || 0) + "ms");
    }
  });
  source.addEventListener("elio-uniforms", function(event) {
    var payload: ElioTarget;
    try {
      payload = JSON.parse(event.data || "{}");
    } catch (_) {
      console.error("[gosx dev] bad elio-uniforms payload");
      return;
    }
    var n = patchUniforms(payload);
    if (console.debug) {
      console.debug("[gosx dev] elio uniforms: patched " + n + " target(s)");
    }
  });
})();
