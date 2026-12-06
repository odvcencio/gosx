package server

import (
	"os"
	"path/filepath"
)

// VendorFile resolves a pinned third-party file that `gosx build` or `gosx dev`
// staged from vendor.lock.json, for example "boytacean-0.13.2/boytacean.js".
// It looks under the runtime root, its dist folder, and its dev build folder,
// and reports false when no build has staged the file.
func (a *App) VendorFile(rel string) (string, bool) {
	root := a.effectiveRuntimeRoot()
	if root == "" {
		return "", false
	}
	candidates := []string{root, filepath.Join(root, "dist"), filepath.Join(root, "build")}
	if os.Getenv("GOSX_DEV") == "1" {
		candidates = []string{filepath.Join(root, "build"), root, filepath.Join(root, "dist")}
	}
	for _, base := range candidates {
		target, ok := safeArtifactPath(filepath.Join(base, "vendor"), rel)
		if ok && isFile(target) {
			return target, true
		}
	}
	return "", false
}
