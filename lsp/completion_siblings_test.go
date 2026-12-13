package lsp

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/internal/strictcomponent"
)

func openGSX(s *server, uri, text string) {
	s.docs[uri] = text
	s.openSchemaDir(uri)
}

func closeGSX(s *server, uri string) {
	delete(s.docs, uri)
	s.closeSchemaDir(uri)
}

func siblingComp(name, pkg string) string {
	return fmt.Sprintf("package %s\n\ncomponent %s() {\n\treturn <span>{%q}</span>\n}\n", pkg, name, "x")
}

func newSiblingTestServer() *server {
	return &server{
		docs:       make(map[string]string),
		schemaDirs: make(map[string]*goSchemaDir),
		goBuffers:  make(map[string]strictcomponent.GoSchemaFile),
	}
}

func TestCompletionUnsavedSiblingThenClosedFallsBackToDisk(t *testing.T) {
	dir := t.TempDir()
	sibPath := filepath.Join(dir, "badge.gsx")
	if err := os.WriteFile(sibPath, []byte(siblingComp("DiskBadge", "app")), 0o644); err != nil {
		t.Fatal(err)
	}
	pagePath := filepath.Join(dir, "page.gsx")
	pageSrc := "package app\n\ncomponent Page() {\n\treturn <main><</main>\n}\n"
	if err := os.WriteFile(pagePath, []byte(pageSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	// Unsaved new sibling not on disk, plus unsaved edit of disk sibling.
	newPath := filepath.Join(dir, "fresh.gsx")
	s := newSiblingTestServer()
	sibURI := fileURI(sibPath)
	freshURI := fileURI(newPath)
	pageURI := fileURI(pagePath)
	openGSX(s, sibURI, siblingComp("UnsavedBadge", "app"))
	openGSX(s, freshURI, siblingComp("FreshBadge", "app"))
	openGSX(s, pageURI, pageSrc)
	pos := testPositionIn(pageSrc, "<</main>", 1)
	labels := completionLabels(s.completeDocument(pageURI, pageSrc, pos))
	if _, ok := labels["UnsavedBadge"]; !ok {
		t.Errorf("missing unsaved sibling component, got %v", labels)
	}
	if _, ok := labels["FreshBadge"]; !ok {
		t.Errorf("missing unsaved new sibling component, got %v", labels)
	}
	if _, ok := labels["DiskBadge"]; ok {
		t.Errorf("stale disk version should be shadowed by unsaved edit")
	}
	// After close, disk fallback resumes and unsaved-only file disappears.
	// Page stays open, so the directory (and its cache) survives; the
	// overlay is gone, so the exact-source check must miss the stale
	// summary and rebuild from disk.
	closeGSX(s, sibURI)
	closeGSX(s, freshURI)
	labels = completionLabels(s.completeDocument(pageURI, pageSrc, pos))
	if _, ok := labels["DiskBadge"]; !ok {
		t.Errorf("expected disk fallback after close, got %v", labels)
	}
	if _, ok := labels["FreshBadge"]; ok {
		t.Errorf("unsaved-only sibling should disappear after close")
	}
	// Closing the last open document drops the whole schema dir,
	// sibling cache included.
	closeGSX(s, pageURI)
	if _, ok := s.schemaDirs[dir]; ok {
		t.Errorf("schema dir should be dropped on last close")
	}
}

func TestCompletionExcludesDifferentKnownPackageSibling(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "other.gsx"), []byte(siblingComp("OtherBadge", "other")), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "same.gsx"), []byte(siblingComp("SameBadge", "app")), 0o644); err != nil {
		t.Fatal(err)
	}
	pagePath := filepath.Join(dir, "page.gsx")
	pageSrc := "package app\n\ncomponent Page() {\n\treturn <main><</main>\n}\n"
	pos := testPositionIn(pageSrc, "<</main>", 1)
	s := newSiblingTestServer()
	pageURI := fileURI(pagePath)
	openGSX(s, pageURI, pageSrc)
	labels := completionLabels(s.completeDocument(pageURI, pageSrc, pos))
	if _, ok := labels["OtherBadge"]; ok {
		t.Errorf("different-package sibling must be excluded")
	}
	if _, ok := labels["SameBadge"]; !ok {
		t.Errorf("same-package sibling missing, got %v", labels)
	}
}

func TestSiblingCacheDroppedOnSchemaRebuild(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "badge.gsx"), []byte(siblingComp("Badge", "app")), 0o644); err != nil {
		t.Fatal(err)
	}
	pagePath := filepath.Join(dir, "page.gsx")
	pageSrc := "package app\n\ncomponent Page() {\n\treturn <main><</main>\n}\n"
	if err := os.WriteFile(pagePath, []byte(pageSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	s := newSiblingTestServer()
	pageURI := fileURI(pagePath)
	openGSX(s, pageURI, pageSrc)
	pos := testPositionIn(pageSrc, "<</main>", 1)
	_ = s.completeDocument(pageURI, pageSrc, pos)
	sd := s.schemaDirs[dir]
	if sd == nil || len(sd.siblings.entries) == 0 {
		t.Fatalf("expected warmed sibling cache, got %v", sd)
	}
	// A schema rebuild that changes packages (stale snapshot here)
	// must drop every cached sibling summary.
	sd.packages = map[string]map[string]map[string]string{"app": {"Stale": {"Field": "string"}}}
	if !sd.rebuild() {
		t.Fatal("expected rebuild to report a package change")
	}
	if len(sd.siblings.entries) != 0 {
		t.Errorf("sibling cache not cleared on rebuild, %d entries left", len(sd.siblings.entries))
	}
}

func benchmarkManySiblings(b *testing.B) (*server, string, string, Position) {
	b.Helper()
	dir := b.TempDir()
	for i := 0; i < 30; i++ {
		name := fmt.Sprintf("Sibling%02d", i)
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("s%02d.gsx", i)), []byte(siblingComp(name, "app")), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	pagePath := filepath.Join(dir, "page.gsx")
	pageSrc := "package app\n\ncomponent Page() {\n\treturn <main><</main>\n}\n"
	if err := os.WriteFile(pagePath, []byte(pageSrc), 0o644); err != nil {
		b.Fatal(err)
	}
	pos := testPositionIn(pageSrc, "<</main>", 1)
	s := newSiblingTestServer()
	pageURI := fileURI(pagePath)
	openGSX(s, pageURI, pageSrc)
	return s, pageURI, pageSrc, pos
}

func BenchmarkCompletionManySiblingsWarm(b *testing.B) {
	s, pageURI, pageSrc, pos := benchmarkManySiblings(b)
	_ = s.completeDocument(pageURI, pageSrc, pos) // warm cache
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if items := s.completeDocument(pageURI, pageSrc, pos); len(items) == 0 {
			b.Fatal("no items")
		}
	}
}

func BenchmarkCompletionManySiblingsUncached(b *testing.B) {
	s, pageURI, pageSrc, pos := benchmarkManySiblings(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		// Empty the per-directory cache on each iteration, keeping the same
		// 30 on-disk siblings as the warm benchmark.
		s.schemaDirs[filepath.Dir(URIToPath(pageURI))].siblings.clear()
		if items := s.completeDocument(pageURI, pageSrc, pos); len(items) == 0 {
			b.Fatal("no items")
		}
	}
}
func TestSiblingCacheNeverExceedsBound(t *testing.T) {
	c := newSiblingCache()
	for i := 0; i < maxSiblingCacheEntries*2; i++ {
		c.put(fmt.Sprint(i), &siblingSummary{})
	}
	if len(c.entries) != maxSiblingCacheEntries {
		t.Fatalf("cached %d", len(c.entries))
	}
	c.put("0", &siblingSummary{content: "changed"})
	if c.get("0", "changed") == nil || c.get("0", "old") != nil {
		t.Fatal("stale result at capacity")
	}
}
