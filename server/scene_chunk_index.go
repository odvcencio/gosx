package server

import (
	"net/http"
	"path"
	"strings"

	"m31labs.dev/gosx/internal/httpcache"
	"m31labs.dev/gosx/island"
)

// serveSceneChunkIndex serves the file in which a page's scene looks up the
// chunks it did not list. An instance that has not rendered that page builds it
// from the same build manifest.
func (a *App) serveSceneChunkIndex(w http.ResponseWriter, r *http.Request, root, name string) bool {
	file := path.Base(name)
	if !strings.HasPrefix(file, "scene3d-chunks.") || !strings.HasSuffix(file, ".json") {
		return false
	}
	data, ok := island.SceneChunkIndexFile(file)
	if !ok {
		if manifest, _, found := a.runtimeScriptsManifest(root); found {
			if built, index, _, err := island.BuildSceneChunkIndex(manifest); err == nil && built == file {
				data, ok = index, true
			}
		}
	}
	if !ok {
		http.NotFound(w, r)
		return true
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", httpcache.Immutable)
	MarkObservedRequest(r, "runtime", "/gosx/"+name)
	_, _ = w.Write(data)
	return true
}
