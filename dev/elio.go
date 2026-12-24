package dev

import (
	_ "embed"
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

// elioSwapScript applies "elio" and "elio-uniforms" events to every mounted
// Scene3D. It is built from inject/elio_swap.ts.
//
//go:embed inject/elio_swap.js
var elioSwapScript string
