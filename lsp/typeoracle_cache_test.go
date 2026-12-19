package lsp

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadOracleSessionUnsavedAndCleanBuffers(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module example.com/cache\n\ngo 1.24\n"), 0644); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "source.go")
	disk := []byte("package cache\ntype Disk struct{}\n")
	if err := os.WriteFile(path, disk, 0644); err != nil {
		t.Fatal(err)
	}
	clearOracleCache()
	defer clearOracleCache()
	if sess := loadOracleSession(path, disk); sess == nil {
		t.Fatal("clean buffer should load an oracle session")
	}
	unsaved := []byte("package cache\ntype Unsaved struct{}\n")
	if sess := loadOracleSession(path, unsaved); sess != nil {
		t.Fatal("unsaved buffer must not receive a stale disk session")
	}
}

func TestOracleCacheEvictsOldestBeyondLimit(t *testing.T) {
	clearOracleCache()
	defer clearOracleCache()
	oracleCacheMu.Lock()
	defer oracleCacheMu.Unlock()
	for i := 0; i < oracleCacheLimit+1; i++ {
		cacheOracleEntryLocked(filepath.Join("/cache", string(rune('a'+i))), oracleCacheEntry{failed: i%2 == 0})
	}
	if len(oracleCache) != oracleCacheLimit {
		t.Fatalf("cache size = %d, want %d", len(oracleCache), oracleCacheLimit)
	}
	if _, ok := oracleCache[filepath.Join("/cache", "a")]; ok {
		t.Fatal("oldest cache entry was not evicted")
	}
}

func clearOracleCache() {
	oracleCacheMu.Lock()
	defer oracleCacheMu.Unlock()
	clear(oracleCache)
	oracleCacheOrder = nil
}
