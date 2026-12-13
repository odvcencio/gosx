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

// expressionOpcodeAllowlist records instructions that the one-expression
// components in cases_table.go cannot exercise. Remove an entry as soon as a
// differential case emits it; TestScalarOpcodeParityCoverage rejects overlap.
var expressionOpcodeAllowlist = map[program.OpCode]string{
	program.OpSignalGet:    "Requires a signal declaration in component setup, outside the expression-only table.",
	program.OpSignalSet:    "Requires a declared signal and a mutation context, absent from expression-only components.",
	program.OpSignalUpdate: "The island parser cannot emit a transform function; island lowering and the VM explicitly reject Update.",
	program.OpConcat:       "The expression parser lowers string + to OpAdd and never emits OpConcat.",
	program.OpFormat:       "The expression parser has no formatting builtin or method that emits OpFormat.",
	program.OpCall:         "Registered Go intrinsics are lowered by golower, not the island expression parser.",
	program.OpRange:        "The expression parser never emits OpRange; iteration uses node or statement lowering.",
	program.OpEventGet:     "Event fields are bound only in handler scope, not render expressions.",
	program.OpSeq:          "Sequences require a multi-statement handler body.",
	program.OpAssign:       "Assignments are statements, not expressions.",
	program.OpLocalDecl:    "Local declarations require a statement body.",
	program.OpLocalGet:     "Go local reads use golower; bare expression identifiers resolve to props or signals.",
	program.OpLocalSet:     "Local writes require a statement body.",
	program.OpFor:          "Three-clause loops are statements, not expressions.",
	program.OpForRange:     "Range loops are statements, not expressions.",
	program.OpReturn:       "Returns require a statement body; DSL predicates inline their return expression.",
	program.OpBreak:        "Break requires an enclosing statement loop.",
	program.OpContinue:     "Continue requires an enclosing statement loop.",
	program.OpMapLookup:    "Comma-ok map lookup requires a two-value assignment statement.",
	program.OpFieldSet:     "Field mutation requires an assignment statement.",
	program.OpIndexSet:     "Indexed mutation requires an assignment statement.",
	program.OpIndirectCall: "Requires a declared handler or Go function outside the expression-only table.",
	program.OpMake:         "make is supported by golower but is not a builtin in the island expression parser.",
	program.OpHostCall:     "Requires runtime-bound host receivers or handler-only browser capabilities.",
	program.OpToRunes:      "Go slice conversions use golower; the expression parser only accepts slice literals.",
	program.OpClosure:      "DSL map/filter/find closures inline their body; only Go function literals emit OpClosure.",
	program.OpOmitAttr:     "Only conditional HTML attributes emit omission; the Beacon hydration test covers both DOM patches.",
	program.OpRowCapture:   "Row captures are bound only inside keyed Each row event handlers; the collections real-file test covers the capture round-trip.",
}

// TestScalarOpcodeParityCoverage requires every declared opcode to have a
// differential case or an explicit expression-language boundary above.
func TestScalarOpcodeParityCoverage(t *testing.T) {
	covered := map[program.OpCode]bool{}
	for _, c := range cases {
		source, index, err := compileCase(c)
		if err != nil {
			// gosx.Compile validation lowers islands, so a case the island
			// lowerer rejects (e.g. signal Update) fails here, before the
			// LowerIsland call below can report it. Skip it the same way.
			if c.Unsupported[VM] != "" {
				continue
			}
			t.Fatalf("case %s: %v", c.ID, err)
		}
		lowered, err := ir.LowerIsland(source, index)
		if err != nil {
			if c.Unsupported[VM] != "" {
				continue
			}
			t.Fatalf("case %s: %v", c.ID, err)
		}
		for _, expr := range lowered.Exprs {
			covered[expr.Op] = true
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
		op := program.OpCode(code)
		reason, allowed := expressionOpcodeAllowlist[op]
		if allowed && strings.TrimSpace(reason) == "" {
			t.Errorf("allowlisted opcode %s has no reason", name)
		}
		if covered[op] {
			if allowed {
				t.Errorf("opcode %s has a differential case; remove its allowlist entry", name)
			}
		} else {
			missing = append(missing, name)
			if !allowed {
				t.Errorf("opcode %s has neither a differential case nor an allowlist entry", name)
			}
		}
	}
	for op := range expressionOpcodeAllowlist {
		if int(op) >= len(names) {
			t.Errorf("allowlisted opcode %d is not declared", op)
		}
	}
	sort.Strings(missing)
	t.Logf("opcode inventory: total=%d covered=%d without differential case=%d (%s)", len(names), len(covered), len(missing), strings.Join(missing, ", "))
}
