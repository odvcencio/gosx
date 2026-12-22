package lsp

import (
	goparser "go/parser"
	"go/scanner"
	"go/token"
	"sort"
	"strconv"
	"strings"

	gotreesitter "github.com/odvcencio/gotreesitter"
	"m31labs.dev/gosx"
)

// A shadow is one .gsx file rewritten as Go so go/types can give every
// identifier an identity. Go source is copied byte for byte and each copy is
// recorded as a segment, so a position in the shadow maps back to the exact
// authored byte. Unlike internal/typeoracle's projection (row accurate, strict
// components only), this keeps columns and covers legacy func components.
type shadow struct {
	code  string
	segs  []shadowSegment // ordered by gen
	attrs []shadowAttr
	// builtins are <Each> and <If> tag names, which emit no identifier.
	builtins []shadowAttr
	// eachNames are the offsets of <Each as="..."> bindings.
	eachNames []int
	broken    bool // the .gsx source has a syntax error
}

type shadowSegment struct{ gen, src, n int }

// shadowAttr is an attribute on a component tag. The field it names is only
// known after type checking the tag's component.
type shadowAttr struct {
	tagGen     int // offset of the tag name in the shadow
	start, end int // attribute name in the .gsx source
	name       string
}

// toSource maps the shadow range [gen, gen+n) to a source offset.
func (s *shadow) toSource(gen, n int) (int, bool) {
	i := sort.Search(len(s.segs), func(i int) bool { return s.segs[i].gen > gen }) - 1
	if i < 0 {
		return 0, false
	}
	seg := s.segs[i]
	if gen+n > seg.gen+seg.n {
		return 0, false
	}
	return seg.src + (gen - seg.gen), true
}

// toShadow maps a source offset to its first copy in the shadow. An offset at
// the end of a copied run maps to the end of the copy.
func (s *shadow) toShadow(src int) (int, bool) {
	end, found := 0, false
	for _, seg := range s.segs {
		if src >= seg.src && src < seg.src+seg.n {
			return seg.gen + (src - seg.src), true
		}
		if src == seg.src+seg.n {
			end, found = seg.gen+seg.n, true
		}
	}
	return end, found
}

type shadowWriter struct {
	out    strings.Builder
	sh     *shadow
	src    []byte
	base   int // offset of src in the authored file
	lang   *gotreesitter.Language
	rename func(importPath string) string
}

const shadowCall = "_gsx"

// projectGSX rewrites src as Go. rewriteImport turns a relative component
// import ("./ui") into the Go import path of that directory.
func projectGSX(src []byte, rewriteImport func(string) string) *shadow {
	w := &shadowWriter{sh: &shadow{}, src: src, rename: rewriteImport}
	tree, lang, err := gosx.Parse(src)
	if tree != nil {
		defer tree.Release()
	}
	if err != nil || tree == nil {
		w.sh.broken = true
		w.sh.code = "package _broken\n"
		return w.sh
	}
	w.lang = lang
	root := tree.RootNode()
	w.sh.broken = root.HasError()
	w.copy(0, int(root.StartByte()))
	w.node(root)
	w.copy(int(root.EndByte()), len(src))
	w.sh.code = w.out.String()
	return w.sh
}

func (w *shadowWriter) copy(start, end int) {
	if end <= start || start < 0 || end > len(w.src) {
		return
	}
	w.sh.segs = append(w.sh.segs, shadowSegment{gen: w.out.Len(), src: w.base + start, n: end - start})
	w.out.Write(w.src[start:end])
}

func (w *shadowWriter) raw(s string) { w.out.WriteString(s) }

func (w *shadowWriter) kind(n *gotreesitter.Node) string { return n.Type(w.lang) }

func (w *shadowWriter) field(n *gotreesitter.Node, name string) *gotreesitter.Node {
	return n.ChildByFieldName(name, w.lang)
}

func (w *shadowWriter) text(n *gotreesitter.Node) string {
	return string(w.src[n.StartByte():n.EndByte()])
}

func (w *shadowWriter) copyNode(n *gotreesitter.Node) {
	w.copy(int(n.StartByte()), int(n.EndByte()))
}

// needsRewrite reports whether n contains anything that is not plain Go.
func (w *shadowWriter) needsRewrite(n *gotreesitter.Node) bool {
	kind := w.kind(n)
	if strings.HasPrefix(kind, "jsx_") || strings.HasPrefix(kind, "gosx_") || strings.HasPrefix(kind, "gsx_") || kind == "import_spec" {
		return true
	}
	if kind == "field_identifier" && w.text(n) == "map" {
		return true
	}
	for i := 0; i < int(n.ChildCount()); i++ {
		if w.needsRewrite(n.Child(i)) {
			return true
		}
	}
	return false
}

func (w *shadowWriter) node(n *gotreesitter.Node) {
	switch w.kind(n) {
	case "gosx_component_declaration":
		w.component(n)
	case "jsx_element", "jsx_self_closing_element", "jsx_raw_text_element":
		w.element(n)
	case "jsx_fragment":
		w.raw(shadowCall + "(")
		w.children(n)
		w.raw(")")
	case "gsx_ternary_expression":
		w.raw(shadowCall + "(")
		for _, name := range []string{"condition", "consequence", "alternative"} {
			if part := w.field(n, name); part != nil {
				w.node(part)
				w.raw(", ")
			}
		}
		w.raw(")")
	case "import_spec":
		w.importSpec(n)
	case "field_identifier":
		// .map(...) belongs to the island expression language, not Go.
		if w.text(n) == "map" {
			w.raw("_map")
			return
		}
		w.copyNode(n)
	default:
		if !w.needsRewrite(n) {
			w.copyNode(n)
			return
		}
		at := int(n.StartByte())
		for i := 0; i < int(n.ChildCount()); i++ {
			child := n.Child(i)
			w.copy(at, int(child.StartByte()))
			w.node(child)
			at = max(at, int(child.EndByte()))
		}
		w.copy(at, int(n.EndByte()))
	}
}

func (w *shadowWriter) importSpec(n *gotreesitter.Node) {
	path := w.field(n, "path")
	if path == nil || w.rename == nil {
		w.copyNode(n)
		return
	}
	value, err := strconv.Unquote(w.text(path))
	if err != nil || !(strings.HasPrefix(value, "./") || strings.HasPrefix(value, "../")) {
		w.copyNode(n)
		return
	}
	w.copy(int(n.StartByte()), int(path.StartByte()))
	w.raw(strconv.Quote(w.rename(value)))
}

func (w *shadowWriter) component(n *gotreesitter.Node) {
	name, body := w.field(n, "name"), w.field(n, "body")
	if name == nil || body == nil {
		w.copyNode(n)
		return
	}
	w.raw("func ")
	w.copyNode(name)
	w.raw("(")
	if params := w.field(n, "parameters"); params != nil {
		for i := 0; i < int(params.NamedChildCount()); i++ {
			param := params.NamedChild(i)
			pn, pt := w.field(param, "name"), w.field(param, "type")
			if w.kind(param) != "gosx_component_parameter" || pn == nil || pt == nil {
				continue
			}
			w.copyNode(pn)
			w.raw(" ")
			w.copyNode(pt)
			w.raw(", ")
		}
	}
	w.raw("children ...any) any ")
	w.node(body)
}

func (w *shadowWriter) children(n *gotreesitter.Node) {
	for i := 0; i < int(n.NamedChildCount()); i++ {
		child := n.NamedChild(i)
		switch w.kind(child) {
		case "jsx_element", "jsx_self_closing_element", "jsx_raw_text_element", "jsx_fragment":
			w.node(child)
			w.raw(", ")
		case "jsx_expression_container":
			w.hole(child)
		}
	}
}

// hole emits a {expression} child or attribute value followed by a comma.
func (w *shadowWriter) hole(n *gotreesitter.Node) {
	if expr := w.field(n, "expression"); expr != nil {
		w.node(expr)
		w.raw(", ")
	}
}

func (w *shadowWriter) element(n *gotreesitter.Node) {
	open := w.field(n, "open")
	if open == nil {
		open = n
	}
	var attrs []*gotreesitter.Node
	for i := 0; i < int(open.NamedChildCount()); i++ {
		if kind := w.kind(open.NamedChild(i)); kind == "jsx_attribute" || kind == "jsx_spread_attribute" {
			attrs = append(attrs, open.NamedChild(i))
		}
	}
	nameNode := w.field(open, "name")
	tag := ""
	if nameNode != nil {
		tag = w.text(nameNode)
	}
	if tag == "Each" || tag == "If" {
		w.builtin(nameNode, tag)
		if closing := w.field(n, "close"); closing != nil {
			w.builtin(w.field(closing, "name"), tag)
		}
	}
	if tag == "Each" && w.each(n, attrs) {
		return
	}
	w.raw(shadowCall + "(")
	component := isComponentTag(tag) && tag != "If" && tag != "Each"
	tagGen := -1
	if component {
		tagGen = w.out.Len()
		w.copyNode(nameNode)
		w.raw(", ")
		if closing := w.field(n, "close"); closing != nil {
			if closeName := w.field(closing, "name"); closeName != nil && w.text(closeName) == tag {
				w.copyNode(closeName)
				w.raw(", ")
			}
		}
	}
	for _, attr := range attrs {
		if w.kind(attr) == "jsx_spread_attribute" {
			w.hole(attr)
			continue
		}
		if name := w.field(attr, "name"); name != nil && component {
			w.sh.attrs = append(w.sh.attrs, shadowAttr{
				tagGen: tagGen, name: w.text(name),
				start: w.base + int(name.StartByte()), end: w.base + int(name.EndByte()),
			})
		}
		w.attrValue(w.field(attr, "value"))
	}
	w.children(n)
	w.raw(")")
}

func (w *shadowWriter) builtin(name *gotreesitter.Node, tag string) {
	if name != nil && w.text(name) == tag {
		w.sh.builtins = append(w.sh.builtins, shadowAttr{name: tag, start: w.base + int(name.StartByte()), end: w.base + int(name.EndByte())})
	}
}

// each gives <Each as="item" index="i"> real loop variables.
func (w *shadowWriter) each(n *gotreesitter.Node, attrs []*gotreesitter.Node) bool {
	var of, as, index *gotreesitter.Node
	var rest []*gotreesitter.Node // such as fallback
	for _, attr := range attrs {
		if name := w.field(attr, "name"); name != nil {
			switch w.text(name) {
			case "of":
				of = w.field(attr, "value")
			case "as":
				as = w.field(attr, "value")
			case "index":
				index = w.field(attr, "value")
			default:
				rest = append(rest, w.field(attr, "value"))
			}
		}
	}
	if of == nil || as == nil || w.kind(as) != "jsx_string_literal" {
		return false
	}
	binding := func(value *gotreesitter.Node) bool {
		if value == nil || w.kind(value) != "jsx_string_literal" || value.EndByte()-value.StartByte() < 3 {
			return false
		}
		w.copy(int(value.StartByte())+1, int(value.EndByte())-1)
		return true
	}
	w.raw(shadowCall + "(func() { ")
	if len(rest) > 0 {
		w.raw(shadowCall + "(")
		for _, value := range rest {
			w.attrValue(value)
		}
		w.raw("); ")
	}
	w.raw("for ")
	if !binding(index) {
		w.raw("_")
	}
	w.raw(", ")
	if !binding(as) {
		w.raw("_")
	}
	w.raw(" := range (")
	w.attrValue(of)
	// attrValue ends with a comma, which a range clause cannot have.
	if code := w.out.String(); strings.HasSuffix(code, ", ") {
		w.out.Reset()
		w.out.WriteString(code[:len(code)-2])
	}
	w.raw(") { ")
	if as.EndByte()-as.StartByte() >= 3 {
		// The renderer also binds <as>Key, for maps.
		key := string(w.src[as.StartByte()+1:as.EndByte()-1]) + "Key"
		if token.IsIdentifier(key) {
			w.raw("var " + key + " any; _ = " + key + "; ")
			w.sh.eachNames = append(w.sh.eachNames, w.base+int(as.StartByte())+1)
		}
	}
	w.raw(shadowCall + "(")
	w.children(n)
	w.raw(") } })")
	return true
}

func (w *shadowWriter) attrValue(value *gotreesitter.Node) {
	if value == nil {
		return
	}
	switch w.kind(value) {
	case "jsx_expression_container":
		w.hole(value)
	case "jsx_attribute_expression":
		w.rawExpression(int(value.StartByte()), int(value.EndByte()))
	}
}

// rawExpression handles an attribute {...} the external scanner captured as
// text. Go expressions are copied; GSX forms (ternaries, markup) are parsed.
func (w *shadowWriter) rawExpression(start, end int) {
	for start < end && w.src[start] != '{' {
		start++
	}
	for end > start && w.src[end-1] != '}' {
		end--
	}
	start, end = start+1, end-1
	if start >= end || strings.TrimSpace(string(w.src[start:end])) == "" {
		return
	}
	// Copy only the expression. A line break or comment after it would end the
	// statement the Go form puts it in.
	start, end = trimExpression(w.src, start, end)
	if start >= end {
		return
	}
	inner := string(w.src[start:end])
	if _, err := goparser.ParseExprFrom(token.NewFileSet(), "", inner, 0); err == nil {
		w.copy(start, end)
		w.raw(", ")
		return
	}
	const prefix = "package _p\nfunc _f() { _ = ("
	wrapped := []byte(prefix + inner + ")\n}\n")
	tree, lang, err := gosx.Parse(wrapped)
	if tree != nil {
		defer tree.Release()
	}
	if err != nil || tree == nil || tree.RootNode().HasError() {
		w.copy(start, end)
		w.raw(", ")
		return
	}
	var find func(n *gotreesitter.Node) *gotreesitter.Node
	find = func(n *gotreesitter.Node) *gotreesitter.Node {
		if int(n.StartByte()) >= len(prefix) && int(n.EndByte()) <= len(prefix)+len(inner) && n.IsNamed() {
			return n
		}
		for i := 0; i < int(n.ChildCount()); i++ {
			if found := find(n.Child(i)); found != nil {
				return found
			}
		}
		return nil
	}
	expr := find(tree.RootNode())
	if expr == nil {
		return
	}
	sub := &shadowWriter{sh: w.sh, src: wrapped, base: w.base + start - len(prefix), lang: lang, rename: w.rename}
	offset := w.out.Len()
	first := len(w.sh.segs)
	firstAttr := len(w.sh.attrs)
	sub.node(expr)
	for i := first; i < len(w.sh.segs); i++ {
		w.sh.segs[i].gen += offset
	}
	for i := firstAttr; i < len(w.sh.attrs); i++ {
		w.sh.attrs[i].tagGen += offset
	}
	w.out.WriteString(sub.out.String())
	w.raw(", ")
}

// trimExpression narrows src[start:end] to its first through last Go token.
func trimExpression(src []byte, start, end int) (int, int) {
	fset := token.NewFileSet()
	file := fset.AddFile("", -1, end-start)
	var s scanner.Scanner
	s.Init(file, src[start:end], nil, 0)
	first, last := -1, 0
	for {
		pos, tok, literal := s.Scan()
		if tok == token.EOF {
			break
		}
		if tok == token.SEMICOLON && literal == "\n" {
			continue
		}
		offset := file.Offset(pos)
		if first < 0 {
			first = offset
		}
		n := len(literal)
		if n == 0 {
			n = len(tok.String())
		}
		last = offset + n
	}
	if first < 0 {
		return start, start
	}
	return start + first, min(start+last, end)
}

func isComponentTag(tag string) bool {
	if i := strings.LastIndex(tag, "."); i >= 0 {
		tag = tag[i+1:]
	}
	return tag != "" && tag[0] >= 'A' && tag[0] <= 'Z'
}
