// Composite literal lowering. Adds `*ast.CompositeLit`
// support to expression lowering: struct, slice, and map literals all
// become OpComposite expressions whose operand pairs are
// (keyExpr, valueExpr) per the encoding documented on
// program.OpComposite.
//
// The lowerer builds a package-wide struct type registry before lowering
// function bodies so it can map positional struct literals like
// `vec2{x, y}` to their named-field equivalent (`{X:x, Y:y}`) without
// requiring the author to spell the names. Named literals
// (`vec2{X:x, Y:y}`) skip the registry lookup entirely.
//
// Slice and map literals don't need the registry; their keys are
// either positional integer indices (slice) or per-pair key
// expressions (map).
//
// Nested composites (`[]Node{Node{ID:"a"}, Node{ID:"b"}}`) recurse
// through the same lowerExpr path. Elided element types
// (`[]Node{{ID:"a"}}`) are deferred; they're rare in the current
// fixture set (graph_surface.go uses the explicit form everywhere).

package golower

import (
	"fmt"
	"go/ast"
	"go/token"
	"strconv"

	"m31labs.dev/gosx/island/program"
)

// structTypeInfo records the ordered field names of a struct declared
// somewhere in the source file. Positional composite literals look up
// the entry by type name to recover field names.
type structTypeInfo struct {
	// fields is the ordered list of (field name, count) entries — a
	// single declaration like `struct{ X, Y float64 }` contributes
	// two entries ("X", "Y") in declaration order so positional
	// literals map left-to-right.
	fields []string
}

// scanStructTypes walks the file's top-level type declarations and
// populates ctx.structs with one entry per struct TypeSpec. Non-struct
// type declarations are ignored. Called once at the head of
// LowerASTFile so positional struct-literal lowering has the field
// names ready when expression lowering needs them.
func (c *lowerCtx) scanStructTypes(file *ast.File) {
	if c.structs == nil {
		c.structs = map[string]structTypeInfo{}
	}
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok {
			continue
		}
		for _, spec := range gen.Specs {
			ts, ok := spec.(*ast.TypeSpec)
			if !ok {
				continue
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok {
				continue
			}
			c.structs[ts.Name.Name] = structInfoFromAST(st)
		}
	}
}

// structInfoFromAST flattens a Go struct type's field list into the
// positional name list OpComposite needs. Embedded fields are ignored
// (they would require an EmbeddedFieldName lookup, which the
// supported subset doesn't claim to handle).
func structInfoFromAST(st *ast.StructType) structTypeInfo {
	var fields []string
	if st == nil || st.Fields == nil {
		return structTypeInfo{}
	}
	for _, field := range st.Fields.List {
		for _, name := range field.Names {
			fields = append(fields, name.Name)
		}
	}
	return structTypeInfo{fields: fields}
}

// lowerCompositeLit dispatches the three shapes of *ast.CompositeLit
// (struct, slice, map) by inspecting the literal's Type expression.
// Element-type elision is rejected with a clear issue pointing at the
// escape hatch — the supported subset requires explicit element types.
func (c *lowerCtx) lowerCompositeLit(lit *ast.CompositeLit) program.ExprID {
	switch t := lit.Type.(type) {
	case *ast.Ident:
		// `Name{ ... }` — named struct literal.
		return c.lowerStructLit(t.Name, lit)
	case *ast.SelectorExpr:
		if pkg, ok := t.X.(*ast.Ident); ok {
			return c.lowerStructLit(pkg.Name+"."+t.Sel.Name, lit)
		}
		c.addIssue(lit, "qualified composite type must use a package identifier", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
	case *ast.ArrayType:
		// `[]T{ ... }` — slice or array literal.
		return c.lowerSliceLit(lit)
	case *ast.MapType:
		// `map[K]V{ ... }` — map literal.
		return c.lowerMapLit(lit)
	case nil:
		c.addIssue(lit, "elided composite-literal element type is not supported in the Y.A subset", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
	default:
		c.addIssue(lit, fmt.Sprintf("unsupported composite literal type %T", lit.Type), escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
	}
}

// lowerStructLit handles both named-form (`Node{ID: id, Pos: pos}`)
// and positional-form (`vec2{x, y}`) struct literals. The named form
// uses the explicit keys directly; the positional form looks the type
// up in the registry built by scanStructTypes and zips the element
// list against the field list.
func (c *lowerCtx) lowerStructLit(typeName string, lit *ast.CompositeLit) program.ExprID {
	operands := make([]program.ExprID, 0, len(lit.Elts)*2)

	for i, el := range lit.Elts {
		if kv, ok := el.(*ast.KeyValueExpr); ok {
			keyName, ok := identName(kv.Key)
			if !ok {
				c.addIssue(kv, "struct literal key must be a simple identifier (field name)", escapeHatchSuggestion)
				continue
			}
			keyID := c.addExpr(program.Expr{Op: program.OpLitString, Value: keyName, Type: program.TypeString})
			valueID := c.lowerExpr(kv.Value)
			operands = append(operands, keyID, valueID)
			continue
		}

		// Positional element — look up the i-th field name in the type
		// registry. Missing entries surface a clear issue rather than
		// silently emitting an empty key (which would alias every
		// positional struct under "").
		info, ok := c.structs[typeName]
		if !ok || i >= len(info.fields) {
			c.addIssue(el, fmt.Sprintf("positional struct literal needs known field layout for %q (field %d)", typeName, i), escapeHatchSuggestion)
			continue
		}
		keyID := c.addExpr(program.Expr{Op: program.OpLitString, Value: info.fields[i], Type: program.TypeString})
		valueID := c.lowerExpr(el)
		operands = append(operands, keyID, valueID)
	}

	return c.addExpr(program.Expr{
		Op:       program.OpComposite,
		Value:    "struct:" + typeName,
		Operands: operands,
	})
}

// lowerSliceLit emits an OpComposite slice — operands are pairs of
// (index literal, lowered element) in ascending index order. The VM
// materializes one item per pair in operand order, so positions the
// author omitted (an explicit index past the previous element, or
// the tail of a fixed-size array) are filled with the element type's
// zero value, and a declared array length is preserved.
func (c *lowerCtx) lowerSliceLit(lit *ast.CompositeLit) program.ExprID {
	declaredLen := -1
	var eltType ast.Expr
	if at, ok := lit.Type.(*ast.ArrayType); ok {
		eltType = at.Elt
		if at.Len != nil {
			n, ok := constIntValue(at.Len)
			if !ok || n < 0 {
				c.addIssue(lit, "array literal length must be a non-negative constant integer", escapeHatchSuggestion)
				return c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
			}
			declaredLen = n
		}
	}

	// Resolve every element's effective index first (Go: an element
	// without an explicit key takes the previous index + 1), so the
	// emitted pairs can be ordered by index with zero-filled gaps.
	elements := make(map[int]ast.Expr)
	maxIdx := -1
	next := 0
	for _, el := range lit.Elts {
		idx := next
		value := el
		if kv, ok := el.(*ast.KeyValueExpr); ok {
			keyIdx, ok := constIntValue(kv.Key)
			if !ok || keyIdx < 0 {
				c.addIssue(kv, "slice/array literal index must be a non-negative constant integer", escapeHatchSuggestion)
				continue
			}
			idx = keyIdx
			value = kv.Value
		}
		if declaredLen >= 0 && idx >= declaredLen {
			c.addIssue(el, "slice/array literal index out of range for declared length", escapeHatchSuggestion)
			continue
		}
		if _, dup := elements[idx]; dup {
			c.addIssue(el, "duplicate slice/array literal index", escapeHatchSuggestion)
			continue
		}
		elements[idx] = value
		if idx > maxIdx {
			maxIdx = idx
		}
		next = idx + 1
	}

	total := declaredLen
	if total < 0 {
		total = maxIdx + 1
	}
	operands := make([]program.ExprID, 0, total*2)
	for idx := 0; idx < total; idx++ {
		keyID := c.addExpr(program.Expr{
			Op:    program.OpLitInt,
			Value: fmt.Sprintf("%d", idx),
			Type:  program.TypeInt,
		})
		var valueID program.ExprID
		if value, ok := elements[idx]; ok {
			valueID = c.lowerExpr(value)
		} else {
			valueID = c.zeroForCompositeType(eltType)
		}
		operands = append(operands, keyID, valueID)
	}
	return c.addExpr(program.Expr{
		Op:       program.OpComposite,
		Value:    "slice",
		Operands: operands,
	})
}

// zeroForCompositeType emits the zero value for a slice/array element
// type: a struct zero for registered structs, an empty collection
// for slice/map elements, and the scalar zero otherwise.
func (c *lowerCtx) zeroForCompositeType(t ast.Expr) program.ExprID {
	if id, ok := c.zeroInitForType(t); ok {
		return id
	}
	switch t.(type) {
	case *ast.MapType:
		return c.addExpr(program.Expr{Op: program.OpMake, Value: "map"})
	case *ast.ArrayType:
		at := t.(*ast.ArrayType)
		if at.Len == nil {
			zero := c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
			return c.addExpr(program.Expr{Op: program.OpMake, Value: "slice", Operands: []program.ExprID{zero}})
		}
		n, ok := constIntValue(at.Len)
		if !ok || n < 0 {
			return c.addExpr(zeroValueExpr(program.TypeAny))
		}
		operands := make([]program.ExprID, 0, n*2)
		for i := 0; i < n; i++ {
			operands = append(operands,
				c.addExpr(program.Expr{Op: program.OpLitInt, Value: fmt.Sprintf("%d", i), Type: program.TypeInt}),
				c.zeroForCompositeType(at.Elt))
		}
		return c.addExpr(program.Expr{Op: program.OpComposite, Value: "slice", Operands: operands})
	}
	return c.addExpr(zeroValueExpr(goExprType(t)))
}

// constIntValue evaluates a constant integer literal expression (the
// only shapes the parser produces for array lengths and explicit
// slice indices that this subset supports).
func constIntValue(e ast.Expr) (int, bool) {
	switch ex := e.(type) {
	case *ast.BasicLit:
		if ex.Kind != token.INT {
			return 0, false
		}
		n, err := strconv.ParseInt(ex.Value, 0, 64)
		if err != nil {
			return 0, false
		}
		return int(n), true
	case *ast.ParenExpr:
		return constIntValue(ex.X)
	case *ast.UnaryExpr:
		if ex.Op != token.SUB {
			return 0, false
		}
		n, ok := constIntValue(ex.X)
		return -n, ok
	}
	return 0, false
}

// lowerMapLit emits an OpComposite map — operands are arbitrary
// (key expr, value expr) pairs as written in source. Maps without
// KeyValueExpr elements are a parse error in Go, so the missing-key
// branch records an issue rather than silently dropping the element.
func (c *lowerCtx) lowerMapLit(lit *ast.CompositeLit) program.ExprID {
	operands := make([]program.ExprID, 0, len(lit.Elts)*2)
	for _, el := range lit.Elts {
		kv, ok := el.(*ast.KeyValueExpr)
		if !ok {
			c.addIssue(el, "map literal element must be a key:value pair", escapeHatchSuggestion)
			continue
		}
		keyID := c.lowerExpr(kv.Key)
		valueID := c.lowerExpr(kv.Value)
		operands = append(operands, keyID, valueID)
	}
	return c.addExpr(program.Expr{
		Op:       program.OpComposite,
		Value:    "map",
		Operands: operands,
	})
}
