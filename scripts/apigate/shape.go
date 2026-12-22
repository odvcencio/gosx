package main

import (
	"bytes"
	"cmp"
	"fmt"
	"go/ast"
	"go/printer"
	"go/token"
	"go/types"
	"path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// decls records the declarations of one file at a time.
type decls struct {
	fset   *token.FileSet
	module string
	pkgs   map[string]*sourcePkg
	// local holds the unexported types of each folder, so that a constraint
	// that names one compares by what it says. Build tags allow several
	// declarations of one name.
	local map[string][]ast.Expr

	dir, rel string
	imports  map[string]string // local name to import path
}

func newDecls(fset *token.FileSet, module string, pkgs map[string]*sourcePkg, files []sourceFile) *decls {
	d := &decls{fset: fset, module: module, pkgs: pkgs, local: map[string][]ast.Expr{}}
	for _, f := range files {
		for _, decl := range f.ast.Decls {
			if g, ok := decl.(*ast.GenDecl); ok {
				for _, spec := range g.Specs {
					if s, ok := spec.(*ast.TypeSpec); ok && !s.Name.IsExported() {
						key := f.dir + "." + s.Name.Name
						d.local[key] = append(d.local[key], s.Type)
					}
				}
			}
		}
	}
	return d
}

// folder returns the folder of an import path of this module.
func (d *decls) folder(importPath string) (string, bool) {
	if importPath == d.module {
		return ".", true
	}
	return strings.CutPrefix(importPath, d.module+"/")
}

func (d *decls) file(f sourceFile) {
	d.dir, d.rel, d.imports = f.dir, f.rel, map[string]string{}
	for _, im := range f.ast.Imports {
		p, err := strconv.Unquote(im.Path.Value)
		if err != nil {
			continue
		}
		name := path.Base(p)
		if dir, ok := d.folder(p); ok && d.pkgs[dir] != nil && d.pkgs[dir].name != "" {
			name = d.pkgs[dir].name
		}
		if im.Name != nil {
			name = im.Name.Name
		}
		d.imports[name] = p
	}
	p := d.pkgs[d.dir]
	for _, decl := range f.ast.Decls {
		switch x := decl.(type) {
		case *ast.FuncDecl:
			d.function(p, x)
		case *ast.GenDecl:
			for _, spec := range x.Specs {
				switch s := spec.(type) {
				case *ast.TypeSpec:
					d.typeSpec(p, x, s)
				case *ast.ValueSpec:
					for _, n := range s.Names {
						if !n.IsExported() {
							continue
						}
						d.add(p, n.Name, n.Pos(), hasDoc(s.Doc) || hasDoc(x.Doc) || hasDoc(s.Comment), symbol{})
						d.ref(p.refs, n.Name, s.Type)
						// A declared type is all that callers see of the value.
						if s.Type == nil {
							for _, v := range s.Values {
								d.ref(p.refs, n.Name, outer(v))
							}
						}
					}
				}
			}
		}
	}
}

func (d *decls) add(p *sourcePkg, name string, at token.Pos, documented bool, more symbol) {
	s, ok := p.symbols[name]
	if !ok {
		s.pos = fmt.Sprintf("%s:%d", d.rel, d.fset.Position(at).Line)
	}
	s.documented = s.documented || documented
	for _, v := range more.params {
		if !slices.ContainsFunc(s.params, func(have []string) bool { return slices.Equal(have, v) }) {
			s.params = append(s.params, v)
		}
	}
	for _, v := range more.iface {
		s.iface = addOnce(s.iface, v)
	}
	s.constraint = s.constraint || more.constraint
	s.isType = s.isType || more.isType
	s.alias = s.alias || more.alias
	p.symbols[name] = s
}

func addOnce(list []string, v string) []string {
	if !slices.Contains(list, v) {
		list = append(list, v)
		sort.Strings(list)
	}
	return list
}

func (d *decls) function(p *sourcePkg, x *ast.FuncDecl) {
	if !x.Name.IsExported() {
		return
	}
	if x.Recv != nil && len(x.Recv.List) == 1 {
		recv := receiver(x.Recv.List[0].Type)
		d.ref(p.refs, recv, x.Type)
		if ast.IsExported(recv) {
			d.add(p, recv+"."+x.Name.Name, x.Pos(), hasDoc(x.Doc), symbol{})
		}
		return
	}
	d.ref(p.refs, x.Name.Name, x.Type)
	d.add(p, x.Name.Name, x.Pos(), hasDoc(x.Doc), symbol{params: [][]string{d.typeParams(x.Type.TypeParams)}})
}

func (d *decls) typeSpec(p *sourcePkg, g *ast.GenDecl, s *ast.TypeSpec) {
	name := s.Name.Name
	// Field tags and type sets are read before normalising renames anything.
	d.ref(p.refs, name, s.Type)
	if s.TypeParams != nil {
		for _, f := range s.TypeParams.List {
			d.ref(p.refs, name, f.Type)
		}
	}
	if s.Assign.IsValid() {
		switch s.Type.(type) {
		case *ast.Ident, *ast.SelectorExpr, *ast.IndexExpr, *ast.IndexListExpr:
			d.ref(p.embeds, name, s.Type)
		}
	}
	switch t := s.Type.(type) {
	case *ast.StructType:
		for _, f := range t.Fields.List {
			tag := ""
			if f.Tag != nil {
				tag = normalTag(f.Tag.Value)
			}
			names := f.Names
			if len(names) == 0 {
				d.ref(p.embeds, name, f.Type)
				names = []*ast.Ident{ast.NewIdent(embeddedName(f.Type))}
			}
			for _, n := range names {
				if n.IsExported() {
					key := name + "." + n.Name
					p.tags[key] = addOnce(p.tags[key], tag)
					p.embedded[key] = p.embedded[key] || len(f.Names) == 0
				}
			}
		}
	case *ast.InterfaceType:
		for _, f := range t.Methods.List {
			if len(f.Names) == 0 {
				d.ref(p.embeds, name, f.Type)
			}
		}
	}
	if !s.Name.IsExported() {
		return
	}
	more := symbol{isType: true, alias: s.Assign.IsValid()}
	for _, t := range d.resolve(s.Type, 0) {
		if in, ok := t.(*ast.InterfaceType); ok {
			more.constraint = more.constraint || d.isConstraint(in, 0)
			more.iface = addOnce(more.iface, d.normal(in, nil, 0))
		}
	}
	more.params = [][]string{d.typeParams(s.TypeParams)}
	d.add(p, name, s.Pos(), hasDoc(s.Doc) || hasDoc(g.Doc), more)
}

// resolve follows unexported names to what they are declared as.
func (d *decls) resolve(e ast.Expr, depth int) []ast.Expr {
	if id, ok := e.(*ast.Ident); ok && depth <= 8 {
		var out []ast.Expr
		for _, t := range d.local[d.dir+"."+id.Name] {
			out = append(out, d.resolve(t, depth+1)...)
		}
		if len(out) > 0 {
			return out
		}
	}
	return []ast.Expr{e}
}

// outer is the part of a value that gives it its type: the type of a literal or
// conversion, or the function called, but not what goes into them.
func outer(v ast.Expr) ast.Expr {
	switch x := v.(type) {
	case *ast.ParenExpr:
		return outer(x.X)
	case *ast.UnaryExpr:
		return outer(x.X)
	case *ast.CompositeLit:
		return x.Type
	case *ast.CallExpr:
		if id, ok := x.Fun.(*ast.Ident); ok && (id.Name == "new" || id.Name == "make") && len(x.Args) > 0 {
			return x.Args[0]
		}
		return outer(x.Fun)
	}
	return v
}

func embeddedName(e ast.Expr) string {
	if s, ok := e.(*ast.StarExpr); ok {
		e = s.X
	}
	if s, ok := e.(*ast.SelectorExpr); ok {
		return s.Sel.Name
	}
	return receiver(e)
}

// ref records in m the types that node shows to whoever can see it: exported
// and embedded fields, signatures, and the type of a value.
func (d *decls) ref(m map[string][]string, node string, e ast.Expr) {
	if e == nil {
		return
	}
	var walk func(ast.Node) bool
	visit := func(n ast.Node) {
		if n != nil {
			ast.Inspect(n, walk)
		}
	}
	walk = func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.SelectorExpr:
			if id, ok := x.X.(*ast.Ident); ok {
				if dir, ok := d.folder(d.imports[id.Name]); ok {
					m[node] = addOnce(m[node], dir+"."+x.Sel.Name)
					return false
				}
			}
			visit(x.X)
			return false
		case *ast.Ident:
			m[node] = addOnce(m[node], d.dir+"."+x.Name)
		case *ast.StructType:
			for _, f := range x.Fields.List {
				if len(f.Names) == 0 || slices.ContainsFunc(f.Names, (*ast.Ident).IsExported) {
					visit(f.Type)
				}
			}
			return false
		case *ast.Field:
			visit(x.Type)
			return false
		case *ast.FuncLit:
			visit(x.Type)
			return false
		}
		return true
	}
	visit(e)
}

// typeParams returns the constraint of each type parameter, with the parameters
// named by position so that renaming one is no change.
func (d *decls) typeParams(list *ast.FieldList) []string {
	if list == nil {
		return []string{}
	}
	names := map[string]string{}
	for _, f := range list.List {
		for _, n := range f.Names {
			names[n.Name] = "$" + strconv.Itoa(len(names)+1)
		}
	}
	var out []string
	for _, f := range list.List {
		c := d.normal(f.Type, names, 0)
		for range f.Names {
			out = append(out, c)
		}
	}
	return out
}

// normal writes a constraint so that two that mean the same read the same.
func (d *decls) normal(e ast.Expr, params map[string]string, depth int) string {
	if depth > 8 {
		return "..."
	}
	switch x := e.(type) {
	case *ast.ParenExpr:
		return d.normal(x.X, params, depth)
	case *ast.BinaryExpr:
		terms := append(strings.Split(d.normal(x.X, params, depth), " | "), d.normal(x.Y, params, depth))
		sort.Strings(terms)
		return strings.Join(terms, " | ")
	case *ast.UnaryExpr:
		return x.Op.String() + d.normal(x.X, params, depth)
	case *ast.InterfaceType:
		var elems []string
		for _, f := range x.Methods.List {
			if len(f.Names) == 0 {
				elems = append(elems, d.normal(f.Type, params, depth+1))
				continue
			}
			elems = append(elems, f.Names[0].Name+strings.TrimPrefix(d.print(f.Type, params), "func"))
		}
		sort.Strings(elems)
		if len(elems) == 0 {
			return "any"
		}
		if len(x.Methods.List) == 1 && len(x.Methods.List[0].Names) == 0 {
			return elems[0]
		}
		return "interface{ " + strings.Join(elems, "; ") + " }"
	case *ast.Ident:
		if decls := d.resolve(x, depth); params[x.Name] == "" && decls[0] != e {
			var each []string
			for _, t := range decls {
				each = addOnce(each, d.normal(t, params, depth+1))
			}
			return strings.Join(each, " or ")
		}
	}
	return d.print(e, params)
}

// print writes an expression with type parameters by position and imported
// names by their full path.
func (d *decls) print(e ast.Expr, params map[string]string) string {
	var renamed []*ast.Ident
	var old []string
	ast.Inspect(e, func(n ast.Node) bool {
		var id *ast.Ident
		to := ""
		switch x := n.(type) {
		case *ast.SelectorExpr:
			if id, _ = x.X.(*ast.Ident); id != nil {
				to = d.imports[id.Name]
			}
		case *ast.Ident:
			id, to = x, params[x.Name]
		}
		if id != nil && to != "" {
			renamed, old = append(renamed, id), append(old, id.Name)
			id.Name = to
			return false
		}
		return true
	})
	var b bytes.Buffer
	printer.Fprint(&b, d.fset, e)
	for i, id := range renamed {
		id.Name = old[i]
	}
	return strings.Join(strings.Fields(b.String()), " ")
}

// isConstraint reports whether an interface says which types satisfy it, not
// only which methods they have.
func (d *decls) isConstraint(t *ast.InterfaceType, depth int) bool {
	for _, f := range t.Methods.List {
		if len(f.Names) > 0 || depth > 8 {
			continue
		}
		switch x := f.Type.(type) {
		case *ast.Ident:
			if obj := types.Universe.Lookup(x.Name); obj != nil {
				if x.Name != "any" && x.Name != "error" {
					return true
				}
			} else if slices.ContainsFunc(d.resolve(x, 0), func(t ast.Expr) bool {
				in, ok := t.(*ast.InterfaceType)
				return ok && d.isConstraint(in, depth+1)
			}) {
				return true
			}
		case *ast.SelectorExpr:
			if id, ok := x.X.(*ast.Ident); ok && (d.imports[id.Name] == "cmp" || strings.HasSuffix(d.imports[id.Name], "/constraints")) {
				return true
			}
		default:
			return true
		}
	}
	return false
}

var tagPair = regexp.MustCompile(`([^\s:"]+):("(?:\\.|[^"\\])*")`)

// normalTag orders the keys of a struct tag, so that only its meaning counts.
func normalTag(literal string) string {
	tag, err := strconv.Unquote(literal)
	if err != nil {
		return ""
	}
	var pairs []string
	for _, m := range tagPair.FindAllStringSubmatch(tag, -1) {
		pairs = append(pairs, m[1]+":"+m[2])
	}
	sort.Strings(pairs)
	return strings.Join(pairs, " ")
}

// widens reports whether every caller of the old type parameters still compiles
// against the new ones.
func widens(old, new []string) bool {
	if len(old) != len(new) {
		return false
	}
	for i, o := range old {
		n := new[i]
		// A constraint that is one exact type, or that names another type
		// parameter, lets a caller leave type arguments to be inferred.
		exact := strings.ContainsAny(o[:1], "[*") || strings.HasPrefix(o, "map[") || strings.HasPrefix(o, "chan ") ||
			strings.HasPrefix(o, "func(") || strings.HasPrefix(o, "struct") ||
			o != "any" && o != "comparable" && o != "error" && types.Universe.Lookup(o) != nil
		switch {
		case o == n:
		case strings.Contains(o, "$") || exact:
			return false
		case n == "any":
		case strings.HasPrefix(o, "interface") || strings.HasPrefix(n, "interface"):
			return false
		default:
			// A constraint declared once per build keeps its order, so each
			// build is compared with itself.
			was, now := strings.Split(o, " or "), strings.Split(n, " or ")
			for b := range was {
				if len(was) != len(now) {
					return false
				}
				have := strings.Split(now[b], " | ")
				for _, term := range strings.Split(was[b], " | ") {
					if !slices.Contains(have, term) && !slices.Contains(have, "~"+term) {
						return false
					}
				}
			}
			// A single term such as error or a named interface is not a list
			// of types, so a longer list does not contain what it allowed.
			if !strings.ContainsAny(o, "~|") {
				return false
			}
		}
	}
	return true
}

// says replaces the name of each exported constraint with what it says, so that
// giving an inline constraint a name is no change.
func says(params []string, p *sourcePkg) []string {
	out := slices.Clone(params)
	for i, c := range out {
		if s := p.symbols[c]; len(s.iface) == 1 {
			out[i] = s.iface[0]
		}
	}
	return out
}

// shapeChanges lists the changes that apidiff does not see, in the form of its
// lines. reported holds the lines it did print.
func shapeChanges(module string, old, new map[string]*sourcePkg, reported []string) []string {
	var out []string
	for dir, o := range old {
		n := new[dir]
		if n == nil || o.ignored || n.ignored {
			continue
		}
		prefix := "- ./" + dir + "."
		if dir == "." {
			prefix = "- "
		}
		if o.name != n.name {
			out = append(out, "- package "+path.Join(module, dir)+": name changed from "+o.name+" to "+n.name)
		}
		add := func(symbol, format string, args ...any) {
			// apidiff shows type parameters in its lines about a type, but never
			// in those about a function.
			for _, line := range reported {
				if o.symbols[symbol].isType && (strings.HasPrefix(line, prefix+symbol+": ") || strings.HasPrefix(line, prefix+symbol+"[")) {
					return
				}
			}
			out = append(out, prefix+symbol+": "+fmt.Sprintf(format, args...))
		}
		for name, was := range o.symbols {
			is, ok := n.symbols[name]
			if !ok {
				continue
			}
			for _, v := range is.params {
				if len(was.params) > 0 && !slices.ContainsFunc(was.params, func(w []string) bool { return widens(w, v) || slices.Equal(says(w, o), says(v, n)) }) {
					add(name, "type parameters changed from [%s] to [%s]", strings.Join(was.params[0], ", "), strings.Join(v, ", "))
					break
				}
			}
			if (was.constraint || is.constraint) && !slices.Equal(was.iface, is.iface) {
				add(name, "constraint changed from %s to %s", strings.Join(was.iface, " or "), strings.Join(is.iface, " or "))
			}
		}
		// One line for each type, however many of its fields changed.
		fields := map[string][]string{}
		for key, was := range o.tags {
			is, ok := n.tags[key]
			typ, field, _ := strings.Cut(key, ".")
			// The json name of a field with no tag; an embedded one has none.
			name := field
			if n.embedded[key] {
				name = ""
			}
			if ok && !slices.Equal(was, is) && tagsBroke(was, is, name) {
				// The tags are part of the line, so that an accepted line does
				// not cover a later change to the same field.
				fields[typ] = addOnce(fields[typ], field+" "+showTags(was)+" to "+showTags(is))
			}
		}
		for typ, changed := range fields {
			out = append(out, prefix+typ+tagChange+strings.Join(changed, "; "))
		}
	}
	return out
}

const tagChange = ": field tags changed: "

func showTags(declared []string) string {
	each := slices.Clone(declared)
	for i := range each {
		each[i] = cmp.Or(each[i], "(no tag)")
	}
	return strings.Join(each, " or ")
}

// tagsBroke compares the tags that each build declares. Nothing says which old
// one pairs with which new one, so each must suit one of the other side.
func tagsBroke(was, is []string, name string) bool {
	return slices.ContainsFunc(is, func(v string) bool {
		return !slices.ContainsFunc(was, func(w string) bool { return !tagBroke(w, v, name) })
	}) || slices.ContainsFunc(was, func(w string) bool {
		return !slices.ContainsFunc(is, func(v string) bool { return !tagBroke(w, v, name) })
	})
}

// tagBroke reports a key that was changed or removed, or a new json key that
// renames the field or changes when it is written. An embedded field has no name
// of its own: any json name nests its fields.
func tagBroke(was, is, name string) bool {
	have := tagPair.FindAllString(is, -1)
	for _, pair := range tagPair.FindAllString(was, -1) {
		if !slices.Contains(have, pair) {
			return true
		}
	}
	for _, pair := range have {
		if strings.HasPrefix(pair, "json:") && !strings.Contains(was, "json:") && pair != `json:"`+name+`"` && !(name == "" && strings.HasPrefix(pair, `json:",`)) {
			return true
		}
	}
	return false
}

func internalPath(dir string) bool {
	return slices.Contains(strings.Split(dir, "/"), "internal")
}

// promised reports whether callers may rely on what the package exports.
func (in input) promised(dir string, p *sourcePkg) bool {
	return !p.ignored && !internalPath(dir) && in.tier(dir) == "stable"
}

// reached maps each type that the exported symbols of stable packages lead to
// along edges, as "folder.Name", to those packages.
func reached(in input, edges func(*sourcePkg) map[string][]string) map[string][]string {
	out := map[string][]string{}
	for _, tree := range []map[string]*sourcePkg{in.Old, in.New} {
		for dir, p := range tree {
			if !in.promised(dir, p) {
				continue
			}
			var queue []string
			for name := range p.symbols {
				if !strings.Contains(name, ".") {
					queue = append(queue, dir+"."+name)
				}
			}
			seen := map[string]bool{}
			for len(queue) > 0 {
				node := queue[0]
				queue = queue[1:]
				if seen[node] {
					continue
				}
				seen[node] = true
				out[node] = addOnce(out[node], dir)
				i := strings.LastIndex(node, ".")
				if q := tree[node[:i]]; q != nil {
					queue = append(queue, edges(q)[node[i+1:]]...)
				}
			}
		}
	}
	return out
}

// publicNames lists what callers call the type at target: the exported symbols
// of stable packages that show it, with no other such symbol in between.
func publicNames(in input, target string) []string {
	var out []string
	for _, tree := range []map[string]*sourcePkg{in.Old, in.New} {
		for dir, p := range tree {
			if !in.promised(dir, p) {
				continue
			}
			for name := range p.symbols {
				seen := map[string]bool{}
				queue := slices.Clone(p.refs[name])
				for len(queue) > 0 {
					node := queue[0]
					queue = queue[1:]
					if node == target {
						out = addOnce(out, name)
						break
					}
					i := strings.LastIndex(node, ".")
					q := tree[node[:i]]
					if seen[node] || q == nil {
						continue
					}
					seen[node] = true
					if _, named := q.symbols[node[i+1:]]; !named || !in.promised(node[:i], q) {
						queue = append(queue, q.refs[node[i+1:]]...)
					}
				}
			}
		}
	}
	return out
}
