//go:build !tinygo && !js

package ir_test

import (
	"bytes"
	"errors"
	"fmt"
	"testing"

	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/aot"
	"m31labs.dev/gosx/island/program"
)

func TestIslandAOTGuardClausesRequireVM(t *testing.T) {
	source := []byte(`package example
//gosx:island
component Counter() {
 count := signal.New(0)
 increment := func() { if count.Get() >= 3 { return }; count.Set(count.Get() + 1) }
 return <button onClick={increment}>{count.Get()}</button>
}`)
	p, err := parseAOT(t, source)
	if err != nil {
		t.Fatal(err)
	}
	p.PackagePath = "example/components"
	if _, err := ir.LowerIsland(p, 0); err != nil {
		t.Fatal(err)
	}
	// Scalar AOT has no early-return contract. Keep this valid VM program
	// outside that profile until source evidence and emission support it.
	if _, err := ir.LowerIslandAOT(p, 0); err == nil {
		t.Fatal("guard clauses were admitted without AOT source/control-flow evidence")
	}
}

func TestIslandAOTHelperCallsRequireVM(t *testing.T) {
	source := []byte(`package example
//gosx:island
component Counter() {
 count := signal.New(0)
 helper := func() { count.Set(count.Get() + 1) }
 increment := func() { helper() }
 return <button onClick={increment}>{count.Get()}</button>
}`)
	p, err := parseAOT(t, source)
	if err != nil {
		t.Fatal(err)
	}
	p.PackagePath = "example/components"
	if _, err := ir.LowerIsland(p, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := ir.LowerIslandAOT(p, 0); err == nil {
		t.Fatal("helper calls were admitted without AOT function-call evidence")
	}
}

func TestIslandAOTSourceContract(t *testing.T) {
	src := []byte(`package example
type CounterProps struct { Label string; Initial int32 }
//gosx:island
func Counter(props CounterProps) Node {
 count := signal.New(0)
 doubled := signal.Derive(func() int { return 0 }); _ = doubled
 increment := func() {}
 return <div><button type="button" onClick={increment}>Count: {count.Get()}</button><span>{props.Label}{props.Initial}</span></div>
}`)
	p, err := parseAOT(t, src)
	if err != nil {
		t.Fatal(err)
	}
	p.PackagePath = "example/components"
	vmProgram, err := ir.LowerIsland(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	vmBytes, err := program.EncodeBinary(vmProgram)
	if err != nil {
		t.Fatal(err)
	}
	u, err := ir.LowerIslandAOT(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(vmBytes, u.ProgramBytes) {
		t.Fatal("source evidence changed the fallback program")
	}
	if u.Component != "example/components.Counter" || len(u.Contract.Expressions) != len(vmProgram.Exprs) {
		t.Fatalf("incomplete contract: %+v", u.Contract)
	}
	if len(u.Contract.Inputs) != 2 || u.Contract.Inputs[0].Root != "props" || u.Contract.Inputs[0].Path[0] != "Initial" || u.Contract.Inputs[0].Kind != aot.Int32 || u.Contract.Inputs[1].Path[0] != "Label" {
		t.Fatalf("inputs: %+v", u.Contract.Inputs)
	}
	if len(u.Contract.Signals) != 1 || u.Contract.Signals[0].Kind != aot.Int || len(u.Contract.Computeds) != 1 || u.Contract.Computeds[0].Kind != aot.Int {
		t.Fatalf("state evidence: %+v", u.Contract)
	}
	if len(u.Contract.Bindings) != 5 || len(u.Contract.Bindings[2].Nodes) != 2 || u.Contract.Bindings[2].Kind != program.NodeText {
		t.Fatalf("physical text groups: %+v", u.Contract.Bindings)
	}
	if receipt := aot.Classify(u, aot.ScalarDOMV1); !receipt.Eligible {
		t.Fatalf("counter: %+v", receipt)
	}
	u2, err := ir.LowerIslandAOT(p, 0)
	if err != nil || u.Digest != u2.Digest {
		t.Fatalf("nondeterministic contract: %v", err)
	}
}

func TestIslandAOTRejectsErasedAndUnsupportedSourceTypes(t *testing.T) {
	for _, typ := range []string{"int8", "int16", "int64", "uint", "uint32", "float32", "float64", "CounterInt"} {
		t.Run(typ, func(t *testing.T) {
			src := []byte(fmt.Sprintf(`package example
type CounterInt int
//gosx:island
func Counter() Node {
 derived := signal.Derive(func() %s { return 1 })
 return <div>{derived}</div>
}`, typ))
			p, err := parseAOT(t, src)
			if err != nil {
				t.Fatal(err)
			}
			p.PackagePath = "example/components"
			_, err = ir.LowerIslandAOT(p, 0)
			var diagnostic *ir.DiagnosticsError
			if !errors.As(err, &diagnostic) || diagnostic.Diagnostics[0].Code != "aot_source_type" {
				t.Fatalf("unproved %s: %v", typ, err)
			}
		})
	}
}

func TestIslandAOTRejectsRuneStringErasure(t *testing.T) {
	for _, tc := range []struct {
		name, body, component string
	}{
		{"signal", `label := signal.New('x'); return <div>{label}</div>`, ""},
		{"expression", `return <div>{'x'}</div>`, ""},
		{"nested component", `return <div><Badge /></div>`, `func Badge() Node { return <span>{'x'}</span> }`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := []byte("package example\n//gosx:island\nfunc Counter() Node { " + tc.body + " }\n" + tc.component)
			p, err := parseAOT(t, src)
			if err != nil {
				t.Fatal(err)
			}
			p.PackagePath = "example/components"
			if _, err := ir.LowerIslandAOT(p, 0); err == nil {
				t.Fatal("accepted erased rune")
			}
		})
	}
}

func TestIslandAOTMissingTypeEvidenceAndIdentity(t *testing.T) {
	p := &ir.Program{PackagePath: "example/components", Nodes: []ir.Node{{Kind: ir.NodeElement, Tag: "div"}}, Components: []ir.Component{{Name: "Counter", IsIsland: true, Scope: &ir.ComponentScope{Signals: []ir.SignalInfo{{Name: "n", InitExpr: "1", TypeHint: "int"}}}}}}
	if _, err := ir.LowerIslandAOT(p, 0); err == nil {
		t.Fatal("accepted a VM hint as source type proof")
	}
	p.Components[0].Scope = nil
	p.PackagePath = ""
	if _, err := ir.LowerIslandAOT(p, 0); err == nil {
		t.Fatal("accepted an unqualified identity")
	}
	for _, index := range []int{-1, 1} {
		if _, err := ir.LowerIslandAOT(p, index); err == nil {
			t.Fatal("accepted invalid component index")
		}
	}
	if _, err := ir.LowerIslandAOT(nil, 0); err == nil {
		t.Fatal("accepted absent source")
	}
}

func TestIslandAOTNestedInputsAndEvents(t *testing.T) {
	src := []byte(`package example
type Detail struct { Label string }
type EditorProps struct { Detail Detail }
//gosx:island
func Editor(props EditorProps) Node {
 text := signal.New("")
 edit := func() { text.Set(value) }
 return <div><input value={text.Get()} onInput={edit} /><span>Label: {props.Detail.Label}{props.Detail.Label}</span></div>
}`)
	p, err := parseAOT(t, src)
	if err != nil {
		t.Fatal(err)
	}
	p.PackagePath = "example/components"
	u, err := ir.LowerIslandAOT(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(u.Contract.Inputs) != 2 || u.Contract.Inputs[0].Source != "event" || u.Contract.Inputs[0].Root != "value" || len(u.Contract.Inputs[0].Path) != 0 || u.Contract.Inputs[0].Path == nil || u.Contract.Inputs[0].Kind != aot.String {
		t.Fatalf("event: %+v", u.Contract.Inputs)
	}
	input := u.Contract.Inputs[1]
	if input.Root != "props" || len(input.Path) != 2 || input.Path[0] != "Detail" || input.Path[1] != "Label" || len(input.Exprs) != 2 {
		t.Fatalf("selector interning: %+v", input)
	}
	if receipt := aot.Classify(u, aot.ScalarDOMV1); !receipt.Eligible {
		t.Fatalf("editor: %+v", receipt)
	}
}

func TestIslandAOTInitializerOnlyInput(t *testing.T) {
	src := []byte(`package example
type CounterProps struct { Initial int32 }
//gosx:island
func Counter(props CounterProps) Node {
 count := signal.New(props.Initial)
 increment := func() { count.Set(count.Get() + 1) }
 return <button type="button" onClick={increment}>{count}</button>
}`)
	p, err := parseAOT(t, src)
	if err != nil {
		t.Fatal(err)
	}
	p.PackagePath = "example/components"
	u, err := ir.LowerIslandAOT(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(u.Contract.Inputs) != 1 || u.Contract.Signals[0].Kind != aot.Int32 {
		t.Fatalf("contract: %+v", u.Contract)
	}
	if typ, err := aot.InputDefaultType(u.Program, u.Contract.Inputs[0]); err != nil || typ != program.TypeAny {
		t.Fatalf("selector default: %v %v", typ, err)
	}
	if receipt := aot.Classify(u, aot.ScalarDOMV1); !receipt.Eligible {
		t.Fatalf("counter: %+v", receipt)
	}
}

func TestIslandAOTRejectsShadowedScalarTypes(t *testing.T) {
	for _, declaration := range []string{"type int int64", "type int = int64", "type string []byte"} {
		t.Run(declaration, func(t *testing.T) {
			typ := "int"
			if declaration == "type string []byte" {
				typ = "string"
			}
			src := []byte(fmt.Sprintf("package example\n%s\ntype Props struct { Value %s }\n//gosx:island\nfunc Counter(props Props) Node { return <div>{props.Value}</div> }", declaration, typ))
			p, err := parse(t, src)
			if err != nil {
				t.Fatal(err)
			}
			p.PackagePath = "example/components"
			if _, err := ir.LowerIslandAOT(p, 0); err == nil {
				t.Fatal("accepted a shadowed scalar type")
			}
		})
	}
}

func TestIslandAOTArithmeticSourceKinds(t *testing.T) {
	for _, typ := range []string{"int", "int32", "int64", "float64"} {
		for _, op := range []string{"+", "-", "*", "/", "%"} {
			for _, literal := range []string{"1", "-2", "(1 + 2)", "-(1 + 2)"} {
				for _, expr := range []string{"props.Initial " + op + " " + literal, literal + " " + op + " props.Initial"} {
					t.Run(typ+"/"+expr, func(t *testing.T) {
						p := parseAOTArithmetic(t, typ, expr)
						vm, err := ir.LowerIsland(p, 0)
						if err != nil {
							t.Fatal(err)
						}
						u, err := ir.LowerIslandAOT(p, 0)
						if typ == "int64" || typ == "float64" || op == "/" || op == "%" {
							if err == nil {
								t.Fatal("accepted arithmetic outside the scalar profile")
							}
							return
						}
						if err != nil {
							t.Fatal(err)
						}
						binding := vm.Nodes[vm.Nodes[vm.Root].Children[0]].Expr
						if got := u.Contract.Expressions[binding].Kind; got != aot.ScalarKind(typ) {
							t.Fatalf("arithmetic result kind = %s, want %s", got, typ)
						}
						before, err := program.EncodeBinary(vm)
						if err != nil || !bytes.Equal(before, u.ProgramBytes) {
							t.Fatalf("changed the fallback program: %v", err)
						}
					})
				}
			}
		}
	}
}

func TestIslandAOTArithmeticRequiresCompatibleEvidence(t *testing.T) {
	for _, op := range []string{"+", "-", "*"} {
		for _, expr := range []string{
			"props.Initial " + op + " props.Other",
			"props.Other " + op + " props.Initial",
			"props.Initial " + op + " (props.Other + 1)",
			"(1 + props.Other) " + op + " props.Initial",
			"props.Initial " + op + " 1.0",
			"1.0 " + op + " props.Initial",
			"props.Initial " + op + " (1 + 2.0)",
			"(2.0 + 1) " + op + " props.Initial",
			"props.Initial " + op + " 2147483648",
			"2147483648 " + op + " props.Initial",
			"props.Initial " + op + " (2147483647 + 1)",
			"(2147483647 + 1) " + op + " props.Initial",
			"props.Initial " + op + " true",
			"true " + op + " props.Initial",
		} {
			t.Run(expr, func(t *testing.T) {
				p := parseAOTArithmetic(t, "int32", expr)
				_, err := ir.LowerIslandAOT(p, 0)
				var diagnostic *ir.DiagnosticsError
				if !errors.As(err, &diagnostic) || diagnostic.Diagnostics[0].Code != "aot_source_type" {
					t.Fatalf("accepted unproved arithmetic: %v", err)
				}
			})
		}
	}
}

func TestIslandAOTArithmeticPreservesTypedExpressions(t *testing.T) {
	for _, typ := range []string{"int", "int32"} {
		for _, expr := range []string{
			"props.Initial + props.Initial",
			"props.Initial + (1 + 2) * (3 - 1)",
			"(1 + 2) * (3 - 1) + props.Initial",
			"-(props.Initial + 1)",
			"(props.Initial + 1) * (2 - props.Initial)",
		} {
			t.Run(typ+"/"+expr, func(t *testing.T) {
				p := parseAOTArithmetic(t, typ, expr)
				u, err := ir.LowerIslandAOT(p, 0)
				if err != nil {
					t.Fatal(err)
				}
				binding := u.Program.Nodes[u.Program.Nodes[u.Program.Root].Children[0]].Expr
				if got := u.Contract.Expressions[binding].Kind; got != aot.ScalarKind(typ) {
					t.Fatalf("arithmetic result kind = %s, want %s", got, typ)
				}
			})
		}
	}
}

func parseAOTArithmetic(t *testing.T, typ, expr string) *ir.Program {
	t.Helper()
	src := []byte(fmt.Sprintf(`package example
type CounterProps struct { Initial %s; Other int }
//gosx:island
func Counter(props CounterProps) Node {
 return <div>{%s}</div>
}`, typ, expr))
	p, err := parseAOT(t, src)
	if err != nil {
		t.Fatal(err)
	}
	p.PackagePath = "example/components"
	return p
}
