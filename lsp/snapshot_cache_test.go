package lsp

import "testing"

func TestSemanticSnapshotReuseVersionAndClose(t *testing.T) {
	uri := "file:///tmp/page.gsx"
	version := 7
	s := &server{
		docs:        map[string]string{uri: lspComponentSource},
		docVersions: map[string]int{uri: version},
	}

	first, firstDiagnostics := s.indexDocument(uri, lspComponentSource)
	if first.program == nil {
		t.Fatal("expected a lowered source program")
	}
	// Completion and the semantic requests all consult indexDocument, so they
	// must retain the same lowered state for this open-document version.
	pos := testPositionIn(lspComponentSource, "<Card", 2)
	_ = s.completeDocumentWithSnapshot(uri, lspComponentSource, pos)
	if s.semanticSnapshots[uri].index.completionStructs == nil {
		t.Fatal("completion did not retain its parsed struct fields in the snapshot")
	}
	second, secondDiagnostics := s.indexDocument(uri, lspComponentSource)
	if first.program != second.program {
		t.Fatal("same version reparsed instead of reusing its semantic snapshot")
	}
	if len(firstDiagnostics) != len(secondDiagnostics) {
		t.Fatalf("cached diagnostics changed: %d != %d", len(firstDiagnostics), len(secondDiagnostics))
	}

	s.setDocumentVersion(uri, version+1)
	third, _ := s.indexDocument(uri, lspComponentSource)
	if third.program == first.program {
		t.Fatal("new document version reused the previous semantic snapshot")
	}
	if got := len(s.semanticSnapshots); got != 1 {
		t.Fatalf("semantic snapshot count = %d, want one per open document", got)
	}

	s.clearDocumentSnapshot(uri)
	if len(s.semanticSnapshots) != 0 {
		t.Fatal("closing/invalidation left a semantic snapshot behind")
	}
}

func TestSemanticSnapshotReplacesOnSourceChangeAtSameVersion(t *testing.T) {
	uri := "file:///tmp/page.gsx"
	s := &server{docVersions: map[string]int{uri: 1}}
	first, _ := s.indexDocument(uri, lspComponentSource)
	updated := lspComponentSource + "\nfunc Footer() Node { return <footer /> }\n"
	second, _ := s.indexDocument(uri, updated)
	if first.program == second.program {
		t.Fatal("changed source reused stale semantic state")
	}
	if got := s.semanticSnapshots[uri].source; got != updated {
		t.Fatal("snapshot source was not replaced")
	}
}

func TestSemanticSnapshotVersionSetterInvalidates(t *testing.T) {
	uri := "file:///tmp/page.gsx"
	s := &server{docVersions: map[string]int{uri: 1}, semanticSnapshots: map[string]semanticSnapshot{uri: {version: 1}}}
	s.setDocumentVersion(uri, 2)
	if _, ok := s.semanticSnapshots[uri]; ok {
		t.Fatal("version change retained the old semantic snapshot")
	}
}

func TestSemanticSnapshotDiagnosticsAvailableFromIndex(t *testing.T) {
	uri := "file:///tmp/page.gsx"
	s := &server{docs: map[string]string{uri: lspComponentSource}, docVersions: map[string]int{uri: 1}}
	_, diagnostics := s.indexDocument(uri, lspComponentSource)
	cached, ok := s.semanticSnapshots[uri]
	if !ok {
		t.Fatal("diagnostic indexing did not store the semantic snapshot")
	}
	if len(cached.diagnostics) != len(diagnostics) {
		t.Fatal("snapshot did not retain diagnostics")
	}
}

// Keep testing imports and the test fixture coupled: this guards against
// accidentally replacing the source with invalid syntax while exercising cache hits.
func TestSemanticSnapshotFixtureHasSymbols(t *testing.T) {
	idx, _ := indexSource("page.gsx", []byte(lspComponentSource))
	if len(idx.documentSymbols()) != 2 {
		t.Fatalf("fixture symbols = %d, want 2", len(idx.documentSymbols()))
	}
}
