package inspect

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestListProjectAssetsDeterministicAndScoped(t *testing.T) {
	root := t.TempDir()
	for _, dir := range []string{"public/images", "assets/models", "public/.hidden", "public/node_modules/pkg", "dist", ".git"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0755); err != nil {
			t.Fatal(err)
		}
	}
	files := []string{"public/images/z space.png", "public/images/é.ktx2", "public/images/a.GLB", "assets/models/thing.mll", "public/.hidden/no.png", "public/.private.glb", "public/node_modules/pkg/no.glb", "dist/no.png", ".git/no.png", "public/images/readme.txt"}
	for _, name := range files {
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0644); err != nil {
			t.Fatal(err)
		}
	}
	first, err := ListProjectAssets(root, 0)
	if err != nil {
		t.Fatal(err)
	}
	second, err := ListProjectAssets(root, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(first, second) {
		t.Fatalf("listing differs: %#v != %#v", first, second)
	}
	if len(first) != 4 {
		t.Fatalf("got %d entries: %#v", len(first), first)
	}
	wantPaths := []string{"public/images/a.GLB", "public/images/z space.png", "public/images/é.ktx2", "assets/models/thing.mll"}
	got := map[string]ProjectAsset{}
	for _, a := range first {
		got[a.Path] = a
	}
	for _, p := range wantPaths {
		if _, ok := got[p]; !ok {
			t.Errorf("missing %q", p)
		}
	}
	if got["public/images/z space.png"].URL != "/images/z%20space.png" {
		t.Fatalf("escaped URL = %q", got["public/images/z space.png"].URL)
	}
	if got["assets/models/thing.mll"].URL != "" {
		t.Fatalf("non-public URL leaked: %q", got["assets/models/thing.mll"].URL)
	}
}

func TestListProjectAssetsRejectsArbitraryRootAndReportsLimit(t *testing.T) {
	root := t.TempDir()
	if _, err := ListProjectAssets(root, 0); err == nil {
		t.Fatal("accepted root without public/assets")
	}
	if err := os.Mkdir(filepath.Join(root, "public"), 0755); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"a.png", "b.png", "c.png"} {
		if err := os.WriteFile(filepath.Join(root, "public", n), []byte(n), 0644); err != nil {
			t.Fatal(err)
		}
	}
	assets, err := ListProjectAssets(root, 2)
	if !errors.Is(err, ErrAssetScanTruncated) {
		t.Fatalf("error = %v, want truncation sentinel", err)
	}
	if len(assets) != 2 {
		t.Fatalf("partial result length = %d, want 2", len(assets))
	}
}

func TestListProjectAssetsDoesNotFollowSymlink(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.png"), []byte("secret"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "public"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "public", "linked")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	assets, err := ListProjectAssets(root, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(assets) != 0 {
		t.Fatalf("followed symlink: %#v", assets)
	}
}

func TestProjectAssetKinds(t *testing.T) {
	for name, want := range map[string]string{"scene.gltf": "model", "scene.glb": "model", "map.ktx2": "image", "cloud.splat": "splat", "rig.mll": "neural model", "walk.anim": "animation", "surface.sel": "material"} {
		if got := projectAssetKind(name); got != want {
			t.Errorf("%s kind=%q, want %q", name, got, want)
		}
	}
}
