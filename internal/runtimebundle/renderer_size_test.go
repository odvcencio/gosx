package runtimebundle

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	esbuild "github.com/evanw/esbuild/pkg/api"
	"github.com/tdewolff/minify/v2"
	"github.com/tdewolff/minify/v2/js"
)

// BenchmarkRendererVariants reports raw, gzip and brotli sizes for the core
// Scene3D chunk and the WebGL/WebGPU renderer chunks under four minification
// pipelines. Every leg starts from buildCompactedBundle exactly as in
// production (see buildBundle), packs the builtin GLSL/WGSL and applies the
// production property-mangling settings where production does, and finishes
// with normalizeGeneratedCode plus the production gzipCompress and
// brotliCompress helpers. It changes no production build.
//
// The variants are:
//
//   - existing: minifyESBuild (production options) followed by the existing
//     second pass, minifyTdewolff (js.Minifier{Version: 2020}).
//   - keep-var-names: production minifyESBuild followed by
//     js.Minifier{Version: 2020, KeepVarNames: true}.
//   - no-minify-identifiers: esbuild with MinifyIdentifiers=false (all other
//     options as in minifyESBuild) followed by the default tdewolff pass.
//   - tree-shaking: esbuild with TreeShaking=true (all other options as in
//     minifyESBuild) followed by the default tdewolff pass.
//
// Run manually: go test ./internal/runtimebundle/ -run '^$' -bench BenchmarkRendererVariants -benchtime 1x
func BenchmarkRendererVariants(b *testing.B) {
	dir := filepath.Join("..", "..", "client", "js")

	byName := make(map[string]output, len(outputs))
	for _, entry := range outputs {
		byName[entry.name] = entry
	}

	candidates := []struct {
		label string
		name  string
	}{
		{"core/bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d.js"},
		{"webgl", "bootstrap-feature-scene3d-webgl.js"},
		{"webgpu", "bootstrap-feature-scene3d-webgpu.js"},
	}

	for _, candidate := range candidates {
		entry, ok := byName[candidate.name]
		if !ok {
			b.Fatalf("candidate chunk %s not found in outputs", candidate.name)
		}
		b.Run(candidate.label, func(b *testing.B) {
			// buildCompactedBundle exactly as buildBundle does in main.go.
			built, err := buildCompactedBundle(dir, entry)
			if err != nil {
				b.Fatalf("buildCompactedBundle %s: %v", entry.name, err)
			}
			mapName := entry.name + ".map"

			variants := []struct {
				label string
				build func() (string, error)
			}{
				{
					label: "existing",
					build: func() (string, error) {
						minified, err := minifyESBuild(entry, built)
						if err != nil {
							return "", err
						}
						return minifyTdewolff(minified.code)
					},
				},
				{
					label: "keep-var-names",
					build: func() (string, error) {
						minified, err := minifyESBuild(entry, built)
						if err != nil {
							return "", err
						}
						return minifyTdewolffKeepVarNames(minified.code)
					},
				},
				{
					label: "no-minify-identifiers",
					build: func() (string, error) {
						code, err := rendererVariantESBuild(entry, built, func(o *esbuild.TransformOptions) {
							o.MinifyIdentifiers = false
						})
						if err != nil {
							return "", err
						}
						return minifyTdewolff(code)
					},
				},
				{
					label: "tree-shaking",
					build: func() (string, error) {
						code, err := rendererVariantESBuild(entry, built, func(o *esbuild.TransformOptions) {
							o.TreeShaking = esbuild.TreeShakingTrue
						})
						if err != nil {
							return "", err
						}
						return minifyTdewolff(code)
					},
				},
			}

			for _, variant := range variants {
				b.Run(variant.label, func(b *testing.B) {
					code, err := variant.build()
					if err != nil {
						b.Fatalf("%s %s: %v", variant.label, entry.name, err)
					}
					code = normalizeGeneratedCode(code, mapName, false)

					gzipWire, err := gzipCompress([]byte(code))
					if err != nil {
						b.Fatalf("gzip %s %s: %v", variant.label, entry.name, err)
					}
					brotliWire, err := brotliCompress([]byte(code))
					if err != nil {
						b.Fatalf("brotli %s %s: %v", variant.label, entry.name, err)
					}

					b.ReportMetric(float64(len(code)), variant.label+"-raw-B")
					b.ReportMetric(float64(len(gzipWire)), variant.label+"-gzip-B")
					b.ReportMetric(float64(len(brotliWire)), variant.label+"-br-B")
				})
			}
		})
	}
}

// minifyTdewolffKeepVarNames is the production tdewolff pass with
// KeepVarNames enabled; it mirrors minifyTdewolff without changing it.
func minifyTdewolffKeepVarNames(code string) (string, error) {
	minifier := &js.Minifier{Version: 2020, KeepVarNames: true}
	var out bytes.Buffer
	if err := minifier.Minify(minify.New(), &out, strings.NewReader(code), nil); err != nil {
		return "", err
	}
	return out.String(), nil
}

// rendererVariantESBuild replicates minifyESBuild in main.go — the same
// inline source-map composition, the same production GLSL packing for
// bootstrap-feature-scene3d-webgl.js, WGSL packing for
// bootstrap-feature-scene3d-webgpu.js, and the same MangleProps /
// MangleQuoted settings for those chunks — with mutate applied to the
// TransformOptions before Transform. The production function is unchanged.
func rendererVariantESBuild(entry output, built builtBundle, mutate func(*esbuild.TransformOptions)) (string, error) {
	dataURL := "data:application/json;base64," + base64.StdEncoding.EncodeToString([]byte(built.m))
	code := built.code
	if entry.name == "bootstrap-feature-scene3d-webgl.js" {
		code = packBuiltinGLSL(code)
	} else if entry.name == "bootstrap-feature-scene3d-webgpu.js" || entry.name == "bootstrap-feature-scene3d-webgpu-water.js" || entry.name == "bootstrap-feature-scene3d-compute.js" || entry.name == "bootstrap-feature-scene3d-postfx-webgpu.js" {
		code = packBuiltinWGSL(code)
	}
	input := code + "\n//# sourceMappingURL=" + dataURL
	options := esbuild.TransformOptions{
		Charset:           esbuild.CharsetUTF8,
		LegalComments:     esbuild.LegalCommentsNone,
		Loader:            esbuild.LoaderJS,
		MinifyWhitespace:  true,
		MinifyIdentifiers: true,
		MinifySyntax:      true,
		Sourcefile:        entry.name,
		Sourcemap:         esbuild.SourceMapExternal,
		Target:            esbuild.ES2020,
	}
	if entry.name == "bootstrap-feature-scene3d-crowd.js" || entry.name == "bootstrap-feature-scene3d-terrain.js" {
		options.Format = esbuild.FormatIIFE
	}
	if entry.name == "bootstrap-feature-scene3d-webgl.js" {
		options.MangleProps = webGLPrivatePropertyPattern
		options.MangleQuoted = esbuild.MangleQuotedTrue
	} else if entry.name == "bootstrap-feature-scene3d-webgpu.js" {
		options.MangleProps = webGPUPrivatePropertyPattern
		options.MangleQuoted = esbuild.MangleQuotedTrue
	} else if entry.name == "bootstrap-feature-scene3d.js" {
		options.MangleProps = sceneInternalPropertyPattern
		options.MangleQuoted = esbuild.MangleQuotedTrue
	} else if entry.name == "bootstrap-feature-scene3d-animation-graph.js" {
		options.MangleProps = graphInternalPropertyPattern
		options.MangleQuoted = esbuild.MangleQuotedTrue
	}
	if mutate != nil {
		mutate(&options)
	}
	result := esbuild.Transform(input, options)
	if len(result.Errors) > 0 {
		return "", fmt.Errorf("esbuild %s: %s", entry.name, result.Errors[0].Text)
	}
	if _, err := normalizeESBuildMap(result.Map, entry.name); err != nil {
		return "", fmt.Errorf("normalize map for %s: %w", entry.name, err)
	}
	return string(result.Code), nil
}
