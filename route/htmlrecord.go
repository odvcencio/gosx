package route

import (
	"html"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/companion"
	"m31labs.dev/gosx/internal/companion/scan"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/markup"
)

// htmlRecord is what the renderer knows about the builder it is writing. It
// replaces three passes over the finished HTML: the CSS scope rewrite, the
// companion-script scan and the copy of the page into each layout.
type htmlRecord struct {
	out   *strings.Builder
	walk  htmlWalk
	marks companion.Set
	// inexact: the marks are incomplete and the document needs a scan.
	inexact bool
	// unbalanced: the output does not close exactly the elements it opens.
	unbalanced bool
	// inert counts open <template> and text elements, whose content asks for no
	// companion script.
	inert int
	// splices are nodes placed between pieces of out without copying them.
	splices []htmlSplice
}

type htmlSplice struct {
	at   int
	node gosx.Node
}

func (rec *htmlRecord) start(out *strings.Builder, scopeID string) {
	*rec = htmlRecord{out: out}
	if scopeID = strings.TrimSpace(scopeID); scopeID != "" {
		rec.walk.attr = html.EscapeString(scopeID)
	}
}

// openTag ends a start tag that began at byte start of b.
func (r *fileProgramRenderer) openTag(b *strings.Builder, start int, tag, end string) {
	rec := r.record
	if b != rec.out {
		b.WriteString(end)
		return
	}
	written := b.String()[start:]
	inert := strings.EqualFold(tag, "template")
	if rec.inert == 0 && !inert {
		rec.marks |= scan.StartTag(written)
	}
	// The parser that used to rewrite finished HTML read a backslash inside an
	// attribute value as an escape. Keep its output by leaving such a page to it.
	if rec.walk.attr != "" && strings.IndexByte(written, '\\') >= 0 {
		rec.walk.split = true
	}
	if rec.walk.attr != "" && rec.walk.depth == 0 && !strings.Contains(written, scopeAttrName+"=") {
		void := end == " />"
		if void {
			b.WriteByte(' ')
		}
		rec.walk.writeScope(b)
		if void {
			end = "/>"
		}
	}
	b.WriteString(end)
	if end == ">" {
		rec.walk.open(tag, false)
		if (inert || isTextElement(tag)) && !ir.VoidElements[tag] {
			rec.inert++
		}
	}
}

func (r *fileProgramRenderer) closeTag(b *strings.Builder, tag string) {
	b.WriteString("</")
	b.WriteString(html.EscapeString(tag))
	b.WriteByte('>')
	rec := r.record
	if b != rec.out {
		return
	}
	// A void element with children has an end tag but never opened.
	rec.unbalanced = rec.unbalanced || ir.VoidElements[tag]
	rec.walk.close()
	if rec.inert > 0 && (strings.EqualFold(tag, "template") || isTextElement(tag)) {
		rec.inert--
	}
}

func isTextElement(tag string) bool {
	switch strings.ToLower(tag) {
	case "iframe", "noembed", "noframes", "noscript", "plaintext", "script", "style", "textarea", "title", "xmp":
		return true
	}
	return false
}

// writeHTML writes HTML of unknown origin, which has to be read once.
func (r *fileProgramRenderer) writeHTML(b *strings.Builder, fragment string) {
	rec := r.record
	if b != rec.out {
		b.WriteString(fragment)
		return
	}
	marks, contained := scan.Fragment(fragment)
	if rec.inert == 0 {
		rec.marks |= marks
	}
	rec.inexact = rec.inexact || !contained
	rec.writeFragment(b, fragment)
}

func (rec *htmlRecord) writeFragment(b *strings.Builder, fragment string) {
	if strings.IndexByte(fragment, '<') < 0 {
		b.WriteString(fragment)
		return
	}
	// Balance is judged per fragment, so measure it from a clean state.
	var balance htmlWalk
	balance.feed(nil, fragment)
	if balance.depth != 0 || balance.underflow || balance.split {
		rec.unbalanced = true
	}
	if rec.walk.attr == "" {
		b.WriteString(fragment)
		rec.walk.feed(nil, fragment)
		return
	}
	rec.walk.feed(b, fragment)
}

// writeNodeValue writes a node an expression or slot produced.
func (r *fileProgramRenderer) writeNodeValue(b *strings.Builder, node gosx.Node) {
	rec := r.record
	if b != rec.out {
		b.WriteString(gosx.RenderHTML(node))
		return
	}
	// A large node that needs no rewriting is placed without a copy.
	if rec.inert == 0 && markup.KnownBalanced(node) && (rec.walk.attr == "" || rec.walk.depth > 0) {
		rec.splices = append(rec.splices, htmlSplice{at: b.Len(), node: node})
		return
	}
	marks, exact := markup.CompanionMarks(node, scan.Fragment)
	if rec.inert == 0 {
		rec.marks |= marks
	}
	rec.inexact = rec.inexact || !exact
	rec.writeFragment(b, gosx.RenderHTML(node))
}

// writeValue writes an expression result. Everything but a node is escaped.
func (r *fileProgramRenderer) writeValue(b *strings.Builder, value any) {
	switch v := value.(type) {
	case gosx.Node:
		r.writeNodeValue(b, v)
	case *gosx.Node:
		if v != nil {
			r.writeNodeValue(b, *v)
		}
	case []gosx.Node:
		for _, node := range v {
			r.writeNodeValue(b, node)
		}
	default:
		b.WriteString(renderFileEvaluatedExpr(value))
	}
}

// renderChildrenNode renders children the caller will place later, keeping
// their record on the node.
func (r *fileProgramRenderer) renderChildrenNode(children []ir.NodeID, env fileRenderEnv) gosx.Node {
	if len(children) == 0 {
		return gosx.RawHTML("")
	}
	var b strings.Builder
	saved := *r.record
	r.record.start(&b, "")
	r.writeChildren(&b, children, env)
	node := r.record.finish()
	*r.record = saved
	return node
}

// finish returns the written output as a node.
func (rec *htmlRecord) finish() gosx.Node {
	out := rec.out.String()
	balanced := !rec.unbalanced && !rec.walk.split && !rec.walk.underflow && rec.walk.depth == 0
	if rec.walk.attr != "" && rec.walk.split {
		// The written scopes cannot be trusted: undo them and rewrite the whole.
		return gosx.RawHTML(scopeHTMLFragmentRoots(rec.unscoped(out), html.UnescapeString(rec.walk.attr)))
	}
	raw := func(text string, marks companion.Set) gosx.Node {
		if rec.inexact {
			return gosx.RawHTML(text)
		}
		return markup.MarkedHTML(text, marks, balanced && len(rec.splices) == 0)
	}
	if len(rec.splices) == 0 {
		return raw(out, rec.marks)
	}
	parts := make([]gosx.Node, 0, 2*len(rec.splices)+1)
	from, marks := 0, rec.marks
	for _, splice := range rec.splices {
		parts = append(parts, raw(out[from:splice.at], marks), splice.node)
		from, marks = splice.at, 0
	}
	parts = append(parts, raw(out[from:], 0))
	if !balanced {
		return gosx.Fragment(parts...)
	}
	return markup.BalancedFragment(parts...)
}

// unscoped returns the full output with the written scopes removed.
func (rec *htmlRecord) unscoped(out string) string {
	var b strings.Builder
	scoped, splices := rec.walk.added, rec.splices
	for from := 0; ; {
		next := len(out)
		if len(scoped) > 0 {
			next = scoped[0][0]
		}
		if len(splices) > 0 && splices[0].at <= next {
			b.WriteString(out[from:splices[0].at])
			b.WriteString(gosx.RenderHTML(splices[0].node))
			from, splices = splices[0].at, splices[1:]
			continue
		}
		b.WriteString(out[from:next])
		if len(scoped) == 0 {
			return b.String()
		}
		from, scoped = scoped[0][1], scoped[1:]
	}
}
