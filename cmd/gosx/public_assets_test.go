package main

import (
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/bundlepolicy"
)

func TestStagePublicStylesheetsHashesAllowedFilesBesideSources(t *testing.T) {
	project, dist := t.TempDir(), t.TempDir()
	mustWriteFile(t, filepath.Join(project, "public", "css", "site.css"), `body{background:url(../images/bg.png)}`)
	mustWriteFile(t, filepath.Join(project, "public", "private.css"), `body{color:red}`)
	policy := bundlepolicy.Config{Exclude: []string{"public/private.css"}}
	manifest := &BuildManifest{}
	if err := stageDeploymentBundleWithPolicy(project, dist, manifest, false, "", policy); err != nil {
		t.Fatal(err)
	}
	asset, ok := manifest.PublicAssets["/css/site.css"]
	if !ok || len(manifest.PublicAssets) != 1 || !strings.HasPrefix(asset.File, "css/site.") || asset.File == "css/site.css" {
		t.Fatalf("expected only the allowed stylesheet, hashed beside its source: %+v", manifest.PublicAssets)
	}
	if got := readFile(t, filepath.Join(dist, "public", filepath.FromSlash(asset.File))); got != `body{background:url(../images/bg.png)}` {
		t.Fatalf("relative CSS reference changed: %s", got)
	}
	// A content change must get a different URL rather than overwrite the
	// immutable URL emitted by the previous build.
	mustWriteFile(t, filepath.Join(project, "public", "css", "site.css"), `body{color:blue}`)
	if err := stageDeploymentBundleWithPolicy(project, dist, manifest, false, "", policy); err != nil {
		t.Fatal(err)
	}
	if manifest.PublicAssets["/css/site.css"].File == asset.File {
		t.Fatal("changed CSS kept the old immutable URL")
	}
}
