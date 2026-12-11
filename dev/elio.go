package dev

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

// ElioUpdate is one rebuilt .elio compute module or kernel set for the
// browser. When Module is set it replaces matching state.computeGraphs modules;
// ComputeWGSL/ComputeEntry patch matching computeParticles kernels; Kernels
// patches waterSystems compute shaders; Params/Uniforms seed missing uniform
// defaults while preserving existing live values.
type ElioUpdate struct {
	Source       string            `json:"source"`
	GraphID      string            `json:"graphId,omitempty"`
	Name         string            `json:"name,omitempty"`
	SHA256       string            `json:"sha256,omitempty"`
	Module       map[string]any    `json:"module,omitempty"`
	ComputeWGSL  string            `json:"computeWGSL,omitempty"`
	ComputeEntry string            `json:"computeEntry,omitempty"`
	Kernels      map[string]string `json:"kernels,omitempty"`
	Params       map[string]any    `json:"params,omitempty"`
	Uniforms     map[string]any    `json:"uniforms,omitempty"`
}

// ElioUniformPatch describes a live parameter/uniform update applied in-place
// over SSE without recompiling shaders or recreating compute runners.
type ElioUniformPatch struct {
	TargetID string         `json:"targetId,omitempty"`
	GraphID  string         `json:"graphId,omitempty"`
	Material string         `json:"material,omitempty"`
	Source   string         `json:"source,omitempty"`
	Params   map[string]any `json:"params,omitempty"`
	Uniforms map[string]any `json:"uniforms,omitempty"`
}

// isElioChange reports whether every changed path is a .elio source.
func isElioChange(paths []string) bool {
	if len(paths) == 0 {
		return false
	}
	for _, path := range paths {
		if !strings.EqualFold(filepath.Ext(path), ".elio") {
			return false
		}
	}
	return true
}

// emitElio handles a change to .elio sources only. ElioChange rebuilds their
// compute modules/kernels; each result goes to the page as an "elio" SSE
// event, and the dev script swaps computeGraphs/computeParticles/waterSystems
// in place while keeping existing live uniform values, with no reload, no app
// restart, and without marking appStale = true. A compile error goes out as
// "build-error" and the page keeps running the last good kernels.
func (s *Server) emitElio(paths []string) {
	start := time.Now()
	updates, err := s.ElioChange(append([]string(nil), paths...))
	if err == nil {
		err = ValidateElioBatch(updates)
	}
	compileMs := float64(time.Since(start).Microseconds()) / 1000.0
	if err != nil {
		diags := ParseHotSwapDiagnostics("elio", err)
		s.recordBuildError(err)
		s.mu.Lock()
		s.lastCompileMs = compileMs
		s.lastDiagnostics = diags
		s.mu.Unlock()
		s.logf("elio rebuild failed (%.2f ms): %v", compileMs, err)
		s.broadcast("build-error", map[string]any{
			"subsystem":         "elio",
			"error":             err.Error(),
			"diagnostics":       diags,
			"compileMs":         compileMs,
			"rolledBack":        true,
			"preserveLiveScene": true,
			"time":              time.Now().Format(time.RFC3339Nano),
		})
		return
	}
	s.markBuilt()
	s.mu.Lock()
	s.lastCompileMs = compileMs
	s.hotSwapCount++
	if s.lastGoodElio == nil {
		s.lastGoodElio = make(map[string]ElioUpdate)
	}
	s.mu.Unlock()
	for _, rawUpdate := range updates {
		s.mu.Lock()
		prev, hasPrev := s.lastGoodElio[rawUpdate.Source]
		var prevPtr *ElioUpdate
		if hasPrev {
			prevCopy := prev
			prevPtr = &prevCopy
		}
		update, isDelta := diffElioUpdate(prevPtr, rawUpdate)
		s.lastGoodElio[rawUpdate.Source] = rawUpdate
		s.mu.Unlock()

		label := update.GraphID
		if label == "" {
			label = update.Name
		}
		if label == "" {
			label = update.Source
		}
		s.logf("elio %s rebuilt in %.2f ms, hot-swapping %s", update.Source, compileMs, label)
		payload := map[string]any{
			"source":    update.Source,
			"delta":     isDelta,
			"compileMs": compileMs,
			"time":      time.Now().Format(time.RFC3339Nano),
		}
		if update.GraphID != "" {
			payload["graphId"] = update.GraphID
		}
		if update.Name != "" {
			payload["name"] = update.Name
		}
		if update.SHA256 != "" {
			payload["sha256"] = update.SHA256
		}
		if len(update.Module) > 0 {
			payload["module"] = update.Module
		}
		if update.ComputeWGSL != "" {
			payload["computeWGSL"] = update.ComputeWGSL
		}
		if update.ComputeEntry != "" {
			payload["computeEntry"] = update.ComputeEntry
		}
		if len(update.Kernels) > 0 {
			payload["kernels"] = update.Kernels
		}
		if len(update.Params) > 0 {
			payload["params"] = update.Params
		}
		if len(update.Uniforms) > 0 {
			payload["uniforms"] = update.Uniforms
		}
		s.broadcast("elio", payload)
	}
}

// PatchElioUniforms broadcasts a live uniform/parameter patch over SSE to all
// connected dev clients so compute graphs, compute particles, and Scene3D
// materials update in-place without recompiling or reloading.
func (s *Server) PatchElioUniforms(patch ElioUniformPatch) error {
	if len(patch.Params) == 0 && len(patch.Uniforms) == 0 {
		return fmt.Errorf("dev: elio uniform patch requires non-empty params or uniforms")
	}
	payload := map[string]any{
		"time": time.Now().Format(time.RFC3339Nano),
	}
	if patch.TargetID != "" {
		payload["targetId"] = patch.TargetID
	}
	if patch.GraphID != "" {
		payload["graphId"] = patch.GraphID
	}
	if patch.Material != "" {
		payload["material"] = patch.Material
	}
	if patch.Source != "" {
		payload["source"] = patch.Source
	}
	if len(patch.Params) > 0 {
		payload["params"] = patch.Params
	}
	if len(patch.Uniforms) > 0 {
		payload["uniforms"] = patch.Uniforms
	}
	s.broadcast("elio-uniforms", payload)
	return nil
}

func (s *Server) handleElioUniformPatch(w http.ResponseWriter, r *http.Request) {
	if rejectForeignDevWrite(w, r) {
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, "failed to read request body", http.StatusBadRequest)
		return
	}
	var patch ElioUniformPatch
	if err := json.Unmarshal(body, &patch); err != nil {
		http.Error(w, fmt.Sprintf("invalid uniform patch JSON: %v", err), http.StatusBadRequest)
		return
	}
	if err := s.PatchElioUniforms(patch); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"ok":true}`)
}

// elioSwapScript applies "elio" compute hot-swap events and "elio-uniforms"
// live-patching events to mounted Scene3D engines via the command bus.
const elioSwapScript = `<script data-gosx-dev-elio="true">(function(){if(window.__gosxDevElio){return;}window.__gosxDevElio=true;function mergeMissing(prev,defaults){if(!defaults||typeof defaults!=="object"){return prev;}var out=Object.assign({},prev||{});var changed=false;Object.keys(defaults).forEach(function(k){if(!Object.prototype.hasOwnProperty.call(out,k)){out[k]=defaults[k];changed=true;}});return changed?out:prev;}function matchGraph(g,p){if(!g||typeof g!=="object"){return false;}if(p.graphId&&g.id===p.graphId){return true;}if(p.targetId&&g.id===p.targetId){return true;}if(p.name&&g.module&&g.module.name===p.name){return true;}return !p.graphId&&!p.targetId&&!p.name&&!p.material;}function matchParticle(cp,p){if(!cp||typeof cp!=="object"){return false;}if(p.targetId&&cp.id===p.targetId){return true;}if(p.graphId&&cp.id===p.graphId){return true;}if(p.name&&cp.id===p.name){return true;}return !p.targetId&&!p.graphId&&!p.name&&!p.material&&cp.computeBackend==="elio";}function matchWater(w,p){if(!w||typeof w!=="object"){return false;}if(p.targetId&&w.id===p.targetId){return true;}if(p.graphId&&w.id===p.graphId){return true;}if(p.source&&w.computeSource===p.source){return true;}if(p.source&&w.computeSourceFiles&&typeof w.computeSourceFiles==="object"){var hit=false;Object.keys(w.computeSourceFiles).forEach(function(k){if(w.computeSourceFiles[k]===p.source){hit=true;}});if(hit){return true;}}return !p.targetId&&!p.graphId&&!p.source&&w.computeBackend==="elio";}function swapElio(payload){var api=window.__gosx&&window.__gosx.scene3d;if(!api||typeof api.dispatchCommands!=="function"||!payload){return 0;}var swapped=0;var defaults=Object.assign({},payload.uniforms||{},payload.params||{});var hasDefaults=Object.keys(defaults).length>0;document.querySelectorAll("[data-gosx-scene3d-mounted]").forEach(function(mount){var state=mount.__gosxScene3DState;if(!state){return;}var prevGraphs=Array.isArray(state.computeGraphs)?state.computeGraphs.slice():undefined;var prevCp=Array.isArray(state.computeParticles)?state.computeParticles.slice():[];var prevWater=Array.isArray(state.waterSystems)?state.waterSystems.slice():[];var graphHits=0;var nextGraphs=Array.isArray(state.computeGraphs)?state.computeGraphs.map(function(g){if(!payload.module||!matchGraph(g,payload)){return g;}graphHits++;var mod=Object.assign({},g.module||{},payload.module);if(payload.sha256){mod.sha256=payload.sha256;}var nextG=Object.assign({},g,{module:mod});if(hasDefaults){nextG.params=mergeMissing(g.params,defaults);}return nextG;}):state.computeGraphs;var cpHits=0;var nextCp=Array.isArray(state.computeParticles)?state.computeParticles.map(function(cp){if(!payload.computeWGSL||!matchParticle(cp,payload)){return cp;}cpHits++;var nextC=Object.assign({},cp,{computeWGSL:payload.computeWGSL});if(payload.computeEntry){nextC.computeEntry=payload.computeEntry;}if(hasDefaults){nextC.renderUniforms=mergeMissing(cp.renderUniforms,defaults);}return nextC;}):[];var waterHits=0;var kernelFields=["simulationWGSL","normalWGSL","causticsWGSL","seedWGSL","dropWGSL","displacementWGSL","objectShadowWGSL"];var nextWater=Array.isArray(state.waterSystems)?state.waterSystems.map(function(w){if(!payload.kernels||typeof payload.kernels!=="object"||!matchWater(w,payload)){return w;}var changed=false;var nextW=Object.assign({},w);kernelFields.forEach(function(f){if(typeof payload.kernels[f]==="string"&&payload.kernels[f]){nextW[f]=payload.kernels[f];changed=true;}});if(changed){waterHits++;return nextW;}return w;}):[];if(graphHits||cpHits||waterHits){swapped+=graphHits+cpHits+waterHits;var prevData={points:state.points||[],computeParticles:prevCp,waterSystems:prevWater};if(Array.isArray(prevGraphs)){prevData.computeGraphs=prevGraphs;}var data={points:state.points||[],computeParticles:nextCp,waterSystems:nextWater};if(Array.isArray(nextGraphs)){data.computeGraphs=nextGraphs;}api.dispatchCommands(mount,[{kind:6,data:data}]).catch(function(err){console.error("[gosx dev] elio hot-swap failed, rolling back:",err);api.dispatchCommands(mount,[{kind:6,data:prevData}]).catch(function(){});if(typeof window.__gosxDevShowError==="function"){window.__gosxDevShowError({subsystem:"elio",error:String(err&&err.message?err.message:err),rolledBack:true,preserveLiveScene:true,diagnostics:[{subsystem:"elio",file:payload.source||"",severity:"error",message:"Compute graph/kernel compilation failed; rolled back to previous valid state: "+String(err&&err.message?err.message:err)}]});}});}});return swapped;}function patchUniforms(payload){var api=window.__gosx&&window.__gosx.scene3d;if(!api||typeof api.dispatchCommands!=="function"||!payload){return 0;}var patch=Object.assign({},payload.uniforms||{},payload.params||{});if(!Object.keys(patch).length){return 0;}var patched=0;document.querySelectorAll("[data-gosx-scene3d-mounted]").forEach(function(mount){var state=mount.__gosxScene3DState;if(!state){return;}var commands=[];var graphHits=0;var nextGraphs=Array.isArray(state.computeGraphs)?state.computeGraphs.map(function(g){if(!matchGraph(g,payload)){return g;}graphHits++;return Object.assign({},g,{params:Object.assign({},g.params||{},patch)});}):state.computeGraphs;var cpHits=0;var nextCp=Array.isArray(state.computeParticles)?state.computeParticles.map(function(cp){if(!matchParticle(cp,payload)){return cp;}cpHits++;return Object.assign({},cp,{renderUniforms:Object.assign({},cp.renderUniforms||{},patch)});}):[];if(graphHits||cpHits){patched+=graphHits+cpHits;var data={points:state.points||[],computeParticles:nextCp,waterSystems:state.waterSystems||[]};if(Array.isArray(nextGraphs)){data.computeGraphs=nextGraphs;}commands.push({kind:6,data:data});}if(state.objects&&typeof state.objects.forEach==="function"){state.objects.forEach(function(obj,id){if(!obj){return;}var matchId=payload.targetId&&(obj.id===payload.targetId||id===payload.targetId);var matchMat=payload.material&&obj.shaderLayout&&obj.shaderLayout.material===payload.material;if(!matchId&&!matchMat){return;}patched++;commands.push({kind:3,objectId:obj.id||id,data:{customUniforms:Object.assign({},obj.customUniforms||{},patch)}});});}if(Array.isArray(state.postEffects)&&state.postEffects.length){var fxHits=0;var nextFx=state.postEffects.map(function(fx){if(!fx){return fx;}var matchId=payload.targetId&&fx.id===payload.targetId;var matchMat=payload.material&&fx.shaderLayout&&fx.shaderLayout.material===payload.material;if(!matchId&&!matchMat){return fx;}fxHits++;return Object.assign({},fx,{uniforms:Object.assign({},fx.uniforms||{},patch)});});if(fxHits){patched+=fxHits;commands.push({kind:7,data:{postEffects:nextFx,postFXMaxPixels:state.postFXMaxPixels||0}});}}if(commands.length){api.dispatchCommands(mount,commands).catch(function(err){console.error("[gosx dev] elio uniform live-patch failed:",err);});}});return patched;}window.__gosx_dev_elio_swap=swapElio;window.__gosx_dev_elio_patch_uniforms=patchUniforms;var source=window.__gosxDevEvents||new EventSource("/gosx/dev/events");source.addEventListener("elio",function(event){var payload;try{payload=JSON.parse(event.data||"{}");}catch(_){console.error("[gosx dev] bad elio payload");return;}var n=swapElio(payload);if(console.debug){console.debug("[gosx dev] elio "+payload.source+": swapped "+n+" compute target(s) in "+(payload.compileMs||0)+"ms");}});source.addEventListener("elio-uniforms",function(event){var payload;try{payload=JSON.parse(event.data||"{}");}catch(_){console.error("[gosx dev] bad elio-uniforms payload");return;}var n=patchUniforms(payload);if(console.debug){console.debug("[gosx dev] elio uniforms: patched "+n+" target(s)");}});})();</script>`
