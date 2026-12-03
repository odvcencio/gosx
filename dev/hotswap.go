package dev

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

// islandProgram is a freshly recompiled island ready to ship over the dev
// socket. Component is the island component name (the stable handle the client
// uses to find every live island built from this component); ProgramJSON is the
// program.EncodeJSON wire form the client feeds to __gosx_reload_program.
type islandProgram struct {
	Component   string
	ProgramJSON []byte
}

// emitChange is the dev-socket delivery seam: given the set of source files that
// changed, it decides between a hot program swap and a full page reload, runs
// the heavy rebuild/restart hook only when a reload is actually required, and
// broadcasts the matching SSE events.
//
// Classification (scoped to the Phase-0 hot-swap seam):
//   - If every changed path is an island-only .gsx that recompiles to one or
//     more island programs and declares no server components, broadcast one
//     "program" event per island component and do NOT reload, and do NOT run
//     OnChange (no app rebuild/restart). The
//     client routes each "program" event to __gosx_reload_program, which
//     hot-swaps the live island in place (signal state intact) — no
//     window.location.reload(). Skipping the restart is what keeps the swap
//     sub-100ms and preserves running state.
//   - If every changed path is a .css file (and not quarantined), restage
//     sidecar CSS into BuildDir/css and broadcast a "css" event so the page
//     refreshes stylesheet links in place without restarting the app or
//     reloading the page.
//   - Any other change (.go / .js / asset, a deleted/unreadable .gsx, or a .gsx
//     that declares no islands) runs OnChange (rebuild assets + restart app)
//     and then broadcasts a full "reload". Server, route, and Go changes need
//     the app rebuilt/restarted, which only a reload picks up.
//   - A .gsx that fails to compile broadcasts "build-error" and reloads, so the
//     browser surfaces the failure rather than silently hot-swapping stale code.
//
// Phase-1 follow-up: emitChange keys program events by component name and lets
// the client fan out across window.__gosx.islands (which maps runtime islandID
// -> component). A fully-general changed-file -> runtime-islandID mapping (and a
// paired "patch"-only path) is broader than the Phase-0 seam and is deferred.
func (s *Server) emitChange(paths []string) {
	if s.SelenaChange != nil && isSelenaChange(paths) && !s.isQuarantined() {
		s.emitSelena(paths)
		return
	}
	if s.ElioChange != nil && isElioChange(paths) && !s.isQuarantined() {
		s.emitElio(paths)
		return
	}
	if isCSSChange(paths) && !s.isQuarantined() {
		s.emitCSS(paths)
		return
	}
	if err := s.runPreflightChange(paths); err != nil {
		s.recordBuildError(err)
		s.setQuarantined(true)
		s.logf("change preflight failed: %v", err)
		s.broadcast("build-error", map[string]any{
			"error": err.Error(),
			"time":  time.Now().Format(time.RFC3339Nano),
		})
		return
	}
	if s.isQuarantined() {
		if err := s.runOnChange(); err != nil {
			s.recordBuildError(err)
			s.logf("quarantined change recovery failed: %v", err)
			s.broadcast("build-error", map[string]any{
				"error": err.Error(),
				"time":  time.Now().Format(time.RFC3339Nano),
			})
			return
		}
		s.setQuarantined(false)
		s.markBuilt()
		s.logf("strict source recovered, restarting app and reloading clients")
		s.broadcastReload("strict_recovered")
		return
	}
	programs, fullReload, compileErr := s.classifyChange(paths)

	if compileErr != nil {
		s.recordBuildError(compileErr)
		s.logf("island recompile failed, falling back to reload: %v", compileErr)
		s.broadcast("build-error", map[string]any{
			"error": compileErr.Error(),
			"time":  time.Now().Format(time.RFC3339Nano),
		})
		s.broadcastReload("build_error")
		return
	}

	if fullReload || len(programs) == 0 {
		if err := s.runOnChange(); err != nil {
			s.recordBuildError(err)
			s.logf("change handling failed: %v", err)
			s.broadcast("build-error", map[string]any{
				"error": err.Error(),
				"time":  time.Now().Format(time.RFC3339Nano),
			})
			return
		}
		s.markBuilt()
		s.logf("change detected, reloading clients")
		s.broadcastReload("file_change")
		return
	}

	// Island-only change: hot-swap in place, no rebuild/restart, no reload.
	s.markBuilt()
	for _, prog := range programs {
		// Refresh the staged asset so a later hard refresh (or a freshly
		// mounted island) fetches the same fresh bytecode the live page just
		// hot-swapped to. Cheap (one file write) and keeps disk in step with
		// the socket without paying for a full rebuild/restart.
		s.restageIslandProgram(prog)
		s.logf("island %s changed, hot-swapping program (%d bytes)", prog.Component, len(prog.ProgramJSON))
		s.broadcast("program", map[string]any{
			"component": prog.Component,
			"format":    "json",
			"program":   string(prog.ProgramJSON),
			"time":      time.Now().Format(time.RFC3339Nano),
		})
	}
}

func (s *Server) runPreflightChange(paths []string) error {
	if s.PreflightChange == nil {
		return nil
	}
	return s.PreflightChange(append([]string(nil), paths...))
}

func (s *Server) setQuarantined(quarantined bool) {
	s.mu.Lock()
	s.quarantined = quarantined
	s.mu.Unlock()
}

func (s *Server) isQuarantined() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.quarantined
}

func isCSSChange(paths []string) bool {
	if len(paths) == 0 {
		return false
	}
	for _, path := range paths {
		if !strings.EqualFold(filepath.Ext(path), ".css") {
			return false
		}
	}
	return true
}

func (s *Server) emitCSS(paths []string) {
	relPaths := make([]string, 0, len(paths))
	for _, path := range paths {
		rel := filepath.ToSlash(path)
		if strings.TrimSpace(s.Dir) != "" {
			if r, err := filepath.Rel(s.Dir, path); err == nil && !relOutsideRoot(r) {
				rel = filepath.ToSlash(r)
				s.restageCSSFile(path, r)
			}
		}
		relPaths = append(relPaths, rel)
	}
	s.markBuilt()
	now := time.Now()
	s.logf("css changed (%s), hot-swapping stylesheets", strings.Join(relPaths, ", "))
	s.broadcast("css", map[string]any{
		"paths": relPaths,
		"ts":    now.UnixMilli(),
		"time":  now.Format(time.RFC3339Nano),
	})
}

func (s *Server) restageCSSFile(srcPath, rel string) {
	if strings.TrimSpace(s.BuildDir) == "" {
		return
	}
	dst := filepath.Join(s.BuildDir, "css", rel)
	data, err := os.ReadFile(srcPath)
	if err != nil {
		if os.IsNotExist(err) {
			_ = os.Remove(dst)
		}
		return
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		s.logf("restage css %s: %v", rel, err)
		return
	}
	if err := os.WriteFile(dst, data, 0o644); err != nil {
		s.logf("restage css %s: %v", rel, err)
	}
}

// restageIslandProgram rewrites the staged build/islands/<Component>.json so the
// on-disk dev asset matches the bytecode just pushed over the socket. It is a
// no-op when no BuildDir is configured (e.g. unit tests) or when the write
// fails — a stale-on-disk asset only affects a manual hard refresh, never the
// live hot-swap, so a write error is logged rather than surfaced as a reload.
func (s *Server) restageIslandProgram(prog islandProgram) {
	if strings.TrimSpace(s.BuildDir) == "" {
		return
	}
	islandDir := filepath.Join(s.BuildDir, "islands")
	if err := os.MkdirAll(islandDir, 0o755); err != nil {
		s.logf("restage island %s: %v", prog.Component, err)
		return
	}
	path := filepath.Join(islandDir, prog.Component+".json")
	if err := os.WriteFile(path, prog.ProgramJSON, 0o644); err != nil {
		s.logf("restage island %s: %v", prog.Component, err)
	}
}

// runOnChange invokes the rebuild/restart hook when one is configured. A nil
// hook (as in unit tests, or a server wired only for asset serving) is a no-op.
func (s *Server) runOnChange() error {
	if s.OnChange == nil {
		return nil
	}
	// The watcher and a page load after a Selena hot swap can both rebuild;
	// one rebuild at a time, and a successful one clears the stale mark.
	s.rebuildMu.Lock()
	defer s.rebuildMu.Unlock()
	if err := s.OnChange(); err != nil {
		return err
	}
	s.mu.Lock()
	s.appStale = false
	s.mu.Unlock()
	return nil
}

func (s *Server) recordBuildError(err error) {
	s.mu.Lock()
	s.lastError = err.Error()
	s.mu.Unlock()
}

func (s *Server) markBuilt() {
	s.mu.Lock()
	s.lastBuild = time.Now()
	s.lastError = ""
	s.lastDiagnostics = nil
	s.mu.Unlock()
}

func (s *Server) broadcastReload(reason string) {
	s.broadcast("reload", map[string]any{
		"reason": reason,
		"time":   time.Now().Format(time.RFC3339Nano),
	})
}

// TriggerReload broadcasts a full-page reload to every connected dev client,
// through the same SSE pipeline the built-in file watcher uses. It is the
// public entry point for callers that watch sources the watcher ignores — e.g.
// a deck server watching deck.md, which shouldWatchProjectFile does not match —
// and need to drive a reload without faking a watched-file change.
func (s *Server) TriggerReload(reason string) {
	s.broadcastReload(reason)
}

// classifyChange inspects the changed paths and returns the island programs to
// hot-swap, whether a full reload is required instead, and any compile error.
//
// fullReload is set the moment a non-island change is seen (or an island .gsx
// yields no island components) — a single Go/CSS/JS edit reloads the whole page
// because those affect server render, routing, or non-island assets.
func (s *Server) classifyChange(paths []string) (programs []islandProgram, fullReload bool, err error) {
	for _, path := range paths {
		if !strings.EqualFold(filepath.Ext(path), ".gsx") {
			// Non-island source: server/route/Go/CSS/JS change → full reload.
			return nil, true, nil
		}
		if _, statErr := os.Stat(path); statErr != nil {
			// A removed/renamed .gsx can't be hot-swapped — the island it
			// declared is gone. Reload so the page reflects its removal.
			return nil, true, nil
		}
		compiled, serverBearing, compileErr := compileChangedGSX(path)
		if compileErr != nil {
			return nil, false, compileErr
		}
		if serverBearing {
			// Replacing only the island bytecode would leave co-located server
			// component code stale in the running Go process. Conservatively
			// rebuild/restart the whole app for mixed or server-bearing files.
			return nil, true, nil
		}
		if len(compiled) == 0 {
			// A .gsx with no island components (e.g. a server page template)
			// still needs a full reload — there is nothing to hot-swap.
			return nil, true, nil
		}
		programs = append(programs, compiled...)
	}
	return programs, false, nil
}

// compileIslandPrograms recompiles a single .gsx file and returns the JSON wire
// program for every island component it declares. It mirrors the per-island
// lowering compileDevIslands performs at full-build time, so a hot-swapped
// program is byte-identical to what a fresh page load would fetch.
func compileIslandPrograms(path string) ([]islandProgram, error) {
	programs, _, err := compileChangedGSX(path)
	return programs, err
}

// compileChangedGSX returns the island programs plus whether the same source
// declares any server component. Only a source whose component set is purely
// islands is safe for the no-restart hot-swap path.
func compileChangedGSX(path string) ([]islandProgram, bool, error) {
	source, err := os.ReadFile(path)
	if err != nil {
		return nil, false, fmt.Errorf("read %s: %w", path, err)
	}
	irProg, err := gosx.Compile(source)
	if err != nil {
		return nil, false, fmt.Errorf("compile %s: %w", path, err)
	}
	irProg.Dir = filepath.Dir(path)

	var out []islandProgram
	serverBearing := false
	for i, comp := range irProg.Components {
		if !comp.IsIsland {
			serverBearing = true
			continue
		}
		isl, err := ir.LowerIsland(irProg, i)
		if err != nil {
			return nil, false, fmt.Errorf("lower island %s in %s: %w", comp.Name, path, err)
		}
		data, err := program.EncodeJSON(isl)
		if err != nil {
			return nil, false, fmt.Errorf("encode island %s: %w", comp.Name, err)
		}
		out = append(out, islandProgram{Component: comp.Name, ProgramJSON: data})
	}
	return out, serverBearing, nil
}
