//go:build !js || !wasm

package bundle

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"slices"
	"strings"
	"testing"
	"unsafe"

	"m31labs.dev/gosx/engine"
)

// TestRenderBundleStaysSmall limits what a host copies for each frame. Put a new field
// that most scenes leave empty in engine.RenderWorld.
func TestRenderBundleStaysSmall(t *testing.T) {
	const limit = 1008
	if size := unsafe.Sizeof(engine.RenderBundle{}); size > limit {
		t.Errorf("engine.RenderBundle has %d bytes, more than %d", size, limit)
	}
}

// TestFrameCopiesNoBundle reads the parameters of every function here. The renderer
// passes the bundle to about a hundred of them, and the copies once took a third of
// the time of a small one.
func TestFrameCopiesNoBundle(t *testing.T) {
	// These are public, or run once a frame and change their copy.
	byValue := []string{"Frame", "MaterialDiagnostics", "PostEffectDiagnostics", "UnsupportedDiagnostics", "applyNativeAnimations"}
	files, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	found := 0
	for _, file := range files {
		if !strings.HasSuffix(file.Name(), ".go") || strings.HasSuffix(file.Name(), "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(token.NewFileSet(), file.Name(), nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range parsed.Decls {
			f, ok := decl.(*ast.FuncDecl)
			if !ok {
				continue
			}
			for _, param := range f.Type.Params.List {
				if kind, ok := param.Type.(*ast.SelectorExpr); !ok || kind.Sel.Name != "RenderBundle" {
					continue
				}
				found++
				if !slices.Contains(byValue, f.Name.Name) {
					t.Errorf("%s: %s copies the bundle; take a *engine.RenderBundle", file.Name(), f.Name.Name)
				}
			}
		}
	}
	if found == 0 {
		t.Error("found no function with a bundle")
	}
}
