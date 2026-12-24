package scenechunks

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// The browser finds the address of a chunk under its dataset key. A key that
// the registry does not know has no address, so the feature never loads.
func TestBrowserAsksOnlyForRegisteredDatasetKeys(t *testing.T) {
	known := map[string]bool{"gosxScene3dChunksUrl": true} // the chunk index itself
	for _, spec := range All() {
		known[spec.DatasetKey] = true
	}
	key := regexp.MustCompile(`gosxScene3d[A-Za-z0-9]+Url`)
	found := 0
	for _, pattern := range []string{"client/js/bootstrap-src/*.ts", "client/runtime/scene3d/*.ts", "client/runtime/scene3d/*.mts", "client/runtime/host/*.ts"} {
		files, err := filepath.Glob(filepath.Join("..", "..", filepath.FromSlash(pattern)))
		if err != nil {
			t.Fatal(err)
		}
		for _, file := range files {
			source, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			for _, name := range key.FindAllString(string(source), -1) {
				found++
				if !known[name] {
					t.Errorf("%s asks for %s, which no chunk in the registry has", file, name)
				}
			}
		}
	}
	if found == 0 {
		t.Fatal("found no dataset key: the browser sources moved")
	}
}
