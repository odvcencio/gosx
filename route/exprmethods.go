package route

import (
	"fmt"
	"go/ast"
	"log"
	"reflect"
	"sort"
	"strings"
	"sync"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/exprmethod"
	"m31labs.dev/gosx/internal/exprsem"
	"m31labs.dev/gosx/internal/exprvalue"
	"m31labs.dev/gosx/internal/filepolicy"
	"m31labs.dev/gosx/internal/gsxexpr"
)

// Built-in expression methods on ordinary pages. internal/exprmethod holds the
// behaviour the client VM shares; this file adapts it to Go values.
//
// A real Go method, struct field or map key of the same name always wins.

// lowerFileMethodCall lowers target.name(args...).
func lowerFileMethodCall(sel *ast.SelectorExpr, argExprs []ast.Expr) fileExprFunc {
	target := lowerFileExpr(sel.X)
	name := gsxexpr.SelectorName(sel.Sel.Name)
	args := lowerFileExprs(argExprs)
	method, builtin := exprmethod.Lookup(name)
	var predicate *filePredicate
	if builtin && method.Predicate && len(argExprs) == 1 {
		predicate = lowerFilePredicate(argExprs[0])
	}
	root := rootIdent(sel.X)
	return func(env fileRenderEnv) any {
		recv := target(env)
		member, ok := lookupMember(recv, name)
		if !ok && builtin {
			// Built-in names ignore case, so a type's own member does too.
			member, ok = lookupMemberFold(recv, name)
		}
		if ok {
			return env.call(name, member, args)
		}
		if recv == nil && root != "" && !env.isBound(root) {
			env.reportExpr(name, fmt.Sprintf("%s is not bound on this page, so %s() cannot run: a page cannot call Go packages; use a built-in method such as x.%s(), or compute the value in Load", root, name, name))
			return nil
		}
		if !builtin {
			if recv != nil {
				env.reportExpr(name, fmt.Sprintf("unknown method %s() on %T: it is neither a Go method or field nor a built-in expression method", name, recv))
			}
			return nil
		}
		if len(args) != method.Arity {
			env.reportExpr(name, fmt.Sprintf("built-in method %s() takes %d arguments, got %d", name, method.Arity, len(args)))
			return nil
		}
		if method.Predicate {
			return predicate.apply(method.Op, recv, env)
		}
		var argv [2]any
		for i, arg := range args {
			argv[i] = arg(env)
		}
		return callBuiltinMethod(method.Op, recv, argv)
	}
}

// lowerFileCall lowers name(args...), a call of a bound function.
func lowerFileCall(name string, fn fileExprFunc, args []fileExprFunc) fileExprFunc {
	pageFunc := pageFuncs[name]
	return func(env fileRenderEnv) any {
		value := fn(env)
		if value == nil && !env.isBound(name) {
			if pageFunc == nil {
				env.reportExpr(name, unboundCallMessage(name))
				return nil
			}
			value = pageFunc
		}
		if value == nil {
			return nil
		}
		return env.call(name, value, args)
	}
}

func unboundCallMessage(name string) string {
	switch name {
	case "string":
		return "string() is not available in a page; use x.ToString()"
	case "int", "int32", "int64":
		return name + "() is not available in a page; use x.ToInt()"
	case "float32", "float64":
		return name + "() is not available in a page; use x.ToFloat()"
	}
	return name + "() is not bound on this page; bind it in the page's module, or compute the value in Load"
}

// rootIdent is the name an access chain such as a.b[0].c starts from, or "".
func rootIdent(expr ast.Expr) string {
	switch node := expr.(type) {
	case *ast.Ident:
		if node.Name == "nil" || node.Name == "true" || node.Name == "false" {
			return ""
		}
		return node.Name
	case *ast.SelectorExpr:
		return rootIdent(node.X)
	case *ast.IndexExpr:
		return rootIdent(node.X)
	case *ast.ParenExpr:
		return rootIdent(node.X)
	case *ast.CallExpr:
		return rootIdent(node.Fun)
	}
	return ""
}

func (env fileRenderEnv) isBound(name string) bool {
	if _, ok := env.lookupValue(name); ok {
		return true
	}
	_, ok := env.funcs[name]
	return ok
}

// filePredicate is the per-element argument of map, filter and find.
type filePredicate struct {
	param string // closure parameter name, or ""
	body  fileExprFunc
}

// lowerFilePredicate accepts an expression over _item and _index, or a one
// parameter closure whose body is one expression. Islands accept the untyped
// form func(x){ return x }, which go/parser reads as a parameter of type x.
func lowerFilePredicate(expr ast.Expr) *filePredicate {
	lit, ok := expr.(*ast.FuncLit)
	if !ok {
		return &filePredicate{body: lowerFileExpr(expr)}
	}
	out := &filePredicate{body: nilFileExpr}
	params := lit.Type.Params.List
	if len(params) != 1 || len(params[0].Names) > 1 || len(lit.Body.List) != 1 {
		return out
	}
	if len(params[0].Names) == 1 {
		out.param = params[0].Names[0].Name
	} else if ident, ok := params[0].Type.(*ast.Ident); ok {
		out.param = ident.Name
	}
	switch stmt := lit.Body.List[0].(type) {
	case *ast.ReturnStmt:
		if len(stmt.Results) == 1 {
			out.body = lowerFileExpr(stmt.Results[0])
		}
	case *ast.ExprStmt:
		out.body = lowerFileExpr(stmt.X)
	}
	return out
}

func (p *filePredicate) eval(env fileRenderEnv, item any, index int) any {
	env = env.withValue("_item", item).withValue("_index", index)
	if p.param != "" {
		env = env.withValue(p.param, item)
	}
	return p.body(env)
}

func (p *filePredicate) apply(op exprmethod.Op, recv any, env fileRenderEnv) any {
	list, isList := listValue(recv)
	count := 0
	if isList {
		count = list.Len()
	}
	switch op {
	case exprmethod.Map:
		out := make([]any, count)
		for i := range out {
			out[i] = p.eval(env, list.Index(i).Interface(), i)
		}
		return out
	case exprmethod.Filter:
		if !isList {
			return []any{}
		}
		out := reflect.MakeSlice(reflect.SliceOf(list.Type().Elem()), 0, count)
		for i := range count {
			if truthy(p.eval(env, list.Index(i).Interface(), i)) {
				out = reflect.Append(out, list.Index(i))
			}
		}
		return out.Interface()
	default: // Find
		for i := range count {
			if item := list.Index(i).Interface(); truthy(p.eval(env, item, i)) {
				return item
			}
		}
		return nil
	}
}

// listValue reports the slice or array behind value.
func listValue(value any) (reflect.Value, bool) {
	rv, ok := indirectValueOf(value)
	if !ok || (rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array) {
		return reflect.Value{}, false
	}
	return rv, true
}

// methodText is the text of a string-like receiver. Other kinds have none, as
// in the VM.
func methodText(value any) string {
	if isStringLike(value) {
		return stringifyValue(value)
	}
	return ""
}

// methodString formats any value the way the VM prints it.
func methodString(value any, depth int) string {
	if isStringLike(value) {
		return stringifyValue(value)
	}
	if depth > 32 {
		return "..."
	}
	if list, ok := listValue(value); ok {
		parts := make([]string, list.Len())
		for i := range parts {
			parts[i] = methodString(list.Index(i).Interface(), depth+1)
		}
		return exprmethod.List(parts)
	}
	if rv, ok := indirectValueOf(value); ok && rv.Kind() == reflect.Map && rv.Type().Key().Kind() == reflect.String {
		keys := make([]string, 0, rv.Len())
		for _, key := range rv.MapKeys() {
			keys = append(keys, key.String())
		}
		sort.Strings(keys)
		values := make([]string, len(keys))
		for i, key := range keys {
			values[i] = methodString(rv.MapIndex(reflect.ValueOf(key).Convert(rv.Type().Key())).Interface(), depth+1)
		}
		return exprmethod.Object(keys, values)
	}
	return stringifyValue(value)
}

// toString concatenates a list of strings, as string([]rune) does, and formats
// anything else.
func toString(value any) string {
	if list, ok := listValue(value); ok && list.Len() > 0 {
		var b strings.Builder
		for i := range list.Len() {
			item := list.Index(i).Interface()
			if !isStringLike(item) {
				return methodString(value, 0)
			}
			b.WriteString(stringifyValue(item))
		}
		return b.String()
	}
	return methodString(value, 0)
}

func toInt(value any) int64 {
	switch s := exprvalue.Scalar(value); s.Kind {
	case exprsem.Int:
		return s.I
	case exprsem.Uint:
		return int64(s.U)
	case exprsem.Float:
		return int64(s.F)
	case exprsem.Bool:
		if s.B {
			return 1
		}
		return 0
	}
	return exprmethod.ParseInt(methodText(value))
}

func toFloat(value any) float64 {
	switch s := exprvalue.Scalar(value); s.Kind {
	case exprsem.Int, exprsem.Uint, exprsem.Float, exprsem.Bool:
		return exprsem.Number(s)
	}
	return exprmethod.ParseFloat(methodText(value))
}

func callBuiltinMethod(op exprmethod.Op, recv any, argv [2]any) any {
	switch op {
	case exprmethod.ToUpper:
		return exprmethod.Upper(methodText(recv))
	case exprmethod.ToLower:
		return exprmethod.Lower(methodText(recv))
	case exprmethod.Trim:
		return exprmethod.TrimSpace(methodText(recv))
	case exprmethod.Replace:
		return exprmethod.ReplaceAll(methodText(recv), methodText(argv[0]), methodText(argv[1]))
	case exprmethod.Substring:
		return exprmethod.Cut(methodText(recv), methodBound(argv[0]), methodBound(argv[1]))
	case exprmethod.StartsWith:
		return exprmethod.HasPrefix(methodText(recv), methodText(argv[0]))
	case exprmethod.EndsWith:
		return exprmethod.HasSuffix(methodText(recv), methodText(argv[0]))
	case exprmethod.Contains:
		if list, ok := listValue(recv); ok {
			for i := range list.Len() {
				if equalValues(list.Index(i).Interface(), argv[0]) {
					return true
				}
			}
			return false
		}
		return exprmethod.ContainsText(methodText(recv), methodText(argv[0]))
	case exprmethod.Split:
		return exprmethod.SplitText(methodText(recv), methodString(argv[0], 0))
	case exprmethod.Join:
		list, ok := listValue(recv)
		if !ok {
			return ""
		}
		parts := make([]string, list.Len())
		for i := range parts {
			parts[i] = methodString(list.Index(i).Interface(), 0)
		}
		return exprmethod.JoinText(parts, methodString(argv[0], 0))
	case exprmethod.Slice:
		return sliceMethod(recv, methodBound(argv[0]), methodBound(argv[1]))
	case exprmethod.Append:
		return appendMethod(recv, argv[0])
	case exprmethod.ToString:
		return toString(recv)
	case exprmethod.ToInt:
		return toInt(recv)
	case exprmethod.ToFloat:
		return toFloat(recv)
	case exprmethod.Len:
		return fileEvalLen(recv)
	}
	return nil
}

func methodBound(value any) int { return exprmethod.Bound(numericValue(value)) }

// sliceMethod copies, because the receiver may be shared between requests.
func sliceMethod(recv any, start, end int) any {
	list, ok := listValue(recv)
	if !ok {
		// Anything but a list is text, so an empty or missing one stays empty.
		return exprmethod.Cut(methodText(recv), start, end)
	}
	if isNilFileValue(recv) {
		return nil
	}
	start, end = exprmethod.Bounds(list.Len(), start, end)
	out := reflect.MakeSlice(reflect.SliceOf(list.Type().Elem()), end-start, end-start)
	for i := range end - start {
		out.Index(i).Set(list.Index(start + i))
	}
	return out.Interface()
}

func appendMethod(recv, item any) any {
	list, ok := listValue(recv)
	if !ok {
		return []any{item}
	}
	out := make([]any, 0, list.Len()+1)
	for i := range list.Len() {
		out = append(out, list.Index(i).Interface())
	}
	return append(out, item)
}

var loggedMethodErrors sync.Map

// reportExpr fails the render with the position of the expression in
// development. In production the hole stays blank and the problem is logged
// once.
func (env fileRenderEnv) reportExpr(name, message string) {
	err := fmt.Errorf("%s", message)
	r := env.renderer
	if r != nil {
		err = locateRenderError(err, r.currentSpan, r.expression())
	}
	if r != nil && !filepolicy.Immutable() {
		r.renderError(err)
		return
	}
	if _, seen := loggedMethodErrors.LoadOrStore(err.Error(), struct{}{}); !seen {
		log.Printf("[gosx] %s", strings.ReplaceAll(err.Error(), "\n", " "))
	}
}

// call runs fn with args. A call that cannot be made is reported; missing data
// among the arguments is not.
func (env fileRenderEnv) call(name string, fn any, args []fileExprFunc) any {
	if fn == nil {
		return nil
	}
	rv, ok := callableValue(fn)
	if !ok {
		env.reportExpr(name, fmt.Sprintf("%s() cannot run: %s is a %T, not a function or method", name, name, fn))
		return nil
	}
	values := make([]any, len(args))
	missing := false
	for i, arg := range args {
		values[i] = arg(env)
		missing = missing || values[i] == nil
	}
	callArgs, ok := buildCallArgs(rv.Type(), values)
	if !ok {
		if !missing || !rv.Type().IsVariadic() && len(values) != rv.Type().NumIn() {
			env.reportExpr(name, fmt.Sprintf("%s() cannot be called with these %d arguments: it is a %s", name, len(values), rv.Type()))
		}
		return nil
	}
	value, _ := callWithArgs(rv, callArgs)
	return value
}

// selectMember reads target.name.
func (env fileRenderEnv) selectMember(target any, name string) any {
	if value, ok := lookupMember(target, name); ok {
		return value
	}
	return env.missingMember(target, name)
}

// missingMember answers for a name that target does not have. A map without a
// key, or a nil value, is missing data. A struct without the field, or a method
// read without its call, is a mistake in the page.
func (env fileRenderEnv) missingMember(target any, name string) any {
	rv, ok := indirectValueOf(target)
	if !ok {
		return nil
	}
	if strings.EqualFold(name, "len") || strings.EqualFold(name, "length") {
		switch rv.Kind() {
		case reflect.Array, reflect.Slice, reflect.Map, reflect.String:
			return rv.Len()
		}
	}
	switch rv.Kind() {
	case reflect.Map:
	case reflect.Struct:
		switch target.(type) {
		case csrfBinding, gosx.Node, *gosx.Node:
		default:
			env.reportExpr(name, fmt.Sprintf("%T has no field or method %s; names are case-sensitive", target, name))
		}
	default:
		if _, builtin := exprmethod.Lookup(name); builtin {
			env.reportExpr(name, fmt.Sprintf("%s is a method; call it, as in x.%s()", name, name))
		}
	}
	return nil
}

// lookupMemberFold is lookupMember without regard to case.
func lookupMemberFold(target any, name string) (any, bool) {
	rv := reflect.ValueOf(target)
	if !rv.IsValid() {
		return nil, false
	}
	for i := range rv.Type().NumMethod() {
		if method := rv.Type().Method(i); strings.EqualFold(method.Name, name) {
			return lookupMember(target, method.Name)
		}
	}
	inner, ok := indirectValueOf(target)
	if !ok {
		return nil, false
	}
	switch inner.Kind() {
	case reflect.Struct:
		for _, field := range reflect.VisibleFields(inner.Type()) {
			if field.IsExported() && strings.EqualFold(field.Name, name) {
				return lookupMember(target, field.Name)
			}
		}
	case reflect.Map:
		if inner.Type().Key().Kind() != reflect.String {
			return nil, false
		}
		match := ""
		for _, key := range inner.MapKeys() {
			if k := key.String(); strings.EqualFold(k, name) && (match == "" || k < match) {
				match = k
			}
		}
		if match != "" {
			return lookupMember(target, match)
		}
	}
	return nil, false
}
