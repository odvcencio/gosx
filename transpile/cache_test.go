package transpile

import (
	"os"
	"path/filepath"
	"testing"
)

func TestTranspileCacheKeyIncludesSourceOptionsAndCompanionSchemas(t *testing.T) {
	dir := t.TempDir()
	sourcePath := filepath.Join(dir, "page.gsx")
	if err := os.WriteFile(filepath.Join(dir, "schema.go"), []byte("package main\ntype Props struct { Name string }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	source := []byte("package main\n")
	key, ok := transpileCacheKey(source, Options{SourceFile: sourcePath})
	if !ok {
		t.Fatal("expected file-backed source to be cacheable")
	}
	if other, _ := transpileCacheKey([]byte("package other\n"), Options{SourceFile: sourcePath}); key == other {
		t.Fatal("source changes must invalidate the cache key")
	}
	if other, _ := transpileCacheKey(source, Options{SourceFile: sourcePath, Debug: true}); key == other {
		t.Fatal("output-affecting options must invalidate the cache key")
	}
	if err := os.WriteFile(filepath.Join(dir, "schema.go"), []byte("package main\ntype Props struct { Name int }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if other, _ := transpileCacheKey(source, Options{SourceFile: sourcePath}); key == other {
		t.Fatal("companion schema changes must invalidate the cache key")
	}
}

func TestTranspileOutputCacheGetPut(t *testing.T) {
	cache := transpileOutputCacheType{outputs: make(map[[32]byte]string)}
	key := [32]byte{1}
	if _, ok := cache.get(key); ok {
		t.Fatal("empty cache unexpectedly hit")
	}
	cache.put(key, "generated")
	if got, ok := cache.get(key); !ok || got != "generated" {
		t.Fatalf("get = %q, %v", got, ok)
	}
}

func TestTranspileCacheKeyFallsBackWhenSchemaDirectoryCannotBeRead(t *testing.T) {
	key, ok := transpileCacheKey([]byte("source"), Options{SourceFile: filepath.Join(t.TempDir(), "missing", "page.gsx")})
	if ok || key != ([32]byte{}) {
		t.Fatalf("unreadable dependency directory should disable caching, got %x, %v", key, ok)
	}
}
