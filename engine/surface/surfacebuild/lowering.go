//go:build !js

// Bytecode lowering for engine surfaces. Wraps internal/golower so discover.go
// can route surface declarations to the shared-VM bytecode path.
//
// Host-only, like the rest of this package: LowerToBytecode compiles .gsx
// source into bytecode at build time through internal/golower and ir, which
// link gotreesitter. The WASM client only hydrates the bytecode this emits
// (decodeEngineSurfaceProgram in client/bridge/bridge_engine_surface.go), so
// it must never link this package. TinyGo can't even start with gotreesitter
// linked in: its grammar loader uses encoding/gob, whose type setup calls
// reflect's AssignableTo with a non-empty interface. TinyGo doesn't implement
// that and panics, and with -panic=trap that is a bare `unreachable` while the
// page loads. TestTinyGoWASMDependencyClosureExcludesGoTreeSitterAndGob in
// cmd/gosx guards this.
//
// JS-side bootstrap wiring note: the bytecode dispatcher reads
// data-gosx-engine-bytecode from the rendered <canvas> placeholder
// and forwards it through client/bridge.HydrateReconciler with
// surfaceKind="canvas2d" or "scene3d". canvas2d hydration is gated
// behind Phase 2's <CanvasBoard> adapter (HydrateReconciler returns
// an error today). The JS bootstrap-feature-engines.js update that
// reads the new attribute is a separate follow-up — the Go side
// (this file + discover.go) is the contract this slice delivers.
//
// Output shape:
//   - One *program.Program per surface component, written as JSON to
//     .gosx/cache/surfaces/<hash>.json (alongside the existing per-component
//     WASM artifacts that surface=wasm escape-hatch surfaces still use).
//   - Hash is computed from the source-file fingerprint plus the lowerer
//     version, so a lowerer change invalidates the cache automatically.
//   - The Program's Surface field is set based on the component's
//     declared kind (Canvas2D or Scene3D); Surface is runtime-only and
//     never serialized, so the cached JSON stays clean.
//
// Surface kind is derived from the component's runtime context: today
// the engine-surface authoring contract only ships Canvas2D (targeting
// the hyphae graph dogfood). Scene3D wiring stays the door open
// for future 3D handlers.

package surfacebuild

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/internal/golower"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

// loweringSchemaVersion bumps when the lowered bytecode format changes
// incompatibly. Caches keyed on (sourceFingerprint, schemaVersion) so a
// version bump invalidates all prior artifacts without manual cleanup.
const loweringSchemaVersion = 1

// LoweringResult describes a successfully lowered surface program ready
// to be served to the client bootstrap.
type LoweringResult struct {
	// JSONPath is the absolute path to the cached Program JSON on disk.
	JSONPath string

	// JSONURL is the path the client bootstrap fetches the bytecode
	// from (e.g. /gosx/engines/<name>.<hash>.json). Mirrors the
	// per-component WASM URL shape so the surface registry can serve
	// both transports uniformly.
	JSONURL string

	// Hash is the cache key — sha256 prefix of the source fingerprint
	// plus the lowerer's schema version.
	Hash string

	// SurfaceKind tells the bootstrap which reconciler hydrates this
	// program. Carried on the manifest entry, then forwarded to the
	// client as data-gosx-engine-surface-kind="canvas2d" or "scene3d".
	SurfaceKind program.SurfaceKind
}

// LowerToBytecode lowers a discovered surface component's handler
// source into a Program JSON cached on disk. It is the bytecode-side
// peer of internal/buildsurface.Build.
//
// Returns a LoweringResult on success. On lowering errors the result
// is zero and a typed error explains the failure (callers can fall
// back to the legacy WASM path or report the issue to the author).
func LowerToBytecode(sp *ir.SurfaceProgram, cacheDir string) (LoweringResult, error) {
	if sp == nil {
		return LoweringResult{}, fmt.Errorf("surfacebuild.LowerToBytecode: nil SurfaceProgram")
	}
	if len(sp.SourceFiles) == 0 {
		return LoweringResult{}, fmt.Errorf("surfacebuild.LowerToBytecode: %s has no source files (Dir was empty during LowerEngineSurface)", sp.Name)
	}

	// Compile one package so cross-file calls share the function and struct
	// registries. The lowerer still resolves imports separately for each file.
	fset := token.NewFileSet()
	files := make([]*ast.File, 0, len(sp.SourceFiles))
	for _, sf := range sp.SourceFiles {
		file, err := parser.ParseFile(fset, sf.Path, sf.Content, parser.AllErrors)
		if err != nil {
			return LoweringResult{}, fmt.Errorf("parse %s: %w", sf.Path, err)
		}
		files = append(files, file)
	}
	merged, err := golower.LowerASTFiles(fset, files)
	if err != nil {
		return LoweringResult{}, fmt.Errorf("lower %s: %w", sp.Name, err)
	}

	// Surface kind: canvas-rooted surfaces are Canvas2D. The IR will
	// gain a Scene3D root variant when 3D engine surfaces ship; for now
	// every engine surface is Canvas2D since the runtime only knows
	// about canvas roots.
	merged.Name = sp.Name
	merged.Surface = program.SurfaceCanvas2D

	// Encode + hash.
	raw, err := json.Marshal(merged)
	if err != nil {
		return LoweringResult{}, fmt.Errorf("marshal program: %w", err)
	}
	sum := sha256.Sum256(append([]byte(fmt.Sprintf("v%d:", loweringSchemaVersion)), raw...))
	hash := hex.EncodeToString(sum[:])[:16]

	jsonPath := filepath.Join(cacheDir, fmt.Sprintf("%s.%s.json", sp.Name, hash))
	if err := os.WriteFile(jsonPath, raw, 0o644); err != nil {
		return LoweringResult{}, fmt.Errorf("write bytecode: %w", err)
	}

	return LoweringResult{
		JSONPath:    jsonPath,
		JSONURL:     fmt.Sprintf("/gosx/engines/%s.%s.json", sp.Name, hash),
		Hash:        hash,
		SurfaceKind: merged.Surface,
	}, nil
}
