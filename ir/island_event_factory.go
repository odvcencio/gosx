//go:build !tinygo

package ir

import (
	"fmt"
	"go/ast"
	"go/constant"
	"go/parser"
	"go/token"
	"math"
	"strconv"
	"strings"

	gotreesitter "github.com/odvcencio/gotreesitter"
)

// eventFactory is func(param T) func() { ... } with a single return,
// where T is string, bool, int, int64 or float64.
type eventFactory struct {
	src       string
	paramType string
	stmts     [][2]int // byte ranges into src, one per inner-body statement
	spans     [][2]int // byte ranges of param-bound value idents in src
	bound     map[string]string
}

// factoryResult reports whether rightExpr's result node is a function type,
// allowing a parenthesized `(func())`.
func (l *lowerer) factoryResult(rightExpr *gotreesitter.Node) bool {
	result := l.childByField(rightExpr, "result")
	if result == nil {
		return false
	}
	if l.nodeType(result) == "function_type" {
		return true
	}
	text := strings.TrimSpace(l.text(result))
	return strings.HasPrefix(strings.TrimSpace(strings.TrimPrefix(text, "(")), "func(")
}

func parseEventFactory(rightExpr *gotreesitter.Node, l *lowerer, lex *LexicalScope) (*eventFactory, bool) {
	src := "package p\nvar __factory = " + strings.TrimSpace(l.text(rightExpr)) + "\n"
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "factory.go", src, 0)
	if err != nil || len(file.Decls) != 1 {
		return nil, false
	}
	gen, ok := file.Decls[0].(*ast.GenDecl)
	if !ok || len(gen.Specs) != 1 {
		return nil, false
	}
	spec, ok := gen.Specs[0].(*ast.ValueSpec)
	if !ok || len(spec.Values) != 1 {
		return nil, false
	}
	outer, ok := ast.Unparen(spec.Values[0]).(*ast.FuncLit)
	if !ok || outer.Type == nil || outer.Body == nil {
		return nil, false
	}
	// Exactly one named, non-blank parameter of a supported scalar type.
	if outer.Type.Params == nil || len(outer.Type.Params.List) != 1 {
		return nil, false
	}
	field := outer.Type.Params.List[0]
	if len(field.Names) != 1 || field.Names[0].Name == "_" || field.Names[0].Name == "" {
		return nil, false
	}
	idType, ok := field.Type.(*ast.Ident)
	if !ok {
		return nil, false
	}
	switch idType.Name {
	case "string", "bool", "int", "int64", "float64":
	default:
		return nil, false
	}
	if l.scalarTypeShadows[idType.Name] || (lex != nil && lex.Shadows(idType.Name)) {
		return nil, false
	}
	paramType := idType.Name
	param := field.Names[0]
	if param.Obj == nil {
		return nil, false
	}
	// Exactly one unnamed result: func() with no params or results.
	if outer.Type.Results == nil || len(outer.Type.Results.List) != 1 ||
		len(outer.Type.Results.List[0].Names) != 0 {
		return nil, false
	}
	resType, ok := outer.Type.Results.List[0].Type.(*ast.FuncType)
	if !ok || !emptyFieldList(resType.Params) || !emptyFieldList(resType.Results) {
		return nil, false
	}
	// Body: single return of a zero-arg/no-result func literal.
	if len(outer.Body.List) != 1 {
		return nil, false
	}
	ret, ok := outer.Body.List[0].(*ast.ReturnStmt)
	if !ok || len(ret.Results) != 1 {
		return nil, false
	}
	inner, ok := ast.Unparen(ret.Results[0]).(*ast.FuncLit)
	if !ok || inner.Body == nil || inner.Type == nil ||
		!emptyFieldList(inner.Type.Params) || !emptyFieldList(inner.Type.Results) {
		return nil, false
	}
	f := &eventFactory{src: src, paramType: paramType, bound: make(map[string]string)}
	offset := func(p token.Pos) int { return fset.PositionFor(p, false).Offset }
	for _, stmt := range inner.Body.List {
		f.stmts = append(f.stmts, [2]int{offset(stmt.Pos()), offset(stmt.End())})
	}
	// Collect param-bound idents. go/parser binds struct-literal field
	// keys (Request{View: View}) to the param too, so a key in a struct
	// (non-map) composite literal must not be replaced — only its value.
	// Map-literal keys are ordinary expressions and are replaced.
	// Selector names are never bound (Obj == nil), so no filtering needed.
	ast.PreorderStack(inner.Body, nil, func(n ast.Node, stack []ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok && id.Obj == param.Obj && !isStructKey(stack, id) {
			f.spans = append(f.spans, [2]int{offset(id.Pos()), offset(id.End())})
		}
		return true
	})
	return f, true
}

func emptyFieldList(fl *ast.FieldList) bool { return fl == nil || len(fl.List) == 0 }

// isStructKey reports whether id is the immediate key of a KeyValueExpr in
// a composite literal whose type is not an explicit map type. Stack excludes
// id, so the parent is last and the grandparent second-last.
func isStructKey(stack []ast.Node, id *ast.Ident) bool {
	if len(stack) < 2 {
		return false
	}
	kv, ok := stack[len(stack)-1].(*ast.KeyValueExpr)
	if !ok || kv.Key != id {
		return false
	}
	cl, ok := stack[len(stack)-2].(*ast.CompositeLit)
	if !ok {
		return false
	}
	_, isMap := cl.Type.(*ast.MapType)
	return !isMap
}

// typedLiteralArg returns a canonical literal for expr as a factory
// argument of paramType. It is used as the bound key and as the
// specialization replacement. Only literals are accepted: strings via
// strconv, unshadowed true/false, and numeric literals optionally
// parenthesized and/or singly signed.
func typedLiteralArg(expr ast.Expr, paramType string, lex *LexicalScope) (string, bool) {
	expr = ast.Unparen(expr)
	switch paramType {
	case "string":
		lit, ok := expr.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return "", false
		}
		decoded, err := strconv.Unquote(lit.Value)
		if err != nil {
			return "", false
		}
		return strconv.Quote(decoded), true
	case "bool":
		id, ok := expr.(*ast.Ident)
		if !ok || (id.Name != "true" && id.Name != "false") {
			return "", false
		}
		if lex != nil && lex.Shadows(id.Name) {
			return "", false
		}
		return id.Name, true
	case "int", "int64", "float64":
		return numericLiteralArg(expr, paramType)
	}
	return "", false
}

func numericLiteralArg(expr ast.Expr, paramType string) (string, bool) {
	var op token.Token
	if u, ok := expr.(*ast.UnaryExpr); ok {
		if u.Op != token.ADD && u.Op != token.SUB {
			return "", false
		}
		op = u.Op
		expr = ast.Unparen(u.X)
	}
	lit, ok := expr.(*ast.BasicLit)
	if !ok || (lit.Kind != token.INT && lit.Kind != token.FLOAT) {
		return "", false
	}
	val := constant.MakeFromLiteral(lit.Value, lit.Kind, 0)
	if val.Kind() == constant.Unknown {
		return "", false
	}
	if op != 0 {
		val = constant.UnaryOp(op, val, 0)
		if val.Kind() == constant.Unknown {
			return "", false
		}
	}
	switch paramType {
	case "float64":
		f, _ := constant.Float64Val(val)
		if math.IsInf(f, 0) || math.IsNaN(f) {
			return "", false
		}
		if f == 0 {
			f = 0 // normalize -0
		}
		s := strconv.FormatFloat(f, 'g', -1, 64)
		if !strings.ContainsAny(s, ".eE") {
			s += ".0"
		}
		return s, true
	default: // int, int64: exact signed 64-bit. ToInt rejects fractional values; Int64Val rejects overflow.
		intVal := constant.ToInt(val)
		if intVal.Kind() == constant.Unknown {
			return "", false
		}
		v, exact := constant.Int64Val(intVal)
		if !exact {
			return "", false
		}
		return strconv.FormatInt(v, 10), true
	}
}

// specialize returns the inner statements with param references replaced
// by canonical (a safe Go literal produced by typedLiteralArg). One
// linear pass: spans are in source order, consumed with a cursor.
func (f *eventFactory) specialize(canonical string) []string {
	replacement := canonical
	// Parenthesize a negative replacement once so an adjacent unary
	// minus (`-param`) cannot merge into `--`.
	if strings.HasPrefix(canonical, "-") {
		replacement = "(" + canonical + ")"
	}
	stmts := make([]string, 0, len(f.stmts))
	si := 0
	for _, r := range f.stmts {
		var b strings.Builder
		b.Grow(r[1] - r[0])
		pos := r[0]
		for si < len(f.spans) && f.spans[si][1] <= r[1] {
			s := f.spans[si]
			si++
			if s[0] < pos {
				continue
			}
			b.WriteString(f.src[pos:s[0]])
			b.WriteString(replacement)
			pos = s[1]
		}
		b.WriteString(f.src[pos:r[1]])
		stmts = append(stmts, strings.TrimSpace(b.String()))
	}
	return stmts
}

func (l *lowerer) expandEventFactoryCalls(rootID NodeID, scope *ComponentScope, lex *LexicalScope) {
	if len(l.eventFactories) == 0 || l.prog == nil {
		return
	}
	var walk func(id NodeID)
	walk = func(id NodeID) {
		if int(id) < 0 || int(id) >= len(l.prog.Nodes) {
			return
		}
		node := &l.prog.Nodes[id]
		if node.Kind == NodeElement {
			l.expandFactoryAttrs(node, scope, lex)
		}
		for _, child := range node.Children {
			walk(child)
		}
		for _, slot := range sortedNodeSlotNames(node.Slots) {
			walk(node.Slots[slot])
		}
	}
	walk(rootID)
}

func (l *lowerer) expandFactoryAttrs(node *Node, scope *ComponentScope, lex *LexicalScope) {
	for i := range node.Attrs {
		attr := &node.Attrs[i]
		if !attr.IsEvent || attr.Kind != AttrExpr || attr.InlineHandler != nil {
			continue
		}
		if token.IsIdentifier(strings.TrimSpace(attr.Expr)) && l.eventFactories[strings.TrimSpace(attr.Expr)] == nil {
			continue // bare unrelated name
		}
		expr, err := parser.ParseExpr(attr.Expr)
		if err != nil {
			// On a parse error, recover the callee so a malformed call
			// of a known factory (e.g. choose(1e)) is diagnosed.
			if name, _, found := strings.Cut(attr.Expr, "("); found {
				if name = strings.TrimSpace(name); l.eventFactories[name] != nil {
					l.errs = append(l.errs, Diagnostic{Span: attr.Span, Message: fmt.Sprintf("event handler factory %q must be called with exactly one %s literal argument: %v", name, l.eventFactories[name].paramType, err)})
				}
			}
			continue
		}
		invalid := func(name string) {
			l.errs = append(l.errs, Diagnostic{Span: attr.Span, Message: fmt.Sprintf("event handler factory %q must be called with exactly one %s literal argument", name, l.eventFactories[name].paramType)})
		}
		switch e := ast.Unparen(expr).(type) {
		case *ast.Ident:
			if l.eventFactories[e.Name] != nil {
				invalid(e.Name)
			}
		case *ast.CallExpr:
			fn, ok := ast.Unparen(e.Fun).(*ast.Ident)
			if !ok {
				continue
			}
			factory := l.eventFactories[fn.Name]
			if factory == nil {
				continue
			}
			if e.Ellipsis.IsValid() || len(e.Args) != 1 {
				invalid(fn.Name)
				continue
			}
			canonical, ok := typedLiteralArg(e.Args[0], factory.paramType, lex)
			if !ok {
				invalid(fn.Name)
				continue
			}
			handlerName, seen := factory.bound[canonical]
			if !seen {
				// Name specializations "<factory>:<n>" so transpile can map them back to the
				// declared factory in Go source (colon cannot collide with authored names).
				handlerName = fmt.Sprintf("%s:%d", fn.Name, len(scope.Handlers))
				factory.bound[canonical] = handlerName
				scope.Handlers = append(scope.Handlers, HandlerInfo{Name: handlerName, Statements: factory.specialize(canonical)})
			}
			attr.Expr = handlerName
		}
	}
}
