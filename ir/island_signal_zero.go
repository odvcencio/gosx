//go:build !tinygo && !js

package ir

import (
	"go/ast"
	"go/types"
	"strconv"
	"strings"

	"m31labs.dev/gosx/island/program"
)

// maxSignalZeroDepth bounds how deep a struct signal's nested struct fields
// are expanded into typed zeros.
const maxSignalZeroDepth = 8

// islandSignalValueTypes resolves, for each signal declared with a call such
// as `x := signal.New(T{})` or `x := signal.NewShared("x", T{})` in the island
// function, the Go type T. It uses the same host type check as map-index
// typing, so T may live in a sibling file or an imported package. A signal
// whose type cannot be resolved is left out and keeps the VM's untyped
// behaviour.
func islandSignalValueTypes(p *Program, component string) map[string]types.Type {
	checked, err := aotCheckSource(p)
	if err != nil {
		return nil
	}
	result := islandSignalTypesFromChecked(checked, component)
	if signalTypesComplete(result) {
		return result
	}
	if resolved, err := checkIslandSource(p, true); err == nil {
		if more := islandSignalTypesFromChecked(resolved, component); signalTypesComplete(more) {
			return more
		}
	}
	return result
}

func signalTypesComplete(m map[string]types.Type) bool {
	if len(m) == 0 {
		return false
	}
	for _, typ := range m {
		if invalidIslandMapType(typ) {
			return false
		}
	}
	return true
}

func islandSignalTypesFromChecked(checked *aotCheckedSource, component string) map[string]types.Type {
	if checked == nil || checked.info == nil || checked.file == nil {
		return nil
	}
	var fn *ast.FuncDecl
	for _, decl := range checked.file.Decls {
		if candidate, ok := decl.(*ast.FuncDecl); ok && candidate.Recv == nil && candidate.Name.Name == component {
			fn = candidate
			break
		}
	}
	if fn == nil || fn.Body == nil {
		return nil
	}
	result := map[string]types.Type{}
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		switch stmt := n.(type) {
		case *ast.AssignStmt:
			if len(stmt.Lhs) != len(stmt.Rhs) {
				return true
			}
			for i, rhs := range stmt.Rhs {
				name, ok := stmt.Lhs[i].(*ast.Ident)
				if !ok {
					continue
				}
				if typ := signalCallValueType(checked.info, rhs); typ != nil {
					result[name.Name] = typ
				}
			}
		case *ast.ValueSpec:
			if len(stmt.Names) != len(stmt.Values) {
				return true
			}
			for i, rhs := range stmt.Values {
				if stmt.Names[i] == nil {
					continue
				}
				if typ := signalCallValueType(checked.info, rhs); typ != nil {
					result[stmt.Names[i].Name] = typ
				}
			}
		}
		return true
	})
	return result
}

func signalCallValueType(info *types.Info, rhs ast.Expr) types.Type {
	call, isCall := rhs.(*ast.CallExpr)
	if !isCall {
		return nil
	}
	ptr, ok := types.Unalias(info.TypeOf(call)).(*types.Pointer)
	if !ok {
		return nil
	}
	named, ok := types.Unalias(ptr.Elem()).(*types.Named)
	if !ok || named.Obj().Name() != "Signal" || named.TypeArgs().Len() != 1 {
		return nil
	}
	return named.TypeArgs().At(0)
}

// completeSignalZero fills the struct initializer at root with the typed Go
// zero value of every field the authored literal leaves out. Without this, a
// field read before the first Set finds no key and the VM answers with its
// untyped zero, which renders as "0" for strings and bools.
func (l *islandLowerer) completeSignalZero(root program.ExprID, sig SignalInfo) error {
	if l.src == nil || l.src.Dir == "" || int(root) >= len(l.dst.Exprs) {
		return nil
	}
	e := l.dst.Exprs[root]
	if e.Op != program.OpComposite || !strings.HasPrefix(e.Value, "struct:") {
		return nil
	}
	if !l.signalTypesResolved {
		l.signalTypes = islandSignalValueTypes(l.src, l.dst.Name)
		l.signalTypesResolved = true
	}
	typ := l.signalTypes[sig.Local]
	if typ == nil || invalidIslandMapType(typ) {
		return nil
	}
	return l.completeStructZero(root, typ, 0)
}

func (l *islandLowerer) completeStructZero(id program.ExprID, typ types.Type, depth int) error {
	st, ok := types.Unalias(typ).Underlying().(*types.Struct)
	if !ok || depth > maxSignalZeroDepth {
		return nil
	}
	given := map[string]program.ExprID{}
	e := l.dst.Exprs[id]
	for i := 0; i+1 < len(e.Operands); i += 2 {
		if key := l.dst.Exprs[e.Operands[i]]; key.Op == program.OpLitString {
			given[key.Value] = e.Operands[i+1]
		}
	}
	var added []program.ExprID
	for i := 0; i < st.NumFields(); i++ {
		field := st.Field(i)
		if field.Embedded() || field.Name() == "_" {
			continue
		}
		if value, present := given[field.Name()]; present {
			if err := l.completeStructZero(value, field.Type(), depth+1); err != nil {
				return err
			}
			continue
		}
		zero, ok, err := l.zeroExpr(field.Type(), depth+1)
		if err != nil {
			return err
		}
		if !ok {
			continue
		}
		key, err := l.addExprDirect(program.Expr{Op: program.OpLitString, Value: field.Name(), Type: program.TypeString})
		if err != nil {
			return err
		}
		added = append(added, key, zero)
	}
	if len(added) != 0 {
		operands := append(append([]program.ExprID(nil), e.Operands...), added...)
		l.dst.Exprs[id].Operands = operands
	}
	return nil
}

// zeroExpr emits the typed Go zero value of typ. It reports false for types
// the VM cannot hold as a zero scalar or empty collection (pointers,
// interfaces, functions, channels, arrays).
func (l *islandLowerer) zeroExpr(typ types.Type, depth int) (program.ExprID, bool, error) {
	var expr program.Expr
	switch t := types.Unalias(typ).Underlying().(type) {
	case *types.Basic:
		switch {
		case t.Info()&types.IsString != 0:
			expr = program.Expr{Op: program.OpLitString, Value: "", Type: program.TypeString}
		case t.Info()&types.IsBoolean != 0:
			expr = program.Expr{Op: program.OpLitBool, Value: "false", Type: program.TypeBool}
		case t.Info()&types.IsInteger != 0:
			expr = program.Expr{Op: program.OpLitInt, Value: strconv.Itoa(0), Type: program.TypeInt}
		case t.Info()&types.IsFloat != 0:
			expr = program.Expr{Op: program.OpLitFloat, Value: "0", Type: program.TypeFloat}
		default:
			return 0, false, nil
		}
	case *types.Slice:
		expr = program.Expr{Op: program.OpComposite, Value: "slice", Type: program.TypeAny}
	case *types.Map:
		expr = program.Expr{Op: program.OpComposite, Value: "map", Type: program.TypeAny}
	case *types.Struct:
		if depth > maxSignalZeroDepth {
			return 0, false, nil
		}
		expr = program.Expr{Op: program.OpComposite, Value: "struct:" + types.TypeString(typ, func(*types.Package) string { return "" }), Type: program.TypeAny}
		id, err := l.addExprDirect(expr)
		if err != nil {
			return 0, false, err
		}
		if err := l.completeStructZero(id, typ, depth); err != nil {
			return 0, false, err
		}
		return id, true, nil
	default:
		return 0, false, nil
	}
	id, err := l.addExprDirect(expr)
	return id, err == nil, err
}
