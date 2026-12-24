// Package studiomotion locates editable motion expressions in authored source.
package studiomotion

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strconv"
	"strings"

	ts "github.com/odvcencio/gotreesitter"
	"m31labs.dev/gosx"
)

const Import = "m31labs.dev/gosx/motion"

// Site is a source expression and the literal identities establishing its owner.
type Site struct {
	Expr      ast.Expr
	Builder   string
	ProgramID string
	SignalID  string
	Program   ast.Expr
}

type Source struct {
	Bytes     []byte
	File      *ast.File
	Positions *token.File
	Sites     []Site
	Motion    string
	imports   map[string]string
	offsets   []int
	// writes holds the declarations of the names that are assigned again or
	// have their address taken. Names resolve to declarations syntactically, by
	// ast.Ident.Obj: go/types gives up on parts of an expression whose types come
	// from an import, and this package has only the one file.
	writes map[token.Pos]bool
}

func Parse(name string, src []byte) (*Source, error) {
	input := src
	var offsets []int
	if strings.EqualFold(filepath.Ext(name), ".gsx") {
		var err error
		input, offsets, err = project(src)
		if err != nil {
			return nil, err
		}
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, name, input, parser.ParseComments)
	if err != nil {
		return nil, err
	}
	s := &Source{Bytes: src, File: file, Positions: fset.File(file.Pos()), offsets: offsets, imports: map[string]string{}, writes: map[token.Pos]bool{}}
	for _, spec := range file.Imports {
		path, _ := strconv.Unquote(spec.Path.Value)
		alias := filepath.Base(path)
		if spec.Name != nil {
			alias = spec.Name.Name
		}
		s.imports[path] = alias
	}
	s.Motion = s.imports[Import]
	s.index()
	return s, nil
}

func ValidateGSX(src []byte) error {
	tree, lang, err := gosx.Parse(src)
	if tree != nil {
		defer tree.Release()
	}
	if err == nil && tree.RootNode().HasError() {
		return gosx.DescribeParseError(tree.RootNode(), src, lang)
	}
	return err
}

// project replaces markup with its Go expressions and retains a source offset
// for each copied byte. Go's parser then resolves lexical receiver bindings.
func project(src []byte) ([]byte, []int, error) {
	tree, lang, err := gosx.Parse(src)
	if tree != nil {
		defer tree.Release()
	}
	if err != nil {
		return nil, nil, err
	}
	root := tree.RootNode()
	if root.HasError() {
		return nil, nil, gosx.DescribeParseError(root, src, lang)
	}
	out := make([]byte, 0, len(src))
	offsets := make([]int, 0, len(src)+1)
	copySource := func(from, to uint32) {
		out = append(out, src[from:to]...)
		for i := from; i < to; i++ {
			offsets = append(offsets, int(i))
		}
	}
	insert := func(at uint32, value string) {
		out = append(out, value...)
		for range value {
			offsets = append(offsets, int(at))
		}
	}
	var emit, markup func(*ts.Node)
	markup = func(n *ts.Node) {
		switch n.Type(lang) {
		case "jsx_expression_container":
			if expr := n.ChildByFieldName("expression", lang); expr != nil {
				emit(expr)
				insert(expr.EndByte(), ",")
			}
			return
		case "jsx_attribute_expression":
			// The external scanner returns the entire attribute expression as
			// one token. Parse its Go body to locate the expression.
			from, to := n.StartByte()+1, n.EndByte()-1
			if start, end, ok := attributeExpressionSpan(src[from:to]); ok {
				copySource(from+uint32(start), from+uint32(end))
				insert(from+uint32(end), ",")
			}
			return
		}
		for i := 0; i < int(n.NamedChildCount()); i++ {
			markup(n.NamedChild(i))
		}
	}
	emit = func(n *ts.Node) {
		switch n.Type(lang) {
		case "expression_statement", "short_var_declaration", "assignment_statement", "return_statement", "var_declaration", "const_declaration", "import_declaration":
			// Ordinary Go statements keep their exact bytes and source offsets.
			// Only descend into a statement if it could contain markup.
			if bytes.IndexByte(src[n.StartByte():n.EndByte()], '<') < 0 {
				copySource(n.StartByte(), n.EndByte())
				return
			}
		case "gosx_component_declaration":
			name := n.ChildByFieldName("name", lang)
			params := n.ChildByFieldName("parameters", lang)
			body := n.ChildByFieldName("body", lang)
			insert(n.StartByte(), "func ")
			if name != nil {
				copySource(name.StartByte(), name.EndByte())
			}
			if params != nil {
				copySource(params.StartByte(), params.EndByte())
			} else {
				insert(n.StartByte(), "()")
			}
			insert(n.StartByte(), " any ")
			if body != nil {
				emit(body)
			}
			return
		case "jsx_element", "jsx_self_closing_element", "jsx_fragment":
			insert(n.StartByte(), "[]any{")
			markup(n)
			insert(n.EndByte(), "}")
			return
		}
		at := n.StartByte()
		for i := 0; i < int(n.NamedChildCount()); i++ {
			child := n.NamedChild(i)
			copySource(at, child.StartByte())
			emit(child)
			at = child.EndByte()
		}
		copySource(at, n.EndByte())
	}
	emit(root)
	offsets = append(offsets, len(src))
	return out, offsets, nil
}

func attributeExpressionSpan(src []byte) (start, end int, ok bool) {
	// A declaration allows the expression to have a trailing semicolon.
	const prefix = "package p\nvar _ = "
	input := append([]byte(prefix), src...)
	fset := token.NewFileSet()
	parsed, err := parser.ParseFile(fset, "", input, parser.SkipObjectResolution)
	if err != nil || len(parsed.Decls) != 1 {
		return 0, 0, false
	}
	decl := parsed.Decls[0].(*ast.GenDecl)
	spec := decl.Specs[0].(*ast.ValueSpec)
	if len(spec.Values) != 1 {
		return 0, 0, false
	}
	expr := spec.Values[0]
	file := fset.File(expr.Pos())
	return file.Offset(expr.Pos()) - len(prefix), PhysicalEnd(input, file, expr) - len(prefix), true
}

func (s *Source) Offset(p token.Pos) int {
	offset := s.Positions.Offset(p)
	if s.offsets != nil {
		return s.offsets[offset]
	}
	return offset
}

func (s *Source) End(p token.Pos) int {
	if s.offsets != nil {
		return s.offsets[s.Positions.Offset(p)-1] + 1
	}
	return s.Offset(p)
}

// PhysicalEnd returns an expression's exclusive end in the bytes parsed by
// file. go/scanner removes carriage returns from raw string literal values.
func PhysicalEnd(src []byte, file *token.File, expr ast.Expr) int {
	return expressionEnd(src, expr, file.Offset, file.Offset)
}

func (s *Source) ExprEnd(expr ast.Expr) int {
	return expressionEnd(s.Bytes, expr, s.Offset, s.End)
}

func expressionEnd(src []byte, expr ast.Expr, offset, end func(token.Pos) int) int {
	switch e := expr.(type) {
	case *ast.BasicLit:
		start := offset(e.Pos())
		if e.Kind == token.STRING && src[start] == '`' {
			if close := bytes.IndexByte(src[start+1:], '`'); close >= 0 {
				return start + close + 2
			}
		}
	case *ast.UnaryExpr:
		return expressionEnd(src, e.X, offset, end)
	case *ast.BinaryExpr:
		return expressionEnd(src, e.Y, offset, end)
	case *ast.KeyValueExpr:
		return expressionEnd(src, e.Value, offset, end)
	}
	return end(expr.End())
}

func Position(src []byte, offset int) (line, column int) {
	return bytes.Count(src[:offset], []byte{'\n'}) + 1, offset - bytes.LastIndexByte(src[:offset], '\n')
}

func (s *Source) Position(p token.Pos) (int, int) {
	return Position(s.Bytes, s.Offset(p))
}

func (s *Source) IsPackage(expr ast.Expr, path string) bool {
	id, ok := expr.(*ast.Ident)
	return ok && id.Obj == nil && id.Name == s.imports[path]
}

func (s *Source) MotionName(expr ast.Expr) string {
	sel, ok := expr.(*ast.SelectorExpr)
	if ok && s.IsPackage(sel.X, Import) {
		return sel.Sel.Name
	}
	return ""
}

func Literal(expr ast.Expr) *ast.CompositeLit {
	switch e := expr.(type) {
	case *ast.CompositeLit:
		return e
	case *ast.UnaryExpr:
		if e.Op == token.AND {
			return Literal(e.X)
		}
	case *ast.ParenExpr:
		return Literal(e.X)
	}
	return nil
}

func Key(lit *ast.CompositeLit, name string) ast.Expr {
	if lit != nil {
		for _, elem := range lit.Elts {
			if kv, ok := elem.(*ast.KeyValueExpr); ok {
				if id, ok := kv.Key.(*ast.Ident); ok && id.Name == name {
					return kv.Value
				}
			}
		}
	}
	return nil
}

func ID(expr ast.Expr) string {
	if lit, ok := expr.(*ast.BasicLit); ok && lit.Kind == token.STRING {
		value, _ := strconv.Unquote(lit.Value)
		return strings.TrimSpace(value)
	}
	return ""
}

func Call(expr ast.Expr) (*ast.CallExpr, string, ast.Expr) {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return nil, "", nil
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return nil, "", nil
	}
	return call, sel.Sel.Name, sel.X
}

// Binding returns the initializer of a local binding with no observed writes.
func (s *Source) Binding(expr ast.Expr) ast.Expr {
	id, ok := expr.(*ast.Ident)
	if !ok || id.Obj == nil || s.writes[id.Obj.Pos()] {
		return nil
	}
	switch decl := id.Obj.Decl.(type) {
	case *ast.AssignStmt:
		if len(decl.Lhs) == len(decl.Rhs) {
			for i, lhs := range decl.Lhs {
				if lhs.Pos() == id.Obj.Pos() {
					return decl.Rhs[i]
				}
			}
		}
	case *ast.ValueSpec:
		if len(decl.Names) == len(decl.Values) {
			for i, name := range decl.Names {
				if name.Obj == id.Obj {
					return decl.Values[i]
				}
			}
		}
	}
	return nil
}

func (s *Source) owner(expr ast.Expr, depth int) (string, ast.Expr) {
	if depth == 20 {
		return "", nil
	}
	if lit := Literal(expr); lit != nil && s.MotionName(lit.Type) == "Program" {
		return ID(Key(lit, "ID")), lit
	}
	if call, method, receiver := Call(expr); call != nil {
		switch {
		case method == "NewProgram" && s.IsPackage(receiver, Import) && len(call.Args) == 1:
			return ID(call.Args[0]), call
		case method == "WithTransport":
			return s.owner(receiver, depth+1)
		}
	}
	if value := s.Binding(expr); value != nil {
		return s.owner(value, depth+1)
	}
	return "", nil
}

func (s *Source) stagger(expr ast.Expr, depth int) *ast.CallExpr {
	if depth == 20 {
		return nil
	}
	switch e := expr.(type) {
	case *ast.IndexExpr:
		return s.stagger(e.X, depth+1)
	case *ast.CallExpr:
		if s.MotionName(e.Fun) == "ExpandStagger" {
			return e
		}
	case *ast.Ident:
		return s.stagger(s.Binding(e), depth+1)
	}
	return nil
}

func Builder(name string) bool {
	switch name {
	case "Time", "Visibility", "ScrollProgress", "Pointer", "Hover", "Spring",
		"Tween", "Keyframes", "Map", "Clamp", "Mix", "Velocity", "Curve", "Playhead",
		"SampleTrack", "WithTransport":
		return true
	}
	return false
}

func (s *Source) index() {
	if s.Motion == "" {
		return
	}
	ast.Inspect(s.File, func(n ast.Node) bool {
		switch e := n.(type) {
		case *ast.AssignStmt:
			for _, lhs := range e.Lhs {
				if id, ok := lhs.(*ast.Ident); ok && id.Obj != nil && id.Obj.Decl != e {
					s.writes[id.Obj.Pos()] = true
				}
			}
		case *ast.UnaryExpr:
			if id, ok := e.X.(*ast.Ident); ok && id.Obj != nil && e.Op == token.AND {
				s.writes[id.Obj.Pos()] = true
			}
		}
		return true
	})
	ast.Inspect(s.File, func(n ast.Node) bool {
		switch e := n.(type) {
		case *ast.CompositeLit:
			if s.MotionName(e.Type) != "Program" {
				break
			}
			id := ID(Key(e, "ID"))
			s.Sites = append(s.Sites, Site{Expr: e, ProgramID: id, Program: e})
			if signals := Literal(Key(e, "Signals")); signals != nil {
				for _, item := range signals.Elts {
					lit := Literal(item)
					if lit == nil {
						lit = Literal(s.Binding(item))
					}
					if lit != nil && (lit.Type == nil || s.MotionName(lit.Type) == "SignalSpec") {
						s.Sites = append(s.Sites, Site{Expr: lit, ProgramID: id, SignalID: ID(Key(lit, "ID")), Program: e})
					}
				}
			}
		case *ast.CallExpr:
			_, method, receiver := Call(e)
			switch {
			case method == "NewProgram" && s.IsPackage(receiver, Import) && len(e.Args) == 1:
				s.Sites = append(s.Sites, Site{Expr: e, Builder: method, ProgramID: ID(e.Args[0]), Program: e})
			case Builder(method) && !s.IsPackage(receiver, Import) && len(e.Args) > 0:
				programID, program := s.owner(receiver, 0)
				site := Site{Expr: e, Builder: method, ProgramID: programID, Program: program}
				if method != "WithTransport" {
					site.SignalID = ID(e.Args[0])
				}
				s.Sites = append(s.Sites, site)
				if method == "SampleTrack" && len(e.Args) == 3 {
					if recipe := s.stagger(e.Args[2], 0); recipe != nil {
						s.Sites = append(s.Sites, Site{Expr: recipe, Builder: "ExpandStagger", ProgramID: programID, SignalID: site.SignalID, Program: program})
					}
				}
			}
		}
		return true
	})
}

func (s *Source) String(expr ast.Expr) string {
	return string(s.Bytes[s.Offset(expr.Pos()):s.ExprEnd(expr)])
}
