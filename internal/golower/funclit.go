// *ast.FuncLit (closure) lowering.
//
// Without this, the lowerer rejected every *ast.FuncLit from expr.go's
// default branch ("unsupported expression *ast.FuncLit"). This adds
// closure support so engine-surface handlers like graph_surface.go's
// Mount can lower their `c.StartLoop(func(dt float64) { ... })`
// animation hook cleanly.
//
// Lowering strategy:
//
//  1. Walk the FuncLit body collecting FREE VARIABLES — identifiers
//     referenced inside the body that are NOT declared in the body
//     (params, `:=` short-decls, range loop binders) and ALSO appear
//     as locals in the enclosing handler's frame. These are the
//     captured locals; the closure carries a reference to them.
//
//  2. Register the FuncLit body as a synthetic FuncDef on the
//     Program — same shape used for user-defined functions — with
//     a generated name `__y_g_funclit_<pos>`. The body's locals
//     (params + internal :=) live in the closure's own frame at
//     invocation time; captured names resolve through the saved
//     caller-frame reference.
//
//  3. Emit OpClosure at the FuncLit site. Value = the synthetic name.
//     Operands = OpLitString entries for each captured local. The VM
//     evaluates each operand to recover the name, then takes a snapshot
//     of the CURRENT frame and stores it on the ClosureVal.
//
//  4. Dispatch: OpIndirectCall sniffs whether its callee resolves to a
//     ClosureVal (via a local lookup) or a registered FuncDef.
//     Closures push a closure-aware frame that consults the
//     captured frame's slots whenever an OpLocalGet / OpAssign /
//     OpLocalSet / OpFieldSet / OpIndexSet hits a captured name.
//
// Capture semantics. Go closures capture VARIABLES, not values: writes
// in the enclosing scope after the closure is created are visible
// inside the closure when it later runs, and writes inside the closure
// are visible to the enclosing scope. The implementation forwards
// reads and writes through the saved caller-frame pointer, which is
// the same `*frame` the enclosing handler is mutating. This matches
// Go's `func(){ count++ }` semantics that production engine surfaces
// (c.StartLoop(func(dt float64) { ... mutate gPos/gVel ...})) rely on.
//
// Discrimination from OpIndirectCall: user-function calls
// resolve `id(args)` where `id` is a bare-identifier match in the
// user-function registry. Closures resolve `cv(args)` where `cv` is a
// LOCAL holding a ClosureVal — the lowerer can't distinguish these
// statically without type info, so the choice is made at runtime in
// evalIndirectCallExpr: if the callee's name is bound to a local that
// holds a ClosureVal, dispatch through the closure path; otherwise
// fall through to the user-function registry.

package golower

import (
	"fmt"
	"go/ast"
	"sort"

	"m31labs.dev/gosx/island/program"
)

// lowerFuncLit lowers a *ast.FuncLit into an OpClosure expression.
//
// The strategy:
//  1. Compute the set of captured names: identifiers referenced inside
//     the body that aren't bound by the body itself (params, := decls,
//     range-loop binders).
//  2. Register a synthetic FuncDef in the program's Funcs slice so
//     OpIndirectCall can dispatch into the body. The FuncDef's Body is
//     a freshly-lowered OpSeq of the body statements.
//  3. Emit OpClosure with the synthetic name in Value and OpLitString
//     operands naming each captured local.
func (c *lowerCtx) lowerFuncLit(fl *ast.FuncLit) program.ExprID {
	if fl.Body == nil {
		// Forward-declared anonymous? Not valid Go for a FuncLit, but
		// be defensive — emit a closure with an empty body.
		fl.Body = &ast.BlockStmt{}
	}

	// Step 1: gather captured names.
	params := paramNames(fl.Type.Params)
	captured := collectCapturedNames(fl, params)

	// Step 2: build the synthetic FuncDef. Use the lexical position as
	// a stable suffix so two FuncLits in the same handler don't share
	// a name.
	synthName := fmt.Sprintf("__y_g_funclit_%d", fl.Pos())

	// Save lowering context that lowerFuncDecl normally swaps. The
	// FuncLit body is lowered as a fresh statement sequence, so the
	// current handler context (return-count, handler-name diagnostics)
	// must be restored after.
	prevHandler := c.handler
	prevResults := c.currentResults
	prevBreaks := c.breaks
	c.breaks = nil
	c.handler = synthName
	c.currentResults = countResults(fl.Type.Results)
	defer func() {
		c.handler = prevHandler
		c.currentResults = prevResults
		c.breaks = prevBreaks
	}()

	// Pre-register the synthetic FuncDef in the user-function registry
	// BEFORE lowering the body so any recursive `f()` inside (rare for
	// closures, but legal in Go via reassignment) can resolve through
	// the user-fn path. This mirrors the user-function pre-pass semantic.
	c.funcs.defs[synthName] = userFuncInfo{
		params:  params,
		results: c.currentResults,
	}

	// Resolve captures against the enclosing scopes before pushing
	// the closure's own scope: a captured name's slot in the
	// enclosing frame may be a mangled shadowing slot.
	resolvedCaptured := make([]string, len(captured))
	for i, name := range captured {
		resolvedCaptured[i] = c.resolvedName(name)
	}
	c.pushScope()
	c.bindSourceNames(params)
	if len(c.scopes) > 0 {
		cur := c.scopes[len(c.scopes)-1]
		for i, name := range captured {
			if _, isParam := cur[name]; !isParam {
				cur[name] = resolvedCaptured[i]
			}
		}
	}
	bodyOps := c.lowerStmtList(fl.Body.List)
	c.popScope()
	seqID := c.addExpr(program.Expr{
		Op:       program.OpSeq,
		Operands: bodyOps,
	})

	c.prog.Funcs = append(c.prog.Funcs, program.FuncDef{
		Name:    synthName,
		Params:  params,
		Body:    []program.ExprID{seqID},
		Results: c.currentResults,
	})

	// Step 3: emit OpClosure. Captured-name operands are OpLitString.
	capOps := make([]program.ExprID, 0, len(resolvedCaptured))
	for _, name := range resolvedCaptured {
		capOps = append(capOps, c.addExpr(program.Expr{
			Op:    program.OpLitString,
			Value: name,
			Type:  program.TypeString,
		}))
	}

	return c.addExpr(program.Expr{
		Op:       program.OpClosure,
		Value:    synthName,
		Operands: capOps,
	})
}

// collectCapturedNames walks the FuncLit body and returns the ordered
// list of identifiers the body references that are NOT bound by the
// body itself. Determinism matters (operand order is observable) so
// names are returned in lexical sort order.
//
// "Bound by the body itself" includes:
//   - Function parameters.
//   - `:=` short variable declarations.
//   - `var` declarations.
//   - Range-loop key/value binders (`for k, v := range`).
//
// Identifiers we DON'T count as captures (false positives to skip):
//   - The blank identifier `_`.
//   - Keywords-like idents (true, false, nil).
//   - Names that resolve to a registered user function or imported
//     package — those route through the dedicated dispatchers and don't
//     live in the caller's frame.
//   - Field-access selectors past the first segment (e.g., in `x.Y`
//     we capture x but not Y).
func collectCapturedNames(fl *ast.FuncLit, params []string) []string {
	bound := make(map[string]bool, len(params)+8)
	for _, p := range params {
		bound[p] = true
	}

	// First sweep: collect every identifier the body BINDS so a second
	// sweep can decide which referenced names are free.
	ast.Inspect(fl.Body, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.AssignStmt:
			if node.Tok.String() == ":=" {
				for _, lhs := range node.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Name != "_" {
						bound[id.Name] = true
					}
				}
			}
		case *ast.ValueSpec:
			for _, name := range node.Names {
				if name != nil && name.Name != "_" {
					bound[name.Name] = true
				}
			}
		case *ast.RangeStmt:
			if node.Tok.String() == ":=" {
				if id, ok := node.Key.(*ast.Ident); ok && id.Name != "_" {
					bound[id.Name] = true
				}
				if id, ok := node.Value.(*ast.Ident); ok && id.Name != "_" {
					bound[id.Name] = true
				}
			}
		case *ast.FuncLit:
			// Nested FuncLits manage their own bindings; skip into
			// their body only via the dedicated lowerer recursion (the
			// outer InsPect will still walk them but the inner bindings
			// only matter to that inner closure's own capture analysis).
			// Returning false here would skip the inner body entirely,
			// which is wrong — keep walking but the inner's own bindings
			// will look the same shape in our gather pass.
		}
		return true
	})

	// Second sweep: every Ident that ISN'T bound here AND isn't a
	// keyword / user function / imported package is a capture. The
	// walk tracks ancestry so selector field names and struct
	// literal field labels (identifiers that are not references) are
	// skipped, while evaluated expressions — including map literal
	// keys and slice indices — still capture.
	seen := make(map[string]bool)
	var stack []ast.Node
	ast.Inspect(fl.Body, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		if id, ok := n.(*ast.Ident); ok && !isNonReferenceIdent(id, stack) {
			maybeCapture(id.Name, bound, seen)
		}
		stack = append(stack, n)
		return true
	})

	out := make([]string, 0, len(seen))
	for name := range seen {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

// isNonReferenceIdent reports whether id, given its ancestor stack
// inside the closure body, is a field name rather than a variable
// reference: the Sel of a selector expression, or the key of a
// struct composite literal element. Map literal keys and slice
// indices are evaluated expressions, so their identifiers remain
// references.
func isNonReferenceIdent(id *ast.Ident, stack []ast.Node) bool {
	if len(stack) == 0 {
		return false
	}
	if sel, ok := stack[len(stack)-1].(*ast.SelectorExpr); ok && sel.Sel == id {
		return true
	}
	if len(stack) >= 2 {
		if kv, ok := stack[len(stack)-1].(*ast.KeyValueExpr); ok && kv.Key == ast.Expr(id) {
			if lit, ok := stack[len(stack)-2].(*ast.CompositeLit); ok {
				switch lit.Type.(type) {
				case *ast.MapType, *ast.ArrayType:
					return false
				}
				return true
			}
		}
	}
	return false
}

// maybeCapture marks name as captured if it isn't a keyword and isn't
// shadowed by a body-local binding. The actual decision of whether the
// name resolves to a parent-frame local vs a package signal vs an
// intrinsic is deferred to runtime: the VM forwards reads/writes
// through the captured-frame pointer when the name is in the closure's
// captured set, falling back to the normal lookup chain otherwise.
func maybeCapture(name string, bound, seen map[string]bool) {
	if name == "" || name == "_" {
		return
	}
	switch name {
	case "true", "false", "nil", "iota":
		return
	}
	if bound[name] {
		return
	}
	seen[name] = true
}

// scanClosureLocals walks the body of a function decl and records every
// local identifier that is ever assigned a *ast.FuncLit value. The
// lowerer uses this set to decide whether a bare-identifier call like
// `f()` should route through OpIndirectCall (closure dispatch via the
// VM's local-lookup-first contract) or fall back to the legacy
// "unsupported user function" diagnostic.
//
// Coverage:
//   - `f := func() { ... }` short-var decl
//   - `f = func() { ... }` plain assignment
//   - `var f = func() { ... }` long-form var decl
//
// The set is intentionally permissive: a name that's assigned a
// FuncLit anywhere in the body counts, even if some control-flow path
// would leave it unassigned. The VM resolves the actual ClosureVal
// shape at evaluation time and falls back to the user-function
// registry / `unknown_callee` diagnostic when the local doesn't carry
// a closure.
func scanClosureLocals(body *ast.BlockStmt) map[string]bool {
	out := make(map[string]bool)
	if body == nil {
		return out
	}
	ast.Inspect(body, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.AssignStmt:
			// Same-position LHS/RHS gives `f := func(){}` and
			// `f = func(){}` symmetry. Walk pairs by index.
			for i, lhs := range node.Lhs {
				if i >= len(node.Rhs) {
					break
				}
				if _, ok := node.Rhs[i].(*ast.FuncLit); !ok {
					continue
				}
				if id, ok := lhs.(*ast.Ident); ok && id.Name != "_" {
					out[id.Name] = true
				}
			}
		case *ast.ValueSpec:
			for i, name := range node.Names {
				if name == nil || name.Name == "_" {
					continue
				}
				if i >= len(node.Values) {
					continue
				}
				if _, ok := node.Values[i].(*ast.FuncLit); ok {
					out[name.Name] = true
				}
			}
		}
		return true
	})
	return out
}

// isClosureLocal reports whether name is recorded in the current
// handler's closure-local set (populated by scanClosureLocals at the
// start of lowerFuncDecl). Used by lowerCallExpr's bare-identifier
// fallback to decide between OpIndirectCall and the legacy diagnostic.
func (c *lowerCtx) isClosureLocal(name string) bool {
	return c.closureLocals[name]
}
