package transpile

import (
	"crypto/sha256"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/studiomotion"
)

func TestStudioMotionGSXSpans(t *testing.T) {
	src := []byte(`package app
import (
	"m31labs.dev/gosx"
	m "m31labs.dev/gosx/motion"
)
func Page() gosx.Node {
	p := m.NewProgram("intro")
	p.Spring("spring", 0, m.SpringOptions{Physics: m.Spring{Damping: 15}})
	return <div value={p.ScrollProgress("scroll", "#stage", m.AxisY)
	}>
		{/* Keep this author comment. */}
		{p.Hover("hover", "#card")
		}
	</div>
}
`)
	file := filepath.Join(t.TempDir(), "page.gsx")
	normal, err := Transpile(src, Options{SourceFile: file})
	if err != nil {
		t.Fatal(err)
	}
	annotated, err := Transpile(src, Options{SourceFile: file, StudioOrigins: true})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(normal, "gosx-motion-origin-") {
		t.Fatal("default transpilation emitted source map")
	}
	fset := token.NewFileSet()
	tree, err := parser.ParseFile(fset, "page.go", annotated, parser.ParseComments)
	if err != nil {
		t.Fatal(err)
	}
	expected := map[string]string{"NewProgram": `m.NewProgram("intro")`, "Spring": `p.Spring("spring", 0, m.SpringOptions{Physics: m.Spring{Damping: 15}})`, "ScrollProgress": `p.ScrollProgress("scroll", "#stage", m.AxisY)`, "Hover": `p.Hover("hover", "#card")`}
	ast.Inspect(tree, func(node ast.Node) bool {
		expr, ok := node.(ast.Expr)
		if !ok {
			return true
		}
		call, kind, _ := studiomotion.Call(expr)
		want, check := expected[kind]
		if call == nil || !check {
			return true
		}
		for _, pos := range []token.Pos{call.Pos(), call.Lparen} {
			p := fset.Position(pos)
			path, hash, start, end, ok := studiomotion.DecodeMarker(p.Filename)
			if !ok || path != file || hash != fmt.Sprintf("%x", sha256.Sum256(src)) || string(src[start:end]) != want {
				t.Fatalf("%s mapping: %v -> %q [%d,%d]\n%s", kind, p, path, start, end, annotated)
			}
			line, col := studiomotion.Position(src, start)
			if p.Line != line || pos == call.Pos() && p.Column != col {
				t.Fatalf("%s maps to %d:%d, expected %d:%d", kind, p.Line, p.Column, line, col)
			}
		}
		delete(expected, kind)
		return true
	})
	if len(expected) != 0 {
		t.Fatalf("lost mapped expressions: %v", expected)
	}
}
