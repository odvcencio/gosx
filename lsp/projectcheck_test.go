package lsp

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestAnalyzeProjectFlagsUnregisteredFormAction proves AnalyzeProject
// reaches strictcheck's whole-project form-action check (gosx#249): a
// page reading the file back off disk, not the in-memory buffer, still
// finds the same unregistered actionPath(...) reference gosx check would.
func TestAnalyzeProjectFlagsUnregisteredFormAction(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "page.gsx")
	source := "package main\n\nfunc Page() Node {\n\treturn <form method=\"post\" action={actionPath(\"missing\")}></form>\n}\n"
	if err := os.WriteFile(path, []byte(source), 0o600); err != nil {
		t.Fatalf("write page.gsx: %v", err)
	}

	diags := AnalyzeProject(path)
	if len(diags) == 0 {
		t.Fatal("expected at least one diagnostic")
	}
	found := false
	for _, diag := range diags {
		if diag.Severity == SeverityError && strings.Contains(diag.Message, `actionPath("missing")`) {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected an unregistered-action error, got %+v", diags)
	}
}

// TestServerPublishesProjectDiagnosticsOnSave proves the didSave wiring
// end to end: initialize advertises save support, and a save notification
// for a page with an unregistered form action republishes a diagnostic a
// keystroke-only didChange never would (it never touches disk).
func TestServerPublishesProjectDiagnosticsOnSave(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "page.gsx")
	source := "package main\n\nfunc Page() Node {\n\treturn <form method=\"post\" action={actionPath(\"missing\")}></form>\n}\n"
	if err := os.WriteFile(path, []byte(source), 0o600); err != nil {
		t.Fatalf("write page.gsx: %v", err)
	}
	uri := "file://" + filepath.ToSlash(path)

	input := bytes.NewBuffer(nil)
	output := bytes.NewBuffer(nil)

	writeFramedJSON(input, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	writeFramedJSON(input, fmt.Sprintf(
		`{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":%q,"version":1,"text":%q}}}`,
		uri, source))
	writeFramedJSON(input, fmt.Sprintf(
		`{"jsonrpc":"2.0","method":"textDocument/didSave","params":{"textDocument":{"uri":%q}}}`, uri))
	writeFramedJSON(input, `{"jsonrpc":"2.0","id":3,"method":"shutdown","params":{}}`)

	if err := Serve(input, output); err != nil {
		t.Fatalf("serve: %v", err)
	}

	wire := output.String()
	if !strings.Contains(wire, `"save":{"includeText":false}`) {
		t.Fatalf("expected initialize to advertise save support, got %s", wire)
	}
	if !strings.Contains(wire, `actionPath(\"missing\")`) {
		t.Fatalf("expected the save-triggered diagnostic in wire output, got %s", wire)
	}
}

// TestServerPublishesProjectDiagnosticForPageOutsideMountedTree checks that
// saving a page outside a mounted layout tree reports the same whole-project
// form-action diagnostic as AnalyzeProject.
func TestServerPublishesProjectDiagnosticForPageOutsideMountedTree(t *testing.T) {
	dir := t.TempDir()
	mountedRoot := filepath.Join(dir, "mounted")
	if err := os.MkdirAll(mountedRoot, 0o700); err != nil {
		t.Fatalf("create mounted root: %v", err)
	}
	layout := "package main\n\nfunc Layout(children Node) Node { return children }\n"
	if err := os.WriteFile(filepath.Join(mountedRoot, "layout.gsx"), []byte(layout), 0o600); err != nil {
		t.Fatalf("write mounted layout: %v", err)
	}

	path := filepath.Join(dir, "outside", "page.gsx")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("create outside page directory: %v", err)
	}
	source := "package main\n\nfunc Page() Node {\n\treturn <form method=\"post\" action={actionPath(\"missing\")}></form>\n}\n"
	if err := os.WriteFile(path, []byte(source), 0o600); err != nil {
		t.Fatalf("write outside page: %v", err)
	}

	foundInProject := false
	for _, diag := range AnalyzeProject(path) {
		if diag.Severity == SeverityError && strings.Contains(diag.Message, `actionPath("missing")`) {
			foundInProject = true
			break
		}
	}
	if !foundInProject {
		t.Fatal("full project check did not report the outside page's unregistered action")
	}

	uri := "file://" + filepath.ToSlash(path)
	input := bytes.NewBuffer(nil)
	output := bytes.NewBuffer(nil)
	writeFramedJSON(input, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	writeFramedJSON(input, fmt.Sprintf(
		`{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":%q,"version":1,"text":%q}}}`,
		uri, source))
	writeFramedJSON(input, fmt.Sprintf(
		`{"jsonrpc":"2.0","method":"textDocument/didSave","params":{"textDocument":{"uri":%q}}}`, uri))
	writeFramedJSON(input, `{"jsonrpc":"2.0","id":3,"method":"shutdown","params":{}}`)
	if err := Serve(input, output); err != nil {
		t.Fatalf("serve: %v", err)
	}
	if !strings.Contains(output.String(), `actionPath(\"missing\")`) {
		t.Fatalf("save did not publish the outside page's project diagnostic: %s", output.String())
	}
}
