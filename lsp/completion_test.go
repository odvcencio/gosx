package lsp

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func completionLabels(items []CompletionItem) map[string]CompletionItem {
	out := make(map[string]CompletionItem, len(items))
	for _, it := range items {
		out[it.Label] = it
	}
	return out
}

func TestCompleteAtHTMLAndScene3DTagsAndPackageComponents(t *testing.T) {
	dir := t.TempDir()
	siblingPath := filepath.Join(dir, "badge.gsx")
	siblingSrc := `package app

type BadgeProps struct {
	Tone string
	Count int
}

component Badge(props: BadgeProps) {
	return <span class={props.Tone}>{props.Count}</span>
}
`
	if err := os.WriteFile(siblingPath, []byte(siblingSrc), 0o644); err != nil {
		t.Fatal(err)
	}

	pagePath := filepath.Join(dir, "page.gsx")
	pageSrc := `package app

type CardProps struct {
	Title string
	Subtitle string
}

component Card(props: CardProps) {
	return <article>{props.Title}</article>
}

component Page() {
	return <main><</main>
}
`
	pos := testPositionIn(pageSrc, "<</main>", 1)
	items := CompleteAt(pagePath, []byte(pageSrc), pos)
	labels := completionLabels(items)

	for _, want := range []string{
		"div", "section", "main", "span",
		"Scene3D", "Mesh", "Light", "Camera", "Model", "Environment", "PostEffects", "ComputeGraph",
		"Card", "Badge",
	} {
		if _, ok := labels[want]; !ok {
			t.Errorf("tag completion missing %q", want)
		}
	}

	// Prefix filtering works on Scene3D tags while typing incomplete tag.
	prefixSrc := strings.Replace(pageSrc, "<</main>", "<Sc</main>", 1)
	prefixPos := testPositionIn(prefixSrc, "<Sc</main>", 3)
	prefixLabels := completionLabels(CompleteAt(pagePath, []byte(prefixSrc), prefixPos))
	if _, ok := prefixLabels["Scene3D"]; !ok {
		t.Fatalf("expected Scene3D completion for <Sc, got %v", prefixLabels)
	}
	if _, ok := prefixLabels["Mesh"]; ok {
		t.Fatalf("did not expect Mesh for <Sc prefix")
	}
}

func TestCompleteAtScene3DDataGosxAndComponentPropAttributes(t *testing.T) {
	dir := t.TempDir()
	siblingPath := filepath.Join(dir, "card.gsx")
	siblingSrc := `package app

type CardProps struct {
	Heading string
	Highlighted bool
}

component Card(props: CardProps) {
	return <section>{props.Heading}</section>
}
`
	if err := os.WriteFile(siblingPath, []byte(siblingSrc), 0o644); err != nil {
		t.Fatal(err)
	}

	pagePath := filepath.Join(dir, "page.gsx")

	// Scene3D attributes + data-gosx-* attributes.
	sceneSrc := "package app\n\ncomponent Page() {\n\treturn <Scene3D  />\n}\n"
	scenePos := testPositionIn(sceneSrc, "<Scene3D ", 9)
	sceneLabels := completionLabels(CompleteAt(pagePath, []byte(sceneSrc), scenePos))
	for _, want := range []string{"preferWebGPU", "controls", "inspector", "data-gosx-link", "data-gosx-scene3d-status"} {
		if _, ok := sceneLabels[want]; !ok {
			t.Errorf("Scene3D attribute completion missing %q", want)
		}
	}

	// Mesh attributes.
	meshSrc := "package app\n\ncomponent Page() {\n\treturn <Mesh  />\n}\n"
	meshPos := testPositionIn(meshSrc, "<Mesh ", 6)
	meshLabels := completionLabels(CompleteAt(pagePath, []byte(meshSrc), meshPos))
	for _, want := range []string{"roughness", "metalness", "customUniforms", "shaderBackend"} {
		if _, ok := meshLabels[want]; !ok {
			t.Errorf("Mesh attribute completion missing %q", want)
		}
	}

	// data-gosx- prefix completion on <a>.
	linkSrc := "package app\n\ncomponent Page() {\n\treturn <a data-gosx->Hi</a>\n}\n"
	linkPos := testPositionIn(linkSrc, "data-gosx-", 10)
	linkLabels := completionLabels(CompleteAt(pagePath, []byte(linkSrc), linkPos))
	for _, want := range []string{"data-gosx-link", "data-gosx-prefetch", "data-gosx-countdown"} {
		if _, ok := linkLabels[want]; !ok {
			t.Errorf("data-gosx- completion missing %q", want)
		}
	}

	// Sibling component prop completion on <Card >.
	cardSrc := "package app\n\ncomponent Page() {\n\treturn <Card  />\n}\n"
	cardPos := testPositionIn(cardSrc, "<Card ", 6)
	cardLabels := completionLabels(CompleteAt(pagePath, []byte(cardSrc), cardPos))
	if _, ok := cardLabels["Heading"]; !ok {
		t.Fatalf("expected Card prop Heading in attribute completions, got %v", cardLabels)
	}
	if _, ok := cardLabels["Highlighted"]; !ok {
		t.Fatalf("expected Card prop Highlighted in attribute completions, got %v", cardLabels)
	}

	// Expression prop dot completion `{props.}` inside component body.
	exprSrc := `package app

type ViewProps struct {
	Title string
	Total int
}

component View(props: ViewProps) {
	return <div>{props.}</div>
}
`
	exprPos := testPositionIn(exprSrc, "{props.", 7)
	exprLabels := completionLabels(CompleteAt(pagePath, []byte(exprSrc), exprPos))
	if _, ok := exprLabels["Title"]; !ok || exprLabels["Total"].Detail != "int" {
		t.Fatalf("expected Title and Total prop fields, got %+v", exprLabels)
	}
}

func TestServerServesGSXCompletionOverLSP(t *testing.T) {
	input := bytes.NewBuffer(nil)
	output := bytes.NewBuffer(nil)
	uri := "file:///tmp/scene.gsx"
	src := "package app\n\ncomponent Page() {\n\treturn <Scene3D />\n}\n"
	pos := testPositionIn(src, "<Scene3D ", 9)

	writeFramedJSON(input, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	writeFramedJSON(input, fmt.Sprintf(`{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":%s,"version":1,"text":%s}}}`, quoteJSON(uri), quoteJSON(src)))
	writeFramedJSON(input, fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"textDocument/completion","params":{"textDocument":{"uri":%s},"position":{"line":%d,"character":%d}}}`, quoteJSON(uri), pos.Line, pos.Character))
	writeFramedJSON(input, `{"jsonrpc":"2.0","id":3,"method":"shutdown","params":{}}`)

	if err := Serve(input, output); err != nil {
		t.Fatalf("serve: %v", err)
	}
	wire := output.String()
	for _, want := range []string{`"preferWebGPU"`, `"data-gosx-link"`} {
		if !strings.Contains(wire, want) {
			t.Fatalf("expected %s in LSP completion response, got %s", want, wire)
		}
	}
}

func TestAnalyzeProjectSurfacesGoCompileAndImportErrors(t *testing.T) {
	dir := t.TempDir()
	goMod := "module example.com/strict-err\n\ngo 1.24\n"
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte(goMod), 0o644); err != nil {
		t.Fatal(err)
	}
	pagePath := filepath.Join(dir, "page.gsx")
	// Strict component referencing an undefined identifier causes a Go compile error (non-DiagnosticsError).
	src := `package main

component Page() {
	return <div>{undefinedStrictSymbol}</div>
}
`
	if err := os.WriteFile(pagePath, []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}

	diags := AnalyzeProject(pagePath)
	if len(diags) == 0 {
		t.Fatal("expected AnalyzeProject to surface non-DiagnosticsError Go compiler error")
	}
	found := false
	for _, d := range diags {
		if d.Severity == SeverityError && strings.Contains(d.Message, "undefinedStrictSymbol") {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected undefinedStrictSymbol error diagnostic, got %+v", diags)
	}
}
