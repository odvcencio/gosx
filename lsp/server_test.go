package lsp

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDidSaveProjectCheckIsCoalescedAndVersionChecked(t *testing.T) {
	uri := "file:///tmp/gosx-save.gsx"
	release := make(chan struct{})
	started := make(chan context.Context, 2)
	var output strings.Builder
	s := &server{
		docs:                map[string]string{uri: ""},
		docVersions:         map[string]int{uri: 1},
		semanticSnapshots:   make(map[string]semanticSnapshot),
		schemaDirs:          make(map[string]*goSchemaDir),
		projectCheckCancels: make(map[string]context.CancelFunc),
		projectCheckSeq:     make(map[string]uint64),
		projectCheckResults: make(chan projectCheckResult, 4),
		writer:              &output,
		projectAnalyzer: func(ctx context.Context, _ string) []Diagnostic {
			started <- ctx
			select {
			case <-ctx.Done():
				return []Diagnostic{{Message: "stale check"}}
			case <-release:
				return []Diagnostic{{Message: "current check"}}
			}
		},
	}

	if err := s.scheduleProjectDiagnostics(uri); err != nil {
		t.Fatal(err)
	}
	firstCtx := <-started
	firstSequence := s.projectCheckSeq[uri]
	s.setDocumentVersion(uri, 2)
	if err := s.scheduleProjectDiagnostics(uri); err != nil {
		t.Fatal(err)
	}
	secondCtx := <-started
	if firstCtx.Err() == nil {
		t.Fatal("superseded project check was not canceled")
	}
	if secondCtx.Err() != nil {
		t.Fatal("current project check was canceled")
	}
	currentSequence := s.projectCheckSeq[uri]
	if currentSequence == firstSequence {
		t.Fatal("save did not advance the project-check sequence")
	}
	close(release)

	deadline := time.After(3 * time.Second)
	for {
		select {
		case result := <-s.projectCheckResults:
			if err := s.publishProjectCheckResult(result); err != nil {
				t.Fatal(err)
			}
			if result.sequence == currentSequence {
				if !strings.Contains(output.String(), "current check") {
					t.Fatalf("current result was not published: %s", output.String())
				}
				if strings.Contains(output.String(), "stale check") {
					t.Fatalf("stale result was published: %s", output.String())
				}
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for current project check result")
		}
	}
}

func TestDirectoryStampTracksImportedWorkspaceSources(t *testing.T) {
	root := t.TempDir()
	dep := filepath.Join(root, "dep")
	if err := os.MkdirAll(dep, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "go.mod"), []byte("module example.test/app\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	depFile := filepath.Join(dep, "value.go")
	if err := os.WriteFile(depFile, []byte("package dep\nconst Value = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	before := directoryStamp(root)
	if err := os.WriteFile(depFile, []byte("package dep\nconst Value = 2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if after := directoryStamp(root); after == before {
		t.Fatal("dependency source change did not invalidate the workspace stamp")
	}
}

func TestDirectoryStampIncludesSiblingWorkspaceModules(t *testing.T) {
	root := t.TempDir()
	app := filepath.Join(root, "app")
	dep := filepath.Join(root, "dep")
	for _, dir := range []string{app, dep} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(app, "go.mod"), []byte("module example.test/app\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dep, "go.mod"), []byte("module example.test/dep\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "go.work"), []byte("go 1.26\nuse (\n ./app\n ./dep\n)\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	depFile := filepath.Join(dep, "value.go")
	if err := os.WriteFile(depFile, []byte("package dep\nconst Value = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	before := directoryStamp(app)
	if err := os.WriteFile(depFile, []byte("package dep\nconst Value = 2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if after := directoryStamp(app); after == before {
		t.Fatal("sibling workspace source change did not invalidate the workspace stamp")
	}
}
