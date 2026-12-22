package runtimebundle

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/scenechunks"
)

// A chunk that browser code loads on demand must be in the registry that the
// browser gets (scene-chunks.ts), or the load fails as an unknown chunk.
func TestEveryDemandLoadedSceneChunkIsInTheBrowserRegistry(t *testing.T) {
	calls := regexp.MustCompile(`(?:ensureLazyChunkLoaded\(|sceneEnsureLazyChunkLoaded\(|sceneWebGPURequestLeaf\(\w+, )"([a-z0-9-]+)"`)
	registry := sceneChunksTypeScript()
	files, err := filepath.Glob(filepath.Join(shippedClientJS(t), "..", "runtime", "scene3d", "*ts"))
	if err != nil || len(files) == 0 {
		t.Fatalf("list Scene3D sources: %v (%d files)", err, len(files))
	}
	found := 0
	for _, file := range files {
		source, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, match := range calls.FindAllStringSubmatch(string(source), -1) {
			if _, ok := scenechunks.Lookup(match[1]); !ok {
				continue
			}
			found++
			if !strings.Contains(registry, `sceneChunkSpec("`+match[1]+`"`) {
				t.Errorf("%s loads %q on demand, but scene-chunks.ts does not list it (DemandOrder is 0)", filepath.Base(file), match[1])
			}
		}
	}
	if found == 0 {
		t.Fatal("no demand loads found; the pattern is stale")
	}
}
