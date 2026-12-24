package dev

import (
	_ "embed"
	"net/http"
	"os"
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

func readChangedSelenaSource(dir, source string, paths []string) ([]byte, bool) {
	sourceClean := filepath.Clean(source)
	sourceFull := sourceClean
	if !filepath.IsAbs(sourceClean) && dir != "" {
		sourceFull = filepath.Join(dir, sourceClean)
	}
	matched, basenameMatch := "", ""
	ambiguousBasename := false
	for _, path := range paths {
		if !strings.EqualFold(filepath.Ext(path), ".sel") {
			continue
		}
		pathClean := filepath.Clean(path)
		pathFull := pathClean
		if !filepath.IsAbs(pathClean) && dir != "" {
			pathFull = filepath.Join(dir, pathClean)
		}
		if pathClean == sourceClean || filepath.Clean(pathFull) == filepath.Clean(sourceFull) {
			matched = path
			break
		}
		if filepath.Base(pathClean) == filepath.Base(sourceClean) {
			if basenameMatch != "" {
				ambiguousBasename = true
			}
			basenameMatch = path
		}
	}
	if matched == "" && !ambiguousBasename {
		matched = basenameMatch
	}
	if matched == "" {
		return nil, false
	}
	candidates := []string{matched}
	if !filepath.IsAbs(matched) && dir != "" {
		candidates = []string{filepath.Join(dir, matched), matched}
	}
	for _, candidate := range candidates {
		if source, err := os.ReadFile(candidate); err == nil {
			return source, true
		}
	}
	return nil, false
}

// emitSelena handles a change to .sel sources only. SelenaChange rebuilds
// their artifacts; each result goes to the page as a "selena" event, and the
// dev script swaps the shaders of all live Scene3D consumers (objects,
// materials, models, instanced meshes, instanced GLB meshes, points,
// computeParticles, and postEffects) in place, preserving uniform values, with
// no reload, no app restart, and without marking appStale = true. A compile
// error goes out as "build-error" and the page keeps drawing the last good
// shaders.
func (s *Server) emitSelena(paths []string) {
	start := time.Now()
	updates, err := s.SelenaChange(append([]string(nil), paths...))
	if err == nil {
		err = ValidateSelenaBatch(updates)
	}
	if err == nil {
		for i := range updates {
			if source, ok := readChangedSelenaSource(s.Dir, updates[i].Source, paths); ok {
				_ = EnrichSelenaUpdateWithParamUI(&updates[i], source)
			}
		}
	}
	compileMs := float64(time.Since(start).Microseconds()) / 1000.0
	if err != nil {
		diags := ParseHotSwapDiagnostics("selena", err)
		s.recordBuildError(err)
		s.mu.Lock()
		s.lastCompileMs = compileMs
		s.lastDiagnostics = diags
		s.mu.Unlock()
		s.logf("selena rebuild failed (%.2f ms): %v", compileMs, err)
		s.broadcast("build-error", map[string]any{
			"subsystem":         "selena",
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
	if s.lastGoodSelena == nil {
		s.lastGoodSelena = make(map[string]SelenaUpdate)
	}
	s.mu.Unlock()
	for _, update := range updates {
		s.mu.Lock()
		prev, hasPrev := s.lastGoodSelena[update.Source]
		var prevPtr *SelenaUpdate
		if hasPrev {
			prevCopy := prev
			prevPtr = &prevCopy
		}
		changedMats, unchanged, isDelta := diffSelenaMaterials(prevPtr, update)
		s.lastGoodSelena[update.Source] = update
		s.mu.Unlock()

		names := make([]string, 0, len(changedMats))
		for _, m := range changedMats {
			if name, ok := m["material"].(string); ok {
				names = append(names, name)
			}
		}
		s.logf("selena %s rebuilt in %.2f ms, hot-swapping %s", update.Source, compileMs, strings.Join(names, ", "))
		payload := map[string]any{
			"source":         update.Source,
			"materials":      changedMats,
			"totalMaterials": len(update.Materials),
			"delta":          isDelta,
			"compileMs":      compileMs,
			"time":           time.Now().Format(time.RFC3339Nano),
		}
		if len(unchanged) > 0 {
			payload["unchanged"] = unchanged
		}
		s.broadcast("selena", payload)
	}
}

// refreshStaleApp rebuilds and restarts the app before a page load when
// appStale was explicitly marked true.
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
	s.logf("artifacts marked stale since the app started; rebuilding before this page load")
	if err := s.runOnChange(); err != nil {
		s.recordBuildError(err)
		s.logf("rebuild after stale change failed: %v", err)
	}
}

func isDocumentRequest(r *http.Request) bool {
	if dest := r.Header.Get("Sec-Fetch-Dest"); dest != "" {
		return dest == "document"
	}
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

// selenaSwapScript applies "selena" events to every mounted Scene3D. It is
// built from inject/selena_swap.ts.
//
//go:embed inject/selena_swap.js
var selenaSwapScript string
