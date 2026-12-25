//go:build !js || !wasm

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestWasmDietImportClosures(t *testing.T) {
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("locating diet_test.go")
	}
	root, err := filepath.Abs(filepath.Join(filepath.Dir(source), "../.."))
	if err != nil {
		t.Fatal(err)
	}

	for _, runtimeConfig := range []struct {
		name string
		tags string
	}{
		{name: "core", tags: "tinygo gosx_tiny_runtime gosx_runtime_core"},
		{name: "islands", tags: "tinygo gosx_tiny_runtime gosx_tiny_islands_only"},
		{name: "engine", tags: "tinygo gosx_tiny_runtime gosx_runtime_engine"},
	} {
		t.Run(runtimeConfig.name, func(t *testing.T) {
			cmd := exec.Command("go", "list", "-buildvcs=false", "-tags="+runtimeConfig.tags, "-deps", "./client/wasm")
			cmd.Dir = root
			cmd.Env = wasmDietEnvironment(os.Environ())
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("go list dependencies: %v\n%s", err, output)
			}
			var blocked []string
			for _, importPath := range strings.Fields(string(output)) {
				if wasmDietBlocked(runtimeConfig.name, importPath) {
					blocked = append(blocked, importPath)
				}
			}
			if len(blocked) != 0 {
				t.Fatalf("%s runtime contains blocked imports (matching scripts/check-wasm-size.sh):\n%s", runtimeConfig.name, strings.Join(blocked, "\n"))
			}
		})
	}
}

func wasmDietEnvironment(environment []string) []string {
	values := map[string]string{"GOWORK": "off", "GOOS": "js", "GOARCH": "wasm"}
	filtered := make([]string, 0, len(environment)+len(values))
	for _, entry := range environment {
		key, _, ok := strings.Cut(entry, "=")
		if _, overridden := values[key]; ok && overridden {
			continue
		}
		filtered = append(filtered, entry)
	}
	for key, value := range values {
		filtered = append(filtered, fmt.Sprintf("%s=%s", key, value))
	}
	return filtered
}

func wasmDietBlocked(runtimeName, importPath string) bool {
	if runtimeName == "engine" {
		for _, root := range []string{"image", "m31labs.dev/gosx/render/bundle", "m31labs.dev/gosx/render/gpu/jsgpu"} {
			if importPath == root || strings.HasPrefix(importPath, root+"/") {
				return true
			}
		}
		return false
	}
	for _, root := range []string{"image", "regexp", "crypto"} {
		if importPath == root || strings.HasPrefix(importPath, root+"/") {
			return true
		}
	}
	const gosxPrefix = "m31labs.dev/gosx/"
	if strings.HasPrefix(importPath, gosxPrefix) {
		rest := strings.TrimPrefix(importPath, gosxPrefix)
		for _, root := range []string{"crdt", "ir", "motion", "det", "render", "scene", "physics"} {
			if rest == root || strings.HasPrefix(rest, root+"/") {
				return true
			}
		}
	}
	return importPath == "m31labs.dev/turboquant" || strings.HasPrefix(importPath, "m31labs.dev/turboquant/")
}
