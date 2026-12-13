package runtimebundle

import (
	"path/filepath"
	"strings"
	"testing"
)

// BenchmarkSceneReleaseSizes reports raw, Brotli and gzip wire sizes for
// Scene3D chunks plus the named bootstrap chunks: plain esbuild vs. a
// tdewolff pass on the esbuild output. Chunks already taking that pass in
// production (compactSceneRelease) are excluded. The bootstrap chunks are
// measured only; this benchmark does not change their production build.
// Run manually: go test ./internal/runtimebundle/ -run '^$' -bench BenchmarkSceneReleaseSizes -benchtime 1x
func BenchmarkSceneReleaseSizes(b *testing.B) {
	dir := filepath.Join("..", "..", "client", "js")

	byName := make(map[string]output, len(outputs))
	for _, entry := range outputs {
		byName[entry.name] = entry
	}

	// Named candidates (bootstrap chunks measured only, plus Scene3D),
	// plus any other Scene3D feature chunk in outputs.
	named := []string{
		"bootstrap.js",
		"bootstrap-runtime.js",
		"bootstrap-lite.js",
		"bootstrap-feature-engines.js",
		"bootstrap-feature-hubs.js",
		"bootstrap-feature-scene3d-gltf.js",
		"bootstrap-feature-scene3d-animation.js",
		"bootstrap-feature-scene3d-model-hydration.js",
		"bootstrap-feature-scene3d-webgpu-water.js",
		"bootstrap-feature-scene3d-webgpu-crowd.js",
		"bootstrap-feature-scene3d-command.js",
		"bootstrap-feature-scene3d-overlay-dom.js",
		"bootstrap-feature-scene3d-control-forms.js",
		"bootstrap-feature-scene3d-dom-regions.js",
	}
	seen := make(map[string]bool, len(named))
	var candidates []output
	add := func(entry output) {
		if seen[entry.name] || compactSceneRelease(entry.name) {
			return
		}
		seen[entry.name] = true
		candidates = append(candidates, entry)
	}
	for _, name := range named {
		entry, ok := byName[name]
		if !ok {
			b.Fatalf("candidate chunk %s not found in outputs", name)
		}
		add(entry)
	}
	for _, entry := range outputs {
		if strings.HasPrefix(entry.name, "bootstrap-feature-scene3d-") {
			add(entry)
		}
	}

	for _, entry := range candidates {
		b.Run(strings.TrimSuffix(strings.TrimPrefix(entry.name, "bootstrap-feature-"), ".js"), func(b *testing.B) {
			// Both legs must be normalizeGeneratedCode output.
			esbuildBuilt, err := buildBundle(dir, entry, "esbuild", false)
			if err != nil {
				b.Fatalf("buildBundle esbuild %s: %v", entry.name, err)
			}
			mapName := entry.name + ".map"
			if got := normalizeGeneratedCode(esbuildBuilt.code, mapName, false); got != esbuildBuilt.code {
				b.Fatalf("esbuild leg of %s is not normalizeGeneratedCode output", entry.name)
			}
			// Second pass on the esbuild output, as in production; do not
			// rebuild raw standalone via buildBundle(..., "tdewolff", ...).
			minified, err := minifyTdewolff(esbuildBuilt.code)
			if err != nil {
				b.Fatalf("minifyTdewolff %s: %v", entry.name, err)
			}
			compactCode := normalizeGeneratedCode(minified, mapName, false)

			// brotliCompress is the production helper.
			esbuildWire, err := brotliCompress([]byte(esbuildBuilt.code))
			if err != nil {
				b.Fatalf("brotli esbuild %s: %v", entry.name, err)
			}
			compactWire, err := brotliCompress([]byte(compactCode))
			if err != nil {
				b.Fatalf("brotli tdewolff %s: %v", entry.name, err)
			}

			// gzipCompress is the production helper (zopfli).
			esbuildGzip, err := gzipCompress([]byte(esbuildBuilt.code))
			if err != nil {
				b.Fatalf("gzip esbuild %s: %v", entry.name, err)
			}
			compactGzip, err := gzipCompress([]byte(compactCode))
			if err != nil {
				b.Fatalf("gzip tdewolff %s: %v", entry.name, err)
			}

			esbuildSize := float64(len(esbuildWire))
			compactSize := float64(len(compactWire))
			b.ReportMetric(esbuildSize, "esbuild-B")
			b.ReportMetric(compactSize, "compact-B")
			b.ReportMetric(esbuildSize-compactSize, "saved-B")

			rawEsbuildSize := float64(len(esbuildBuilt.code))
			rawCompactSize := float64(len(compactCode))
			b.ReportMetric(rawEsbuildSize, "raw-esbuild-B")
			b.ReportMetric(rawCompactSize, "raw-compact-B")
			b.ReportMetric(rawEsbuildSize-rawCompactSize, "raw-saved-B")

			esbuildGzipSize := float64(len(esbuildGzip))
			compactGzipSize := float64(len(compactGzip))
			b.ReportMetric(esbuildGzipSize, "gzip-esbuild-B")
			b.ReportMetric(compactGzipSize, "gzip-compact-B")
			b.ReportMetric(esbuildGzipSize-compactGzipSize, "gzip-saved-B")
		})
	}
}
