package markup

import (
	"bytes"
	"errors"
	"fmt"
	"html"
	"io"
	"slices"
	"strconv"
	"strings"
	"sync"

	"m31labs.dev/gosx/internal/companion"
	"m31labs.dev/gosx/internal/exprvalue"
	"m31labs.dev/gosx/internal/htmlattr"
)

// Node is the runtime representation of a GoSX component tree node.
// Components are Go functions that return Node values. gosx.Node is an alias
// of this type, so a Node built here and one built through package gosx are
// the same value.
type Node struct {
	kind nodeKind
	// marks and flags describe HTML the framework built; see companion.go.
	// They sit beside kind so that Node does not grow.
	marks    companion.Set
	flags    uint8
	tag      string
	text     string
	attrs    []Attribute
	children []Node
}

type nodeKind uint8

const (
	kindElement nodeKind = iota
	kindText
	kindExpr
	kindFragment
	kindRawHTML
)

// Attribute is one attribute of an element. Build it with Attr, BoolAttr or
// DispatchAttr and pass it to Attrs. The zero value renders nothing.
type Attribute struct {
	name     string
	value    any
	presence bool
	dispatch bool
}

// El creates an element node. The variadic args can be AttrList or Node children.
//
// The children slice is pre-sized to len(args) which is a safe upper bound
// (any AttrList entries will leave a few unused slots but that's cheaper
// than growing the slice 2-3× during construction). When the first AttrList
// is seen and n.attrs is still nil we alias it directly instead of copying
// each entry — AttrList instances are built per-call by Attrs() so there's
// no sharing concern.
func El(tag string, args ...any) Node {
	if !htmlattr.ValidTag(tag) {
		return Text("")
	}
	n := Node{kind: kindElement, tag: tag}
	if len(args) > 0 {
		n.children = make([]Node, 0, len(args))
	}
	for _, arg := range args {
		switch v := arg.(type) {
		case AttrList:
			if n.attrs == nil {
				n.attrs = v[:len(v):len(v)]
			} else {
				n.attrs = append(n.attrs, v...)
			}
		case Node:
			n.children = append(n.children, v)
		}
	}
	return n
}

// Text creates a static text node.
func Text(s string) Node {
	return Node{kind: kindText, text: s}
}

// Expr creates an expression node from a value.
//
// The gsx transpiler emits gosx.Expr(x) for every `{x}` interpolation in a
// template, regardless of x's static type (it is a syntactic transform with
// no type information). When x is already a Node — e.g. `{props.Child}` where
// Child is a gosx.Node, the standard way to inject a composed child or island
// into a template — it must be inlined into the tree, not stringified. A
// []Node is wrapped in a Fragment for the same reason. Without this, a Node
// value would be rendered as fmt.Sprint's struct dump and HTML-escaped into
// visible garbage text. All other values keep their text representation.
func Expr(v any) Node {
	switch t := v.(type) {
	case Node:
		return t
	case []Node:
		return Fragment(t...)
	}
	return Node{kind: kindExpr, text: exprvalue.Format(v)}
}

// Fragment creates a fragment node containing children.
func Fragment(children ...Node) Node {
	return Node{kind: kindFragment, children: children}
}

// RawHTML creates a node that renders pre-escaped HTML.
func RawHTML(s string) Node {
	return Node{kind: kindRawHTML, text: s}
}

// AttrList is a list of attributes for element construction.
type AttrList []Attribute

// Attrs creates an attribute list from key-value pairs. Pre-sized to
// len(pairs) since on the common path every arg is an Attr().
func Attrs(pairs ...any) AttrList {
	if len(pairs) == 0 {
		return nil
	}
	attrs := make(AttrList, 0, len(pairs))
	for _, p := range pairs {
		if v, ok := p.(Attribute); ok {
			attrs = append(attrs, v)
		}
	}
	return attrs
}

// Attr creates a single attribute.
func Attr(name string, value any) Attribute {
	return Attribute{name: name, value: value}
}

// DispatchAttr explicitly binds a trusted handler to a DOM event in handwritten
// RenderIsland content. Use event types such as "click", "input", or
// "document-keydown". Unlike Attr
// and Spread, this constructor can emit framework dispatch metadata.
func DispatchAttr(event, handler string) Attribute {
	if event == "" {
		return Attribute{}
	}
	for _, c := range event {
		if c == '-' && (event == "document-keydown" || event == "document-keyup" || event == "window-resize") {
			continue
		}
		if c < 'a' || c > 'z' {
			return Attribute{}
		}
	}
	return Attribute{name: "data-gosx-on-" + event, value: handler, dispatch: true}
}

// BoolAttr creates a boolean attribute (e.g., disabled, checked).
func BoolAttr(name string) Attribute {
	return Attribute{name: name, value: true, presence: true}
}

// Spread merges attributes from a map.
func Spread(attrs map[string]any) AttrList {
	if len(attrs) == 0 {
		return nil
	}
	keys := make([]string, 0, len(attrs))
	for k := range attrs {
		if htmlattr.SafeSpreadName(k) {
			keys = append(keys, k)
		}
	}
	slices.Sort(keys)
	list := make(AttrList, 0, len(keys))
	for _, k := range keys {
		list = append(list, Attribute{name: k, value: attrs[k]})
	}
	return list
}

// RenderAttrs renders an attribute list the same way El renders an
// element's own attributes: the same escaping, and the same boolean and
// presence-attribute rules renderAttrHTML applies everywhere else. It is
// for a caller that builds an HTML tag's opening angle bracket directly, as
// a string, instead of through a Node tree — for example gosx/server's
// document shell, which writes the <html> and <body> tags by hand for
// performance (see server/document_attrs.go) and uses RenderAttrs to fold
// in app-supplied attributes (Context.BodyAttrs) without a second,
// divergent escaping rule.
func RenderAttrs(attrs AttrList) string {
	if len(attrs) == 0 {
		return ""
	}
	var b strings.Builder
	for _, attr := range attrs {
		renderAttrHTML(&b, attr)
	}
	return b.String()
}

// Props is an alias for Attrs used when passing props to components.
func Props(pairs ...any) AttrList {
	return Attrs(pairs...)
}

// RenderHTML renders a Node tree to an HTML string.
// This is the server-side rendering entry point.
//
// The output Builder is pre-grown based on a rough estimate of the final
// HTML size (tag overhead per element, attribute name+value per attr, text
// length per text/raw node). Over-estimating slightly wastes a few bytes;
// under-estimating is fine because Builder still grows on demand. The goal
// is to eliminate the 3-5 doublings a typical page would otherwise trigger
// during renderNodeHTML.
func RenderHTML(n Node) string {
	if n.kind == kindRawHTML {
		return n.text
	}
	var b strings.Builder
	b.Grow(estimateRenderSize(n))
	renderNodeHTML(&b, n)
	return b.String()
}

const htmlRenderBufferSize = 32 * 1024

var htmlRenderBufferPool = sync.Pool{New: func() any {
	buffer := new(bytes.Buffer)
	buffer.Grow(htmlRenderBufferSize)
	return buffer
}}

// RenderHTMLTo renders n to w without first building the complete HTML string.
// It returns the first writer error and stops writing after that error.
func RenderHTMLTo(w io.Writer, n Node) error {
	if w == nil {
		return errors.New("markup: nil HTML writer")
	}
	buffer := htmlRenderBufferPool.Get().(*bytes.Buffer)
	buffer.Reset()
	out := htmlStreamWriter{w: w, buffer: buffer}
	renderNodeHTML(&out, n)
	out.flush()
	err := out.err
	buffer.Reset()
	htmlRenderBufferPool.Put(buffer)
	return err
}

type htmlOutput interface {
	WriteString(string) (int, error)
	WriteByte(byte) error
}

type htmlStreamWriter struct {
	w      io.Writer
	buffer *bytes.Buffer
	err    error
}

func (w *htmlStreamWriter) WriteString(s string) (int, error) {
	if w.err != nil {
		return 0, w.err
	}
	written := 0
	for len(s) > 0 {
		if w.buffer.Len() == htmlRenderBufferSize {
			if err := w.flush(); err != nil {
				return written, err
			}
		}
		remaining := htmlRenderBufferSize - w.buffer.Len()
		n := len(s)
		if n > remaining {
			n = remaining
		}
		_, _ = w.buffer.WriteString(s[:n])
		written += n
		s = s[n:]
		if w.buffer.Len() == htmlRenderBufferSize {
			if err := w.flush(); err != nil {
				return written, err
			}
		}
	}
	return written, nil
}

func (w *htmlStreamWriter) WriteByte(b byte) error {
	if w.err != nil {
		return w.err
	}
	_ = w.buffer.WriteByte(b)
	if w.buffer.Len() == htmlRenderBufferSize {
		return w.flush()
	}
	return nil
}

func (w *htmlStreamWriter) flush() error {
	if w.err != nil || w.buffer.Len() == 0 {
		return w.err
	}
	data := w.buffer.Bytes()
	n, err := w.w.Write(data)
	if err == nil && n != len(data) {
		err = io.ErrShortWrite
	}
	w.buffer.Reset()
	w.err = err
	return err
}

// estimateRenderSize walks the node tree and returns a rough byte count
// for the HTML output. This is a best-effort heuristic, not an exact size:
// it doesn't account for escape expansion (e.g., `<` → `&lt;`) and it
// assumes attribute values render as-is. That's fine for pre-sizing a
// Builder — if we under-allocate by a few bytes, Builder still grows once.
func estimateRenderSize(n Node) int {
	switch n.kind {
	case kindElement:
		// <tag ...attrs...></tag> = 2*len(tag) + 5 bytes of fixed structure
		// (`<`, `>`, `</`, `>`). Each attribute is ` name="value"` → 4 bytes
		// of structure plus the name+value length.
		size := 2*len(n.tag) + 5
		for _, attr := range n.attrs {
			size += len(attr.name) + 4
			if s, ok := attr.value.(string); ok {
				size += len(s)
			} else {
				size += 8 // rough guess for bool/int/float values
			}
		}
		for _, child := range n.children {
			size += estimateRenderSize(child)
		}
		return size
	case kindText, kindExpr, kindRawHTML:
		return len(n.text)
	case kindFragment:
		size := 0
		for _, child := range n.children {
			size += estimateRenderSize(child)
		}
		return size
	}
	return 0
}

// PlainText walks a node tree and returns the concatenated text content.
// RawHTML nodes are ignored because their text may include markup.
func PlainText(n Node) string {
	var b strings.Builder
	writePlainText(&b, n)
	return b.String()
}

func renderNodeHTML(b htmlOutput, n Node) {
	switch n.kind {
	case kindElement:
		if !htmlattr.ValidTag(n.tag) {
			return
		}
		safeTag := html.EscapeString(n.tag)
		b.WriteByte('<')
		b.WriteString(safeTag)
		attrs := n.attrs
		if strings.EqualFold(n.tag, "form") {
			attrs = expandManagedFormAttrs(attrs)
		}
		icon := strings.EqualFold(n.tag, "link") && htmlattr.IsIconLink(n.tag, attributeLookup(attrs, "rel"))
		for _, attr := range attrs {
			if icon && strings.EqualFold(attr.name, "href") {
				if v, ok := attr.value.(string); ok && htmlattr.IconDataURL(v) {
					b.WriteString(` href="`)
					b.WriteString(html.EscapeString(v))
					b.WriteByte('"')
					continue
				}
			}
			renderAttrHTML(b, attr)
		}
		if isVoidElement(n.tag) && len(n.children) == 0 {
			b.WriteString(" />")
			return
		}
		b.WriteByte('>')
		for _, child := range n.children {
			renderNodeHTML(b, child)
		}
		b.WriteString("</")
		b.WriteString(safeTag)
		b.WriteByte('>')

	case kindText:
		appendHTMLEscaped(b, n.text)

	case kindExpr:
		appendHTMLEscaped(b, n.text)

	case kindFragment:
		for _, child := range n.children {
			renderNodeHTML(b, child)
		}

	case kindRawHTML:
		b.WriteString(n.text)
	}
}

// expandManagedFormAttrs replaces a truthy ManagedFormShorthandAttr on a
// <form> element's attribute list with the ManagedFormAttrs default set
// (state idle, layer bootstrap, fallback native-form). The HTML method
// attribute, if present on the same element, stays authoritative for the
// navigation runtime; the shorthand does not add ManagedFormModeAttr.
//
// Merge rule: any contract attribute the author already wrote (for example
// an explicit data-gosx-form-state) is left exactly as authored, in its
// original position — only the missing contract attributes are inserted,
// in place of the shorthand attribute. Attribute order and values outside
// the contract are untouched. If the shorthand attribute is absent, or
// present but not truthy, attrs is returned unchanged.
func expandManagedFormAttrs(attrs []Attribute) []Attribute {
	idx := -1
	for i, attr := range attrs {
		if attr.name == ManagedFormShorthandAttr {
			idx = i
			break
		}
	}
	if idx < 0 || !managedFormShorthandTruthy(attrs[idx]) {
		return attrs
	}

	have := make(map[string]bool, len(attrs))
	for _, attr := range attrs {
		have[attr.name] = true
	}

	var fill []Attribute
	for _, d := range ManagedFormAttrs(ManagedFormOptions{}) {
		if !have[d.name] {
			fill = append(fill, d)
		}
	}

	out := make([]Attribute, 0, len(attrs)-1+len(fill))
	out = append(out, attrs[:idx]...)
	out = append(out, fill...)
	out = append(out, attrs[idx+1:]...)
	return out
}

// managedFormShorthandTruthy reports whether a ManagedFormShorthandAttr
// value opts the element in. It delegates to ManagedFormShorthandTruthy
// (contract.go), the single shared definition of the truthy rule
// used by both this Node render path and the route package's .gsx render
// path, so `data-gosx-managed` and `data-gosx-managed="true"` opt in and
// `data-gosx-managed="false"` opts out the same way in either surface.
func managedFormShorthandTruthy(attr Attribute) bool {
	return ManagedFormShorthandTruthy(attr.presence, attr.value)
}

// attributeLookup returns the string value of the first attribute with the
// given name, or "".
func attributeLookup(attrs []Attribute, name string) string {
	for _, attr := range attrs {
		if strings.EqualFold(attr.name, name) {
			if v, ok := attr.value.(string); ok {
				return v
			}
		}
	}
	return ""
}

func appendHTMLEscaped(b htmlOutput, value string) {
	// The overwhelmingly common clean-text case needs no span scan.
	if !strings.ContainsAny(value, "&'<>\"") {
		b.WriteString(value)
		return
	}
	start := 0
	for i := 0; i < len(value); i++ {
		var escaped string
		switch value[i] {
		case '&':
			escaped = "&amp;"
		case '\'':
			escaped = "&#39;"
		case '<':
			escaped = "&lt;"
		case '>':
			escaped = "&gt;"
		case '"':
			escaped = "&#34;"
		}
		if escaped != "" {
			b.WriteString(value[start:i])
			b.WriteString(escaped)
			start = i + 1
		}
	}
	b.WriteString(value[start:])
}

func renderAttrHTML(b htmlOutput, attr Attribute) {
	if !attr.dispatch && !htmlattr.SafeAuthoredName(attr.name) {
		return
	}
	switch v := attr.value.(type) {
	case bool:
		if attr.presence || htmlattr.IsBoolean(attr.name) {
			if !v {
				return
			}
			b.WriteByte(' ')
			appendHTMLEscaped(b, attr.name)
			return
		}
		b.WriteByte(' ')
		appendHTMLEscaped(b, attr.name)
		if v {
			b.WriteString(`="true"`)
		} else {
			b.WriteString(`="false"`)
		}
	case string:
		b.WriteByte(' ')
		appendHTMLEscaped(b, attr.name)
		b.WriteString(`="`)
		appendHTMLEscaped(b, htmlattr.FilterURL(attr.name, v))
		b.WriteByte('"')
	case int:
		writeEscapedAttrValue(b, attr.name, strconv.Itoa(v))
	case int64:
		writeEscapedAttrValue(b, attr.name, strconv.FormatInt(v, 10))
	case uint:
		writeEscapedAttrValue(b, attr.name, strconv.FormatUint(uint64(v), 10))
	case uint64:
		writeEscapedAttrValue(b, attr.name, strconv.FormatUint(v, 10))
	default:
		writeEscapedAttrValue(b, attr.name, fmt.Sprint(v))
	}
}

func writeEscapedAttrValue(b htmlOutput, name, value string) {
	b.WriteByte(' ')
	appendHTMLEscaped(b, name)
	b.WriteString(`="`)
	appendHTMLEscaped(b, htmlattr.FilterURL(name, value))
	b.WriteByte('"')
}

func writePlainText(b *strings.Builder, n Node) {
	switch n.kind {
	case kindText, kindExpr:
		b.WriteString(n.text)
	case kindElement, kindFragment:
		for _, child := range n.children {
			writePlainText(b, child)
		}
	}
}

// IsZero returns true if the node is the zero value (uninitialized).
func (n Node) IsZero() bool {
	return n.kind == 0 && n.tag == "" && n.text == "" && n.attrs == nil && n.children == nil
}

func isVoidElement(tag string) bool {
	if len(tag) < 2 || len(tag) > 6 {
		return false
	}
	switch tag {
	case "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr":
		return true
	}
	// Only pay for strings.ToLower when the tag contains an uppercase
	// byte (e.g. "LINK", "BR"); an all-lowercase tag that missed the
	// switch above is not a void element.
	hasUpper := false
	for i := 0; i < len(tag); i++ {
		if tag[i] >= 'A' && tag[i] <= 'Z' {
			hasUpper = true
			break
		}
	}
	if !hasUpper {
		return false
	}
	switch strings.ToLower(tag) {
	case "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr":
		return true
	}
	return false
}
