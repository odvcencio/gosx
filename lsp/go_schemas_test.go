package lsp

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
	"m31labs.dev/gosx/internal/strictcomponent"
	sellsp "m31labs.dev/selena/lsp"
)

const companionPage = `package app

component Page(props: PageProps) {
	return <p>{props.Title}</p>
}
`

const companionGo = "package app\ntype PageProps struct { Title string }\n"
const changedCompanionGo = "package app\ntype PageProps struct { Renamed string }\n"

func fileURI(path string) string {
	path = filepath.ToSlash(path)
	if runtime.GOOS == "windows" {
		path = "/" + path
	}
	return (&url.URL{Scheme: "file", Path: path}).String()
}

func TestGSXKeystrokesUseCompanionSnapshot(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "props.go")
	uri, goURI := fileURI(filepath.Join(dir, "page.gsx")), fileURI(path)
	if err := os.WriteFile(path, []byte(companionGo), 0o644); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	s := &server{
		docs:       make(map[string]string),
		schemaDirs: make(map[string]*goSchemaDir),
		goBuffers:  make(map[string]strictcomponent.GoSchemaFile),
		selena:     sellsp.NewSession(sellsp.Options{}),
		writer:     &output,
	}
	handle := func(method, params string) {
		t.Helper()
		output.Reset()
		if err := s.handle(request{Method: method, Params: json.RawMessage(params)}); err != nil {
			t.Fatal(err)
		}
	}
	diagnosticsContain := func(want string) {
		t.Helper()
		if !strings.Contains(output.String(), want) {
			t.Fatalf("diagnostics must contain %q, got %s", want, output.String())
		}
	}

	handle("textDocument/didOpen", fmt.Sprintf(`{"textDocument":{"uri":%q,"text":%q}}`, uri, companionPage))
	diagnosticsContain(`"diagnostics":[]`)

	// Change disk without delivering an event. A directory scan on didChange
	// would see Renamed immediately and report an unknown Title.
	if err := os.WriteFile(path, []byte(changedCompanionGo), 0o644); err != nil {
		t.Fatal(err)
	}
	handle("textDocument/didChange", fmt.Sprintf(`{"textDocument":{"uri":%q},"contentChanges":[{"text":%q}]}`, uri, companionPage+"\n"))
	diagnosticsContain(`"diagnostics":[]`)
	completionSource := strings.Replace(companionPage, "props.Title", "props.", 1)
	pos := testPositionIn(completionSource, "{props.", 7)
	items := completeWithSchemas(URIToPath(uri), []byte(completionSource), pos, s.schemaLookup(uri))
	labels := completionLabels(items)
	if labels["Title"].Detail != "string" || labels["Renamed"].Label != "" {
		t.Fatalf("completion must use the same snapshot, got %+v", items)
	}

	output.Reset()
	if err := s.handleSchemaEvent(fsnotify.Event{Name: path, Op: fsnotify.Write}); err != nil {
		t.Fatal(err)
	}
	diagnosticsContain("Title")
	if strings.Contains(output.String(), `"diagnostics":[]`) {
		t.Fatalf("the filesystem change must invalidate Title: %s", output.String())
	}

	handle("textDocument/didOpen", fmt.Sprintf(`{"textDocument":{"uri":%q,"text":%q}}`, goURI, companionGo))
	diagnosticsContain(`"diagnostics":[]`)
	handle("textDocument/didChange", fmt.Sprintf(`{"textDocument":{"uri":%q},"contentChanges":[{"text":%q}]}`, goURI, changedCompanionGo))
	diagnosticsContain("Title")
	handle("textDocument/didChange", fmt.Sprintf(`{"textDocument":{"uri":%q},"contentChanges":[{"text":%q}]}`, goURI, companionGo))
	diagnosticsContain(`"diagnostics":[]`)
	handle("textDocument/didClose", fmt.Sprintf(`{"textDocument":{"uri":%q}}`, goURI))
	diagnosticsContain("Title")
}

func TestServerRepublishesForCompanionFileOnDisk(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "props.go")
	uri := fileURI(filepath.Join(dir, "page.gsx"))
	if err := os.WriteFile(path, []byte(companionGo), 0o644); err != nil {
		t.Fatal(err)
	}

	in, editor := io.Pipe()
	client, out := io.Pipe()
	defer editor.Close()
	defer client.Close()
	served := make(chan error, 1)
	go func() {
		defer out.Close()
		served <- Serve(in, out)
	}()
	results := make(chan string, 4)
	go func() {
		defer close(results)
		reader := bufio.NewReader(client)
		for {
			msg, err := readMessage(reader)
			if err != nil {
				return
			}
			results <- string(msg)
		}
	}()
	nextDiagnostics := func(want string) {
		t.Helper()
		select {
		case msg := <-results:
			if !strings.Contains(msg, want) {
				t.Fatalf("expected %q in diagnostics, got %s", want, msg)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for diagnostics containing %q", want)
		}
	}

	var initial bytes.Buffer
	writeFramedJSON(&initial, fmt.Sprintf(`{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":%q,"text":%q}}}`, uri, companionPage))
	if _, err := initial.WriteTo(editor); err != nil {
		t.Fatal(err)
	}
	nextDiagnostics(`"diagnostics":[]`)
	replacement := filepath.Join(dir, "props.tmp")
	if err := os.WriteFile(replacement, []byte(changedCompanionGo), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, path); err != nil {
		t.Fatal(err)
	}
	nextDiagnostics("Title")
	if err := editor.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-served; err != nil {
		t.Fatal(err)
	}
}

func TestUpdateGoFileDeletesRemovedDiskEntryButRetainsOverlay(t *testing.T) {
	dir := t.TempDir()
	present := filepath.Join(dir, "present.go")
	if err := os.WriteFile(present, []byte(companionGo), 0o644); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	s := &server{
		docs:       make(map[string]string),
		schemaDirs: make(map[string]*goSchemaDir),
		goBuffers:  make(map[string]strictcomponent.GoSchemaFile),
		selena:     sellsp.NewSession(sellsp.Options{}),
		writer:     &output,
	}
	cache := &goSchemaDir{
		files:    make(map[string]strictcomponent.GoSchemaFile),
		overlays: make(map[string]strictcomponent.GoSchemaFile),
	}
	s.schemaDirs[dir] = cache
	cache.files["present.go"] = strictcomponent.ReadGoSchemaFile(present)
	removed := []string{"gone1.go", "gone2.go", "renamed.go"}
	for _, name := range removed {
		path := filepath.Join(dir, name)
		cache.files[name] = strictcomponent.ParseGoSchemaFile(path, []byte(companionGo))
		cache.overlays[name] = strictcomponent.ParseGoSchemaFile(path, []byte(companionGo))
		if err := s.handleSchemaEvent(fsnotify.Event{Name: path, Op: fsnotify.Remove}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.handleSchemaEvent(fsnotify.Event{Name: filepath.Join(dir, removed[2]), Op: fsnotify.Rename}); err != nil {
		t.Fatal(err)
	}
	if len(cache.files) != 1 {
		t.Fatalf("disk cache files = %v, want only present.go", keysOf(cache.files))
	}
	if _, ok := cache.files["present.go"]; !ok {
		t.Fatalf("present.go missing from disk cache: %v", keysOf(cache.files))
	}
	for _, name := range removed {
		if _, ok := cache.overlays[name]; !ok {
			t.Fatalf("overlay for %s must be retained", name)
		}
	}
}

func keysOf(m map[string]strictcomponent.GoSchemaFile) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
