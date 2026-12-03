package dev

import (
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

// SelenaUpdate is one rebuilt Selena source for the browser. Materials holds
// one entry per material in the source: "material" is its name and the rest
// are the Scene3D material fields that carry shader code and layout
// (customVertex, customFragment, customVertexWGSL, customFragmentWGSL,
// specularFragmentGLSL, specularFragmentWGSL, shaderLayout).
type SelenaUpdate struct {
	Source    string           `json:"source"`
	Materials []map[string]any `json:"materials"`
}

// isSelenaChange reports whether every changed path is a .sel source.
func isSelenaChange(paths []string) bool {
	if len(paths) == 0 {
		return false
	}
	for _, path := range paths {
		if !strings.EqualFold(filepath.Ext(path), ".sel") {
			return false
		}
	}
	return true
}

// emitSelena handles a change to .sel sources only. SelenaChange rebuilds
// their artifacts; each result goes to the page as a "selena" event, and the
// dev script swaps the shaders of the live Scene3D materials in place, with
// no reload and no app restart. A compile error goes out as "build-error" and
// the page keeps drawing the last good shaders.
//
// The running app binary still embeds the old artifacts, so the server marks
// itself stale: the next full page load through the proxy rebuilds and
// restarts the app first (see refreshStaleApp).
func (s *Server) emitSelena(paths []string) {
	updates, err := s.SelenaChange(append([]string(nil), paths...))
	if err != nil {
		s.recordBuildError(err)
		s.logf("selena rebuild failed: %v", err)
		s.broadcast("build-error", map[string]any{
			"error": err.Error(),
			"time":  time.Now().Format(time.RFC3339Nano),
		})
		return
	}
	s.markBuilt()
	s.mu.Lock()
	s.appStale = s.appStale || len(updates) > 0
	s.mu.Unlock()
	for _, update := range updates {
		names := make([]string, 0, len(update.Materials))
		for _, m := range update.Materials {
			if name, ok := m["material"].(string); ok {
				names = append(names, name)
			}
		}
		s.logf("selena %s rebuilt, hot-swapping %s", update.Source, strings.Join(names, ", "))
		s.broadcast("selena", map[string]any{
			"source":    update.Source,
			"materials": update.Materials,
			"time":      time.Now().Format(time.RFC3339Nano),
		})
	}
}

// refreshStaleApp rebuilds and restarts the app before a page load when a
// Selena hot swap left it serving old embedded artifacts.
func (s *Server) refreshStaleApp(r *http.Request) {
	if r.Method != http.MethodGet || !isDocumentRequest(r) {
		return
	}
	s.mu.RLock()
	stale := s.appStale
	s.mu.RUnlock()
	if !stale {
		return
	}
	s.logf("selena artifacts changed since the app started; rebuilding before this page load")
	if err := s.runOnChange(); err != nil {
		s.recordBuildError(err)
		s.logf("rebuild after selena change failed: %v", err)
	}
}

func isDocumentRequest(r *http.Request) bool {
	if dest := r.Header.Get("Sec-Fetch-Dest"); dest != "" {
		return dest == "document"
	}
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

// selenaSwapScript applies "selena" events to every mounted Scene3D: each
// mesh object, named material, model, instanced mesh, points layer, or post
// effect whose Selena material has the rebuilt name receives the new shader
// fields through the Scene3D command bus, so the renderer compiles the new
// program in place and keeps uniform values. When an unswappable consumer
// (such as computeParticles or instancedGLBMeshes with inline shaders) uses the
// rebuilt material, the page reloads (and the proxy restarts the app first, see
// refreshStaleApp). A page that does not use the material is left alone.
const selenaSwapScript = `<script data-gosx-dev-selena="true">(function(){if(window.__gosxDevSelena){return;}window.__gosxDevSelena=true;function cloneLayoutPreservingSurface(prev,next){if(!next||typeof next!=="object"){return next;}var cloned=Object.assign({},next);var prevTex=prev&&Array.isArray(prev.surfaceTextures)?prev.surfaceTextures:null;var nextTex=Array.isArray(next.surfaceTextures)?next.surfaceTextures:null;if(prevTex&&nextTex){var byName={};prevTex.forEach(function(t){if(t&&t.name){byName[t.name]=t;}});cloned.surfaceTextures=nextTex.map(function(t,i){if(!t||t.uri){return t;}var old=t.name&&byName[t.name]?byName[t.name]:prevTex[i];if(!old||!old.uri){return t;}var merged=Object.assign({},t,{uri:old.uri,colorSpace:old.colorSpace||t.colorSpace});if(old.previewURI&&old.refinementURI){merged.previewURI=old.previewURI;merged.refinementURI=old.refinementURI;}return merged;});}return cloned;}function mergeUniformDefaults(prevUniforms,nextLayout){var defaults=nextLayout&&nextLayout.uniformBlock&&Array.isArray(nextLayout.uniformBlock.defaults)?nextLayout.uniformBlock.defaults:[];if(!defaults.length){return prevUniforms;}var out=Object.assign({},prevUniforms||{});var changed=false;defaults.forEach(function(d){if(!d||!d.name||Object.prototype.hasOwnProperty.call(out,d.name)){return;}var vals=d.values;if(Array.isArray(vals)){out[d.name]=vals.length===1?vals[0]:vals.slice();changed=true;}});return changed?out:prevUniforms;}function hasMatchingLayout(collection,byName,field){if(!collection){return false;}var hit=false;var check=function(entry){var l=entry&&(field?entry[field]:entry.shaderLayout);if(l&&byName[l.material]){hit=true;}};if(typeof collection.forEach==="function"){collection.forEach(check);}else if(typeof collection==="object"){Object.keys(collection).forEach(function(k){check(collection[k]);});}return hit;}function patchEntryMaterial(entry,next,isPost){var layout=entry&&entry.shaderLayout;var nextLayout=cloneLayoutPreservingSurface(layout,next.shaderLayout);var curUniforms=isPost?entry.uniforms:entry.customUniforms;var nextUniforms=mergeUniformDefaults(curUniforms,nextLayout);var patched=Object.assign({},entry);if(isPost){patched.vertexGLSL=next.customVertex;patched.fragmentGLSL=next.customFragment;patched.vertexWGSL=next.customVertexWGSL;patched.fragmentWGSL=next.customFragmentWGSL;patched.shaderLayout=nextLayout;if(nextUniforms!==curUniforms){patched.uniforms=nextUniforms;}}else{patched.customVertex=next.customVertex;patched.customFragment=next.customFragment;patched.customVertexWGSL=next.customVertexWGSL;patched.customFragmentWGSL=next.customFragmentWGSL;patched.shaderLayout=nextLayout;if(nextUniforms!==curUniforms){patched.customUniforms=nextUniforms;}if(entry.specularFragmentGLSL||entry.specularFragmentWGSL||next.specularFragmentGLSL||next.specularFragmentWGSL){patched.specularFragmentGLSL=next.specularFragmentGLSL||"";patched.specularFragmentWGSL=next.specularFragmentWGSL||"";}}return patched;}function swap(payload){var api=window.__gosx&&window.__gosx.scene3d;if(!api||typeof api.dispatchCommands!=="function"){return 0;}var byName={};var unswappable=false;(payload.materials||[]).forEach(function(m){if(m&&m.material){byName[m.material]=m;}});var swapped=0;document.querySelectorAll("[data-gosx-scene3d-mounted]").forEach(function(mount){var state=mount.__gosxScene3DState;if(!state||!state.objects||typeof state.objects.forEach!=="function"){return;}var commands=[];var matchedObjects=0;state.objects.forEach(function(object,id){var layout=object&&object.shaderLayout;if(!object||object.shaderBackend!=="selena"||!layout||!byName[layout.material]){return;}var next=byName[layout.material];var nextLayout=cloneLayoutPreservingSurface(layout,next.shaderLayout);var nextUniforms=mergeUniformDefaults(object.customUniforms,nextLayout);var patch={customVertex:next.customVertex,customFragment:next.customFragment,customVertexWGSL:next.customVertexWGSL,customFragmentWGSL:next.customFragmentWGSL,shaderLayout:nextLayout};if(nextUniforms!==object.customUniforms){patch.customUniforms=nextUniforms;}if(object.specularFragmentGLSL||object.specularFragmentWGSL){patch.specularFragmentGLSL=next.specularFragmentGLSL||"";patch.specularFragmentWGSL=next.specularFragmentWGSL||"";}matchedObjects++;commands.push({kind:3,objectId:object.id||id,data:patch});});var matSource=Array.isArray(state._materialSource)&&state._materialSource.length?state._materialSource:state.materials;if(Array.isArray(matSource)&&matSource.length){var matHits=0;var nextMats=matSource.map(function(m){var l=m&&m.shaderLayout;if(l&&byName[l.material]){matHits++;return patchEntryMaterial(m,byName[l.material],false);}return m;});if(matHits){swapped+=matHits;commands.push({kind:9,data:{materials:nextMats}});}}if(Array.isArray(state.instancedMeshes)&&state.instancedMeshes.length){var instHits=0;var nextInst=state.instancedMeshes.map(function(m){var l=m&&m.shaderLayout;if(l&&byName[l.material]){instHits++;return patchEntryMaterial(m,byName[l.material],false);}return m;});if(instHits){swapped+=instHits;commands.push({kind:8,data:{instancedMeshes:nextInst}});}}if(Array.isArray(state.points)&&state.points.length){var ptHits=0;var nextPts=state.points.map(function(p){var l=p&&p.shaderLayout;if(l&&byName[l.material]){ptHits++;return patchEntryMaterial(p,byName[l.material],false);}return p;});if(ptHits){swapped+=ptHits;commands.push({kind:6,data:{points:nextPts,computeParticles:state.computeParticles||[],waterSystems:state.waterSystems||[]}});}}if(Array.isArray(state.postEffects)&&state.postEffects.length){var fxHits=0;var nextFx=state.postEffects.map(function(fx){var l=fx&&fx.shaderLayout;if(l&&byName[l.material]){fxHits++;return patchEntryMaterial(fx,byName[l.material],true);}return fx;});if(fxHits){swapped+=fxHits;commands.push({kind:7,data:{postEffects:nextFx,postFXMaxPixels:state.postFXMaxPixels||0}});}}if(Array.isArray(state.models)&&state.models.length){var modelHits=0;state.models.forEach(function(model){var ov=model&&model.materialOverride;var l=ov&&ov.shaderLayout;if(l&&byName[l.material]){modelHits++;model.materialOverride=patchEntryMaterial(ov,byName[l.material],false);}});if(modelHits&&matchedObjects===0&&!state._modelHydrationPromise){swapped+=modelHits;commands.push({kind:10,data:{models:state.models}});}}if(hasMatchingLayout(state.instancedGLBMeshes,byName)||hasMatchingLayout(state.computeParticles,byName,"renderShaderLayout")){unswappable=true;}if(commands.length){swapped+=matchedObjects;api.dispatchCommands(mount,commands).catch(function(err){console.error("[gosx dev] selena hot-swap failed:",err);});}});if(unswappable){window.location.reload();}return swapped;}window.__gosx_dev_selena_swap=swap;var source=window.__gosxDevEvents||new EventSource("/gosx/dev/events");source.addEventListener("selena",function(event){var payload;try{payload=JSON.parse(event.data||"{}");}catch(_){console.error("[gosx dev] bad selena payload");return;}var n=swap(payload);if(console.debug){console.debug("[gosx dev] selena "+payload.source+": swapped "+n+" object material(s)");}});})();</script>`
