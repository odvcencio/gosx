package bundle

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestGeneratedKernelsMatchBrowser(t *testing.T) {
	for _, kernel := range []struct{ file, name, embedded string }{
		{"instanced-cull-kernel.ts", "SCENE_INSTANCED_CULL_BUILTIN_WGSL", cullWGSL},
		{"clustered-lights-kernel.ts", "SCENE_ELIO_CLUSTER_GRID_WGSL", clusterGridWGSL},
	} {
		t.Run(kernel.name, func(t *testing.T) {
			source, err := os.ReadFile(filepath.Join("..", "..", "client", "runtime", "scene3d", kernel.file))
			if err != nil {
				t.Fatal(err)
			}
			_, literal, found := strings.Cut(string(source), "const "+kernel.name+" = ")
			if !found {
				t.Fatal("missing generated WGSL export")
			}
			literal, found = strings.CutSuffix(literal, ";\n")
			if !found {
				t.Fatal("incomplete generated WGSL module")
			}
			browser, err := strconv.Unquote(literal)
			if err != nil {
				t.Fatal(err)
			}
			if kernel.embedded == "" || kernel.embedded != browser {
				t.Fatal("native and browser WGSL differ; regenerate with cmd/buildbootstrap")
			}
		})
	}
}
