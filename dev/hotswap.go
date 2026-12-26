package dev

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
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
		s.emitBuildError("preflight", err)
		s.setQuarantined(true)
		s.logf("change preflight failed: %v", err)
		return
	}
	if s.isQuarantined() {
		if err := s.runOnChange(); err != nil {
			s.emitBuildError("rebuild", err)
			s.logf("quarantined change recovery failed: %v", err)
			return
		}
		s.setQuarantined(false)
		s.markBuilt()
		s.RecordBaselineGSX(paths...)
		s.logf("strict source recovered, restarting app and reloading clients")
		s.broadcastReload("strict_recovered")
		return
	}
	programs, fullReload, compileErr := s.classifyChange(paths)

	if compileErr != nil {
		s.emitBuildError("gsx", compileErr)
		s.logf("gsx recompile failed (overlay pushed without reload): %v", compileErr)
		return
	}

	if fullReload || len(programs) == 0 {
		if err := s.runOnChange(); err != nil {
			s.emitBuildError("rebuild", err)
			s.logf("change handling failed: %v", err)
			return
		}
		s.markBuilt()
		s.RecordBaselineGSX(paths...)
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
	s.mu.RLock()
	hasErr := s.lastError != ""
	s.mu.RUnlock()
	if !hasErr {
		s.markBuilt()
	}
	now := time.Now()
	s.logf("css changed (%s), hot-swapping stylesheets", strings.Join(relPaths, ", "))
	s.broadcast("css", map[string]any{
		"paths":         relPaths,
		"ts":            now.UnixMilli(),
		"preserveError": hasErr,
		"time":          now.Format(time.RFC3339Nano),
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

// ReportBuildError records a build or compile error and pushes structured
// diagnostics over the dev socket without dropping or crashing the dev server.
// Passing nil clears the current build error and dismisses active overlays.
func (s *Server) ReportBuildError(subsystem string, err error) {
	if err == nil {
		s.ClearBuildError()
		return
	}
	s.emitBuildError(subsystem, err)
}

// ClearBuildError clears the stored build error and notifies connected
// clients to dismiss any active compile-error overlay.
func (s *Server) ClearBuildError() {
	s.markBuilt()
	s.broadcast("build-recovered", map[string]any{
		"time": time.Now().Format(time.RFC3339Nano),
	})
}

func (s *Server) emitBuildError(subsystem string, err error) {
	if err == nil {
		return
	}
	diags := ParseHotSwapDiagnostics(subsystem, err)
	s.mu.Lock()
	s.lastError = err.Error()
	s.lastDiagnostics = diags
	s.mu.Unlock()
	s.broadcast("build-error", map[string]any{
		"subsystem":   subsystem,
		"error":       err.Error(),
		"diagnostics": diags,
		"time":        time.Now().Format(time.RFC3339Nano),
	})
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
		compiled, serverBearing, serverDigest, compileErr := compileChangedGSXWithDigest(path)
		if compileErr != nil {
			return nil, false, compileErr
		}
		if serverBearing {
			// Replacing only the island bytecode would leave co-located server
			// component code stale if the server/page portion changed. When a
			// baseline server digest matches, only the island body changed and
			// can hot-swap in place without restarting the app server.
			prevDigest, hasBaseline := s.gsxServerDigest(path)
			if !hasBaseline || serverDigest != prevDigest {
				return nil, true, nil
			}
		} else if prevDigest, hasBaseline := s.gsxServerDigest(path); hasBaseline && serverDigest != prevDigest {
			// The file previously held a server component (its baseline
			// digest covers the non-island source). Removing the last one
			// changes that digest even though no server component remains,
			// so it must reload rather than hot-swap the island alone.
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

// RecordBaselineGSX compiles and records the non-island server digest for .gsx
// files so subsequent edits limited to co-located //gosx:island component
// bodies can hot-swap in place without triggering a full server restart.
// When no paths are supplied, it scans all watched directories and files.
func (s *Server) RecordBaselineGSX(paths ...string) {
	if len(paths) == 0 {
		seen := make(map[string]struct{})
		addPath := func(p string) {
			if strings.EqualFold(filepath.Ext(p), ".gsx") {
				clean := filepath.Clean(p)
				if _, ok := seen[clean]; !ok {
					seen[clean] = struct{}{}
					paths = append(paths, clean)
				}
			}
		}
		for _, p := range s.WatchFiles {
			addPath(p)
		}
		var roots []string
		if strings.TrimSpace(s.Dir) != "" {
			roots = append(roots, s.Dir)
		}
		roots = append(roots, s.WatchDirs...)
		for _, root := range roots {
			if strings.TrimSpace(root) == "" {
				continue
			}
			_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
				if err != nil {
					return nil
				}
				if d.IsDir() {
					name := d.Name()
					if name == ".git" || name == "node_modules" || name == "build" || strings.HasPrefix(name, ".") {
						return filepath.SkipDir
					}
					return nil
				}
				addPath(p)
				return nil
			})
		}
	}
	for _, p := range paths {
		if !strings.EqualFold(filepath.Ext(p), ".gsx") {
			continue
		}
		clean := filepath.Clean(p)
		_, _, digest, err := compileChangedGSXWithDigest(clean)
		if err != nil || digest == "" {
			continue
		}
		s.mu.Lock()
		if s.lastGSXServerDigest == nil {
			s.lastGSXServerDigest = make(map[string]string)
		}
		s.lastGSXServerDigest[clean] = digest
		s.mu.Unlock()
	}
}

func (s *Server) gsxServerDigest(path string) (string, bool) {
	clean := filepath.Clean(path)
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.lastGSXServerDigest == nil {
		return "", false
	}
	digest, ok := s.lastGSXServerDigest[clean]
	return digest, ok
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
	programs, serverBearing, _, err := compileChangedGSXWithDigest(path)
	return programs, serverBearing, err
}

func compileChangedGSXWithDigest(path string) ([]islandProgram, bool, string, error) {
	source, err := os.ReadFile(path)
	if err != nil {
		return nil, false, "", fmt.Errorf("read %s: %w", path, err)
	}
	tree, _, irProg, err := gosx.ParseAndCompileFile(path, source)
	if tree != nil {
		defer tree.Release()
	}
	if err != nil {
		return nil, false, "", fmt.Errorf("compile %s: %w", path, err)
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
			return nil, false, "", fmt.Errorf("lower island %s in %s: %w", comp.Name, path, err)
		}
		data, err := program.EncodeJSON(isl)
		if err != nil {
			return nil, false, "", fmt.Errorf("encode island %s: %w", comp.Name, err)
		}
		out = append(out, islandProgram{Component: comp.Name, ProgramJSON: data})
	}
	return out, serverBearing, gsxServerDigest(source, irProg), nil
}

func gsxServerDigest(source []byte, irProg *ir.Program) string {
	islandNames := make(map[string]bool)
	for _, comp := range irProg.Components {
		if comp.IsIsland && comp.Name != "" {
			islandNames[comp.Name] = true
		}
	}
	if len(islandNames) == 0 {
		sum := sha256.Sum256(source)
		return hex.EncodeToString(sum[:])
	}

	var masked []byte
	matched := 0
	depth := 0
	lastCopied := 0
	n := len(source)
	for i := 0; i < n; {
		switch source[i] {
		case '"', '\'', '`':
			i = skipGSXQuoted(source, i)
			continue
		case '/':
			if i+1 < n && source[i+1] == '/' {
				i = skipGSXLineComment(source, i+2)
				continue
			}
			if i+1 < n && source[i+1] == '*' {
				i = skipGSXBlockComment(source, i+2)
				continue
			}
		case '{':
			depth++
			i++
			continue
		case '}':
			if depth > 0 {
				depth--
			}
			i++
			continue
		}
		if depth == 0 && (matchGSXKeyword(source, i, "func") || matchGSXKeyword(source, i, "component")) {
			kwLen := 4
			if source[i] == 'c' {
				kwLen = 9
			}
			j := skipGSXSpaces(source, i+kwLen)
			nameStart := j
			for j < n && isGSXIdentChar(source[j], j == nameStart) {
				j++
			}
			if islandNames[string(source[nameStart:j])] {
				k := skipGSXSpaces(source, j)
				if k < n && source[k] == '(' {
					parenEnd := findGSXMatching(source, k, '(', ')')
					if parenEnd > k {
						bodyStart := findGSXBodyOpen(source, parenEnd)
						if bodyStart >= 0 {
							bodyEnd := findGSXMatching(source, bodyStart, '{', '}')
							if bodyEnd > bodyStart {
								masked = append(masked, source[lastCopied:bodyStart+1]...)
								masked = append(masked, "/*island*/"...)
								lastCopied = bodyEnd
								matched++
								i = bodyEnd + 1
								continue
							}
						}
					}
				}
			}
		}
		i++
	}
	if matched != len(islandNames) {
		sum := sha256.Sum256(source)
		return hex.EncodeToString(sum[:])
	}
	masked = append(masked, source[lastCopied:]...)
	sum := sha256.Sum256(masked)
	return hex.EncodeToString(sum[:])
}

func matchGSXKeyword(b []byte, idx int, kw string) bool {
	if idx+len(kw) >= len(b) || string(b[idx:idx+len(kw)]) != kw {
		return false
	}
	if idx > 0 && isGSXIdentChar(b[idx-1], false) {
		return false
	}
	next := b[idx+len(kw)]
	return next == ' ' || next == '\t'
}

func isGSXIdentChar(ch byte, first bool) bool {
	if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_' {
		return true
	}
	return !first && ch >= '0' && ch <= '9'
}

func skipGSXSpaces(b []byte, i int) int {
	for i < len(b) && (b[i] == ' ' || b[i] == '\t' || b[i] == '\r' || b[i] == '\n') {
		i++
	}
	return i
}

func skipGSXQuoted(b []byte, start int) int {
	q := b[start]
	i := start + 1
	for i < len(b) {
		if q != '`' && b[i] == '\\' {
			i += 2
			continue
		}
		if b[i] == q {
			return i + 1
		}
		i++
	}
	return len(b)
}

func skipGSXLineComment(b []byte, i int) int {
	for i < len(b) && b[i] != '\n' {
		i++
	}
	return i
}

func skipGSXBlockComment(b []byte, i int) int {
	for i+1 < len(b) {
		if b[i] == '*' && b[i+1] == '/' {
			return i + 2
		}
		i++
	}
	return len(b)
}

func findGSXMatching(b []byte, start int, openCh, closeCh byte) int {
	depth := 0
	for i := start; i < len(b); {
		switch b[i] {
		case '"', '\'', '`':
			i = skipGSXQuoted(b, i)
			continue
		case '/':
			if i+1 < len(b) && b[i+1] == '/' {
				i = skipGSXLineComment(b, i+2)
				continue
			}
			if i+1 < len(b) && b[i+1] == '*' {
				i = skipGSXBlockComment(b, i+2)
				continue
			}
		case openCh:
			depth++
		case closeCh:
			depth--
			if depth == 0 {
				return i
			}
		}
		i++
	}
	return -1
}

func findGSXBodyOpen(b []byte, start int) int {
	for i := start; i < len(b); {
		switch b[i] {
		case '"', '\'', '`':
			i = skipGSXQuoted(b, i)
			continue
		case '/':
			if i+1 < len(b) && b[i+1] == '/' {
				i = skipGSXLineComment(b, i+2)
				continue
			}
			if i+1 < len(b) && b[i+1] == '*' {
				i = skipGSXBlockComment(b, i+2)
				continue
			}
		case '{':
			return i
		case ';', '\n':
			// Wait past newlines only inside signature? If an island line has newline before {, keep scanning up to { on non-empty lines unless another func/component appears first.
			i++
			continue
		}
		i++
	}
	return -1
}

// pollIntervals resolves the active base and idle-backoff cap for polling loops.
// When PollInterval is set explicitly without MaxPollInterval, backoff is
// bounded to 4x PollInterval so explicit low-latency callers stay responsive.
func (s *Server) pollIntervals() (base, max time.Duration) {
	base = s.PollInterval
	if base <= 0 {
		base = defaultPollInterval
	}
	max = s.MaxPollInterval
	if max <= 0 {
		if s.PollInterval > 0 {
			max = base * 4
		} else {
			max = defaultMaxPollInterval
		}
	}
	if max < base {
		max = base
	}
	return base, max
}

// debounceIntervals resolves the quiet coalescing window and maximum burst wait
// for fsnotify events.
func (s *Server) debounceIntervals() (quiet, maxWait time.Duration) {
	quiet = s.WatchDebounce
	if quiet <= 0 {
		quiet = defaultWatchDebounce
	}
	maxWait = s.MaxWatchDebounce
	if maxWait <= 0 {
		if s.WatchDebounce > 0 {
			maxWait = quiet * 6
		} else {
			maxWait = defaultMaxWatchDebounce
		}
	}
	if maxWait < quiet {
		maxWait = quiet
	}
	return quiet, maxWait
}

type pollBackoff struct {
	base      time.Duration
	max       time.Duration
	current   time.Duration
	idleAfter int
	idleTicks int
}

func newPollBackoff(base, max time.Duration, idleAfter int) *pollBackoff {
	if max < base {
		max = base
	}
	return &pollBackoff{
		base:      base,
		max:       max,
		current:   base,
		idleAfter: idleAfter,
	}
}

func (b *pollBackoff) currentInterval() time.Duration {
	return b.current
}

// next snaps immediately back to base on a change and doubles the interval up
// to max after idleAfter consecutive idle polls.
func (b *pollBackoff) next(changed bool) time.Duration {
	if changed {
		b.idleTicks = 0
		b.current = b.base
		return b.current
	}
	b.idleTicks++
	if b.idleTicks >= b.idleAfter && b.current < b.max {
		next := b.current * 2
		if next > b.max || next < b.current {
			next = b.max
		}
		b.current = next
	}
	return b.current
}

type debounceCoalescer struct {
	quiet   time.Duration
	maxWait time.Duration
	firstAt time.Time
}

func newDebounceCoalescer(quiet, maxWait time.Duration) *debounceCoalescer {
	if maxWait < quiet {
		maxWait = quiet
	}
	return &debounceCoalescer{
		quiet:   quiet,
		maxWait: maxWait,
	}
}

// schedule returns the next timer delay and whether to reset the timer. A burst
// of edits extends the quiet window up to maxWait from the first pending event,
// keeping single edits crisp while preventing continuous writes from starving.
func (c *debounceCoalescer) schedule(now time.Time, _ bool) (time.Duration, bool) {
	if c.firstAt.IsZero() {
		c.firstAt = now
		return c.quiet, true
	}
	remaining := c.maxWait - now.Sub(c.firstAt)
	if remaining <= 0 {
		return 0, false
	}
	delay := c.quiet
	if delay > remaining {
		delay = remaining
	}
	return delay, true
}

// overdue reports whether a burst has waited maxWait.
func (c *debounceCoalescer) overdue(now time.Time) bool {
	return !c.firstAt.IsZero() && now.Sub(c.firstAt) >= c.maxWait
}

func (c *debounceCoalescer) flushed() {
	c.firstAt = time.Time{}
}

func stopWatchTimer(timer *time.Timer) {
	if timer == nil {
		return
	}
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
}
