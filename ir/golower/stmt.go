// Statement lowering: turns each ast.Stmt into one (or a small bundle
// of) opcode expressions chained through OpSeq.
//
// The translation deliberately mirrors Go semantics where possible
// without claiming full coverage. Constructs outside the supported
// subset emit Issue entries (so the build can fail with all problems
// at once) and produce an OpSeq-noop placeholder so subsequent
// statements keep lowering — this gives authors a complete picture of
// what needs the escape hatch instead of one-error-at-a-time iteration.

package golower

import (
	"fmt"
	"go/ast"
	"go/token"

	"m31labs.dev/gosx/island/program"
)

// lowerStmtList lowers each statement in order and returns the list of
// ExprIDs the caller (lowerFuncDecl, lowerForStmt body) should wrap in
// OpSeq. Empty lists are honored — they produce an empty OpSeq.
func (c *lowerCtx) lowerStmtList(stmts []ast.Stmt) []program.ExprID {
	out := make([]program.ExprID, 0, len(stmts))
	for _, s := range stmts {
		// When the nearest break target is a switch, guard each
		// statement on the switch's break flag so statements after
		// a switch-targeted break do not execute.
		out = append(out, c.guardForSwitchBreak(c.lowerStmt(s)))
	}
	return out
}

// breakTarget is one entry on the break-target stack: a loop
// (isSwitch false) or a switch (isSwitch true, flag naming the
// synthetic local the switch sets when a break targets it).
type breakTarget struct {
	isSwitch bool
	flag     string
}

func (c *lowerCtx) pushBreakTarget(isSwitch bool, flag string) {
	c.breaks = append(c.breaks, breakTarget{isSwitch: isSwitch, flag: flag})
}

func (c *lowerCtx) popBreakTarget() {
	if len(c.breaks) > 0 {
		c.breaks = c.breaks[:len(c.breaks)-1]
	}
}

// nearestSwitchFlag returns the flag of the innermost break target
// when it is a switch.
func (c *lowerCtx) nearestSwitchFlag() (string, bool) {
	if len(c.breaks) == 0 {
		return "", false
	}
	top := c.breaks[len(c.breaks)-1]
	if !top.isSwitch {
		return "", false
	}
	return top.flag, true
}

// guardForSwitchBreak wraps stmtID in a conditional that skips it
// once a switch-targeted break has fired in the enclosing switch.
func (c *lowerCtx) guardForSwitchBreak(stmtID program.ExprID) program.ExprID {
	flag, ok := c.nearestSwitchFlag()
	if !ok {
		return stmtID
	}
	getID := c.addExpr(program.Expr{Op: program.OpLocalGet, Value: flag})
	notID := c.addExpr(program.Expr{Op: program.OpNot, Operands: []program.ExprID{getID}})
	noopID := c.addExpr(program.Expr{Op: program.OpSeq})
	return c.addExpr(program.Expr{Op: program.OpCond, Operands: []program.ExprID{notID, stmtID, noopID}})
}

// lowerStmt dispatches by statement kind. Returns a single ExprID
// (often an OpSeq wrapping multiple operations).
func (c *lowerCtx) lowerStmt(s ast.Stmt) program.ExprID {
	switch st := s.(type) {
	case *ast.AssignStmt:
		return c.lowerAssignStmt(st)
	case *ast.IfStmt:
		return c.lowerIfStmt(st)
	case *ast.ForStmt:
		return c.lowerForStmt(st)
	case *ast.RangeStmt:
		return c.lowerRangeStmt(st)
	case *ast.ReturnStmt:
		return c.lowerReturnStmt(st)
	case *ast.ExprStmt:
		return c.lowerExpr(st.X)
	case *ast.BlockStmt:
		return c.lowerBlockStmt(st)
	case *ast.DeclStmt:
		return c.lowerDeclStmt(st)
	case *ast.IncDecStmt:
		return c.lowerIncDecStmt(st)
	case *ast.BranchStmt:
		return c.lowerBranchStmt(st)
	case *ast.SwitchStmt:
		return c.lowerSwitchStmt(st)
	case *ast.EmptyStmt:
		return c.addExpr(program.Expr{Op: program.OpSeq})
	default:
		c.addIssue(s, fmt.Sprintf("unsupported statement %T", s), escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
}

// lowerAssignStmt handles `x = expr` (`=`) and `x := expr` (`:=`),
// plus the compound-assign forms (`+=`, `-=`, ...). Multi-value
// assigns dispatch to lowerMultiAssign for the comma-ok
// map idiom and parallel assignment; multi-return function calls
// surface as a clear diagnostic from there.
// LHS selector / indexed-set forms (e.g. `node.X = ...`, `m[k] = ...`)
// dispatch to lowerSelectorOrIndexAssign.
func (c *lowerCtx) lowerAssignStmt(s *ast.AssignStmt) program.ExprID {
	if len(s.Lhs) > 1 {
		return c.lowerMultiAssign(s)
	}
	if len(s.Rhs) != 1 {
		c.addIssue(s, "multi-value assignment is not supported", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
	// Route selector / index LHS forms before the bare-ident
	// check so `node.X = ...` and `m[k] = ...` lower through the new
	// OpFieldSet / OpIndexSet path instead of falling through to the
	// "left-hand side must be a simple identifier" diagnostic.
	if isLHSSelectorOrIndex(s.Lhs[0]) {
		return c.lowerSelectorOrIndexAssign(s)
	}
	lhsName, ok := identName(s.Lhs[0])
	if !ok {
		c.addIssue(s, "left-hand side must be a simple identifier", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
	valueID := c.lowerExpr(s.Rhs[0])

	// The RHS lowers against the enclosing bindings; only then does
	// a := bind its (possibly shadowing) slot in this scope.
	if s.Tok == token.DEFINE {
		lhsName = c.bindName(lhsName, s.Lhs[0].Pos())
	} else {
		lhsName = c.resolvedName(lhsName)
	}

	switch s.Tok {
	case token.DEFINE:
		// `x := expr` — declare the local, then OpAssign.
		declID := c.addExpr(program.Expr{Op: program.OpLocalDecl, Value: lhsName})
		assignID := c.addExpr(program.Expr{Op: program.OpAssign, Value: lhsName, Operands: []program.ExprID{valueID}})
		return c.addExpr(program.Expr{Op: program.OpSeq, Operands: []program.ExprID{declID, assignID}})
	case token.ASSIGN:
		return c.addExpr(program.Expr{Op: program.OpAssign, Value: lhsName, Operands: []program.ExprID{valueID}})
	case token.ADD_ASSIGN, token.SUB_ASSIGN, token.MUL_ASSIGN, token.QUO_ASSIGN, token.REM_ASSIGN:
		// `x += expr` → `x = x op expr` lowered as
		//   OpAssign x  Operands=[OpBinop OpLocalGet(x), valueID]
		op := compoundOpcode(s.Tok)
		readID := c.addExpr(program.Expr{Op: program.OpLocalGet, Value: lhsName})
		binID := c.addExpr(program.Expr{Op: op, Operands: []program.ExprID{readID, valueID}})
		return c.addExpr(program.Expr{Op: program.OpAssign, Value: lhsName, Operands: []program.ExprID{binID}})
	default:
		c.addIssue(s, fmt.Sprintf("assignment operator %s is not supported", s.Tok), escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
}

// compoundOpcode maps `+=`, `-=`, etc. to the underlying arithmetic
// opcode. Callers verify the token first.
func compoundOpcode(tok token.Token) program.OpCode {
	switch tok {
	case token.ADD_ASSIGN:
		return program.OpAdd
	case token.SUB_ASSIGN:
		return program.OpSub
	case token.MUL_ASSIGN:
		return program.OpMul
	case token.QUO_ASSIGN:
		return program.OpDiv
	case token.REM_ASSIGN:
		return program.OpMod
	}
	return program.OpAdd // defensive default; caller already filtered
}

// lowerIfStmt turns Go's if/else into an OpCond expression. Else-if
// chains nest naturally because the else branch is itself an *ast.IfStmt.
//
// The "init" clause (`if x := f(); cond { ... }`) is lowered as a
// preceding OpSeq member; the init's local is visible to both branches
// because frames are flat (see frame.go's design note).
func (c *lowerCtx) lowerIfStmt(s *ast.IfStmt) program.ExprID {
	c.pushScope()
	defer c.popScope()
	var seqOps []program.ExprID
	if s.Init != nil {
		seqOps = append(seqOps, c.lowerStmt(s.Init))
	}
	condID := c.lowerExpr(s.Cond)
	thenID := c.lowerBlockStmt(s.Body)

	var elseID program.ExprID
	if s.Else != nil {
		elseID = c.lowerStmt(s.Else)
	} else {
		// OpCond requires three operands; use a noop OpSeq as the else.
		elseID = c.addExpr(program.Expr{Op: program.OpSeq})
	}

	condExpr := c.addExpr(program.Expr{
		Op:       program.OpCond,
		Operands: []program.ExprID{condID, thenID, elseID},
	})
	if len(seqOps) == 0 {
		return condExpr
	}
	seqOps = append(seqOps, condExpr)
	return c.addExpr(program.Expr{Op: program.OpSeq, Operands: seqOps})
}

// lowerForStmt handles 3-clause for loops. The VM's OpFor opcode carries
// init / cond / post / body as four operand slots with built-in
// iteration-cap safety.
//
// `for {}` (infinite) and `for cond {}` (cond-only) lower the same way
// — missing init/post are noop OpSeq, missing cond is OpLitBool(true).
func (c *lowerCtx) lowerForStmt(s *ast.ForStmt) program.ExprID {
	c.pushScope()
	defer c.popScope()
	initID := c.lowerOptionalStmt(s.Init)
	condID := c.lowerOptionalCond(s.Cond)
	postID := c.lowerOptionalStmt(s.Post)
	c.pushBreakTarget(false, "")
	bodyID := c.lowerBlockStmt(s.Body)
	c.popBreakTarget()
	return c.addExpr(program.Expr{
		Op:       program.OpFor,
		Operands: []program.ExprID{initID, condID, postID, bodyID},
	})
}

// lowerRangeStmt lowers `for k, v := range coll { body }` to OpForRange.
// The VM injects "_index" / "_item" / "_key" props inside the body's
// frame; the lowerer rewrites the user's key/value identifiers to
// reference those props by emitting a leading OpLocalDecl + OpAssign
// pair that pulls from the synthetic props.
//
// The user's first range variable (Go's `k` in `for k, v := range`)
// binds to "_key" instead of "_index" — for slices the VM sets
// _key = _index (an IntVal of the iteration counter), so slice code
// like `for i, v := range s` continues to behave identically; for
// maps _key holds the StringVal map key, which is what graph
// surfaces like `for id, p := range gPos` actually want.
func (c *lowerCtx) lowerRangeStmt(s *ast.RangeStmt) program.ExprID {
	c.pushScope()
	defer c.popScope()
	collID := c.lowerExpr(s.X)

	// Pre-emit binding statements: if the user wrote `for k, v := range`,
	// alias their local names to the VM's _key / _item props before
	// each body iteration. With := the binders are fresh bindings in
	// the range scope (shadowing any outer names); with = they
	// resolve to the bindings already visible.
	rangeName := func(e ast.Expr) (string, bool) {
		name, ok := identName(e)
		if !ok || name == "_" {
			return "", false
		}
		if s.Tok == token.DEFINE {
			return c.bindName(name, e.Pos()), true
		}
		return c.resolvedName(name), true
	}
	var bodyOps []program.ExprID
	if name, ok := rangeName(s.Key); ok {
		bodyOps = append(bodyOps, c.bindRangeAlias(name, "_key"))
	}
	if s.Value != nil {
		if name, ok := rangeName(s.Value); ok {
			bodyOps = append(bodyOps, c.bindRangeAlias(name, "_item"))
		}
	}
	// The body block is nested inside the binder scope, so a :=
	// of a binder's name inside the body shadows it.
	c.pushBreakTarget(false, "")
	c.pushScope()
	bodyOps = append(bodyOps, c.lowerStmtList(s.Body.List)...)
	c.popScope()
	c.popBreakTarget()
	bodyID := c.addExpr(program.Expr{Op: program.OpSeq, Operands: bodyOps})

	return c.addExpr(program.Expr{
		Op:       program.OpForRange,
		Operands: []program.ExprID{collID, bodyID},
	})
}

// bindRangeAlias emits the two-instruction prelude that binds a user
// local (e.g. `i`) to a runtime prop (e.g. `_index`). Lowering uses
// this for both the index and value sides of a range loop.
func (c *lowerCtx) bindRangeAlias(localName, propName string) program.ExprID {
	declID := c.addExpr(program.Expr{Op: program.OpLocalDecl, Value: localName})
	readID := c.addExpr(program.Expr{Op: program.OpPropGet, Value: propName})
	assignID := c.addExpr(program.Expr{Op: program.OpAssign, Value: localName, Operands: []program.ExprID{readID}})
	return c.addExpr(program.Expr{Op: program.OpSeq, Operands: []program.ExprID{declID, assignID}})
}

// lowerOptionalStmt lowers s if non-nil, otherwise returns a noop OpSeq.
// Used for the optional init / post clauses of for loops.
func (c *lowerCtx) lowerOptionalStmt(s ast.Stmt) program.ExprID {
	if s == nil {
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
	return c.lowerStmt(s)
}

// lowerOptionalCond lowers a for-loop condition. A nil condition
// (Go's `for { }` infinite loop) becomes OpLitBool(true), letting the
// VM's iteration cap be the only termination condition — visible as a
// loop_cap_exceeded diagnostic if the body never breaks out.
func (c *lowerCtx) lowerOptionalCond(e ast.Expr) program.ExprID {
	if e == nil {
		return c.addExpr(program.Expr{Op: program.OpLitBool, Value: "true", Type: program.TypeBool})
	}
	return c.lowerExpr(e)
}

// lowerReturnStmt emits OpReturn so the enclosing OpSeq / OpFor /
// OpForRange unwinds back to the handler's EvalWithFrame boundary.
// `return` with no value lowers to a bare OpReturn with no operand.
//
// Multi-value returns: `return a, b` in a
// function declared with 2+ return values lowers to an OpReturn whose
// payload is an OpComposite ObjectVal carrier keyed `__ret_<i>`. The
// caller's lowerMultiAssign reads each `__ret_<i>` field via OpIndex
// — same pattern as OpMapLookup's carrier.
func (c *lowerCtx) lowerReturnStmt(s *ast.ReturnStmt) program.ExprID {
	switch len(s.Results) {
	case 0:
		return c.addExpr(program.Expr{Op: program.OpReturn})
	case 1:
		valueID := c.lowerExpr(s.Results[0])
		return c.addExpr(program.Expr{Op: program.OpReturn, Operands: []program.ExprID{valueID}})
	default:
		// Multi-value return: build an OpComposite carrier of kind
		// "map" with __ret_<i> keys. This reuses the compositeMap
		// path without expanding the Value model. The caller binds
		// each LHS via OpIndex against the carrier (bindFromTmp
		// helper, called via lowerMultiAssign).
		carrierID := c.buildReturnCarrier(s.Results)
		return c.addExpr(program.Expr{Op: program.OpReturn, Operands: []program.ExprID{carrierID}})
	}
}

// buildReturnCarrier emits an OpComposite ObjectVal of kind "map"
// whose Fields are keyed `__ret_0`, `__ret_1`, ... — one per return
// value, in declaration order. The multi-return contract
// expects the OpIndirectCall caller to read each slot via OpIndex on
// the same key scheme.
func (c *lowerCtx) buildReturnCarrier(results []ast.Expr) program.ExprID {
	operands := make([]program.ExprID, 0, len(results)*2)
	for i, res := range results {
		keyID := c.addExpr(program.Expr{
			Op:    program.OpLitString,
			Value: returnKey(i),
			Type:  program.TypeString,
		})
		valueID := c.lowerExpr(res)
		operands = append(operands, keyID, valueID)
	}
	return c.addExpr(program.Expr{
		Op:       program.OpComposite,
		Value:    "map",
		Operands: operands,
	})
}

// returnKey is the multi-return carrier's key scheme. Reserved
// prefix (`__ret_`) prevents collision with user identifiers and
// matches the `__y_b_*` / `__y_d_*` namespacing convention.
func returnKey(i int) string {
	return fmt.Sprintf("__ret_%d", i)
}

// lowerBlockStmt wraps a block's statements in OpSeq. Empty blocks
// produce a zero-length OpSeq (which the VM handles as a noop).
func (c *lowerCtx) lowerBlockStmt(s *ast.BlockStmt) program.ExprID {
	if s == nil || len(s.List) == 0 {
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
	c.pushScope()
	defer c.popScope()
	ops := c.lowerStmtList(s.List)
	return c.addExpr(program.Expr{Op: program.OpSeq, Operands: ops})
}

// lowerDeclStmt handles `var x int` and `var x = expr` inside a function
// body. The local-declaration opcode reserves a slot; the optional
// initializer is appended as an OpAssign.
//
// Eager struct-zero-init: when the declared type is a
// known struct (registered by scanStructTypes), emit an OpComposite
// zero-initializer alongside OpLocalDecl so the local starts with a
// non-nil Fields map. This matches Go's `var x T` semantics ("x is
// the zero value of T from the moment of declaration") and is what
// makes `var props GraphProps; host.PropsInto(&props)` work — `&props`
// pass-through now gives the host a Value whose Fields map
// EXISTS (even if empty), so host writes land in storage shared with
// the caller's local. Without the eager init, the host receives a
// nil-Fields Value and either panics (nil-map write) or writes into
// a host-local copy that doesn't propagate back.
//
// The init Value uses the OpComposite "struct:<TypeName>" kind with
// zero key/value operand pairs; the VM materializes an ObjectVal
// with an empty Fields map (see evalCompositeExpr).
func (c *lowerCtx) lowerDeclStmt(s *ast.DeclStmt) program.ExprID {
	gen, ok := s.Decl.(*ast.GenDecl)
	if !ok || (gen.Tok != token.VAR && gen.Tok != token.CONST) {
		c.addIssue(s, "only var/const declarations are supported inside function bodies", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
	var ops []program.ExprID
	for _, spec := range gen.Specs {
		vs, ok := spec.(*ast.ValueSpec)
		if !ok {
			continue
		}
		// Lower every initializer against the enclosing bindings
		// before binding any of the declared names (a declared
		// name's scope begins after the declaration).
		valueIDs := make([]program.ExprID, len(vs.Names))
		for i := range vs.Names {
			if i < len(vs.Values) {
				valueIDs[i] = c.lowerExpr(vs.Values[i])
			}
		}
		for i, name := range vs.Names {
			if name == nil || name.Name == "_" {
				continue
			}
			bound := c.bindName(name.Name, name.Pos())
			ops = append(ops, c.addExpr(program.Expr{Op: program.OpLocalDecl, Value: bound}))
			if i < len(vs.Values) {
				ops = append(ops, c.addExpr(program.Expr{Op: program.OpAssign, Value: bound, Operands: []program.ExprID{valueIDs[i]}}))
				continue
			}
			// Eager struct zero-init for known struct
			// types, so `var x StructT` produces a non-nil Fields map
			// that host calls and `&x` pass-through can populate.
			if initID, ok := c.zeroInitForType(vs.Type); ok {
				ops = append(ops, c.addExpr(program.Expr{
					Op:       program.OpAssign,
					Value:    bound,
					Operands: []program.ExprID{initID},
				}))
			}
		}
	}
	return c.addExpr(program.Expr{Op: program.OpSeq, Operands: ops})
}

// zeroInitForType returns an OpComposite expression that materializes
// a zero-valued instance of t when t names a registered struct type.
// Reports (id, false) for non-struct types (the existing OpLocalDecl
// behavior remains — bare Value{} for scalars).
//
// Today only handles bare `*ast.Ident` type
// expressions ("var x Box"). Pointer / array / slice / map types fall
// through to the legacy zero — adding eager init for those is a
// future expansion if a graph_surface-shaped pattern needs it.
func (c *lowerCtx) zeroInitForType(t ast.Expr) (program.ExprID, bool) {
	id, ok := t.(*ast.Ident)
	if !ok {
		return 0, false
	}
	if _, registered := c.structs[id.Name]; !registered {
		return 0, false
	}
	// Zero-init: OpComposite with kind "struct:<TypeName>" and no
	// operand pairs. evalCompositeExpr materializes an ObjectVal with
	// an empty (but non-nil) Fields map.
	return c.addExpr(program.Expr{
		Op:    program.OpComposite,
		Value: "struct:" + id.Name,
	}), true
}

// lowerIncDecStmt lowers `x++` / `x--` as a self-add/sub of 1.
func (c *lowerCtx) lowerIncDecStmt(s *ast.IncDecStmt) program.ExprID {
	name, ok := identName(s.X)
	if !ok {
		c.addIssue(s, "increment/decrement target must be a simple identifier", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
	name = c.resolvedName(name)
	one := c.addExpr(program.Expr{Op: program.OpLitInt, Value: "1", Type: program.TypeInt})
	read := c.addExpr(program.Expr{Op: program.OpLocalGet, Value: name})
	op := program.OpAdd
	if s.Tok == token.DEC {
		op = program.OpSub
	}
	add := c.addExpr(program.Expr{Op: op, Operands: []program.ExprID{read, one}})
	return c.addExpr(program.Expr{Op: program.OpAssign, Value: name, Operands: []program.ExprID{add}})
}

// lowerBranchStmt lowers break/continue to their VM opcodes. Labeled
// branches, goto, and fallthrough remain unsupported — the supported
// subset is bounded enough that any need for these is a capability gap.
func (c *lowerCtx) lowerBranchStmt(s *ast.BranchStmt) program.ExprID {
	if s.Label != nil {
		c.addIssue(s, "labeled break/continue is not supported", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
	switch s.Tok {
	case token.BREAK:
		// Route to the innermost enclosing target. A loop consumes
		// OpBreak itself; a switch sets its break flag instead so
		// the VM control value cannot escape past the switch into
		// an enclosing loop.
		for i := len(c.breaks) - 1; i >= 0; i-- {
			target := c.breaks[i]
			if target.isSwitch {
				trueID := c.addExpr(program.Expr{Op: program.OpLitBool, Value: "true", Type: program.TypeBool})
				return c.addExpr(program.Expr{Op: program.OpAssign, Value: target.flag, Operands: []program.ExprID{trueID}})
			}
			break
		}
		return c.addExpr(program.Expr{Op: program.OpBreak})
	case token.CONTINUE:
		// Continue always targets the innermost loop; switches on
		// the stack are transparent because OpCond/OpSeq propagate
		// the continue control value to that loop.
		return c.addExpr(program.Expr{Op: program.OpContinue})
	default:
		c.addIssue(s, fmt.Sprintf("branch statement %s is not supported", s.Tok), escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpSeq})
	}
}

// Lexical scopes. Each block-like construct pushes a scope while its
// contents lower; declarations bind source names to VM slot names in
// the innermost scope. A declaration whose name is already bound in
// an outer scope gets a distinct mangled slot so the inner binding
// shadows rather than overwrites the outer one. References resolve
// to the innermost visible binding; names with no visible binding
// (package variables, parameters supplied through props, user
// functions) keep their source spelling and resolve through the
// VM's existing fallback chain.

func (c *lowerCtx) pushScope() {
	c.scopes = append(c.scopes, make(map[string]string))
}

func (c *lowerCtx) popScope() {
	if len(c.scopes) > 0 {
		c.scopes = c.scopes[:len(c.scopes)-1]
	}
}

func (c *lowerCtx) resolveName(name string) (string, bool) {
	for i := len(c.scopes) - 1; i >= 0; i-- {
		if slot, ok := c.scopes[i][name]; ok {
			return slot, true
		}
	}
	return "", false
}

// resolvedName returns the VM slot name for the innermost visible
// binding of name, or name itself when no scope binds it.
func (c *lowerCtx) resolvedName(name string) string {
	if slot, ok := c.resolveName(name); ok {
		return slot
	}
	return name
}

// bindName records a declaration of name (a :=, var, or range
// binder) at pos in the innermost scope and returns its VM slot
// name. Re-declaring a name already bound in the same scope reuses
// its slot; shadowing an outer binding mints a fresh slot name.
func (c *lowerCtx) bindName(name string, pos token.Pos) string {
	if name == "" || name == "_" || len(c.scopes) == 0 {
		return name
	}
	cur := c.scopes[len(c.scopes)-1]
	if slot, ok := cur[name]; ok {
		return slot
	}
	if _, outer := c.resolveName(name); outer {
		slot := fmt.Sprintf("%s__scope%d", name, int(pos))
		cur[name] = slot
		return slot
	}
	cur[name] = name
	return name
}

// bindSourceNames seeds the innermost scope with source -> source
// bindings (function parameters, closure captures).
func (c *lowerCtx) bindSourceNames(names []string) {
	if len(c.scopes) == 0 {
		return
	}
	cur := c.scopes[len(c.scopes)-1]
	for _, name := range names {
		if name == "" || name == "_" {
			continue
		}
		if _, exists := cur[name]; !exists {
			cur[name] = name
		}
	}
}

// identName extracts a simple identifier name from an LHS expression.
// Selector expressions (struct fields, package vars) and index
// expressions are rejected — those would need OpFieldSet / OpIndexSet
// opcodes that aren't in the supported set.
func identName(e ast.Expr) (string, bool) {
	id, ok := e.(*ast.Ident)
	if !ok {
		return "", false
	}
	return id.Name, true
}
