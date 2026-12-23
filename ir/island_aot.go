//go:build !tinygo && !js

package ir

import (
	"fmt"
	"go/constant"
	"go/token"
	"go/types"
	"slices"
	"strings"

	"m31labs.dev/gosx/island/aot"
	"m31labs.dev/gosx/island/program"
)

// LowerIslandAOT retains the VM artifact and proves its expression graph with
// host-only Go type evidence. Incomplete source or shape evidence stays on VM.
func LowerIslandAOT(src *Program, index int) (aot.Unit, error) {
	return LowerIslandAOTWithProfile(src, index, aot.ScalarDOMV1)
}

// LowerIslandAOTWithProfile lowers component index using the requested AOT
// profile (ScalarDOMV1 WASM or ESModuleV1 JS).
func LowerIslandAOTWithProfile(src *Program, index int, profile aot.Profile) (aot.Unit, error) {
	unit, err := proveIslandAOT(src, index, profile)
	if err != nil {
		return aot.Unit{}, err
	}
	// Nothing is admitted that the VM lowering refuses.
	if _, err := LowerIsland(src, index); err != nil {
		return aot.Unit{}, aotSourceError(src.Components[index], "source_graph", err.Error())
	}
	return unit, nil
}

func proveIslandAOT(src *Program, index int, profile aot.Profile) (aot.Unit, error) {
	if src == nil || index < 0 || index >= len(src.Components) {
		return aot.Unit{}, fmt.Errorf("invalid island component index")
	}
	comp := src.Components[index]
	for _, declarations := range []map[string]string{comp.PropsFields, comp.PropsPaths} {
		for _, typ := range declarations {
			if src.aotScalarShadows[typ] {
				return aot.Unit{}, aotSourceError(comp, "source_type", "a scalar type name is shadowed")
			}
		}
	}
	identity := src.PackagePath + "." + comp.Name
	if src.PackagePath == "" {
		return aot.Unit{}, aotSourceError(comp, "component_identity", "an import path is required")
	}
	if profile == aot.ESModuleV1 {
		return lowerIslandESModuleAOT(src, index, identity)
	}
	if profile != aot.ScalarDOMV1 {
		return aot.Unit{}, aotSourceError(comp, "source_type", "profile_unsupported")
	}
	names, err := aotWalkSource(src, comp)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_graph", err.Error())
	}
	graph, err := lowerIsland(src, index, nil, false)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_graph", err.Error())
	}
	for _, expr := range graph.Exprs {
		if expr.Op == program.OpOmitAttr {
			return aot.Unit{}, aotSourceError(comp, "optional_attribute", "conditional attribute omission is handled by the island VM")
		}
	}
	if err := aotGraphLimits(graph); err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_graph", err.Error())
	}
	checked, err := aotCheckSource(src)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_type", err.Error())
	}
	if err := checked.candidateError(names); err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_type", err.Error())
	}
	evidence, err := newAOTEvidence(checked, src, comp)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_type", err.Error())
	}
	shared := evidence.shared
	for _, state := range graph.Signals {
		shared = shared || strings.HasPrefix(state.Name, "$")
	}
	if shared {
		return aot.Unit{}, aotSourceError(comp, "source_type", "shared_signal_profile: page-wide state has no type registry")
	}
	if err := evidence.validateSourceRoots(src, names); err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_type", err.Error())
	}
	p, err := lowerIsland(src, index, evidence.pair, false)
	if err != nil {
		if aotHasIntegerDivMod(graph) && strings.Contains(err.Error(), "unsupported_operation") {
			return lowerIslandScalarFallbackAOT(graph, identity, comp, checked, evidence.stateKinds)
		}
		return aot.Unit{}, aotSourceError(comp, "source_type", err.Error())
	}
	limits := aot.ProfileLimits()
	if len(p.Nodes) > int(limits.Nodes) || len(p.Exprs) > int(limits.Expressions) {
		return aot.Unit{}, aotSourceError(comp, "source_graph", "graph_limit: scalar profile counts")
	}
	c := aot.ScalarContract{Version: 1, Component: identity, Expressions: []aot.ExpressionContract{}, Inputs: []aot.InputContract{}, Signals: []aot.StateContract{}, Computeds: []aot.StateContract{}}
	kinds := make([]aot.ScalarKind, len(p.Exprs))
	constants := make([]constant.Value, len(p.Exprs))
	for id, expr := range p.Exprs {
		proof, ok := evidence.proofs[program.ExprID(id)]
		if !ok {
			return aot.Unit{}, aotSourceError(comp, "source_type", "evidence_shape_mismatch: emitted expression has no checked node")
		}
		kinds[id], constants[id] = proof.kind, proof.value
		args := make([]aot.ScalarKind, len(expr.Operands))
		for i, operand := range expr.Operands {
			if int(operand) >= len(p.Exprs) {
				return aot.Unit{}, aotSourceError(comp, "source_graph", "invalid expression graph")
			}
			args[i] = evidence.proofs[operand].kind
		}
		if err := aotScalarOperands(expr, args); err != nil {
			return aot.Unit{}, aotSourceError(comp, "source_type", err.Error())
		}
		c.Expressions = append(c.Expressions, aot.ExpressionContract{Expr: program.ExprID(id), Kind: proof.kind, Pure: proof.pure})
		if proof.input != nil {
			input := *proof.input
			input.Exprs = []program.ExprID{program.ExprID(id)}
			c.Inputs = append(c.Inputs, input)
		}
	}
	if err := aotScalarRoots(p, kinds, constants, evidence.stateKinds); err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_type", err.Error())
	}
	for slot, sig := range p.Signals {
		c.Signals = append(c.Signals, aot.StateContract{Slot: uint32(slot), Name: sig.Name, Kind: evidence.stateKinds[sig.Name]})
	}
	for slot, computed := range p.Computeds {
		c.Computeds = append(c.Computeds, aot.StateContract{Slot: uint32(slot), Name: computed.Name, Kind: evidence.stateKinds[computed.Name]})
	}
	c.Inputs = aotInternInputs(c.Inputs)
	if len(c.Inputs) > int(limits.Inputs) {
		return aot.Unit{}, aotSourceError(comp, "source_graph", "graph_limit: input count")
	}
	c.Bindings, err = aot.ContractBindings(p)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_graph", err.Error())
	}
	return aot.NewUnit(identity, p, c)
}

func aotConstantFits(value constant.Value, kind aot.ScalarKind) bool {
	if value == nil || kind != aot.Int && kind != aot.Int32 {
		return false
	}
	n, exact := constant.Int64Val(value)
	return exact && n >= -1<<31 && n <= 1<<31-1
}
func aotSourceError(comp Component, code, message string) error {
	return NewDiagnosticsError("island-aot", []Diagnostic{{Span: comp.Span, Code: "aot_" + code, Message: message}})
}

func aotInternInputs(inputs []aot.InputContract) []aot.InputContract {
	compare := func(a, b aot.InputContract) int {
		if n := strings.Compare(a.Source, b.Source); n != 0 {
			return n
		}
		if n := strings.Compare(a.Root, b.Root); n != 0 {
			return n
		}
		if n := slices.Compare(a.Path, b.Path); n != 0 {
			return n
		}
		return strings.Compare(string(a.Kind), string(b.Kind))
	}
	slices.SortFunc(inputs, compare)
	result := []aot.InputContract{}
	for _, input := range inputs {
		if len(result) > 0 && compare(result[len(result)-1], input) == 0 {
			result[len(result)-1].Exprs = append(result[len(result)-1].Exprs, input.Exprs...)
		} else {
			input.ID = uint32(len(result))
			result = append(result, input)
		}
	}
	for i := range result {
		slices.Sort(result[i].Exprs)
	}
	return result
}

func aotHasIntegerDivMod(p *program.Program) bool {
	if p == nil {
		return false
	}
	for _, expr := range p.Exprs {
		if expr.Op == program.OpDiv || expr.Op == program.OpMod {
			return true
		}
	}
	return false
}

func aotGoTypeNameToKind(typ string) aot.ScalarKind {
	switch strings.TrimSpace(typ) {
	case "int":
		return aot.Int
	case "int32":
		return aot.Int32
	case "float64", "float32":
		return aot.Float
	case "bool":
		return aot.Bool
	case "string":
		return aot.String
	default:
		return ""
	}
}

func aotLookupFieldType(t types.Type, field string) types.Type {
	for i := 0; i < 8 && t != nil; i++ {
		if ptr, ok := types.Unalias(t).(*types.Pointer); ok {
			t = ptr.Elem()
			continue
		}
		if named, ok := types.Unalias(t).(*types.Named); ok {
			t = named.Underlying()
			continue
		}
		break
	}
	st, ok := types.Unalias(t).(*types.Struct)
	if !ok {
		return nil
	}
	for i := 0; i < st.NumFields(); i++ {
		f := st.Field(i)
		if f.Name() == field {
			return f.Type()
		}
	}
	return nil
}

func aotPropPathKindFromChecked(checked *aotCheckedSource, comp Component, path string) aot.ScalarKind {
	if typ := comp.PropsFields[path]; typ != "" {
		if k := aotGoTypeNameToKind(typ); k != "" {
			return k
		}
	}
	if typ := comp.PropsPaths[path]; typ != "" {
		if k := aotGoTypeNameToKind(typ); k != "" {
			return k
		}
	}
	if checked == nil {
		return ""
	}
	fn := checked.functions[comp.Name]
	if fn == nil || fn.Type.Params == nil {
		return ""
	}
	parts := strings.Split(path, ".")
	for _, field := range fn.Type.Params.List {
		for _, name := range field.Names {
			if name.Name != comp.PropsName {
				continue
			}
			obj := checked.info.Defs[name]
			if obj == nil {
				continue
			}
			t := obj.Type()
			for _, seg := range parts {
				t = aotLookupFieldType(t, seg)
				if t == nil {
					break
				}
			}
			if t != nil {
				return aotGoKind(t)
			}
		}
	}
	return ""
}

func aotSelectorPathSegments(p *program.Program, id program.ExprID, propsName string, depth int) ([]string, bool) {
	if int(id) >= len(p.Exprs) || depth > 32 {
		return nil, false
	}
	e := p.Exprs[id]
	switch e.Op {
	case program.OpPropGet:
		if e.Value == "props" || (propsName != "" && e.Value == propsName) {
			return []string{}, true
		}
		if e.Value != "" {
			return strings.Split(e.Value, "."), true
		}
	case program.OpIndex:
		if len(e.Operands) == 2 && int(e.Operands[1]) < len(p.Exprs) && p.Exprs[e.Operands[1]].Op == program.OpLitString {
			prefix, ok := aotSelectorPathSegments(p, e.Operands[0], propsName, depth+1)
			if !ok {
				return nil, false
			}
			return append(prefix, p.Exprs[e.Operands[1]].Value), true
		}
	}
	return nil, false
}

func aotPropPathKindOrStruct(checked *aotCheckedSource, comp Component, path string) aot.ScalarKind {
	if k := aotPropPathKindFromChecked(checked, comp, path); k != "" {
		return k
	}
	if checked == nil {
		return ""
	}
	fn := checked.functions[comp.Name]
	if fn == nil || fn.Type.Params == nil {
		return ""
	}
	parts := strings.Split(path, ".")
	for _, field := range fn.Type.Params.List {
		for _, name := range field.Names {
			if name.Name != comp.PropsName {
				continue
			}
			obj := checked.info.Defs[name]
			if obj == nil {
				continue
			}
			t := obj.Type()
			for _, seg := range parts {
				t = aotLookupFieldType(t, seg)
				if t == nil {
					break
				}
			}
			if t != nil {
				if _, ok := types.Unalias(t).Underlying().(*types.Struct); ok {
					return aot.SelectorPath
				}
			}
		}
	}
	return ""
}

func aotScalarExprKind(p *program.Program, comp Component, checked *aotCheckedSource, stateKinds map[string]aot.ScalarKind, id program.ExprID, memo []aot.ScalarKind) aot.ScalarKind {
	if int(id) >= len(p.Exprs) {
		return ""
	}
	if memo[id] != "" {
		return memo[id]
	}
	e := p.Exprs[id]
	var k aot.ScalarKind
	switch e.Op {
	case program.OpSignalSet, program.OpAssign:
		k = aot.AnyZero
	case program.OpSeq:
		if len(e.Operands) > 0 {
			k = aotScalarExprKind(p, comp, checked, stateKinds, e.Operands[len(e.Operands)-1], memo)
		} else {
			k = aot.AnyZero
		}
	case program.OpLitInt:
		k = aot.Int
	case program.OpLitFloat:
		k = aot.Float
	case program.OpLitBool, program.OpEq, program.OpNeq, program.OpLt, program.OpGt, program.OpLte, program.OpGte, program.OpAnd, program.OpOr, program.OpNot:
		k = aot.Bool
	case program.OpLitString, program.OpConcat, program.OpFormat, program.OpToString:
		k = aot.String
	case program.OpSignalGet:
		if sk := stateKinds[e.Value]; sk != "" {
			k = sk
		}
	case program.OpPropGet:
		if e.Value == "props" || (comp.PropsName != "" && e.Value == comp.PropsName) {
			k = aot.SelectorPath
		} else {
			k = aotPropPathKindOrStruct(checked, comp, e.Value)
		}
	case program.OpIndex:
		if segs, ok := aotSelectorPathSegments(p, program.ExprID(id), comp.PropsName, 0); ok && len(segs) > 0 {
			k = aotPropPathKindOrStruct(checked, comp, strings.Join(segs, "."))
		}
	case program.OpEventGet:
		switch e.Value {
		case "checked":
			k = aot.Bool
		default:
			k = aot.String
		}
	case program.OpAdd, program.OpSub, program.OpMul, program.OpDiv, program.OpMod:
		if len(e.Operands) == 2 {
			lk := aotScalarExprKind(p, comp, checked, stateKinds, e.Operands[0], memo)
			rk := aotScalarExprKind(p, comp, checked, stateKinds, e.Operands[1], memo)
			if lk == aot.Int32 || rk == aot.Int32 {
				k = aot.Int32
			} else if lk == aot.Float || rk == aot.Float {
				k = aot.Float
			} else if lk != "" {
				k = lk
			} else {
				k = rk
			}
		}
	case program.OpNeg:
		if len(e.Operands) == 1 {
			k = aotScalarExprKind(p, comp, checked, stateKinds, e.Operands[0], memo)
		}
	case program.OpCond:
		if len(e.Operands) == 3 {
			k = aotScalarExprKind(p, comp, checked, stateKinds, e.Operands[1], memo)
		}
	case program.OpLen:
		k = aot.Int
	}
	if k == "" {
		switch e.Type {
		case program.TypeInt:
			k = aot.Int
		case program.TypeFloat:
			k = aot.Float
		case program.TypeBool:
			k = aot.Bool
		case program.TypeString:
			k = aot.String
		default:
			k = aot.Slice
		}
	}
	memo[id] = k
	return k
}

func lowerIslandScalarFallbackAOT(p *program.Program, identity string, comp Component, checked *aotCheckedSource, stateKinds map[string]aot.ScalarKind) (aot.Unit, error) {
	limits := aot.ProfileLimits()
	if len(p.Nodes) > int(limits.Nodes) || len(p.Exprs) > int(limits.Expressions) {
		return aot.Unit{}, aotSourceError(comp, "source_graph", "graph_limit: scalar profile counts")
	}
	c := aot.ScalarContract{
		Version:     1,
		Component:   identity,
		Expressions: make([]aot.ExpressionContract, len(p.Exprs)),
		Inputs:      []aot.InputContract{},
		Signals:     make([]aot.StateContract, 0, len(p.Signals)),
		Computeds:   make([]aot.StateContract, 0, len(p.Computeds)),
	}
	memo := make([]aot.ScalarKind, len(p.Exprs))
	kinds := make([]aot.ScalarKind, len(p.Exprs))
	constants := make([]constant.Value, len(p.Exprs))
	for id, expr := range p.Exprs {
		kind := aotScalarExprKind(p, comp, checked, stateKinds, program.ExprID(id), memo)
		if kind == aot.Float || kind == aot.Slice {
			return aot.Unit{}, aotSourceError(comp, "source_type", fmt.Sprintf("scalar profile rejects expr[%d] op=%d val=%q type=%v kind=%s", id, expr.Op, expr.Value, expr.Type, kind))
		}
		kinds[id] = kind
		if expr.Op == program.OpLitInt {
			if v := constant.MakeFromLiteral(expr.Value, token.INT, 0); v.Kind() == constant.Int {
				constants[id] = v
			}
		}
		pure := expr.Op != program.OpSignalSet && expr.Op != program.OpEventGet && expr.Op != program.OpSeq && expr.Op != program.OpAssign
		c.Expressions[id] = aot.ExpressionContract{Expr: program.ExprID(id), Kind: kind, Pure: pure}
		switch expr.Op {
		case program.OpPropGet:
			if kind != aot.SelectorPath && expr.Value != "props" && expr.Value != comp.PropsName {
				c.Inputs = append(c.Inputs, aot.InputContract{
					Source: "prop",
					Root:   "props",
					Path:   strings.Split(expr.Value, "."),
					Kind:   kind,
					Exprs:  []program.ExprID{program.ExprID(id)},
				})
			}
		case program.OpIndex:
			if kind != aot.SelectorPath {
				if segs, ok := aotSelectorPathSegments(p, program.ExprID(id), comp.PropsName, 0); ok && len(segs) > 0 {
					c.Inputs = append(c.Inputs, aot.InputContract{
						Source: "prop",
						Root:   "props",
						Path:   segs,
						Kind:   kind,
						Exprs:  []program.ExprID{program.ExprID(id)},
					})
				}
			}
		case program.OpEventGet:
			c.Inputs = append(c.Inputs, aot.InputContract{
				Source: "event",
				Root:   expr.Value,
				Path:   []string{},
				Kind:   kind,
				Exprs:  []program.ExprID{program.ExprID(id)},
			})
		}
	}
	if err := aotScalarRoots(p, kinds, constants, stateKinds); err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_type", err.Error())
	}
	for slot, sig := range p.Signals {
		c.Signals = append(c.Signals, aot.StateContract{Slot: uint32(slot), Name: sig.Name, Kind: stateKinds[sig.Name]})
	}
	for slot, computed := range p.Computeds {
		c.Computeds = append(c.Computeds, aot.StateContract{Slot: uint32(slot), Name: computed.Name, Kind: stateKinds[computed.Name]})
	}
	c.Inputs = aotInternInputs(c.Inputs)
	if len(c.Inputs) > int(limits.Inputs) {
		return aot.Unit{}, aotSourceError(comp, "source_graph", "graph_limit: input count")
	}
	var err error
	c.Bindings, err = aot.ContractBindings(p)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_graph", err.Error())
	}
	return aot.NewUnit(identity, p, c)
}

func lowerIslandESModuleAOT(src *Program, index int, identity string) (aot.Unit, error) {
	comp := src.Components[index]
	p, err := lowerIsland(src, index, nil, false)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_graph", err.Error())
	}
	checked, _ := aotCheckSource(src)
	c, err := aot.BuildESModuleContract(identity, p)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_graph", err.Error())
	}
	stateKinds := map[string]aot.ScalarKind{}
	for _, s := range p.Signals {
		if typ := aotScalarExprKind(p, comp, checked, stateKinds, s.Init, make([]aot.ScalarKind, len(p.Exprs))); typ != "" {
			stateKinds[s.Name] = typ
		}
	}
	for _, compDef := range p.Computeds {
		if typ := aotScalarExprKind(p, comp, checked, stateKinds, compDef.Expr, make([]aot.ScalarKind, len(p.Exprs))); typ != "" {
			stateKinds[compDef.Name] = typ
		}
	}
	memo := make([]aot.ScalarKind, len(p.Exprs))
	for id, expr := range p.Exprs {
		kind := aotScalarExprKind(p, comp, checked, stateKinds, program.ExprID(id), memo)
		c.Expressions[id].Kind = kind
		if expr.Op == program.OpPropGet && expr.Value != "" {
			c.Inputs = append(c.Inputs, aot.InputContract{
				Source: "prop",
				Root:   "props",
				Path:   strings.Split(expr.Value, "."),
				Kind:   kind,
				Exprs:  []program.ExprID{program.ExprID(id)},
			})
		} else if expr.Op == program.OpEventGet && expr.Value != "" {
			c.Inputs = append(c.Inputs, aot.InputContract{
				Source: "event",
				Root:   expr.Value,
				Path:   []string{},
				Kind:   kind,
				Exprs:  []program.ExprID{program.ExprID(id)},
			})
		}
	}
	for i, s := range p.Signals {
		if k := stateKinds[s.Name]; k != "" {
			c.Signals[i].Kind = k
		}
	}
	for i, cp := range p.Computeds {
		if k := stateKinds[cp.Name]; k != "" {
			c.Computeds[i].Kind = k
		}
	}
	c.Inputs = aotInternInputs(c.Inputs)
	unit, err := aot.NewUnit(identity, p, c)
	if err != nil {
		return aot.Unit{}, aotSourceError(comp, "source_graph", err.Error())
	}
	if r := aot.Classify(unit, aot.ESModuleV1); !r.Eligible {
		return aot.Unit{}, aotSourceError(comp, "source_type", fmt.Sprintf("%s[%d]: %s", r.Table, r.Index, r.Reason))
	}
	return unit, nil
}
