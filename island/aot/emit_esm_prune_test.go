package aot

import (
	"bytes"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/wasmgen"
	"m31labs.dev/gosx/island/program"
)

func TestEmitESModulePrunesUnreachableProgramTables(t *testing.T) {
	p := &program.Program{
		Name: "Pruned",
		Props: []program.PropDef{
			{Name: "Title", Type: program.TypeString},
			{Name: "Unused", Type: program.TypeString},
		},
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Attrs: []program.Attr{
				{Kind: program.AttrExpr, Name: "title", Expr: 0},
				{Kind: program.AttrEvent, Name: "onClick", Event: "click"},
			}, Children: []program.NodeID{1, 2}},
			{Kind: program.NodeExpr, Expr: 4},
			{Kind: program.NodeExpr, Expr: 5},
			{Kind: program.NodeText, Text: "UNREACHABLE_NODE"},
		},
		Root: 0,
		Exprs: []program.Expr{
			{Op: program.OpPropGet, Value: "Title", Type: program.TypeString}, // live prop
			{Op: program.OpLitInt, Value: "0", Type: program.TypeInt},         // signal init / handler operand
			{Op: program.OpLitString, Value: "UNREACHABLE_EXPR", Type: program.TypeString},
			{Op: program.OpLitInt, Value: "7", Type: program.TypeInt}, // unused signal init
			{Op: program.OpSignalGet, Value: "summary", Type: program.TypeString},
			{Op: program.OpSignalGet, Value: "active", Type: program.TypeInt},
			{Op: program.OpSignalSet, Value: "active", Operands: []program.ExprID{1}, Type: program.TypeAny},
			{Op: program.OpLitString, Value: "computed", Type: program.TypeString},
			{Op: program.OpSignalGet, Value: "orphan", Type: program.TypeInt},
		},
		Signals: []program.SignalDef{
			{Name: "active", Type: program.TypeInt, Init: 1},
			{Name: "orphan", Type: program.TypeInt, Init: 3},
		},
		Computeds: []program.ComputedDef{
			{Name: "summary", Type: program.TypeString, Expr: 7},
			{Name: "unusedComputed", Type: program.TypeString, Expr: 2},
		},
		Handlers: []program.Handler{
			{Name: "click", Body: []program.ExprID{6}},
			{Name: "unusedHandler", Body: []program.ExprID{2}},
		},
		StaticMask: []bool{false, false, false, true},
	}
	code, err := EmitESModule(p)
	if err != nil {
		t.Fatalf("emit ESM: %v", err)
	}
	for _, live := range []string{"Title", "summary", "active", "click", "computed"} {
		if !bytes.Contains(code, []byte(live)) {
			t.Errorf("live entry %q missing from output", live)
		}
	}
	for _, dead := range []string{"UNREACHABLE_NODE", "UNREACHABLE_EXPR", "orphan", "unusedComputed", "unusedHandler", "Unused"} {
		if bytes.Contains(code, []byte(dead)) {
			t.Errorf("unreachable entry %q remained in output", dead)
		}
	}
	if strings.Contains(string(code), "case 3:{") {
		t.Fatal("unreachable node switch case was emitted")
	}
	if strings.Contains(string(code), "case 2:return") {
		t.Fatal("unreachable expression switch case was emitted")
	}
}

func TestESModuleAndScalarByteComparison(t *testing.T) {
	u := byteComparisonUnit(t)
	esm, err := EmitUnitESModule(u)
	if err != nil {
		t.Fatalf("emit ESM: %v", err)
	}
	scalar, err := emitScalarModule(u, 0, false)
	if err != nil {
		t.Fatalf("emit Scalar: %v", err)
	}
	scalarBytes, err := wasmgen.Encode(scalar.module)
	if err != nil {
		t.Fatalf("encode Scalar: %v", err)
	}
	if len(esm.Code) == 0 || len(scalarBytes) == 0 {
		t.Fatalf("empty output: ESM=%d Scalar=%d", len(esm.Code), len(scalarBytes))
	}
	t.Logf("matched static component output bytes: Scalar=%d ESM=%d", len(scalarBytes), len(esm.Code))
}

func BenchmarkEmitScalarVsESModule(b *testing.B) {
	u := byteComparisonUnit(b)
	b.Run("Scalar", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			e, err := emitScalarModule(u, 0, false)
			if err != nil {
				b.Fatal(err)
			}
			if _, err := wasmgen.Encode(e.module); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("ESModule", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, err := EmitUnitESModule(u); err != nil {
				b.Fatal(err)
			}
		}
	})
}

func byteComparisonUnit(t testing.TB) Unit {
	t.Helper()
	p := &program.Program{
		Name:       "ByteCompare",
		Nodes:      []program.Node{{Kind: program.NodeElement, Tag: "div"}},
		StaticMask: []bool{true},
	}
	component := "example/components.ByteCompare"
	contract, err := BuildESModuleContract(component, p)
	if err != nil {
		t.Fatal(err)
	}
	u, err := NewUnit(component, p, contract)
	if err != nil {
		t.Fatal(err)
	}
	return u
}
