package typeoracle

import (
	"fmt"
	"go/ast"
	"go/constant"
	"go/parser"
	"go/token"
	"go/types"
	"strconv"
)

// Field is one exported fact about a struct field: its name and its
// resolved go/types.Type. FieldSet reports Field values in declaration
// order, matching types.Struct's own field order.
type Field struct {
	Name string
	Type types.Type
}

// LookupType resolves name as a package-scope type declared somewhere in
// Session's checked files — a props struct, a sibling .go file's type, or
// any other package-level type declaration. It reports ok=false for an
// unknown name or for a Session with no checked Package (see Session's own
// doc comment for when that happens).
func (s *Session) LookupType(name string) (types.Type, bool) {
	if s == nil || s.Package == nil {
		return nil, false
	}
	obj := s.Package.Scope().Lookup(name)
	if obj == nil {
		return nil, false
	}
	typeName, ok := obj.(*types.TypeName)
	if !ok {
		return nil, false
	}
	return typeName.Type(), true
}

// PropsType resolves component's declared props struct type — the same
// name ir.Component.PropsType records for it (Session.Files carries the
// compiled *ir.Program this reads from) — and reports its field set. It
// reports ok=false when component names no known strict component, when
// that component declares no props type, or when the named type does not
// resolve to a struct (should not happen for a props type the strict
// syntax gate already accepted, but query methods never panic on an
// unexpected shape).
func (s *Session) PropsType(component string) (*types.Struct, bool) {
	if s == nil {
		return nil, false
	}
	name, ok := s.componentProps[component]
	if !ok {
		return nil, false
	}
	return s.StructType(name)
}

// StructType resolves typeName to its underlying *types.Struct. It reports
// ok=false when typeName is unknown or does not resolve to a struct.
func (s *Session) StructType(typeName string) (*types.Struct, bool) {
	typ, ok := s.LookupType(typeName)
	if !ok {
		return nil, false
	}
	structType, ok := typ.Underlying().(*types.Struct)
	if !ok {
		return nil, false
	}
	return structType, true
}

// FieldSet resolves typeName's field set, in declaration order. It reports
// ok=false under the same conditions as StructType.
func (s *Session) FieldSet(typeName string) ([]Field, bool) {
	structType, ok := s.StructType(typeName)
	if !ok {
		return nil, false
	}
	fields := make([]Field, structType.NumFields())
	for i := range fields {
		v := structType.Field(i)
		fields[i] = Field{Name: v.Name(), Type: v.Type()}
	}
	return fields, true
}

// FieldType resolves one field of typeName. It reports ok=false when
// typeName is unknown, is not a struct, or has no field named field.
func (s *Session) FieldType(typeName, field string) (types.Type, bool) {
	structType, ok := s.StructType(typeName)
	if !ok {
		return nil, false
	}
	for i := 0; i < structType.NumFields(); i++ {
		v := structType.Field(i)
		if v.Name() == field {
			return v.Type(), true
		}
	}
	return nil, false
}

// EvalExpr type-checks the standalone Go expression source against
// Session's checked package scope and returns its resolved type. It is a
// thin wrapper over go/types.CheckExpr, so exprSrc may reference any
// package-scope declaration (a type, a const, a func) but not a local
// variable — there is no enclosing function body for a package-scope
// evaluation to place one in. That covers the intended use (does a literal,
// a const, or a reference to another package-level value assign to a given
// field's type), not general expression evaluation inside a component body.
func (s *Session) EvalExpr(exprSrc string) (types.Type, error) {
	tv, err := s.evalExpr(exprSrc)
	if err != nil {
		return nil, err
	}
	return tv.Type, nil
}

func (s *Session) evalExpr(exprSrc string) (types.TypeAndValue, error) {
	if s == nil || s.Package == nil {
		return types.TypeAndValue{}, fmt.Errorf("typeoracle: no checked package to evaluate %q against", exprSrc)
	}
	// Parsed against s.Fset itself, not a fresh FileSet: go/types.CheckExpr
	// resolves expr's own token.Pos values against the fset it is given,
	// and go/token.Pos values are base-offset integers scoped to whichever
	// FileSet registered them. Parsing expr into a different, freshly
	// created FileSet and then handing s.Fset to CheckExpr would leave
	// expr's positions resolving against whatever unrelated .gsx or
	// sibling .go file happens to occupy the same offset range in s.Fset —
	// wrong-file, wrong-line output from anything that later formats
	// expr's position, not a compile failure, so it would stay invisible
	// until something did.
	expr, err := parser.ParseExprFrom(s.Fset, "<typeoracle expression>", exprSrc, 0)
	if err != nil {
		return types.TypeAndValue{}, fmt.Errorf("typeoracle: parse expression %q: %w", exprSrc, err)
	}
	info := &types.Info{Types: make(map[ast.Expr]types.TypeAndValue)}
	if err := types.CheckExpr(s.Fset, s.Package, token.NoPos, expr, info); err != nil {
		return types.TypeAndValue{}, err
	}
	tv, ok := info.Types[expr]
	if !ok {
		return types.TypeAndValue{}, fmt.Errorf("typeoracle: expression %q produced no type", exprSrc)
	}
	return tv, nil
}

// AssignableToField reports whether the Go expression exprSrc's type is
// assignable to typeName's named field — the query API's answer to "can
// this value fill this props field" (the package doc's own example query).
// The bool return is meaningless when err != nil (exprSrc failed to parse
// or type-check, or the field does not exist).
func (s *Session) AssignableToField(exprSrc, typeName, field string) (bool, error) {
	fieldType, ok := s.FieldType(typeName, field)
	if !ok {
		return false, fmt.Errorf("typeoracle: %s has no field %s", typeName, field)
	}
	tv, err := s.evalExpr(exprSrc)
	if err != nil {
		return false, err
	}
	if !types.AssignableTo(tv.Type, fieldType) {
		return false, nil
	}
	// go/types.AssignableTo is type-level only: an untyped constant such
	// as 256 is assignable to uint8 as a type, but the assignment does
	// not compile because the value is not representable. Constant
	// values must also fit the destination (see EvalExpr's note that
	// CheckExpr ignores assignment context).
	if tv.Value != nil {
		return constFitsField(tv.Value, fieldType), nil
	}
	return true, nil
}

// constFitsField reports whether constant value v is representable by
// target, restricting (never widening) the type-level assignability
// answer for the basic kinds where overflow is possible.
func constFitsField(v constant.Value, target types.Type) bool {
	basic, ok := target.Underlying().(*types.Basic)
	if !ok {
		return true
	}
	info := basic.Info()
	switch {
	case info&types.IsBoolean != 0:
		return v.Kind() == constant.Bool
	case info&types.IsString != 0:
		return v.Kind() == constant.String
	case info&types.IsInteger != 0:
		iv := v
		if iv.Kind() == constant.Float {
			iv = constant.ToInt(iv)
			if !constant.Compare(v, token.EQL, iv) {
				return false
			}
		}
		if iv.Kind() != constant.Int {
			return false
		}
		if info&types.IsUnsigned != 0 {
			if constant.Sign(iv) < 0 {
				return false
			}
			max := constant.MakeUint64(^uint64(0))
			switch basic.Kind() {
			case types.Uint8:
				max = constant.MakeUint64(1<<8 - 1)
			case types.Uint16:
				max = constant.MakeUint64(1<<16 - 1)
			case types.Uint32:
				max = constant.MakeUint64(1<<32 - 1)
			case types.Uint:
				if strconv.IntSize == 32 {
					max = constant.MakeUint64(1<<32 - 1)
				}
			}
			return constant.Compare(iv, token.LEQ, max)
		}
		var min, max constant.Value
		switch basic.Kind() {
		case types.Int8:
			min, max = constant.MakeInt64(-1<<7), constant.MakeInt64(1<<7-1)
		case types.Int16:
			min, max = constant.MakeInt64(-1<<15), constant.MakeInt64(1<<15-1)
		case types.Int32:
			min, max = constant.MakeInt64(-1<<31), constant.MakeInt64(1<<31-1)
		case types.Int:
			if strconv.IntSize == 32 {
				min, max = constant.MakeInt64(-1<<31), constant.MakeInt64(1<<31-1)
			} else {
				min, max = constant.MakeInt64(-1<<63), constant.MakeInt64(1<<63-1)
			}
		default:
			return true
		}
		return constant.Compare(iv, token.GEQ, min) && constant.Compare(iv, token.LEQ, max)
	case info&types.IsFloat != 0:
		return v.Kind() == constant.Int || v.Kind() == constant.Float
	case info&types.IsComplex != 0:
		return v.Kind() == constant.Int || v.Kind() == constant.Float || v.Kind() == constant.Complex
	default:
		return true
	}
}
