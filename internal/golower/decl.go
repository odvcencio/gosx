// Top-level declaration lowering. Functions become handlers; package
// vars become signal definitions; everything else is rejected with a
// pointer at the escape hatch.

package golower

import (
	"go/ast"
	"go/token"

	"m31labs.dev/gosx/island/program"
)

// lowerTopLevelDecl dispatches by declaration kind.
func (c *lowerCtx) lowerTopLevelDecl(decl ast.Decl) {
	switch d := decl.(type) {
	case *ast.FuncDecl:
		c.lowerFuncDecl(d)
	case *ast.GenDecl:
		c.lowerGenDecl(d)
	default:
		c.addIssue(decl, "unsupported top-level declaration", escapeHatchSuggestion)
	}
}

// lowerFuncDecl emits a program.Handler whose Body is a single OpSeq
// expression. Parameters become locals declared in the handler's
// frame before the body runs; the caller (engine/surface/surfacebuild)
// is responsible for populating those locals from event data before
// invoking the handler.
//
// Function receivers are rejected — engine-surface handlers are always
// top-level package functions per the runtime symbol table.
func (c *lowerCtx) lowerFuncDecl(fn *ast.FuncDecl) {
	if fn.Recv != nil {
		c.handler = fn.Name.Name
		c.addIssue(fn, "method receivers are not supported in engine-surface handlers", escapeHatchSuggestion)
		return
	}
	c.handler = fn.Name.Name
	// Thread the declared return-value count through so
	// lowerReturnStmt knows whether to emit the multi-value ObjectVal
	// carrier or stay on the single-return path.
	prevResults := c.currentResults
	prevClosureLocals := c.closureLocals
	prevBreaks := c.breaks
	c.breaks = nil
	c.currentResults = countResults(fn.Type.Results)
	// Populate the per-handler closure-local set so
	// lowerCallExpr can route `f()` where f is a local holding a
	// ClosureVal through OpIndirectCall instead of the legacy
	// "unsupported user function" diagnostic.
	c.closureLocals = scanClosureLocals(fn.Body)
	c.pushScope()
	c.bindSourceNames(paramNames(fn.Type.Params))
	defer func() {
		c.popScope()
		c.handler = ""
		c.currentResults = prevResults
		c.closureLocals = prevClosureLocals
		c.breaks = prevBreaks
	}()

	if fn.Body == nil {
		// Forward declaration / external linkage — skip silently.
		return
	}

	// Parameters are NOT pre-declared as locals. The runtime supplies
	// parameter values through the props table (engine/surface/surfacebuild
	// is responsible for populating those
	// props from event data before invoking the handler). The
	// OpLocalGet fallback chain (frame → signals → props) then
	// resolves a bare parameter reference to the prop value.
	//
	// Declaring parameters as locals here would shadow the props with
	// zero values, which is why the previous attempt failed silently.
	bodyOps := c.lowerStmtList(fn.Body.List)

	seqID := c.addExpr(program.Expr{
		Op:       program.OpSeq,
		Operands: bodyOps,
	})

	c.prog.Handlers = append(c.prog.Handlers, program.Handler{
		Name: fn.Name.Name,
		Body: []program.ExprID{seqID},
	})

	// Every user function is ALSO registered as a FuncDef
	// so OpIndirectCall can dispatch into it from another handler.
	// Reusing the same Body ExprID keeps the lowering single-pass —
	// edits flow into both call sites and the event-dispatch path
	// uniformly. The registry pre-pass (scanUserFuncs) populates the
	// param/result metadata so we don't re-walk the FieldList here.
	if info, ok := c.lookupUserFunc(fn.Name.Name); ok {
		c.prog.Funcs = append(c.prog.Funcs, program.FuncDef{
			Name:    fn.Name.Name,
			Params:  info.params,
			Body:    []program.ExprID{seqID},
			Results: info.results,
		})
	}
}

// lowerGenDecl handles `var` and `const` declarations. `var x = expr`
// becomes a signal whose init expression is the lowered expr. `const`
// is treated the same way for the supported subset: constants
// participate as initial signal values, which is good enough for the
// engine-surface authoring contract.
//
// `import` and `type` GenDecls are ignored — imports don't carry to
// the VM, type aliases are erased.
func (c *lowerCtx) lowerGenDecl(d *ast.GenDecl) {
	switch d.Tok {
	case token.IMPORT, token.TYPE:
		return
	case token.VAR, token.CONST:
		for _, spec := range d.Specs {
			vs, ok := spec.(*ast.ValueSpec)
			if !ok {
				continue
			}
			c.lowerValueSpec(vs)
		}
	default:
		c.addIssue(d, "unsupported GenDecl token", escapeHatchSuggestion)
	}
}

// lowerValueSpec turns one `var x[, y] = a[, b]` line into one signal
// definition per name. A name with no initializer becomes a signal
// initialized to the zero value of its declared type (or TypeAny when
// the type is unknown).
func (c *lowerCtx) lowerValueSpec(vs *ast.ValueSpec) {
	exprType := goExprType(vs.Type)
	for i, name := range vs.Names {
		if name == nil || name.Name == "_" {
			continue
		}
		var initID program.ExprID
		if i < len(vs.Values) {
			initID = c.lowerExpr(vs.Values[i])
		} else {
			// Zero-value initializer.
			initID = c.addExpr(zeroValueExpr(exprType))
		}
		c.prog.Signals = append(c.prog.Signals, program.SignalDef{
			Name: name.Name,
			Type: exprType,
			Init: initID,
		})
	}
}

// orderPackageSignals reorders prog.Signals so every initializer
// runs after the package variables it reads, preserving declaration
// order among initializers that are simultaneously ready. Go
// initializes package variables in dependency order, including
// references reached transitively through called user functions;
// references that form a cycle keep declaration order (the Go
// checker rejects true initialization cycles upstream).
func (c *lowerCtx) orderPackageSignals() {
	signals := c.prog.Signals
	if len(signals) < 2 {
		return
	}
	indexByName := make(map[string]int, len(signals))
	for i, sig := range signals {
		if _, exists := indexByName[sig.Name]; !exists {
			indexByName[sig.Name] = i
		}
	}
	funcBodies := make(map[string][]program.ExprID, len(c.prog.Funcs))
	for _, fn := range c.prog.Funcs {
		if _, exists := funcBodies[fn.Name]; !exists {
			funcBodies[fn.Name] = fn.Body
		}
	}
	deps := make([]map[int]bool, len(signals))
	for i, sig := range signals {
		found := make(map[int]bool)
		visited := make(map[program.ExprID]bool)
		var walk func(program.ExprID)
		walk = func(id program.ExprID) {
			if int(id) >= len(c.exprs) || visited[id] {
				return
			}
			visited[id] = true
			e := c.exprs[id]
			if e.Op == program.OpLocalGet {
				if dep, ok := indexByName[e.Value]; ok && dep != i {
					found[dep] = true
				}
			}
			if e.Op == program.OpIndirectCall {
				for _, bodyID := range funcBodies[e.Value] {
					walk(bodyID)
				}
			}
			for _, operand := range e.Operands {
				walk(operand)
			}
		}
		walk(sig.Init)
		deps[i] = found
	}

	ordered := make([]program.SignalDef, 0, len(signals))
	done := make([]bool, len(signals))
	first := 0 // every signal before first is done
	for len(ordered) < len(signals) {
		for done[first] {
			first++
		}
		progress := false
		for i := first; i < len(signals); i++ {
			if done[i] {
				continue
			}
			ready := true
			for dep := range deps[i] {
				if !done[dep] {
					ready = false
					break
				}
			}
			if ready {
				ordered = append(ordered, signals[i])
				done[i] = true
				progress = true
				break
			}
		}
		if !progress {
			for i, sig := range signals {
				if !done[i] {
					ordered = append(ordered, sig)
				}
			}
			break
		}
	}
	c.prog.Signals = ordered
}

// goExprType maps a Go AST type expression to a program.ExprType for
// signal typing. Best-effort: unknown types become TypeAny so the
// runtime relies on Value's intrinsic typing.
func goExprType(t ast.Expr) program.ExprType {
	ident, ok := t.(*ast.Ident)
	if !ok {
		return program.TypeAny
	}
	switch ident.Name {
	case "int", "int8", "int16", "int32", "int64",
		"uint", "uint8", "uint16", "uint32", "uint64", "byte", "rune":
		return program.TypeInt
	case "float32", "float64":
		return program.TypeFloat
	case "bool":
		return program.TypeBool
	case "string":
		return program.TypeString
	default:
		return program.TypeAny
	}
}

// zeroValueExpr returns an Expr that evaluates to the zero value of typ.
// Used for `var x int` where no explicit initializer is given.
func zeroValueExpr(typ program.ExprType) program.Expr {
	switch typ {
	case program.TypeInt:
		return program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt}
	case program.TypeFloat:
		return program.Expr{Op: program.OpLitFloat, Value: "0", Type: program.TypeFloat}
	case program.TypeBool:
		return program.Expr{Op: program.OpLitBool, Value: "false", Type: program.TypeBool}
	case program.TypeString:
		return program.Expr{Op: program.OpLitString, Value: "", Type: program.TypeString}
	default:
		// TypeAny zero is an empty string literal — the closest thing
		// to nil the Value type carries without panicking on later
		// arithmetic. The lowerer rarely takes this path for handlers.
		return program.Expr{Op: program.OpLitString, Value: "", Type: program.TypeAny}
	}
}
