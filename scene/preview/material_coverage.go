package preview

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// This file keeps the preview honest about materials, and makes base-colour
// textures actually visible.
//
// The CPU rasterizer shades from base colour, opacity, emissive, and one base
// colour texture. It reads no other material field. An author who changes
// roughness and sees an unchanged PNG deserves to be told why, so the frame
// carries one compact note listing the fields the frame did not use.
//
// The rasterizer also loads a texture by treating its source as a filesystem
// path. A web-root path such as "/textures/floor.png" never exists on disk, so
// the frame silently showed a placeholder checker. AssetRoots resolves those
// paths against real directories before the frame is built.

// ignoredMaterialFields lists the material fields that reach the renderer and
// never reach the CPU pixel.
//
// The list used to hold thirteen entries and was accurate then: the rasterizer
// shaded a Lambert term and read base colour, opacity, emissive and one base
// colour texture. render/gpu/headless now runs the whole litWGSL fragment
// stage, so roughness, metalness, clearcoat, sheen, iridescence, anisotropy,
// transmission, the normal map, the roughness map, the metalness map and the
// emissive map all reach a pixel. Keeping them here told an author their
// material was ignored when it was not, which is the more expensive direction
// of a wrong diagnostic: it invites deleting work that functions.
//
// Five remain, for different reasons.
//
// materialKind: render/bundle drops it before the GPU. materialFromRender reads
// colour, opacity, the physical scalars and the map slots, and never reads Kind.
// So a flat, ghost, glass, glow, matte or custom material still produces pixels
// byte-identical to a standard material with the same colour and opacity.
// TestMaterialKindsShadeIdentically pins that.
//
// wireframe: it has no lane in materialFingerprint, so it never reaches the
// material uniform at all. It needs a line-topology pipeline and an edge walk in
// render/bundle, not a shading term, so no shader change can move it.
//
// alphaCutoff: the CPU rasterizer has no alpha-test stage, so only a numeric
// cutoff promises a pixel effect it cannot produce. An omitted cutoff and an
// explicit null disable promise nothing and are not counted.
//
// thicknessMap and specularAA: browser fragment stages sample spatial volume
// thickness and filter geometric normal variance. Native headless currently
// consumes neither control; scalar volume behavior remains unchanged.
//
// Note on metalnessMap and emissiveMap: both are MODULATING maps. They scale a
// factor, so they change nothing when that factor is zero. They are sampled, and
// therefore not ignored — but an author who sees no change should check the
// scalar before suspecting the map.
var ignoredMaterialFields = []string{
	"materialKind",
	"wireframe",
	"alphaCutoff",
	"thicknessMap",
	"specularAA",
}

// cpuBaselineMaterialKind is the one authored material kind that describes what
// the CPU rasterizer actually does. Any other kind changes nothing, so the frame
// says so; this kind changes nothing because nothing else was promised.
const cpuBaselineMaterialKind = "standard"

// materialKindIgnored reports whether an authored material kind promises a look
// the CPU rasterizer does not produce. An empty kind lowers to "standard", so it
// promises nothing and raises no note.
func materialKindIgnored(kind string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(kind))
	return trimmed != "" && trimmed != cpuBaselineMaterialKind
}

// IgnoredMaterialFields returns the authored material fields that the CPU
// preview does not read, in sorted order.
func IgnoredMaterialFields() []string {
	out := append([]string(nil), ignoredMaterialFields...)
	sort.Strings(out)
	return out
}

// materialCoverageDiagnostic returns one compact note naming the material
// fields the frame carried and the CPU rasterizer did not read. It returns
// ok=false when the scene sets none of them.
//
// The note is one diagnostic for the whole frame, not one per record. A typical
// scene sets roughness on every mesh, and a warning on each would bury the
// diagnostics that name a broken record.
func materialCoverageDiagnostic(ir scene.SceneIR) (engine.RenderDiagnostic, bool) {
	used := map[string]int{}
	count := func(name string, set bool) {
		if set {
			used[name]++
		}
	}
	for _, object := range ir.Objects {
		countIgnoredMaterialFields(count, boolValue(object.Wireframe))
		count("materialKind", materialKindIgnored(object.MaterialKind))
		count("alphaCutoff", alphaCutoffIgnored(object.AlphaCutoff))
		count("thicknessMap", object.ThicknessMap != "")
		count("specularAA", object.SpecularAA != nil && object.SpecularAA.Variance > 0 && object.SpecularAA.Threshold > 0)
	}
	for _, mesh := range ir.InstancedMeshes {
		countIgnoredMaterialFields(count, boolValue(mesh.Wireframe))
		count("materialKind", materialKindIgnored(mesh.MaterialKind))
		count("alphaCutoff", alphaCutoffIgnored(mesh.AlphaCutoff))
		count("thicknessMap", mesh.ThicknessMap != "")
		count("specularAA", mesh.SpecularAA != nil && mesh.SpecularAA.Variance > 0 && mesh.SpecularAA.Threshold > 0)
	}
	if len(used) == 0 {
		return engine.RenderDiagnostic{}, false
	}
	names := make([]string, 0, len(used))
	//gosx:allow map-range names are sorted on the next lines
	for name := range used {
		names = append(names, fmt.Sprintf("%s(%d)", name, used[name]))
	}
	sort.Strings(names)
	return engine.RenderDiagnostic{
		Severity: "info",
		Code:     "scene.preview.material_fields_ignored",
		Backend:  "headless",
		Message: "native preview runs the full physically-based fragment stage; " +
			"these authored fields still did not change the frame, with the number of records that set each: " +
			strings.Join(names, ", "),
	}, true
}

// countIgnoredMaterialFields counts only the fields the CPU rasterizer really
// cannot express. It used to count eleven more, and every one of those now
// reaches a pixel through the litWGSL fragment stage. Counting them told an
// author their roughness or normal map was ignored while it was shading, which
// is the expensive direction of a wrong diagnostic.
//
// Keep this function in step with ignoredMaterialFields; the doc comment there
// explains why materialKind, wireframe and alphaCutoff are the three that
// remain.
func countIgnoredMaterialFields(count func(string, bool), wireframe bool) {
	count("wireframe", wireframe)
}

// alphaCutoffIgnored reports whether an authored alpha cutoff promises a pixel
// effect the CPU rasterizer does not produce. Only a numeric cutoff promises
// anything, so only a numeric cutoff is counted; an omitted cutoff and an
// explicit null disable promise nothing and must not inflate the count.
func alphaCutoffIgnored(cutoff scene.AlphaCutoff) bool {
	_, ok := cutoff.Value()
	return ok
}

// textureResolver rewrites base colour texture sources onto real files.
type textureResolver struct {
	roots   []string
	misses  map[string]string
	rewrote map[string]string
}

func newTextureResolver(roots []string) *textureResolver {
	clean := make([]string, 0, len(roots))
	for _, root := range roots {
		if trimmed := strings.TrimSpace(root); trimmed != "" {
			// Canonicalize each root (absolute, symlinks resolved) so
			// containment checks compare like with like.
			if abs, err := filepath.Abs(trimmed); err == nil {
				trimmed = abs
			}
			if resolved, err := filepath.EvalSymlinks(trimmed); err == nil {
				trimmed = resolved
			}
			clean = append(clean, filepath.Clean(trimmed))
		}
	}
	sort.Strings(clean)
	return &textureResolver{roots: clean, misses: map[string]string{}, rewrote: map[string]string{}}
}

// containedInRoots reports whether path (resolved through symlinks) lies
// inside one of the canonical roots. A path that cannot be resolved on
// disk is not contained.
func containedInRoots(roots []string, path string) (string, bool) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", false
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", false
	}
	for _, root := range roots {
		rel, err := filepath.Rel(root, resolved)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return resolved, true
		}
	}
	return "", false
}

// rejectedTextureSource is rewritten in place of a texture that no asset
// root may supply. The gosx-html scheme is treated as remote downstream,
// so the rasterizer shows its placeholder checker instead of reading a
// host file outside the configured roots.
func rejectedTextureSource(source string) string {
	base := filepath.Base(strings.TrimSpace(source))
	return "gosx-html://unresolved-texture/" + base
}

// resolve returns the on-disk path for a texture source when one root holds it.
// It returns the original source unchanged for remote sources, inline data
// sources, and sources that already name an existing file.
func (r *textureResolver) resolve(source string) string {
	trimmed := strings.TrimSpace(source)
	if trimmed == "" || len(r.roots) == 0 {
		return source
	}
	lowered := strings.ToLower(trimmed)
	// Remote and inline sources never reach the host filesystem.
	for _, prefix := range []string{"http://", "https://", "data:", "blob:", "gosx-html://", "var("} {
		if strings.HasPrefix(lowered, prefix) {
			return source
		}
	}
	if cached, ok := r.rewrote[trimmed]; ok {
		return cached
	}
	reject := func() string {
		r.misses[trimmed] = trimmed
		rejected := rejectedTextureSource(trimmed)
		r.rewrote[trimmed] = rejected
		return rejected
	}
	// A file URL names a host path directly; it is honoured only when
	// the resolved path is contained in an asset root.
	if strings.HasPrefix(lowered, "file://") {
		path := strings.TrimPrefix(trimmed, "file://")
		if u, err := parseFileURLPath(trimmed); err == nil {
			path = u
		}
		if resolved, ok := containedInRoots(r.roots, path); ok {
			r.rewrote[trimmed] = resolved
			return resolved
		}
		return reject()
	}
	// A source that already names an existing file is honoured only
	// when that file is contained in an asset root. Without roots the
	// resolver returned earlier, preserving trusted local loading.
	if info, err := os.Stat(trimmed); err == nil && !info.IsDir() {
		if resolved, ok := containedInRoots(r.roots, trimmed); ok {
			r.rewrote[trimmed] = resolved
			return resolved
		}
		return reject()
	}
	relative := strings.TrimPrefix(strings.TrimPrefix(stripTextureQuery(trimmed), "./"), "/")
	for _, root := range r.roots {
		candidate := filepath.Join(root, filepath.FromSlash(relative))
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			// The joined candidate may escape the root via ".." or a
			// symlink; only a contained resolution is supplied. An
			// existing candidate outside every root is rejected
			// outright rather than passed through for the rasterizer
			// to open relative to the process working directory.
			if resolved, ok := containedInRoots(r.roots, candidate); ok {
				r.rewrote[trimmed] = resolved
				return resolved
			}
			return reject()
		}
	}
	r.misses[trimmed] = trimmed
	r.rewrote[trimmed] = source
	return source
}

func parseFileURLPath(raw string) (string, error) {
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	return parsed.Path, nil
}

// diagnostics reports every base colour texture that no root could supply. The
// rasterizer draws a placeholder checker for those, so the frame must say so.
func (r *textureResolver) diagnostics() []engine.RenderDiagnostic {
	if len(r.misses) == 0 {
		return nil
	}
	sources := make([]string, 0, len(r.misses))
	//gosx:allow map-range sources are sorted on the next lines
	for source := range r.misses {
		sources = append(sources, source)
	}
	sort.Strings(sources)
	out := make([]engine.RenderDiagnostic, 0, len(sources))
	for _, source := range sources {
		out = append(out, engine.RenderDiagnostic{
			Severity: "warning",
			Code:     "scene.preview.unresolved_texture",
			Backend:  "headless",
			Target:   source,
			Message: fmt.Sprintf("no asset root supplies %s, so the frame shows a placeholder checker instead of the image; roots searched: %s",
				source, strings.Join(r.roots, ", ")),
		})
	}
	return out
}

func stripTextureQuery(source string) string {
	if index := strings.IndexAny(source, "?#"); index >= 0 {
		return source[:index]
	}
	return source
}
