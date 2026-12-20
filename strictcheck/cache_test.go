package strictcheck

import (
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/transpile"
)

func TestStrictGoCheckCacheKeyIncludesAllCompilerInputs(t *testing.T) {
	dir := t.TempDir()
	sourcePath := filepath.Join(dir, "page.gsx")
	if err := os.WriteFile(filepath.Join(dir, "helper.go"), []byte("package main\ntype Props struct{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	files := []transpile.PackageFile{{Path: sourcePath, Source: []byte("package main\n")}}
	generated := map[string]string{sourcePath: "package main\n"}
	key, ok := strictGoCheckCacheKey(files, generated, nil, Options{})
	if !ok {
		t.Fatal("expected cacheable inputs")
	}
	changedFiles := []transpile.PackageFile{{Path: sourcePath, Source: []byte("package main\nvar changed int\n")}}
	if changed, _ := strictGoCheckCacheKey(changedFiles, generated, nil, Options{}); changed == key {
		t.Fatal("source changes must invalidate the cache key")
	}
	if changed, _ := strictGoCheckCacheKey(files, map[string]string{sourcePath: "package main\nvar changed int\n"}, nil, Options{}); changed == key {
		t.Fatal("generated projection changes must invalidate the cache key")
	}
	if changed, _ := strictGoCheckCacheKey(files, generated, nil, Options{GOFLAGS: "-tags=test"}); changed == key {
		t.Fatal("Go environment changes must invalidate the cache key")
	}
	if err := os.WriteFile(filepath.Join(dir, "helper.go"), []byte("package main\ntype Props struct { Name string }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if changed, _ := strictGoCheckCacheKey(files, generated, nil, Options{}); changed == key {
		t.Fatal("companion Go source changes must invalidate the cache key")
	}
}

func TestStrictGoCheckCacheStoresSuccessfulKeys(t *testing.T) {
	cache := strictGoCheckCacheType{entries: make(map[[32]byte]struct{})}
	key := [32]byte{1}
	if cache.get(key) {
		t.Fatal("empty cache unexpectedly hit")
	}
	cache.put(key)
	if !cache.get(key) {
		t.Fatal("successful key not found")
	}
}
