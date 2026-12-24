package runtimebundle

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tdewolff/parse/v2"
	"github.com/tdewolff/parse/v2/js"
)

// chunk_symbols_test.go pins which symbols each chunk carries.
//
// Every chunk is one lazily fetched script, and the chunk table is the only
// thing that decides what lands in it. Two failures follow from one wrong line
// in that table, and no other gate sees either one:
//
//  1. A chunk loses a symbol it reads. closure_test.go covers that class.
//  2. A chunk gains a symbol another chunk already carries. The browser then
//     downloads the same code twice. The repository has paid this three times:
//     16-scene-webgl.js in the base scene3d chunk cost a Chromium page 160_835
//     minified bytes it never ran, 16b-scene-compute.js shipped twice for
//     27_651 bytes, and the text-layout engine shipped in bootstrap-lite.js
//     for 42_738 bytes on pages with no text block.
//
// The size gates in bootstrap-size.test.mts measure total bytes, so they can
// see a large regression as a budget breach, but they cannot say which symbol
// moved. The tests below name the symbol and the chunk.

// chunkDeclaredNames parses one chunk and returns every name it declares.
func chunkDeclaredNames(t *testing.T, dir string, entry output) map[string]bool {
	t.Helper()
	bodies := make([]string, 0, len(entry.sources))
	for _, src := range entry.sources {
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(src.rel)))
		if err != nil {
			t.Fatalf("read %s: %v", src.rel, err)
		}
		bodies = append(bodies, normalizeNewlines(string(data)))
	}
	chunkSource, err := transpileTypedChunk(entry, bodies)
	if err != nil {
		t.Fatalf("transpile %s: %v", entry.name, err)
	}
	ast, err := js.Parse(parse.NewInputString(chunkSource), js.Options{})
	if err != nil {
		t.Fatalf("parse %s: %v", entry.name, err)
	}
	collector := &declaredNames{names: map[string]bool{}}
	js.Walk(collector, ast)
	for _, v := range ast.BlockStmt.Scope.Declared {
		collector.names[string(v.Name())] = true
	}
	return collector.names
}

// symbolPlacement states one symbol, the chunks that must carry it, and the
// chunks that must not. Each entry carries the reason, because the reason is
// what a reader needs when the test fails.
type symbolPlacement struct {
	symbol string
	in     []string
	notIn  []string
	why    string
}

// shippedSymbolPlacements is the pinned map of symbol to chunk. Every entry
// records a split the repository made on purpose, with the cost it removed.
var shippedSymbolPlacements = []symbolPlacement{
	{
		symbol: "createCommandRegistry",
		in:     []string{"bootstrap-feature-workbench.js"},
		notIn:  []string{"bootstrap-runtime.js", "bootstrap-lite.js", "bootstrap.js", "bootstrap-feature-islands.js", "bootstrap-feature-controllers.js"},
		why:    "opt-in chunk; a page without commands or handles must not carry it",
	},
	{
		symbol: "hydrateScene3DInitialProgram",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-hydrate.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-command.js", "bootstrap-runtime.js"},
		why:    "strict initial-hydrate decoding is fetched only for a shared-runtime Scene3D entry with a program reference; static routes and the public command bridge must not carry it",
	},
	{
		symbol: "SCENE_PBR_FRAGMENT_SOURCE",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-webgl.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "the WebGL2 renderer moved out of the base scene3d chunk; a WebGPU page never runs it and must not download it (160_835 minified bytes)",
	},
	{
		symbol: "createScenePBRRenderer",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-webgl.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js"},
		why:    "same split as SCENE_PBR_FRAGMENT_SOURCE: 20-scene-mount.js fetches the WebGL chunk only when the backend order picks WebGL",
	},
	{
		symbol: "SCENE_COMPUTE_PARTICLE_SOURCE",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-compute.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "16b-scene-compute.js shipped in the base chunk AND the webgpu chunk until v0.35.8, which cost a Chromium page 27_651 duplicate bytes. It then shipped once, in the base chunk. It now has its own chunk, because a scene with one cube and one directional light runs no particle simulation and paid 8_772 gzip bytes for it",
	},
	{
		symbol: "createSceneComputeParticleSystem",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-compute.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "same split as SCENE_COMPUTE_PARTICLE_SOURCE",
	},
	{
		symbol: "createSceneCPUParticleSystem",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-compute.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgl.js"},
		why:    "the CPU particle fallback moved with the GPU path. WebGL drives it through the same system objects, and it now resolves createSceneParticleSystem through window.__gosx_scene3d_api at call time",
	},
	{
		symbol: "textMeasureCache",
		in:     []string{"bootstrap.js", "bootstrap-feature-textlayout.js"},
		notIn:  []string{"bootstrap-lite.js", "bootstrap-runtime.js"},
		why:    "the text-layout engine left lite and runtime; it cost every page 42_738 minified bytes in lite and 42_751 in runtime, including pages with no text block",
	},
	{
		symbol: "textLayoutMergedReason",
		in:     []string{"bootstrap.js", "bootstrap-feature-textlayout.js"},
		notIn:  []string{"bootstrap-lite.js", "bootstrap-runtime.js"},
		why:    "same split as textMeasureCache",
	},
	{
		symbol: "sceneParseGLB",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-gltf.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js"},
		why:    "the glTF parser is lazy; a galaxy or particle scene loads no model asset, and ensureGLTFFeatureLoaded fetches the chunk on the first model request",
	},
	{
		symbol: "createSceneAnimationMixer",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-animation.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js"},
		why:    "the keyframe and skeletal mixer is lazy; a scene with no clip skips the bone math and the quaternion slerp",
	},
	{
		symbol: "BOARD_TEXT_WGSL",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-webgpu.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgl.js"},
		why:    "the glyph shader belongs to the WebGPU renderer; render/boardgpu/board_text_drift_test.go pins this copy to the Go source of truth",
	},
	{
		symbol: "mountAllControllers",
		in:     []string{"bootstrap.js", "bootstrap-feature-controllers.js"},
		notIn:  []string{"bootstrap-lite.js", "bootstrap-runtime.js", "bootstrap-feature-islands.js"},
		why:    "the declarative controller runtime is its own feature chunk; a page with no controller must not carry it",
	},
	{
		symbol: "createSceneWebGLRenderer",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-webgl.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "the legacy vertex-colour renderer left 10-runtime-scene-core.js for 16e-scene-webgl-legacy.ts; only createSceneWebGLResult reaches it, and the PBR factory it backs up already ships in the WebGL chunk, so a WebGPU page can never run it",
	},
	{
		symbol: "createSceneThickLineProgram",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-webgl.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js"},
		why:    "same split as createSceneWebGLRenderer: the thick-line expansion belongs to the legacy renderer",
	},
	{
		symbol: "sceneAllocateTextureUnits",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-webgl.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "the texture-unit table and the IBL budget moved to 15a1-scene-texture-budget.ts; 16-scene-webgl.js is their only caller in the tree, so a WebGPU page stops paying for a WebGL2 sampler table",
	},
	{
		symbol: "sceneParseRadianceHDR",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-hdr.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgl.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "16b-scene-hdr.ts has its own lazy chunk, fetched only for a Radiance HDR environment via __gosx_scene3d_hdr_api; neither renderer chunk nor the base scene3d chunk carries it, while the bootstrap.js monolith keeps it inline",
	},
	{
		symbol: "createSceneInstancedCullSystem",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-compute.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "the GPU instanced cull ships with the particle systems it shares a file with; the WebGPU renderer already read it through the API object at call time",
	},
	{
		symbol: "sceneDecompressProps",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-decompress.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js"},
		why:    "11a-scene-decompress.ts became a gated chunk. createSceneState awaits it before it decodes, and a scene with plain float arrays never fetches it",
	},
	{
		symbol: "sceneGeneratePointsArrays",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-decompress.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js"},
		why:    "11b-scene-points-generate.ts shares the decompress chunk because the two files call each other: sceneDecompressProps expands a generator before it decodes, and a generated layer can arrive compressed",
	},
	{
		symbol: "SCENE_TEXTURE_UNIT_MATERIALS",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-webgl.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "the texture-unit table moved with sceneAllocateTextureUnits into 15a1-scene-texture-budget.ts. Pinned separately because no bridge aliases this name, so it proves the payload moved and not just the entry point",
	},
	{
		symbol: "sceneUnpackIndices",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-decompress.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js"},
		why:    "the index unpacker has no bridge, so it proves the whole decompress payload left the base chunk and not only the entry points",
	},
	{
		symbol: "sceneKTX2Parse",
		in:     []string{"bootstrap.js", "bootstrap-feature-scene3d-gltf.js"},
		notIn:  []string{"bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgl.js", "bootstrap-feature-scene3d-webgpu.js"},
		why:    "only 19-scene-gltf.js reads the KTX2 reader lexically, so it ships with the glTF parser. A renderer reaches it through window.__gosx_scene3d_ktx2 at call time, and a page that loads two renderers must not download two copies",
	},
	{
		symbol: "entryRequiresAsyncWebGPUProbe",
		in:     []string{"bootstrap.js", "bootstrap-feature-islands.js", "bootstrap-feature-engines.js"},
		notIn:  []string{"bootstrap-lite.js"},
		why:    "this one IS in two feature chunks on purpose: the hydration path and the engine path both call it, and each chunk loads on its own. The marker based build duplicated it silently because the hydration extract range contained the probe extract range",
	},
}

// TestShippedChunksCarryTheExpectedSymbols checks the pinned map against the
// real source tree.
func TestShippedChunksCarryTheExpectedSymbols(t *testing.T) {
	dir := shippedClientJS(t)
	known := map[string]bool{}
	declared := map[string]map[string]bool{}
	for _, entry := range outputs {
		known[entry.name] = true
		declared[entry.name] = chunkDeclaredNames(t, dir, entry)
	}

	for _, want := range shippedSymbolPlacements {
		t.Run(want.symbol, func(t *testing.T) {
			for _, name := range append(append([]string{}, want.in...), want.notIn...) {
				if !known[name] {
					t.Fatalf("this test names chunk %q, which the chunk table does not build", name)
				}
			}
			for _, name := range want.in {
				if !declared[name][want.symbol] {
					t.Errorf("chunk %s no longer declares %s.\nWhy it must: %s", name, want.symbol, want.why)
				}
			}
			for _, name := range want.notIn {
				if declared[name][want.symbol] {
					t.Errorf("chunk %s now declares %s, so a browser downloads that code twice.\nWhy it must not: %s",
						name, want.symbol, want.why)
				}
			}
		})
	}
}

// filesInMoreThanOneLazyChunk lists the source files that two or more lazily
// fetched chunks carry. A file in two lazy chunks duplicates every byte it
// holds for any page that loads both.
func filesInMoreThanOneLazyChunk() map[string][]string {
	owners := map[string][]string{}
	for _, entry := range outputs {
		// bootstrap.js, bootstrap-lite.js and bootstrap-runtime.js are the three
		// eager entry bundles. A page loads exactly one of them, so a file they
		// share costs nothing.
		if !strings.HasPrefix(entry.name, "bootstrap-feature-") {
			continue
		}
		for _, src := range entry.sources {
			owners[src.rel] = append(owners[src.rel], entry.name)
		}
	}
	for rel, chunks := range owners {
		if len(chunks) < 2 {
			delete(owners, rel)
		}
	}
	return owners
}

// TestNoUnexpectedSourceFileShipsInTwoLazyChunks pins the duplicate payload
// inventory. Every entry in the allowlist below is deliberate and carries its
// reason. A new duplicate fails here, at the file that caused it, instead of
// showing up later as a size budget breach with no named cause.
func TestNoUnexpectedSourceFileShipsInTwoLazyChunks(t *testing.T) {
	allowed := map[string]string{
		"bootstrap-src/feature-registration-prefix.ts":   "the engines, disclosure and video chunks can execute before bootstrap, so each registers its factory with the shared registry",
		"../runtime/motion/easing.ts":                    "the small, idempotent easing compiler is shared by independently optional SVG and scene transitions; its guarded motion.createEasing handoff avoids an eager base/transport dependency or another network request",
		"bootstrap-src/30h-tail-capability-probe.ts":     "the islands chunk and the engines chunk both call entryRequiresAsyncWebGPUProbe, and either can load without the other",
		"bootstrap-src/30c2-tail-arcade-audio.ts":        "the hubs chunk's fight controller calls the synth as in-scope functions, and a page without hubs (a Go WASM engine playing arcade cues) requires the standalone arcade-audio chunk instead; the chunk keeps an already published synth, and a page needing both is rare and pays 8 KB",
		"bootstrap-src/16c3-scene-data-texture-shims.ts": "both renderer chunks request the data-texture chunk and bind its textures through the same 0.6 KB shim; a page loads both backends only after a WebGPU device loss, and the upload code itself ships once in the data-texture chunk",
		"../runtime/scene3d/webgl-views.ts":              "the multi-view camera math is shared by the WebGL2 renderer and the WebXR chunk, which a WebGPU page loads without the renderer; it is about 100 lines of pure functions",
	}
	current := filesInMoreThanOneLazyChunk()
	// The temporal resolves load independently. Pin the precise sharing
	// here as well as in the governed renderer rosters.
	owners := current[temporalCameraSource]
	if len(owners) != 3 {
		t.Errorf("unexpected temporal camera owners: %v", owners)
	}
	for _, chunk := range owners {
		if !allowedTemporalCameraChunk(chunk) {
			t.Errorf("unexpected temporal camera owner: %s", chunk)
		}
	}
	delete(current, temporalCameraSource)

	// Sparse textures and streamed splats use the same bounded page cache.
	// Either can load first, and WebGL splats must not load the WebGPU renderer.
	// Sharing the source here saves a blocking network request on both paths.
	owners = current[residentPagesSource]
	if len(owners) != 2 {
		t.Errorf("unexpected residency owners: %v", owners)
	}
	for _, chunk := range owners {
		if !allowedResidentPagesChunk(chunk) {
			t.Errorf("unexpected residency owner: %s", chunk)
		}
	}
	delete(current, residentPagesSource)
	for rel, chunks := range current {
		if _, ok := allowed[rel]; ok {
			continue
		}
		t.Errorf("%s ships in %d lazily fetched chunks (%s), so a page that loads more than one downloads it twice.\n"+
			"Move it to one chunk and bridge the symbols through a window.__gosx_* handoff, or add it to the allowlist in this test with the reason",
			rel, len(chunks), strings.Join(chunks, ", "))
	}
	// Keep the allowlist honest: an entry that no longer describes the table is
	// stale documentation, and stale documentation outlives the split it named.
	for rel := range allowed {
		if _, ok := current[rel]; !ok {
			t.Errorf("the allowlist in this test still names %s, which no longer ships in two lazy chunks; remove the entry", rel)
		}
	}
}

// TestEveryChunkNameIsUniqueAndEveryChunkHasSources guards the table shape. Two
// entries with one name make the second overwrite the first, and the build
// reports success either way.
func TestEveryChunkNameIsUniqueAndEveryChunkHasSources(t *testing.T) {
	seen := map[string]bool{}
	for _, entry := range outputs {
		if seen[entry.name] {
			t.Errorf("two chunks build %s; the second overwrites the first", entry.name)
		}
		seen[entry.name] = true
		if len(entry.sources) == 0 {
			t.Errorf("chunk %s lists no sources", entry.name)
		}
		within := map[string]bool{}
		for _, src := range entry.sources {
			if within[src.rel] {
				t.Errorf("chunk %s lists %s twice, so the bundle holds two copies of it", entry.name, src.rel)
			}
			within[src.rel] = true
			if src.label != src.rel {
				t.Errorf("chunk %s labels %s as %q; the source map label must be the path", entry.name, src.rel, src.label)
			}
		}
	}
}

func TestManagedHostProviderDependencies(t *testing.T) {
	entries := append(append([]output{}, outputs...), inlineAssets...)
	if err := verifyOutputDependencies(entries); err != nil {
		t.Fatal(err)
	}
	byName := make(map[string]output, len(entries))
	for _, entry := range entries {
		byName[entry.name] = entry
	}
	var hasProvider func(string) bool
	hasProvider = func(name string) bool {
		if name == hostCompatOutput {
			return true
		}
		for _, dep := range byName[name].requires {
			if hasProvider(dep) {
				return true
			}
		}
		return false
	}
	for _, name := range []string{
		"bootstrap.js", "bootstrap-lite.js", "bootstrap-runtime.js",
		"bootstrap-feature-islands.js", "bootstrap-feature-engines.js",
		"bootstrap-feature-hubs.js", "bootstrap-feature-controllers.js",
		"stripe-bridge.js", navigationManagedOutput,
		"../runtime/host/navigation-cues.js", "../runtime/host/navigation-countdown.js",
		"../runtime/host/navigation-reorder.js", "../runtime/host/navigation-transfer.js",
		"../runtime/host/patch-managed.js", "../runtime/host/relay-managed.js",
	} {
		if !hasProvider(name) {
			t.Errorf("%s has no dependency path to %s", name, hostCompatOutput)
		}
		for _, src := range byName[name].sources {
			if src.rel == hostCompatibilityFile {
				t.Errorf("%s embeds a duplicate compatibility provider", name)
			}
		}
	}
}

func TestVerifyOutputDependenciesRejectsInvalidGraphs(t *testing.T) {
	for _, tc := range []struct {
		want    string
		entries []output
	}{
		{"missing", []output{{name: "consumer", requires: []string{"provider"}}}},
		{"cyclic", []output{{name: "consumer", requires: []string{"provider"}}, {name: "provider", requires: []string{"consumer"}}}},
	} {
		err := verifyOutputDependencies(tc.entries)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("expected %s error, got %v", tc.want, err)
		}
	}
}
