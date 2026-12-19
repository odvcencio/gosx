package runtimebundle

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/assetmeasure"
)

// perfGraph inventories complete outputs from the existing bundle table.
// chunks.json remains source provenance; minification/compression prevent
// additive byte attribution to individual source files.
func perfGraph(dir string) (*buildmanifest.PerfAssetUses, error) {
	return perfGraphWith(dir, nil)
}

// The builder has just compiled the build-only outputs for the lock. Use
// exactly those bytes, including the selected minifier and source map mode.
func perfGraphWith(dir string, bundles map[string]builtBundle) (*buildmanifest.PerfAssetUses, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, perfGraphError("asset-unavailable")
	}
	dir = filepath.Clean(dir)
	root, err := os.OpenRoot(filepath.Dir(dir))
	if err != nil {
		return nil, perfGraphError("asset-unavailable")
	}
	defer root.Close()
	graph := &buildmanifest.PerfAssetUses{Version: 1, Assets: []buildmanifest.PerfAssetUse{}}
	read := func(path string) ([]byte, error) {
		f, err := root.Open(path)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() || info.Size() > 64<<20 {
			return nil, perfGraphError("invalid-input")
		}
		body, err := io.ReadAll(io.LimitReader(f, (64<<20)+1))
		if err != nil || len(body) > 64<<20 {
			return nil, perfGraphError("invalid-input")
		}
		return body, nil
	}
	add := func(name, file, url string, requires []string, compiled []byte) error {
		raw := compiled
		if raw == nil {
			var err error
			if raw, err = read(file); err != nil {
				return perfGraphError("asset-unavailable")
			}
		}
		for _, sidecar := range []struct{ suffix, encoding string }{{".gz", "gzip"}, {".br", "br"}} {
			if compiled != nil {
				break // build-only: nothing is checked in beside it
			}
			encoded, err := read(file + sidecar.suffix)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil || assetmeasure.VerifySidecar(raw, encoded, sidecar.encoding) != nil {
				return perfGraphError("invalid-sidecar")
			}
		}
		hash := sha256.Sum256(raw)
		if url == "" {
			url = "/gosx/assets/runtime/" + strings.TrimSuffix(name, ".js") + "." + hex.EncodeToString(hash[:]) + ".js"
		}
		condition := "always"
		deps := []string{}
		switch name {
		case "bootstrap-feature-scene3d-webgpu.js":
			condition, deps = "webgpu", []string{"framework/runtime/bootstrap-feature-scene3d.js"}
		case "bootstrap-feature-scene3d-webgl.js":
			condition, deps = "webgl", []string{"framework/runtime/bootstrap-feature-scene3d.js"}
		case "hls.min.js":
			condition = "hls-required"
		}
		for _, dependency := range requires {
			deps = append(deps, "framework/runtime/"+filepath.Base(dependency))
		}
		graph.Assets = append(graph.Assets, buildmanifest.PerfAssetUse{ID: "framework/runtime/" + name, SHA256: hex.EncodeToString(hash[:]), URL: url,
			Owner: "framework", Kind: "js", Phase: "dormant", Condition: condition, Dependencies: deps})
		return nil
	}
	for _, output := range outputs {
		var compiled []byte
		if _, statErr := os.Stat(filepath.Join(dir, output.name)); errors.Is(statErr, os.ErrNotExist) {
			built, ok := bundles[output.name]
			if !ok {
				var err error
				built, err = buildBundle(dir, output, "esbuild", os.Getenv("GOSX_BUNDLE_DEBUG") == "1")
				if err != nil {
					return nil, perfGraphError("asset-unavailable")
				}
			}
			compiled = []byte(built.code)
		}
		if err := add(output.name, filepath.Base(dir)+"/"+output.name, "/gosx/"+output.name, output.requires, compiled); err != nil {
			return nil, err
		}
	}
	for _, output := range inlineAssets {
		name := filepath.Base(output.name)
		if name == "navigation-runtime.min.js" {
			name = "navigation.js"
		}
		file := filepath.ToSlash(filepath.Clean(filepath.Join(filepath.Base(dir), output.name)))
		if err := add(name, file, "", output.requires, nil); err != nil {
			return nil, err
		}
	}
	if err := (&buildmanifest.Manifest{PerfAssetUses: graph}).ValidatePerfAssetUses(); err != nil {
		return nil, err
	}
	return graph, nil
}

func perfGraphError(code string) error {
	return &buildmanifest.PerfAssetError{Code: code, Pointer: "/perfAssetUses"}
}

func writePerfGraph(dir, path string, bundles map[string]builtBundle) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	graph, err := perfGraphWith(dir, bundles)
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(graph, "", "  ")
	if err != nil {
		return perfGraphError("invalid-input")
	}
	if err := os.WriteFile(path, append(data, '\n'), 0644); err != nil {
		return perfGraphError("output-unavailable")
	}
	return nil
}
