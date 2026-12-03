package evalparity

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

// TestScalarOpcodeParityCoverage gates the operations moved into exprsem.
// The logged full instruction inventory makes the still-uncovered statement,
// host-call and collection operations explicit for the next consolidation step.
func TestScalarOpcodeParityCoverage(t *testing.T) {
	covered := map[program.OpCode]bool{}
	for _, c := range cases {
		source, index, err := compileCase(c)
		if err != nil {
			t.Fatal(err)
		}
		lowered, err := ir.LowerIsland(source, index)
		if err != nil {
			t.Fatal(err)
		}
		for _, expr := range lowered.Exprs {
			covered[expr.Op] = true
		}
	}
	for _, op := range []program.OpCode{program.OpAdd, program.OpSub, program.OpMul, program.OpDiv, program.OpMod, program.OpNeg, program.OpEq, program.OpNeq, program.OpLt, program.OpGt, program.OpLte, program.OpGte, program.OpAnd, program.OpOr, program.OpNot, program.OpIndex} {
		if !covered[op] {
			t.Errorf("shared scalar opcode %d has no differential case", op)
		}
	}
	file, err := parser.ParseFile(token.NewFileSet(), filepath.Join(gosxModuleRoot(), "island", "program", "program.go"), nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	ast.Inspect(file, func(n ast.Node) bool {
		if decl, ok := n.(*ast.GenDecl); ok && decl.Tok == token.CONST {
			for _, spec := range decl.Specs {
				for _, name := range spec.(*ast.ValueSpec).Names {
					if strings.HasPrefix(name.Name, "Op") {
						names = append(names, name.Name)
					}
				}
			}
		}
		return true
	})
	var missing []string
	for code, name := range names {
		if !covered[program.OpCode(code)] {
			missing = append(missing, name)
		}
	}
	sort.Strings(missing)
	t.Logf("opcode inventory: total=%d covered=%d without differential case=%d (%s)", len(names), len(covered), len(missing), strings.Join(missing, ", "))
}
