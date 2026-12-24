package golower

import (
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

func TestPublicNameLowersTheSameSource(t *testing.T) {
	const src = "package handlers\n\nfunc F() int { return 42 }\n"
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "f.go", src, parser.AllErrors)
	if err != nil {
		t.Fatal(err)
	}
	for name, lower := range map[string]func() (string, int, error){
		"LowerFile": func() (string, int, error) {
			p, err := LowerFile([]byte(src))
			return p.Name, len(p.Handlers), err
		},
		"LowerASTFile": func() (string, int, error) {
			p, err := LowerASTFile(fset, file)
			return p.Name, len(p.Handlers), err
		},
		"LowerASTFiles": func() (string, int, error) {
			p, err := LowerASTFiles(fset, []*ast.File{file})
			return p.Name, len(p.Handlers), err
		},
	} {
		if pkg, handlers, err := lower(); err != nil || pkg != "handlers" || handlers != 1 {
			t.Errorf("%s = package %q, %d handlers, %v", name, pkg, handlers, err)
		}
	}
}

func TestPublicErrorTypeMatches(t *testing.T) {
	_, err := LowerFile([]byte("package handlers\n\nfunc F() { go F() }\n"))
	var lower *LowerError
	if !errors.As(err, &lower) || len(lower.Issues) == 0 {
		t.Fatalf("error = %v, want a *LowerError with issues", err)
	}
}
