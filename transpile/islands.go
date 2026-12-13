package transpile

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"slices"
	"sort"
	"strings"

	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

// Reuse the compiler's resolved signal declarations. Only an explicit slice
// type or a Go slice literal proves the Map callback's element type; the Go
// checker remains responsible for the resulting typed callback.
func islandSliceTypes(p *ir.Program) map[string]map[string]string {
	result := make(map[string]map[string]string)
	for _, component := range p.Components {
		if !component.IsIsland || component.Scope == nil {
			continue
		}
		slices := make(map[string]string)
		for _, signal := range component.Scope.Signals {
			for _, source := range []string{signal.SourceType, signal.InitExpr} {
				expression, err := parser.ParseExpr(source)
				if err != nil {
					continue
				}
				if literal, ok := expression.(*ast.CompositeLit); ok {
					expression = literal.Type
				}
				if slice, ok := expression.(*ast.ArrayType); ok && slice.Len == nil {
					slices[signal.Local] = types.ExprString(slice.Elt)
					break
				}
			}
		}
		for _, computed := range component.Scope.Computeds {
			expression, err := parser.ParseExpr(computed.ReturnType)
			if err != nil {
				continue
			}
			if slice, ok := expression.(*ast.ArrayType); ok && slice.Len == nil {
				slices[computed.Name] = types.ExprString(slice.Elt)
			}
		}
		result[component.Name] = slices
	}
	return result
}

// Implicit event values exist only while a browser handler runs. Give the
// server's Go projection matching zero-valued locals inside that handler,
// using the VM's resolved bindings and types rather than another name list.
// No declarations or instructions are added to the island program.
func projectIslandEvents(source string, p *ir.Program, imports map[string]string, qualifier string, emittedHandlers map[string]string) (string, error) {
	type candidate struct {
		index   int
		named   bool
		sources map[string]string
	}
	var candidates []candidate
	for index, component := range p.Components {
		if !component.IsIsland {
			continue
		}
		named := component.Syntax == ir.ComponentSyntaxStrict && component.Scope != nil && len(component.Scope.Handlers) != 0
		sources := inlineEventSources(p, component.Root)
		if named || len(sources) != 0 {
			candidates = append(candidates, candidate{index, named, sources})
		}
	}
	if len(candidates) == 0 {
		return source, nil
	}
	type insertion struct {
		offset int
		text   string
	}
	var edits []insertion
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "islands.go", source, 0)
	if err != nil {
		return "", fmt.Errorf("island Go projection: %w", err)
	}
	var unresolved map[string][]token.Pos
	for _, candidate := range candidates {
		component := p.Components[candidate.index]
		lowered, err := ir.LowerIsland(p, candidate.index)
		if err != nil {
			return "", fmt.Errorf("island %s: %w", component.Name, err)
		}
		handlers := make(map[string]map[string]string)
		inline := make(map[string]map[string]string)
		for _, handler := range lowered.Handlers {
			inlineSource := candidate.sources[handler.Name]
			if inlineSource == "" && !candidate.named {
				continue
			}
			fields := make(map[string]string)
			pending := append([]program.ExprID(nil), handler.Body...)
			visited := make(map[program.ExprID]bool)
			for len(pending) != 0 {
				id := pending[len(pending)-1]
				pending = pending[:len(pending)-1]
				if visited[id] || int(id) >= len(lowered.Exprs) {
					continue
				}
				visited[id] = true
				expression := lowered.Exprs[id]
				pending = append(pending, expression.Operands...)
				if expression.Op != program.OpEventGet || token.Lookup(expression.Value).IsKeyword() {
					continue
				}
				typ := "any"
				switch expression.Type {
				case program.TypeString:
					typ = "string"
				case program.TypeBool:
					typ = "bool"
				case program.TypeInt:
					typ = "int"
				case program.TypeFloat:
					typ = "float64"
				}
				fields[expression.Value] = typ
			}
			if len(fields) == 0 {
				continue
			}
			if inlineSource != "" {
				inline[inlineSource] = fields
			} else {
				name := handler.Name
				// Factory specializations "<factory>:<n>" collapse to the declared
				// factory, whose specializations share the same event field types.
				if prefix, _, ok := strings.Cut(name, ":"); ok && component.Scope != nil && component.Scope.Locals[prefix] == "factory" {
					name = prefix
				}
				handlers[name] = fields
			}
		}
		for _, declaration := range file.Decls {
			function, ok := declaration.(*ast.FuncDecl)
			if !ok || function.Name.Name != component.Name || function.Body == nil {
				continue
			}
			addLocals := func(handler string, body *ast.FuncLit, fields map[string]string) error {
				var names []string
				for field := range fields {
					if file.Scope.Lookup(field) != nil || imports[field] != "" {
						return fmt.Errorf("island %s handler %s: implicit event field %s is shadowed by a package declaration or import", component.Name, handler, field)
					}
					// Identical inline bodies can have different scopes. Only
					// supply fields the Go resolver left free in this body.
					if handler == "inline" && !slices.ContainsFunc(unresolved[field], func(pos token.Pos) bool {
						return body.Pos() < pos && pos < body.End()
					}) {
						continue
					}
					names = append(names, field)
				}
				if len(names) == 0 {
					return nil
				}
				sort.Strings(names)
				var text strings.Builder
				for _, field := range names {
					fmt.Fprintf(&text, "var %s %s;", field, fields[field])
				}
				edits = append(edits, insertion{offset: fset.Position(body.Body.Lbrace).Offset + 1, text: text.String()})
				return nil
			}
			for _, statement := range function.Body.List {
				assignment, ok := statement.(*ast.AssignStmt)
				if !ok || len(assignment.Lhs) != 1 || len(assignment.Rhs) != 1 {
					continue
				}
				name, ok := assignment.Lhs[0].(*ast.Ident)
				if !ok || len(handlers[name.Name]) == 0 {
					continue
				}
				body, ok := ast.Unparen(assignment.Rhs[0]).(*ast.FuncLit)
				if !ok || body.Body == nil {
					continue
				}
				// A factory returns its handler; implicit fields belong inside
				// that returned literal, not the outer factory body.
				if len(body.Body.List) == 1 {
					if ret, ok := body.Body.List[0].(*ast.ReturnStmt); ok && len(ret.Results) == 1 {
						if inner, ok := ast.Unparen(ret.Results[0]).(*ast.FuncLit); ok && inner.Body != nil {
							body = inner
						}
					}
				}
				if err := addLocals(name.Name, body, handlers[name.Name]); err != nil {
					return "", err
				}
			}
			if len(inline) == 0 {
				continue
			}
			if unresolved == nil {
				unresolved = make(map[string][]token.Pos)
				for _, id := range file.Unresolved {
					unresolved[id.Name] = append(unresolved[id.Name], id.Pos())
				}
			}
			var inlineErr error
			ast.Inspect(function.Body, func(n ast.Node) bool {
				if inlineErr != nil {
					return false
				}
				call, ok := n.(*ast.CallExpr)
				if !ok || len(call.Args) != 2 || !isProjectedAttr(call.Fun, qualifier) {
					return true
				}
				name, ok := call.Args[0].(*ast.BasicLit)
				if !ok || name.Kind != token.STRING || !strings.HasPrefix(name.Value, `"on`) {
					return true
				}
				lit, ok := ast.Unparen(call.Args[1]).(*ast.FuncLit)
				if !ok {
					return true
				}
				expr := source[fset.Position(lit.Pos()).Offset:fset.Position(lit.End()).Offset]
				if original, ok := emittedHandlers[expr]; ok {
					expr = original
				}
				if fields := inline[expr]; len(fields) > 0 {
					inlineErr = addLocals("inline", lit, fields)
				}
				return false
			})
			if inlineErr != nil {
				return "", inlineErr
			}
		}
	}
	sort.Slice(edits, func(i, j int) bool { return edits[i].offset < edits[j].offset })
	var result strings.Builder
	start := 0
	for _, edit := range edits {
		result.WriteString(source[start:edit.offset])
		result.WriteString(edit.text)
		start = edit.offset
	}
	result.WriteString(source[start:])
	return result.String(), nil
}

func inlineEventSources(p *ir.Program, root ir.NodeID) map[string]string {
	var sources map[string]string
	var walk func(ir.NodeID)
	walk = func(id ir.NodeID) {
		if int(id) >= len(p.Nodes) {
			return
		}
		node := p.NodeAt(id)
		for _, attr := range node.Attrs {
			if attr.InlineHandler != nil {
				if sources == nil {
					sources = make(map[string]string)
				}
				sources[attr.InlineHandler.Name] = attr.Expr
			}
		}
		for _, child := range node.Children {
			walk(child)
		}
		for _, child := range node.Slots {
			walk(child)
		}
	}
	walk(root)
	return sources
}

func isProjectedAttr(callee ast.Expr, qualifier string) bool {
	switch name := callee.(type) {
	case *ast.Ident:
		return qualifier == "." && name.Name == "Attr"
	case *ast.SelectorExpr:
		pkg, ok := name.X.(*ast.Ident)
		return ok && pkg.Name == qualifier && name.Sel.Name == "Attr"
	default:
		return false
	}
}
