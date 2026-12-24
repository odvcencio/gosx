package ouroboros

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCollectCacheReturnsMutationIsolatedInventory(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "client", "js", "bootstrap-src", "cache.js")
	if err := os.MkdirAll(filepath.Dir(sourcePath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sourcePath, []byte("window.__gosx_cache_test = true;\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	generatedAt := time.Unix(0, 0).UTC()
	first, err := Collect(context.Background(), CollectOptions{RepoRoot: root, GeneratedAt: generatedAt})
	if err != nil {
		t.Fatalf("first Collect: %v", err)
	}
	if len(first.Files.Included) == 0 || len(first.Scope.Included) == 0 || len(first.Surface.GosxNames) == 0 {
		t.Fatalf("fixture did not populate nested inventory data: files=%d scope=%d names=%d", len(first.Files.Included), len(first.Scope.Included), len(first.Surface.GosxNames))
	}
	wantFilePath := first.Files.Included[0].Path
	wantScopePattern := first.Scope.Included[0].Pattern
	wantName := first.Surface.GosxNames[0].Name
	wantExtensionCount, ok := first.Totals.ByExtension[".js"]
	if !ok {
		t.Fatalf("extension counts missing .js: %+v", first.Totals.ByExtension)
	}

	first.BaseRevision = "mutated"
	first.Scope.Included[0].Pattern = "mutated"
	first.Files.Included[0].Path = "mutated"
	first.Totals.ByExtension[".js"] = -1
	first.Surface.GosxNames[0].Name = "mutated"
	first.Overlay.Recreate[0] = "mutated"
	first.Pixels = &PixelArtifactRef{ManifestPath: "mutated"}

	second, err := Collect(context.Background(), CollectOptions{RepoRoot: root, GeneratedAt: generatedAt})
	if err != nil {
		t.Fatalf("cached Collect: %v", err)
	}
	if second.BaseRevision == "mutated" || second.Files.Included[0].Path != wantFilePath || second.Scope.Included[0].Pattern != wantScopePattern {
		t.Fatalf("caller mutations escaped into cached inventory: %+v", second)
	}
	if second.Totals.ByExtension[".js"] != wantExtensionCount || second.Surface.GosxNames[0].Name != wantName {
		t.Fatalf("caller mutations escaped into cached maps/slices: totals=%+v names=%+v", second.Totals.ByExtension, second.Surface.GosxNames)
	}
	if second.Overlay.Recreate[0] == "mutated" || second.Pixels != nil {
		t.Fatalf("caller mutations escaped into cached nested data: overlay=%+v pixels=%+v", second.Overlay, second.Pixels)
	}
}

// Git deletes its own lock files while a walk is running: "git commit" starts
// maintenance in the background.
func TestInventoryStampIgnoresVanishingAndObjectFiles(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "main.go", "package main\n")
	writeFile(t, root, ".git/HEAD", "ref: refs/heads/main\n")
	writeFile(t, root, ".git/objects/ab/one", "object\n")
	stamp := func() string {
		t.Helper()
		s, err := repositoryInventoryStamp(root)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}

	before := stamp()
	writeFile(t, root, ".git/objects/cd/two", "object\n")
	if stamp() != before {
		t.Error("a new git object changed the stamp")
	}
	writeFile(t, root, ".git/refs/heads/main", "0123\n")
	if stamp() == before {
		t.Error("a new commit on the branch did not change the stamp")
	}

	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		lock := filepath.Join(root, ".git", "index.lock")
		for {
			select {
			case <-stop:
				return
			default:
				_ = os.WriteFile(lock, nil, 0o600)
				_ = os.Remove(lock)
			}
		}
	}()
	defer func() { close(stop); <-done }()
	for range 2000 {
		stamp()
	}
}
