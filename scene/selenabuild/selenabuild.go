// Package selenabuild compiles an application's Selena (.sel) sources into
// artifact files at build time and checks shipped artifact files against their
// sources.
//
// Each source path.sel gets an artifact path.sel.json next to it, so the Go
// package beside the source can embed it:
//
//	//go:embed rock.sel.json
//	var rockArtifact []byte
//
//	file, err := scene.DecodeSelenaArtifact(rockArtifact)
//	material, _, err := scene.MaterialFromSelenaArtifact(file, scene.SelenaMaterialOptions{})
//
// `gosx build` runs Build before it compiles Go code, and `gosx selena check`
// runs Check. An application can also call Check from a Go test so `go test`
// fails when someone edits a .sel file without rebuilding its artifact.
//
// This package links the Selena compiler. Import it only from build tools and
// tests, never from code that ships to the browser.
package selenabuild

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"

	"m31labs.dev/selena/artifact"
	"m31labs.dev/selena/artifact/builder"
	"m31labs.dev/selena/materiallib"
	"m31labs.dev/selena/result"
)

// Options is build.selena in gosx.config.json.
type Options struct {
	// Targets lists the shader targets each artifact carries. Empty means
	// ["wgsl", "gles"]: the WebGPU and WebGL2 programs the browser renderers
	// run. Add "glsl" and "metal" to ship the WebGL1 and native programs too.
	Targets []string `json:"targets,omitempty"`
	// Modules lists Selena material library modules linked into every source,
	// for example ["lighting", "brdf"]. Linking a module a source does not call
	// changes nothing in its artifact.
	Modules []string `json:"modules,omitempty"`
	// SpecularMRT adds the color/specular fragment variant to mesh materials,
	// for scenes that use selective (specular) bloom.
	SpecularMRT bool `json:"specularMRT,omitempty"`
	// FirstInstanceLocation sets the vertex location of the first declared
	// `instance` attribute (for example 4 when consuming Elio cull output).
	FirstInstanceLocation int `json:"firstInstanceLocation,omitempty"`
	// Optimize enables Selena compiler optimizations when building and checking artifacts.
	Optimize bool `json:"optimize,omitempty"`
	// Disabled skips the Selena step in `gosx build`, for a project that
	// commits its artifacts or keeps .sel sources it does not want built.
	// `gosx selena build` and `gosx selena check` still run.
	Disabled bool `json:"disabled,omitempty"`
}

// MetalSurfaceContract reports what the pinned Selena Metal emitter can emit
// for surface materials. The Metal target exists, but its surface hook is not
// implemented by the linked compiler.
type MetalSurfaceContract struct {
	Target result.Target `json:"target"`
	Status string        `json:"status"`
	Reason string        `json:"reason"`
}

// MetalTargetCapability describes target availability separately from surface
// material support, so requesting Metal never implies that surface shaders work.
type MetalTargetCapability struct {
	Target                 result.Target `json:"target"`
	Available              bool          `json:"available"`
	SurfaceMaterialsStatus string        `json:"surfaceMaterialsStatus"`
	SurfaceMaterialsReason string        `json:"surfaceMaterialsReason"`
}

const MetalSurfaceUnsupported = "unsupported"

// SelenaMetalSurfaceContract documents the surface-material limitation of the
// pinned Selena compiler used by this package.
func SelenaMetalSurfaceContract() MetalSurfaceContract {
	return MetalSurfaceContract{
		Target: result.TargetMetal,
		Status: MetalSurfaceUnsupported,
		Reason: `pinned Selena emitter error: surface material %q: the metal target has no surface hook; emit wgsl or gles`,
	}
}

// SelenaMetalTargetCapability reports that Metal is a recognized emitter target
// while surface materials are unsupported by the pinned compiler.
func SelenaMetalTargetCapability() MetalTargetCapability {
	contract := SelenaMetalSurfaceContract()
	return MetalTargetCapability{
		Target:                 result.TargetMetal,
		Available:              true,
		SurfaceMaterialsStatus: contract.Status,
		SurfaceMaterialsReason: contract.Reason,
	}
}

// DefaultTargets are the targets an artifact carries when Options.Targets is
// empty.
var DefaultTargets = []result.Target{result.TargetWGSL, result.TargetGLES}

// targets resolves Options.Targets.
func (o Options) targets() ([]result.Target, error) {
	if len(o.Targets) == 0 {
		return slices.Clone(DefaultTargets), nil
	}
	out := make([]result.Target, 0, len(o.Targets))
	for _, name := range o.Targets {
		t := result.Target(strings.TrimSpace(name))
		if !slices.Contains(result.AllTargets(), t) {
			return nil, fmt.Errorf("selena: unknown target %q (want wgsl, glsl, metal or gles)", name)
		}
		if slices.Contains(out, t) {
			return nil, fmt.Errorf("selena: target %q listed twice", name)
		}
		out = append(out, t)
	}
	return out, nil
}

func (o Options) modules() []materiallib.Module {
	if len(o.Modules) == 0 {
		return nil
	}
	out := make([]materiallib.Module, len(o.Modules))
	for i, m := range o.Modules {
		out[i] = materiallib.Module(strings.TrimSpace(m))
	}
	return out
}

// Report lists what Build did. Paths are slash-separated and relative to the
// root.
type Report struct {
	// Sources lists every .sel source found, sorted.
	Sources []string
	// Written lists the artifacts Build created or replaced.
	Written []string
	// Libraries lists sources that declare functions but no material. They
	// have no artifact of their own.
	Libraries []string
}

// Sources returns the .sel files under root, sorted and slash-separated
// relative to root. It skips directories Go ignores (names starting with "." or
// "_", and testdata), vendor, node_modules, dist, and nested Go modules, which
// build their own artifacts.
func Sources(root string) ([]string, error) {
	var out []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if path == root {
				return nil
			}
			name := d.Name()
			if strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") ||
				name == "testdata" || name == "vendor" || name == "node_modules" || name == "dist" {
				return filepath.SkipDir
			}
			if _, err := os.Stat(filepath.Join(path, "go.mod")); err == nil {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type().IsRegular() && strings.HasSuffix(d.Name(), ".sel") {
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			out = append(out, filepath.ToSlash(rel))
		}
		return nil
	})
	slices.Sort(out)
	return out, err
}

// Build writes an artifact next to every .sel source under root. It rewrites a
// file only when its bytes change, so an unchanged source keeps its artifact's
// modification time and Go's build cache.
func Build(root string, opts Options) (Report, error) {
	sources, err := Sources(root)
	if err != nil {
		return Report{}, err
	}
	return buildSources(root, opts, sources)
}

// BuildFiles compiles only the named .sel sources (absolute or relative to root)
// using the same artifact format and change-preservation behavior as Build.
func BuildFiles(root string, opts Options, paths []string) (Report, error) {
	relPaths := make([]string, 0, len(paths))
	seen := make(map[string]bool, len(paths))
	for _, path := range paths {
		rel := path
		if filepath.IsAbs(path) {
			r, err := filepath.Rel(root, path)
			if err != nil {
				return Report{}, err
			}
			rel = r
		}
		rel = filepath.ToSlash(filepath.Clean(rel))
		if strings.HasPrefix(rel, "..") || !strings.HasSuffix(rel, ".sel") || seen[rel] {
			continue
		}
		seen[rel] = true
		relPaths = append(relPaths, rel)
	}
	slices.Sort(relPaths)
	return buildSources(root, opts, relPaths)
}

type buildSlotResult struct {
	library string
	written string
	err     error
}

func buildSources(root string, opts Options, sources []string) (Report, error) {
	targets, err := opts.targets()
	if err != nil {
		return Report{}, err
	}
	report := Report{Sources: sources}
	if len(sources) == 0 {
		return report, nil
	}
	want := artifact.Options{
		Targets:               targets,
		SpecularMRT:           opts.SpecularMRT,
		Modules:               opts.Modules,
		FirstInstanceLocation: opts.FirstInstanceLocation,
		Optimize:              opts.Optimize,
	}
	if len(want.Modules) == 0 {
		want.Modules = nil
	}
	ver := builder.Version()
	buildOpts := builder.Options{
		Targets:               targets,
		SpecularMRT:           opts.SpecularMRT,
		Modules:               opts.modules(),
		FirstInstanceLocation: opts.FirstInstanceLocation,
		Optimize:              opts.Optimize,
	}
	results := make([]buildSlotResult, len(sources))
	workers := runtime.GOMAXPROCS(0)
	if workers < 1 {
		workers = 1
	}
	if workers > len(sources) {
		workers = len(sources)
	}
	slots := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range slots {
				results[i] = buildSource(root, sources[i], buildOpts, want, ver)
			}
		}()
	}
	for i := range sources {
		slots <- i
	}
	close(slots)
	wg.Wait()
	for _, res := range results {
		if res.library != "" {
			report.Libraries = append(report.Libraries, res.library)
		}
		if res.written != "" {
			report.Written = append(report.Written, res.written)
		}
		if res.err != nil {
			return report, res.err
		}
	}
	return report, nil
}

// buildSource compiles one .sel source unless its shipped artifact already
// matches the source, the build options and the linked compiler.
func buildSource(root, rel string, buildOpts builder.Options, want artifact.Options, ver string) buildSlotResult {
	source, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		return buildSlotResult{err: err}
	}
	dest := filepath.Join(root, filepath.FromSlash(artifact.PathFor(rel)))
	if existing, err := os.ReadFile(dest); err == nil {
		if shipped, err := artifact.Decode(existing); err == nil &&
			shipped.Validate() == nil &&
			shipped.Matches(source) &&
			sameOptions(shipped.Options, want) &&
			shipped.Compiler == ver {
			return buildSlotResult{}
		}
	}
	buildOpts.Path = rel
	file, err := builder.Build(source, buildOpts)
	if err != nil {
		if isLibrary(err) {
			return buildSlotResult{library: rel}
		}
		return buildSlotResult{err: fmt.Errorf("selena %s: %w", rel, err)}
	}
	data, err := artifact.Encode(file)
	if err != nil {
		return buildSlotResult{err: err}
	}
	if existing, err := os.ReadFile(dest); err == nil && bytes.Equal(existing, data) {
		return buildSlotResult{}
	}
	if err := os.WriteFile(dest, data, 0o644); err != nil {
		return buildSlotResult{err: err}
	}
	return buildSlotResult{written: artifact.PathFor(rel)}
}

// Problem is one artifact that does not match its source.
type Problem struct {
	// Source is the .sel path, slash-separated and relative to the root.
	Source string
	// Reason says what is wrong.
	Reason string
}

// DriftError lists every artifact under a root that is missing or no longer
// matches its source, its build options, or the linked compiler.
type DriftError struct {
	Problems []Problem
}

func (e *DriftError) Error() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d Selena artifact(s) out of date; run `gosx selena build`:", len(e.Problems))
	for _, p := range e.Problems {
		fmt.Fprintf(&b, "\n  %s: %s", p.Source, p.Reason)
	}
	return b.String()
}

// Check reports a *DriftError when any .sel source under root has no artifact,
// or an artifact built from other bytes, with other options than opts, or with
// output the linked compiler no longer emits. Library sources (functions only)
// are skipped. A different recorded Selena version alone is not drift.
type checkSlotResult struct {
	problem *Problem
	err     error
}

func Check(root string, opts Options) error {
	targets, err := opts.targets()
	if err != nil {
		return err
	}
	want := artifact.Options{Targets: targets, SpecularMRT: opts.SpecularMRT, Modules: opts.Modules, FirstInstanceLocation: opts.FirstInstanceLocation, Optimize: opts.Optimize}
	if len(want.Modules) == 0 {
		want.Modules = nil
	}
	sources, err := Sources(root)
	if err != nil {
		return err
	}
	if len(sources) == 0 {
		return nil
	}
	results := make([]checkSlotResult, len(sources))
	workers := runtime.GOMAXPROCS(0)
	if workers < 1 {
		workers = 1
	}
	if workers > len(sources) {
		workers = len(sources)
	}
	slots := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range slots {
				results[i] = checkSource(root, sources[i], opts, targets, want)
			}
		}()
	}
	for i := range sources {
		slots <- i
	}
	close(slots)
	wg.Wait()
	var drift DriftError
	for _, res := range results {
		if res.err != nil {
			return res.err
		}
		if res.problem != nil {
			drift.Problems = append(drift.Problems, *res.problem)
		}
	}
	if len(drift.Problems) > 0 {
		return &drift
	}
	return nil
}

func checkSource(root, rel string, opts Options, targets []result.Target, want artifact.Options) checkSlotResult {
	source, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		return checkSlotResult{err: err}
	}
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(artifact.PathFor(rel))))
	if errors.Is(err, fs.ErrNotExist) {
		if isLibrarySource(source, rel, opts, targets) {
			return checkSlotResult{}
		}
		problem := Problem{rel, "no artifact " + artifact.PathFor(rel)}
		return checkSlotResult{problem: &problem}
	}
	if err != nil {
		return checkSlotResult{err: err}
	}
	shipped, err := artifact.Decode(data)
	if err != nil {
		problem := Problem{rel, err.Error()}
		return checkSlotResult{problem: &problem}
	}
	if !sameOptions(shipped.Options, want) {
		problem := Problem{rel, fmt.Sprintf("built with %s, config wants %s", describe(shipped.Options), describe(want))}
		return checkSlotResult{problem: &problem}
	}
	if err := builder.Check(shipped, source); err != nil {
		problem := Problem{rel, err.Error()}
		return checkSlotResult{problem: &problem}
	}
	return checkSlotResult{}
}

func sameOptions(a, b artifact.Options) bool {
	return slices.Equal(a.Targets, b.Targets) && a.SpecularMRT == b.SpecularMRT && a.FirstInstanceLocation == b.FirstInstanceLocation && slices.Equal(a.Modules, b.Modules) && a.Optimize == b.Optimize
}

func describe(o artifact.Options) string {
	parts := make([]string, len(o.Targets))
	for i, t := range o.Targets {
		parts[i] = string(t)
	}
	out := "targets " + strings.Join(parts, ",")
	if len(o.Modules) > 0 {
		out += " modules " + strings.Join(o.Modules, ",")
	}
	if o.SpecularMRT {
		out += " specularMRT"
	}
	if o.FirstInstanceLocation != 0 {
		out += fmt.Sprintf(" firstInstanceLocation=%d", o.FirstInstanceLocation)
	}
	if o.Optimize {
		out += " optimize"
	}
	return out
}

// isLibrary reports a build failure caused only by a source with no material.
func isLibrary(err error) bool { return errors.Is(err, builder.ErrNoMaterial) }

// isLibrarySource reports whether source declares no material.
func isLibrarySource(source []byte, rel string, opts Options, targets []result.Target) bool {
	_, err := builder.Build(source, builder.Options{Path: rel, Targets: targets, Modules: opts.modules()})
	return isLibrary(err)
}
