package golower

import (
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"math/rand"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/island/program"
)

func TestLowerASTFilesRejectsInvalidPackages(t *testing.T) {
	for _, tt := range []struct {
		name    string
		sources []string
		want    string
	}{
		{"empty", nil, "package files are required"},
		{"different packages", []string{"package first", "package second"}, "does not match first"},
		{"duplicate functions", []string{"package p; func F() {}", "package p; func F() {}"}, `duplicate function "F"`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fset := token.NewFileSet()
			var files []*ast.File
			for _, source := range tt.sources {
				file, err := parser.ParseFile(fset, "source.go", source, 0)
				if err != nil {
					t.Fatal(err)
				}
				files = append(files, file)
			}
			if _, err := LowerASTFiles(fset, files); err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error = %v, want %q", err, tt.want)
			}
		})
	}
}

func TestLowerASTFilesReportsEachSourceLocation(t *testing.T) {
	fset := token.NewFileSet()
	var files []*ast.File
	for _, name := range []string{"first.go", "second.go"} {
		function := "First"
		if name == "second.go" {
			function = "Second"
		}
		file, err := parser.ParseFile(fset, name, "package p\nfunc "+function+"(){\n go work()\n}\n", 0)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, file)
	}
	_, err := LowerASTFiles(fset, files)
	var diagnostics *LowerError
	if !errors.As(err, &diagnostics) || len(diagnostics.Issues) != 2 {
		t.Fatalf("expected both unsupported goroutines, got %v", err)
	}
	for i, name := range []string{"first.go", "second.go"} {
		issue := diagnostics.Issues[i]
		if issue.File != name || issue.Line != 3 || !strings.Contains(err.Error(), name+":3") {
			t.Fatalf("source location lost: %+v; %v", issue, err)
		}
	}
}

func TestLowerASTFilesExpressionLimit(t *testing.T) {
	for _, count := range []int{maxProgramExpressions, maxProgramExpressions + 1} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			files := []*ast.File{{Name: ast.NewIdent("p")}, {Name: ast.NewIdent("p")}}
			for i := 0; i < count; i++ {
				file := files[i%2]
				file.Decls = append(file.Decls, &ast.GenDecl{Tok: token.VAR, Specs: []ast.Spec{
					&ast.ValueSpec{Names: []*ast.Ident{ast.NewIdent("v" + strconv.Itoa(i))}, Values: []ast.Expr{&ast.BasicLit{Kind: token.INT, Value: "1"}}},
				}})
			}
			p, err := LowerASTFiles(token.NewFileSet(), files)
			if count == maxProgramExpressions {
				if err != nil || len(p.Exprs) != count {
					t.Fatalf("valid boundary rejected: expressions=%d, error=%v", len(p.Exprs), err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "65,535 expression limit") || len(p.Exprs) != maxProgramExpressions {
				t.Fatalf("overflow was not bounded: expressions=%d, error=%v", len(p.Exprs), err)
			}
		})
	}
}

// TestLowerPackageVarsInitializeInDependencyOrder verifies that a
// package variable whose initializer refers to a later-declared
// package variable still initializes to that variable's value.
func TestLowerPackageVarsInitializeInDependencyOrder(t *testing.T) {
	src := []byte(`package handlers

var a = b

var b = 7

func F() int { return a }`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	vm.InitSignals(machine, prog)
	if diags := machine.Diagnostics(); len(diags) != 0 {
		t.Fatalf("signal initialization diagnostics: %+v", diags)
	}
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 7 {
		t.Errorf("F() = %d, want 7 (a must initialize from b regardless of declaration order)", int(got.Number()))
	}
}

// Order random dependency graphs, cycles included, and compare each with a
// plain search that always takes the first variable that is ready.
func TestPackageSignalOrderTakesTheFirstReady(t *testing.T) {
	random := rand.New(rand.NewSource(1))
	for round := 0; round < 200; round++ {
		n := 1 + random.Intn(12)
		c := &lowerCtx{prog: &program.Program{}}
		deps := make([]map[int]bool, n)
		for i := range deps {
			deps[i] = map[int]bool{}
			sum := program.Expr{Op: program.OpAdd}
			for range random.Intn(3) {
				dep := random.Intn(n)
				if dep != i {
					deps[i][dep] = true
				}
				sum.Operands = append(sum.Operands, program.ExprID(len(c.exprs)))
				c.exprs = append(c.exprs, program.Expr{Op: program.OpLocalGet, Value: "v" + strconv.Itoa(dep)})
			}
			c.prog.Signals = append(c.prog.Signals, program.SignalDef{Name: "v" + strconv.Itoa(i), Init: program.ExprID(len(c.exprs))})
			c.exprs = append(c.exprs, sum)
		}
		var want []string
		done := map[int]bool{}
		for len(want) < n {
			next := -1
			for i := n - 1; i >= 0; i-- {
				ready := !done[i]
				for dep := range deps[i] {
					ready = ready && done[dep]
				}
				if ready {
					next = i
				}
			}
			if next < 0 {
				for i := range n {
					if !done[i] {
						want = append(want, "v"+strconv.Itoa(i))
					}
				}
				break
			}
			done[next] = true
			want = append(want, "v"+strconv.Itoa(next))
		}
		c.orderPackageSignals()
		var got []string
		for _, sig := range c.prog.Signals {
			got = append(got, sig.Name)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("round %d: order = %v, want %v for %v", round, got, want, deps)
		}
	}
}
