// Package pagegen turns the IR program of a file-routed .gsx page into Go
// functions that write its HTML. The functions call the runtime in package
// route, which reuses the interpreter's own writers, so both paths produce the
// same bytes. It backs build.pages.compile in gosx.config.json.
//
// A node the generator does not compile (most builtins, bound Go components,
// components from other files and islands) is interpreted in place. So is a tag
// whose declaration the interpreter refuses, which fails the render.
package pagegen

import (
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"html"
	"sort"
	"strconv"
	"strings"

	"m31labs.dev/gosx/internal/gsxexpr"
	"m31labs.dev/gosx/internal/htmlattr"
	"m31labs.dev/gosx/internal/pageexpr"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/route"
)

// Source is one .gsx file the file router renders.
type Source struct {
	// Path is the file on disk; its companion Go files take part in compiling it.
	Path string
	// Name is how reports and logs refer to the file.
	Name string
	Data []byte
}

// Report says what happened to one source.
type Report struct {
	Name string
	// Reason is why the file stays interpreted. It is empty when a function was
	// generated.
	Reason string
	// Interpreted counts, by tag, the nodes a generated page hands to the
	// interpreter.
	Interpreted map[string]int
}

// Generate returns the Go files of one package, keyed by file name, and a
// report for every source.
func Generate(packageName string, sources []Source) (map[string][]byte, []Report, error) {
	files := make(map[string][]byte)
	reports := make([]Report, 0, len(sources))
	// Identical files share one function; the first one's result stands. Each
	// name is registered, so a later edit to any of them can be reported.
	type built struct {
		report       Report
		function, ir string
		constant     bool
	}
	seen := make(map[string]built)
	for i, source := range sources {
		key := route.CompiledSourceHash(source.Data)
		prog, component, err := route.CompilePageSource(source.Path, source.Data)
		if err != nil {
			reports = append(reports, Report{Name: source.Name, Reason: "does not compile: " + err.Error()})
			continue
		}
		// The digest is part of the identity: identical files lower
		// differently when the Go files beside them declare other types.
		identity := key + route.CompiledProgramDigest(prog) + component
		if previous, ok := seen[identity]; ok {
			previous.report.Name = source.Name
			reports = append(reports, previous.report)
			if previous.function != "" {
				file, err := render(packageName, source.Name, registration(key, previous.ir, component, source.Name, previous.function, previous.constant))
				if err != nil {
					return nil, nil, err
				}
				files[fmt.Sprintf("page%d.go", i)] = file
			}
			continue
		}
		g := &generator{prog: prog, goNames: pageexpr.GoNames(prog), prefix: fmt.Sprintf("page%d", i), components: map[string]int{}, interpreted: map[string]int{}, functions: map[int]bool{}}
		for c := range prog.Components {
			g.components[prog.Components[c].Name] = c
		}
		report := Report{Name: source.Name}
		entry := g.components[component]
		comp := &prog.Components[entry]
		result := built{}
		switch {
		case comp.IsIsland:
			report.Reason = component + " is an island"
		case comp.IsEngine:
			report.Reason = component + " is an engine"
		case len(comp.UnexecutedBody) > 0:
			report.Reason = comp.UnexecutedBody[0].Message
		default:
			name := g.component(entry)
			switch {
			case g.compiled == 0:
				report.Reason = "the generator compiles nothing in it; it renders " + strings.Join(sortedTags(g.interpreted), ", ")
			default:
				report.Interpreted = g.interpreted
				result.function, result.ir = name, route.CompiledProgramDigest(prog)
				result.constant = g.constant(entry)
				file, err := render(packageName, source.Name, registration(key, result.ir, component, source.Name, name, result.constant)+g.out.String())
				if err != nil {
					return nil, nil, err
				}
				files[g.prefix+".go"] = file
			}
		}
		result.report = report
		seen[identity] = result
		reports = append(reports, report)
	}
	return files, reports, nil
}

func registration(hash, digest, component, source, function string, constant bool) string {
	extra := ""
	if constant {
		extra = "Constant: true,\n"
	}
	return fmt.Sprintf("func init() {\nroute.RegisterCompiledPage(route.CompiledPage{\nSourceHash: %q,\nIRDigest: %q,\nComponent: %q,\nSource: %q,\nRender: %s,\n%s})\n}\n",
		hash, digest, component, source, function, extra)
}

// constant reports whether a component's markup is fixed: it takes no props and
// holds only elements and text, so nothing in it reads the render scope.
func (g *generator) constant(index int) bool {
	comp := &g.prog.Components[index]
	if comp.Syntax == ir.ComponentSyntaxStrict && comp.PropsType != "" {
		return false
	}
	var fixed func(id ir.NodeID) bool
	fixed = func(id ir.NodeID) bool {
		node := g.prog.NodeAt(id)
		if node == nil {
			return true
		}
		switch node.Kind {
		case ir.NodeText, ir.NodeRawHTML, ir.NodeFragment:
		case ir.NodeElement:
			// A form's attributes can depend on the request.
			if strings.EqualFold(node.Tag, "form") {
				return false
			}
			for _, attr := range node.Attrs {
				if attr.Kind != ir.AttrStatic && attr.Kind != ir.AttrBool {
					return false
				}
			}
		default:
			return false
		}
		for _, child := range node.Children {
			if !fixed(child) {
				return false
			}
		}
		return true
	}
	return fixed(comp.Root)
}

func render(packageName, source, declarations string) ([]byte, error) {
	formatted, err := format.Source([]byte(fmt.Sprintf("// Code generated by gosx build from %s. DO NOT EDIT.\n\npackage %s\n\nimport \"m31labs.dev/gosx/route\"\n\n%s", source, packageName, declarations)))
	if err != nil {
		return nil, fmt.Errorf("format generated code for %s: %w", source, err)
	}
	return formatted, nil
}

func sortedTags(tags map[string]int) []string {
	out := make([]string, 0, len(tags))
	for tag := range tags {
		out = append(out, "<"+tag+">")
	}
	sort.Strings(out)
	if len(out) == 0 {
		return []string{"no markup"}
	}
	return out
}

type generator struct {
	prog        *ir.Program
	prefix      string
	goNames     map[string]pageexpr.NameKind // left to the interpreter
	components  map[string]int
	functions   map[int]bool
	out         strings.Builder
	interpreted map[string]int
	compiled    int
}

// body collects the statements of one function literal and merges adjacent
// static markup.
type body struct {
	code   strings.Builder
	static strings.Builder
	bodyScope
}

// bodyScope is what the code inside one component knows about it.
type bodyScope struct {
	// typed holds the props fields this scope may read from the struct p.
	typed map[string]string
	// comp is the component that the code belongs to.
	comp *ir.Component
}

func (b *body) markup(s string) { b.static.WriteString(s) }

func (b *body) stmt(format string, args ...any) {
	b.flush()
	fmt.Fprintf(&b.code, format+"\n", args...)
}

func (b *body) flush() {
	if b.static.Len() > 0 {
		fmt.Fprintf(&b.code, "w.Raw(%s)\n", strconv.Quote(b.static.String()))
		b.static.Reset()
	}
}

func (b *body) String() string {
	b.flush()
	return b.code.String()
}

var scalarTypes = map[string]bool{
	"string": true, "bool": true,
	"int": true, "int8": true, "int16": true, "int32": true, "int64": true,
	"uint": true, "uint8": true, "uint16": true, "uint32": true, "uint64": true, "uintptr": true,
	"byte": true, "rune": true, "float32": true, "float64": true,
}

// typedFields returns the props fields of a component that compile to struct
// fields: a strict component whose rendered props are all builtin scalars.
func typedFields(comp *ir.Component) map[string]string {
	if comp.Syntax != ir.ComponentSyntaxStrict || len(comp.PropsFields) == 0 {
		return nil
	}
	for name, fieldType := range comp.PropsFields {
		if !scalarTypes[fieldType] || !token.IsIdentifier(name) || name == "_" {
			return nil
		}
	}
	return comp.PropsFields
}

// component emits the function for one component once and returns its name.
func (g *generator) component(index int) string {
	name := fmt.Sprintf("%sComponent%d", g.prefix, index)
	if g.functions[index] {
		return name
	}
	g.functions[index] = true
	comp := &g.prog.Components[index]
	b := &body{bodyScope: bodyScope{typedFields(comp), comp}}
	g.node(b, comp.Root)
	code := b.String()

	var head strings.Builder
	if b.typed != nil {
		fields := make([]string, 0, len(b.typed))
		for field := range b.typed {
			fields = append(fields, field)
		}
		sort.Strings(fields)
		fmt.Fprintf(&g.out, "\ntype %sProps struct {\n", name)
		for _, field := range fields {
			fmt.Fprintf(&g.out, "%s %s\n", field, b.typed[field])
		}
		g.out.WriteString("}\n")
		// A value that is not the declared type leaves the component interpreted.
		fmt.Fprintf(&head, "var p %sProps\nvalues, ok := w.Props()\n", name)
		for _, field := range fields {
			fmt.Fprintf(&head, "if ok {\np.%s, ok = values[%q].(%s)\n}\n", field, field, b.typed[field])
		}
		fmt.Fprintf(&head, "if !ok {\nw.Node(%d)\nreturn\n}\n_ = p\n", comp.Root)
	}
	fmt.Fprintf(&g.out, "\n// %s renders %s.\nfunc %s(w *route.PageWriter) {\n%s%s}\n", name, comp.Name, name, head.String(), code)
	return name
}

// closure returns a function literal that renders children.
func (g *generator) closure(scope bodyScope, children []ir.NodeID) string {
	b := &body{bodyScope: scope}
	for _, child := range children {
		g.node(b, child)
	}
	return "func(w *route.PageWriter) {\n" + b.String() + "}"
}

func (g *generator) interpret(b *body, id ir.NodeID, tag string) {
	// A layout slot is a finished string, not markup to interpret.
	if tag != "Slot" && tag != "Outlet" {
		g.interpreted[tag]++
	}
	b.stmt("w.Node(%d)", id)
}

func (g *generator) node(b *body, id ir.NodeID) {
	node := g.prog.NodeAt(id)
	if node == nil {
		return
	}
	switch node.Kind {
	case ir.NodeElement:
		g.element(b, id, node)
	case ir.NodeComponent:
		g.call(b, id, node)
	case ir.NodeText:
		b.markup(route.CompiledEscapedText(node.Text))
		g.compiled++
	case ir.NodeRawHTML:
		g.compiled++
		b.stmt("w.HTML(%s)", strconv.Quote(node.Text))
	case ir.NodeFragment:
		for _, child := range node.Children {
			g.node(b, child)
		}
	case ir.NodeExpr:
		g.compiled++
		b.stmt("w.At(%d)", id)
		if field, fieldType, ok := typedRead(b.typed, node.Text); ok && fieldType == "string" {
			b.stmt("w.Text(p.%s)", field)
		} else {
			b.stmt("w.Value(%s)", g.expression(b.typed, node.Text))
		}
	}
}

func (g *generator) element(b *body, id ir.NodeID, node *ir.Node) {
	if !htmlattr.ValidTag(node.Tag) {
		return
	}
	tag := html.EscapeString(node.Tag)
	void := ir.VoidElements[node.Tag]
	needsOpen := strings.EqualFold(node.Tag, "form")
	for _, attr := range node.Attrs {
		needsOpen = needsOpen || attr.Kind == ir.AttrSpread
	}
	if needsOpen {
		if void && len(node.Children) > 0 {
			g.interpret(b, id, node.Tag)
			return
		}
		b.stmt("w.Open(%d)", id)
	} else {
		start := "<" + tag
		started := false
		for i, attr := range node.Attrs {
			if !htmlattr.SafeAuthoredName(attr.Name) {
				continue
			}
			if attr.Kind != ir.AttrExpr {
				if started {
					b.markup(route.CompiledStaticAttr(attr))
				} else {
					start += route.CompiledStaticAttr(attr)
				}
				continue
			}
			if !started {
				b.stmt("w.Start(%s)", strconv.Quote(start))
				started = true
			}
			b.stmt("w.AtAttr(%d, %d)", id, i)
			if field, fieldType, ok := typedRead(b.typed, attr.Expr); ok && fieldType == "string" {
				b.stmt("w.AttrString(%q, p.%s)", attr.Name, field)
				continue
			}
			b.stmt("w.Attr(%q, %s)", attr.Name, g.expression(b.typed, attr.Expr))
		}
		if !started {
			b.stmt("w.Start(%s)", strconv.Quote(start))
		}
		end := ">"
		if void && len(node.Children) == 0 {
			end = " />"
		}
		b.stmt("w.OpenTag(%q, %q)", node.Tag, end)
	}
	g.compiled++
	if void && len(node.Children) == 0 {
		return
	}
	for _, child := range node.Children {
		g.node(b, child)
	}
	b.stmt("w.CloseTag(%q)", node.Tag)
}

// call follows the dispatch order of fileProgramRenderer.writeComponent.
func (g *generator) call(b *body, id ir.NodeID, node *ir.Node) {
	if node.IsSyntheticConditional() {
		g.compiled++
		b.stmt("w.If(%d, %s)", id, g.closure(b.bodyScope, node.Children))
		return
	}
	index, declared := g.components[node.Tag]
	// Inside func Link, <Link> is the built-in. See fileRenderEnv.wrapsBuiltin.
	if declared && pageexpr.Builtin(node.Tag) && b.comp == &g.prog.Components[index] && b.comp.Syntax != ir.ComponentSyntaxStrict {
		declared = false
	} else if g.refused(node.Tag) {
		g.interpret(b, id, node.Tag)
		return
	}
	if declared {
		comp := &g.prog.Components[index]
		switch {
		case comp.IsIsland:
			g.interpret(b, id, node.Tag)
			return
		case !comp.IsEngine:
			g.localCall(b, id, node, index)
			return
		}
	}
	switch node.Tag {
	case "If", "Show", "When":
		g.compiled++
		b.stmt("w.Unreplaced(%d, func(w *route.PageWriter) {\nw.If(%d, %s)\n})", id, id, g.closure(b.bodyScope, node.Children))
	case "Each", "For":
		g.compiled++
		// The loop may bind any name, props included, so no typed reads inside.
		b.stmt("w.Unreplaced(%d, func(w *route.PageWriter) {\nw.Each(%d, %s)\n})", id, id, g.closure(bodyScope{comp: b.comp}, node.Children))
	case "Link", "Form", "ActionForm":
		g.compiled++
		tag := "form"
		if node.Tag == "Link" {
			tag = "a"
		}
		b.stmt("w.Unreplaced(%d, func(w *route.PageWriter) {\nw.Open(%d)\n%s(w)\nw.CloseTag(%q)\n})", id, id, g.closure(b.bodyScope, node.Children), tag)
	default:
		g.interpret(b, id, node.Tag)
	}
}

// refused reports whether the file declares tag as something the interpreter
// does not render. The check comes before the built-in tags, as it does there.
func (g *generator) refused(tag string) bool {
	if index, ok := g.components[tag]; ok {
		return len(g.prog.Components[index].UnexecutedBody) > 0
	}
	_, unrendered := g.prog.UnrenderedByName(tag)
	return unrendered
}

func (g *generator) localCall(b *body, id ir.NodeID, node *ir.Node, index int) {
	if len(node.Slots) > 0 {
		g.interpret(b, id, node.Tag)
		return
	}
	g.compiled++
	children := "nil"
	if len(node.Children) > 0 {
		children = g.closure(b.bodyScope, node.Children)
	}
	b.stmt("w.Call(%d, %s, %s)", id, g.component(index), children)
}

// typedRead reports whether src reads one typed props field.
func typedRead(typed map[string]string, src string) (string, string, bool) {
	parsed, err := parser.ParseExpr(strings.TrimSpace(src))
	if err != nil || len(pageexpr.Check(src)) > 0 {
		return "", "", false
	}
	selector, ok := parsed.(*ast.SelectorExpr)
	if !ok {
		return "", "", false
	}
	root, ok := selector.X.(*ast.Ident)
	if !ok || root.Name != "props" {
		return "", "", false
	}
	fieldType, ok := typed[selector.Sel.Name]
	return selector.Sel.Name, fieldType, ok
}

// expression returns the Go code that evaluates src. A name or a chain of
// field reads compiles to direct calls; everything else goes to the
// interpreter's evaluator.
func (g *generator) expression(typed map[string]string, src string) string {
	// An unsupported construct is left to Eval, which reports it.
	if parsed, err := parser.ParseExpr(strings.TrimSpace(src)); err == nil && len(pageexpr.Check(src)) == 0 {
		root, _ := pageexpr.Root(parsed)
		if code, ok := selectorChain(typed, parsed); ok && g.goNames[root] == 0 {
			return code
		}
	}
	return "w.Eval(" + strconv.Quote(src) + ")"
}

func selectorChain(typed map[string]string, expr ast.Expr) (string, bool) {
	switch node := expr.(type) {
	case *ast.Ident:
		if node.Name == "true" || node.Name == "false" || node.Name == "nil" {
			return "", false
		}
		return "w.Ident(" + strconv.Quote(node.Name) + ")", true
	case *ast.SelectorExpr:
		if root, ok := node.X.(*ast.Ident); ok && root.Name == "props" {
			if _, ok := typed[node.Sel.Name]; ok && gsxexpr.SelectorName(node.Sel.Name) == node.Sel.Name {
				return "p." + node.Sel.Name, true
			}
		}
		target, ok := selectorChain(typed, node.X)
		if !ok {
			return "", false
		}
		return "w.Select(" + target + ", " + strconv.Quote(gsxexpr.SelectorName(node.Sel.Name)) + ")", true
	}
	return "", false
}
