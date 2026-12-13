package server

import (
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/httpcache"
)

// A runtime root can be an app directory, its dist directory, or a dev build.
func (a *App) runtimeScriptsManifest(root string) (*buildmanifest.Manifest, string, bool) {
	dev := func() (*buildmanifest.Manifest, string, bool) {
		dir := filepath.Join(root, "build")
		manifest, err := buildmanifest.Load(filepath.Join(dir, buildmanifest.DevRuntimeManifestFile))
		return manifest, dir, err == nil
	}
	if os.Getenv("GOSX_DEV") == "1" {
		if manifest, dir, ok := dev(); ok && len(manifest.Runtime.Scripts) > 0 {
			return manifest, dir, true
		}
	}
	for _, dir := range []string{root, filepath.Join(root, "dist")} {
		if manifest, ok := a.runtimeBuildManifest(dir); ok {
			return manifest, filepath.Join(dir, "assets/runtime"), true
		}
	}
	return dev()
}

// Only known manifest names and hexadecimal content hashes are fallback URLs.
// Cached HTML gets the current manifest's bytes, revalidated on every reuse.
func (a *App) serveBuiltRuntimeScript(w http.ResponseWriter, r *http.Request, root, name string) bool {
	manifest, dir, ok := a.runtimeScriptsManifest(root)
	if !ok {
		return false
	}
	ref := strings.TrimPrefix(strings.TrimPrefix(name, "assets/runtime/"), "worklet/")
	for key, asset := range manifest.Runtime.Scripts {
		hash := ""
		if ref != key+".js" {
			var matched bool
			hash, matched = strings.CutPrefix(ref, key+".")
			if !matched {
				continue
			}
			hash, matched = strings.CutSuffix(hash, ".js")
			if !matched || (len(hash) != 16 && len(hash) != 64) {
				continue
			}
			if _, err := hex.DecodeString(hash); err != nil {
				continue
			}
		}
		target, safe := safeArtifactPath(dir, asset.File)
		if !safe || strings.TrimSpace(asset.File) == "" || !isFile(target) {
			http.NotFound(w, r)
			return true
		}
		digest := asset.Hash
		if raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(asset.Integrity, "sha256-")); err == nil && len(raw) == 32 {
			digest = hex.EncodeToString(raw)
		}
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		w.Header().Set("ETag", `W/"`+key+"."+digest+`"`)
		if hash != "" && (strings.EqualFold(hash, digest) || strings.EqualFold(hash, asset.Hash)) {
			httpcache.MarkImmutableAsset(w, r)
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		MarkObservedRequest(r, "runtime", "/gosx/assets/runtime/"+asset.File)
		serveRuntimeFileWithCompression(w, r, target, !a.compressionOff)
		return true
	}
	return false
}
