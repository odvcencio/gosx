//go:build e2e

package e2e

import "m31labs.dev/gosx/internal/scenechunks"

// sceneChunkFiles lists chunks of the local bundles on a hand-written Scene3D
// or bootstrap script tag, the way a served page lists them.
func sceneChunkFiles(kinds ...string) string {
	var files scenechunks.FileList
	for _, kind := range kinds {
		if !files.Add(kind, "/gosx/bootstrap-feature-scene3d-"+kind+".js") {
			panic("chunk cannot be listed: " + kind)
		}
	}
	return ` ` + scenechunks.FilesAttr + `="` + files.Value() + `"`
}
