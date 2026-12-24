// Applies "selena" events to every mounted Scene3D. dev/selena.go puts this
// script after the reload script, whose event stream it shares. Each mesh object,
// named material, model, instanced mesh, instanced GLB mesh, points layer,
// computeParticles render shader and post effect whose Selena material has a
// rebuilt name gets the new shader fields through the Scene3D command bus, so the
// renderer compiles the new program in place. Uniform values stay, and the page is
// never reloaded. A page that does not use the material is left alone.

interface SelenaPayload {
  source?: string; compileMs?: number;
  materials?: (DevMaterialShaders & { material?: string })[];
}
interface Window { __gosx_dev_selena_swap?: (payload: SelenaPayload) => number }

(function() {
  if (window.__gosxDevSelena) {
    return;
  }
  window.__gosxDevSelena = true;

  function cloneLayoutPreservingSurface(prev: DevShaderLayout | null | undefined, next: DevShaderLayout | null | undefined) {
    if (!next || typeof next !== "object") {
      return next;
    }
    var cloned = Object.assign({}, next);
    var prevTex = prev && Array.isArray(prev.surfaceTextures) ? prev.surfaceTextures : null;
    var nextTex = Array.isArray(next.surfaceTextures) ? next.surfaceTextures : null;
    if (prevTex && nextTex) {
      var byName: Record<string, DevSurfaceTexture> = {};
      prevTex.forEach(function(t) {
        if (t && t.name) {
          byName[t.name] = t;
        }
      });
      cloned.surfaceTextures = nextTex.map(function(t, i) {
        if (!t || t.uri) {
          return t;
        }
        var old = t.name && byName[t.name] ? byName[t.name] : prevTex![i];
        if (!old || !old.uri) {
          return t;
        }
        var merged = Object.assign({}, t, { uri: old.uri, colorSpace: old.colorSpace || t.colorSpace });
        if (old.previewURI && old.refinementURI) {
          merged.previewURI = old.previewURI;
          merged.refinementURI = old.refinementURI;
        }
        return merged;
      });
    }
    return cloned;
  }

  function mergeUniformDefaults(prevUniforms: DevUniforms | null | undefined, nextLayout: DevShaderLayout | null | undefined) {
    var defaults = nextLayout && nextLayout.uniformBlock && Array.isArray(nextLayout.uniformBlock.defaults) ? nextLayout.uniformBlock.defaults : [];
    if (!defaults.length) {
      return prevUniforms;
    }
    var out: DevUniforms = Object.assign({}, prevUniforms || {});
    var changed = false;
    defaults.forEach(function(d) {
      if (!d || !d.name || Object.prototype.hasOwnProperty.call(out, d.name)) {
        return;
      }
      var vals = d.values;
      if (Array.isArray(vals)) {
        out[d.name] = vals.length === 1 ? vals[0] : vals.slice();
        changed = true;
      }
    });
    return changed ? out : prevUniforms;
  }

  function patchEntryMaterial(entry: DevSceneRecord, next: DevMaterialShaders, isPost: boolean) {
    var layout = entry && entry.shaderLayout;
    var nextLayout = cloneLayoutPreservingSurface(layout, next.shaderLayout);
    var curUniforms = isPost ? entry.uniforms : entry.customUniforms;
    var nextUniforms = mergeUniformDefaults(curUniforms, nextLayout);
    var patched = Object.assign({}, entry);
    if (isPost) {
      patched.vertexGLSL = next.customVertex;
      patched.fragmentGLSL = next.customFragment;
      patched.vertexWGSL = next.customVertexWGSL;
      patched.fragmentWGSL = next.customFragmentWGSL;
      patched.shaderLayout = nextLayout;
      if (nextUniforms !== curUniforms) {
        patched.uniforms = nextUniforms;
      }
    } else {
      patched.customVertex = next.customVertex;
      patched.customFragment = next.customFragment;
      patched.customVertexWGSL = next.customVertexWGSL;
      patched.customFragmentWGSL = next.customFragmentWGSL;
      patched.shaderLayout = nextLayout;
      if (nextUniforms !== curUniforms) {
        patched.customUniforms = nextUniforms;
      }
      if (entry.specularFragmentGLSL || entry.specularFragmentWGSL || next.specularFragmentGLSL || next.specularFragmentWGSL) {
        patched.specularFragmentGLSL = next.specularFragmentGLSL || "";
        patched.specularFragmentWGSL = next.specularFragmentWGSL || "";
      }
    }
    return patched;
  }

  function patchComputeParticleMaterial(entry: DevParticles, next: DevMaterialShaders) {
    var layout = entry && entry.renderShaderLayout;
    var nextLayout = cloneLayoutPreservingSurface(layout, next.shaderLayout);
    var curUniforms = entry && entry.renderUniforms;
    var nextUniforms = mergeUniformDefaults(curUniforms, nextLayout);
    var patched = Object.assign({}, entry);
    patched.renderVertex = next.customVertex;
    patched.renderFragment = next.customFragment;
    patched.renderVertexWGSL = next.customVertexWGSL;
    patched.renderFragmentWGSL = next.customFragmentWGSL;
    patched.renderShaderLayout = nextLayout;
    if (nextUniforms !== curUniforms) {
      patched.renderUniforms = nextUniforms;
    }
    return patched;
  }

  function swap(payload: SelenaPayload) {
    var api = (window.__gosx && window.__gosx.scene3d) as DevSceneAPI | undefined;
    if (!api || typeof api.dispatchCommands !== "function") {
      return 0;
    }
    var byName: Record<string, DevMaterialShaders> = {};
    (payload.materials || []).forEach(function(m) {
      if (m && m.material) {
        byName[m.material] = m;
      }
    });
    var swapped = 0;
    document.querySelectorAll<DevSceneMount>("[data-gosx-scene3d-mounted]").forEach(function(mount) {
      var state = mount.__gosxScene3DState;
      if (!state || !state.objects || typeof state.objects.forEach !== "function") {
        return;
      }
      var commands: InspectorCommand[] = [];
      var rollback: InspectorCommand[] = [];
      var matchedObjects = 0;
      state.objects.forEach(function(object, id) {
        var layout = object && object.shaderLayout;
        if (!object || object.shaderBackend !== "selena" || !layout || !byName[layout.material]) {
          return;
        }
        var next = byName[layout.material];
        var nextLayout = cloneLayoutPreservingSurface(layout, next.shaderLayout);
        var nextUniforms = mergeUniformDefaults(object.customUniforms, nextLayout);
        var prevPatch: DevSceneRecord = { customVertex: object.customVertex, customFragment: object.customFragment, customVertexWGSL: object.customVertexWGSL, customFragmentWGSL: object.customFragmentWGSL, shaderLayout: layout, customUniforms: object.customUniforms };
        if (object.specularFragmentGLSL || object.specularFragmentWGSL) {
          prevPatch.specularFragmentGLSL = object.specularFragmentGLSL;
          prevPatch.specularFragmentWGSL = object.specularFragmentWGSL;
        }
        rollback.push({ kind: 3, objectId: object.id || id, data: prevPatch });
        var patch: DevSceneRecord = { customVertex: next.customVertex, customFragment: next.customFragment, customVertexWGSL: next.customVertexWGSL, customFragmentWGSL: next.customFragmentWGSL, shaderLayout: nextLayout };
        if (nextUniforms !== object.customUniforms) {
          patch.customUniforms = nextUniforms;
        }
        if (object.specularFragmentGLSL || object.specularFragmentWGSL) {
          patch.specularFragmentGLSL = next.specularFragmentGLSL || "";
          patch.specularFragmentWGSL = next.specularFragmentWGSL || "";
        }
        matchedObjects++;
        commands.push({ kind: 3, objectId: object.id || id, data: patch });
      });
      var matSource = Array.isArray(state._materialSource) && state._materialSource.length ? state._materialSource : state.materials;
      if (Array.isArray(matSource) && matSource.length) {
        var prevMats = matSource.slice();
        var matHits = 0;
        var nextMats = matSource.map(function(m) {
          var l = m && m.shaderLayout;
          if (l && byName[l.material]) {
            matHits++;
            return patchEntryMaterial(m, byName[l.material], false);
          }
          return m;
        });
        if (matHits) {
          swapped += matHits;
          rollback.push({ kind: 9, data: { materials: prevMats } });
          commands.push({ kind: 9, data: { materials: nextMats } });
        }
      }
      if (Array.isArray(state.instancedMeshes) && state.instancedMeshes.length) {
        var prevInst = state.instancedMeshes.slice();
        var instHits = 0;
        var nextInst = state.instancedMeshes.map(function(m) {
          var l = m && m.shaderLayout;
          if (l && byName[l.material]) {
            instHits++;
            return patchEntryMaterial(m, byName[l.material], false);
          }
          return m;
        });
        if (instHits) {
          swapped += instHits;
          rollback.push({ kind: 8, data: { instancedMeshes: prevInst } });
          commands.push({ kind: 8, data: { instancedMeshes: nextInst } });
        }
      }
      var prevPts = Array.isArray(state.points) ? state.points.slice() : [];
      var prevCp = Array.isArray(state.computeParticles) ? state.computeParticles.slice() : [];
      var ptHits = 0;
      var nextPts = Array.isArray(state.points) ? state.points.map(function(p) {
        var l = p && p.shaderLayout;
        if (l && byName[l.material]) {
          ptHits++;
          return patchEntryMaterial(p, byName[l.material], false);
        }
        return p;
      }) : [];
      var cpHits = 0;
      var nextCp = Array.isArray(state.computeParticles) ? state.computeParticles.map(function(cp) {
        var l = cp && cp.renderShaderLayout;
        if (l && byName[l.material]) {
          cpHits++;
          return patchComputeParticleMaterial(cp, byName[l.material]);
        }
        return cp;
      }) : [];
      if (ptHits || cpHits) {
        swapped += ptHits + cpHits;
        rollback.push({ kind: 6, data: { points: prevPts, computeParticles: prevCp, waterSystems: state.waterSystems || [] } });
        commands.push({ kind: 6, data: { points: nextPts, computeParticles: nextCp, waterSystems: state.waterSystems || [] } });
      }
      if (Array.isArray(state.postEffects) && state.postEffects.length) {
        var prevFx = state.postEffects.slice();
        var fxHits = 0;
        var nextFx = state.postEffects.map(function(fx) {
          var l = fx && fx.shaderLayout;
          if (l && byName[l.material]) {
            fxHits++;
            return patchEntryMaterial(fx, byName[l.material], true);
          }
          return fx;
        });
        if (fxHits) {
          swapped += fxHits;
          rollback.push({ kind: 7, data: { postEffects: prevFx, postFXMaxPixels: state.postFXMaxPixels || 0 } });
          commands.push({ kind: 7, data: { postEffects: nextFx, postFXMaxPixels: state.postFXMaxPixels || 0 } });
        }
      }
      if (Array.isArray(state.models) && state.models.length) {
        var prevModels = state.models.map(function(m) {
          return Object.assign({}, m);
        });
        var modelHits = 0;
        state.models.forEach(function(model) {
          var ov = model && model.materialOverride;
          var l = ov && ov.shaderLayout;
          if (l && byName[l.material]) {
            modelHits++;
            model.materialOverride = patchEntryMaterial(ov!, byName[l.material], false);
          }
        });
        if (modelHits && matchedObjects === 0 && !state._modelHydrationPromise) {
          swapped += modelHits;
          rollback.push({ kind: 10, data: { models: prevModels } });
          commands.push({ kind: 10, data: { models: state.models } });
        }
      }
      if (Array.isArray(state.instancedGLBMeshes) && state.instancedGLBMeshes.length) {
        var prevGLB = state.instancedGLBMeshes.slice();
        var glbHits = 0;
        var nextGLB = state.instancedGLBMeshes.map(function(m) {
          var l = m && m.shaderLayout;
          if (l && byName[l.material]) {
            glbHits++;
            return patchEntryMaterial(m, byName[l.material], false);
          }
          return m;
        });
        if (glbHits) {
          state.instancedGLBMeshes = nextGLB;
          if (!state._modelHydrationPromise) {
            swapped += glbHits;
            rollback.push({ kind: 11, data: { instancedGLBMeshes: prevGLB } });
            commands.push({ kind: 11, data: { instancedGLBMeshes: nextGLB } });
          }
        }
      }
      if (commands.length) {
        swapped += matchedObjects;
        api!.dispatchCommands(mount, commands).catch(function(err) {
          console.error("[gosx dev] selena hot-swap failed, rolling back:", err);
          if (rollback.length) {
            api!.dispatchCommands(mount, rollback).catch(function() {});
          }
          if (typeof window.__gosxDevShowError === "function") {
            window.__gosxDevShowError({ subsystem: "selena", error: String(err && err.message ? err.message : err), rolledBack: true, preserveLiveScene: true, diagnostics: [{ subsystem: "selena", file: payload.source || "", severity: "error", message: "GPU shader compilation failed; rolled back to previous valid shaders: " + String(err && err.message ? err.message : err) }] });
          }
        });
      }
    });
    return swapped;
  }

  window.__gosx_dev_selena_swap = swap;
  var source = window.__gosxDevEvents || new EventSource("/gosx/dev/events");

  source.addEventListener("selena", function(event) {
    var payload: SelenaPayload;
    try {
      payload = JSON.parse(event.data || "{}");
    } catch (_) {
      console.error("[gosx dev] bad selena payload");
      return;
    }
    var n = swap(payload);
    if (console.debug) {
      console.debug("[gosx dev] selena " + payload.source + ": swapped " + n + " object material(s) in " + (payload.compileMs || 0) + "ms");
    }
  });
})();
