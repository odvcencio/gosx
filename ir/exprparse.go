package ir

import (
	"fmt"
	"strconv"
	"strings"

	"m31labs.dev/gosx/island/program"
)

// ExprScope holds the names known at the island level for resolving identifiers.
type ExprScope struct {
	Signals       map[string]bool   // runtime signal names
	SignalAliases map[string]string // local variable -> runtime signal name
	Props         map[string]bool   // prop names
	Handlers      map[string]bool   // handler names
	EventFields   map[string]bool   // current event payload fields available inside handlers
	Browser       bool              // reserved browser host receiver is available (handler scope only)
	goNames       map[string]string // names that are Go code here, with what each one is
	rowCapture    func(string) (int, bool)
}

// ParseExpr parses a GoSX island expression into VM opcodes.
func ParseExpr(source string, scope *ExprScope) ([]program.Expr, program.ExprID, error) {
	return parseIslandExpr(source, scope, false)
}

func parseIslandExpr(source string, scope *ExprScope, htmlAttr bool) ([]program.Expr, program.ExprID, error) {
	source = strings.TrimSpace(source)
	if source == "" {
		return nil, 0, fmt.Errorf("empty expression")
	}
	if err := islandExprRestrictionError(source); err != nil {
		return nil, 0, err
	}

	tokens, err := lexExpr(source)
	if err != nil {
		return nil, 0, err
	}

	p := &exprParser{
		source: source,
		scope:  scope,
		tokens: tokens,
	}

	rootID, err := p.parseConditional()
	if err != nil {
		return nil, 0, err
	}
	if p.err != nil {
		return nil, 0, p.err
	}
	if p.peek().kind != tokenEOF {
		return nil, 0, fmt.Errorf("unexpected token %q", p.peek().text)
	}
	// Last, so that an expression that does not parse says why first.
	if p.goName != nil {
		return nil, 0, p.goName
	}
	if htmlAttr && p.exprs[rootID].Op == program.OpCond && strings.Contains(source, "nil") {
		lowerAttributeOmissionArms(p.exprs, rootID)
	}
	return p.exprs, rootID, nil
}

func lowerAttributeOmissionArms(exprs []program.Expr, id program.ExprID) {
	expr := &exprs[id]
	switch expr.Op {
	case program.OpPropGet:
		if expr.Value == "nil" {
			*expr = program.Expr{Op: program.OpOmitAttr, Type: program.TypeOmittedAttr}
		}
	case program.OpCond:
		lowerAttributeOmissionArms(exprs, expr.Operands[1])
		lowerAttributeOmissionArms(exprs, expr.Operands[2])
	}
}

type exprParser struct {
	source       string
	scope        *ExprScope
	exprs        []program.Expr
	tokens       []exprToken
	pos          int
	closureAlias map[string]string // parameter name → underlying magic prop (e.g. "_item")
	chainDepth   int               // method-chain depth tracker for the cap
	err          error
	goName       *islandGoNameError // the first name of Go code that the source reads
}

// maxMethodChainDepth is the sanity cap on chained .foo().bar()... calls
// surfaced through .gsx expressions. Captured here so the error message
// stays in sync with the limit.
const maxMethodChainDepth = 4

func (p *exprParser) addExpr(e program.Expr) program.ExprID {
	if len(p.exprs) >= maxIslandProgramEntries {
		if p.err == nil {
			p.err = fmt.Errorf("island expression exceeds the 65,535 expression limit")
		}
		return 0
	}
	id := program.ExprID(len(p.exprs))
	p.exprs = append(p.exprs, e)
	return id
}

func (p *exprParser) parseConditional() (program.ExprID, error) {
	condID, err := p.parseOr()
	if err != nil {
		return 0, err
	}
	if !p.match(tokenQuestion) {
		return condID, nil
	}

	trueID, err := p.parseConditional()
	if err != nil {
		return 0, err
	}
	if _, err := p.expect(tokenColon); err != nil {
		return 0, err
	}
	falseID, err := p.parseConditional()
	if err != nil {
		return 0, err
	}

	return p.addExpr(program.Expr{
		Op:       program.OpCond,
		Operands: []program.ExprID{condID, trueID, falseID},
		Type:     program.TypeAny,
	}), nil
}

func (p *exprParser) parseOr() (program.ExprID, error) {
	leftID, err := p.parseAnd()
	if err != nil {
		return 0, err
	}
	for p.match(tokenOrOr) {
		rightID, err := p.parseAnd()
		if err != nil {
			return 0, err
		}
		leftID = p.addExpr(program.Expr{
			Op:       program.OpOr,
			Operands: []program.ExprID{leftID, rightID},
			Type:     program.TypeBool,
		})
	}
	return leftID, nil
}

func (p *exprParser) parseAnd() (program.ExprID, error) {
	leftID, err := p.parseEquality()
	if err != nil {
		return 0, err
	}
	for p.match(tokenAndAnd) {
		rightID, err := p.parseEquality()
		if err != nil {
			return 0, err
		}
		leftID = p.addExpr(program.Expr{
			Op:       program.OpAnd,
			Operands: []program.ExprID{leftID, rightID},
			Type:     program.TypeBool,
		})
	}
	return leftID, nil
}

func (p *exprParser) parseEquality() (program.ExprID, error) {
	leftID, err := p.parseComparison()
	if err != nil {
		return 0, err
	}
	for {
		var op program.OpCode
		switch {
		case p.match(tokenEqEq):
			op = program.OpEq
		case p.match(tokenNotEq):
			op = program.OpNeq
		default:
			return leftID, nil
		}

		rightID, err := p.parseComparison()
		if err != nil {
			return 0, err
		}
		leftID = p.addExpr(program.Expr{
			Op:       op,
			Operands: []program.ExprID{leftID, rightID},
			Type:     program.TypeBool,
		})
	}
}

func (p *exprParser) parseComparison() (program.ExprID, error) {
	leftID, err := p.parseAdditive()
	if err != nil {
		return 0, err
	}
	for {
		var op program.OpCode
		switch {
		case p.match(tokenLt):
			op = program.OpLt
		case p.match(tokenGt):
			op = program.OpGt
		case p.match(tokenLte):
			op = program.OpLte
		case p.match(tokenGte):
			op = program.OpGte
		default:
			return leftID, nil
		}

		rightID, err := p.parseAdditive()
		if err != nil {
			return 0, err
		}
		leftID = p.addExpr(program.Expr{
			Op:       op,
			Operands: []program.ExprID{leftID, rightID},
			Type:     program.TypeBool,
		})
	}
}

func (p *exprParser) parseAdditive() (program.ExprID, error) {
	leftID, err := p.parseMultiplicative()
	if err != nil {
		return 0, err
	}
	for {
		var op program.OpCode
		switch {
		case p.match(tokenPlus):
			op = program.OpAdd
		case p.match(tokenMinus):
			op = program.OpSub
		default:
			return leftID, nil
		}

		rightID, err := p.parseMultiplicative()
		if err != nil {
			return 0, err
		}
		leftID = p.addExpr(program.Expr{
			Op:       op,
			Operands: []program.ExprID{leftID, rightID},
			Type:     program.TypeAny,
		})
	}
}

func (p *exprParser) parseMultiplicative() (program.ExprID, error) {
	leftID, err := p.parseUnary()
	if err != nil {
		return 0, err
	}
	for {
		var op program.OpCode
		switch {
		case p.match(tokenStar):
			op = program.OpMul
		case p.match(tokenSlash):
			op = program.OpDiv
		case p.match(tokenPercent):
			op = program.OpMod
		default:
			return leftID, nil
		}

		rightID, err := p.parseUnary()
		if err != nil {
			return 0, err
		}
		leftID = p.addExpr(program.Expr{
			Op:       op,
			Operands: []program.ExprID{leftID, rightID},
			Type:     program.TypeAny,
		})
	}
}

func (p *exprParser) parseUnary() (program.ExprID, error) {
	if p.match(tokenBang) {
		operandID, err := p.parseUnary()
		if err != nil {
			return 0, err
		}
		return p.addExpr(program.Expr{
			Op:       program.OpNot,
			Operands: []program.ExprID{operandID},
			Type:     program.TypeBool,
		}), nil
	}

	if p.match(tokenMinus) {
		if p.peek().kind == tokenNumber {
			tok := p.next()
			return p.literalNumber("-" + tok.text)
		}

		operandID, err := p.parseUnary()
		if err != nil {
			return 0, err
		}
		return p.addExpr(program.Expr{
			Op:       program.OpNeg,
			Operands: []program.ExprID{operandID},
			Type:     program.TypeAny,
		}), nil
	}

	return p.parsePostfix()
}

func (p *exprParser) parsePostfix() (program.ExprID, error) {
	baseID, err := p.parsePrimary()
	if err != nil {
		return 0, err
	}

	depth := 0
	for {
		switch {
		case p.match(tokenDot):
			nameTok, err := p.expect(tokenIdent)
			if err != nil {
				return 0, err
			}
			if p.match(tokenLParen) {
				depth++
				if depth > maxMethodChainDepth {
					return 0, fmt.Errorf("method chain exceeds %d-level cap; refactor by pre-shaping data Go-side or filing a follow-up to raise the cap", maxMethodChainDepth)
				}
				args, err := p.parseArgs(closuresAllowedFor(nameTok.text))
				if err != nil {
					return 0, err
				}
				baseID, err = p.buildMethodCall(baseID, nameTok.text, args)
				if err != nil {
					return 0, err
				}
				continue
			}

			baseID, err = p.buildFieldAccess(baseID, nameTok.text)
			if err != nil {
				return 0, err
			}

		case p.match(tokenLBracket):
			indexID, err := p.parseConditional()
			if err != nil {
				return 0, err
			}
			if _, err := p.expect(tokenRBracket); err != nil {
				return 0, err
			}
			baseID = p.addExpr(program.Expr{
				Op:       program.OpIndex,
				Operands: []program.ExprID{baseID, indexID},
				Type:     program.TypeAny,
			})

		default:
			return baseID, nil
		}
	}
}

// closuresAllowedFor reports whether a method's arguments may include a
// single-param closure literal. Only the iteration methods (map/filter/find)
// take a predicate or transformer body, so closures are scoped to those.
func closuresAllowedFor(method string) bool {
	switch strings.ToLower(method) {
	case "map", "filter", "find":
		return true
	}
	return false
}

func (p *exprParser) parsePrimary() (program.ExprID, error) {
	switch tok := p.peek(); tok.kind {
	case tokenLBracket:
		return p.parseSliceLiteral()

	case tokenLParen:
		p.next()
		exprID, err := p.parseConditional()
		if err != nil {
			return 0, err
		}
		if _, err := p.expect(tokenRParen); err != nil {
			return 0, err
		}
		return exprID, nil

	case tokenString:
		p.next()
		val, err := strconv.Unquote(tok.text)
		if err != nil {
			return 0, fmt.Errorf("invalid string literal: %s", tok.text)
		}
		return p.addExpr(program.Expr{
			Op:    program.OpLitString,
			Value: val,
			Type:  program.TypeString,
		}), nil

	case tokenNumber:
		p.next()
		return p.literalNumber(tok.text)

	case tokenIdent:
		p.next()
		// Keyed Go records are also valid signal initializers. Preserve the
		// authored field names, including records from imported packages.
		if p.peek().kind == tokenLBrace {
			return p.parseRecordLiteral(tok.text)
		}
		if p.pos+2 < len(p.tokens) && p.tokens[p.pos].kind == tokenDot && p.tokens[p.pos+1].kind == tokenIdent && p.tokens[p.pos+2].kind == tokenLBrace {
			p.next()
			name := tok.text + "." + p.next().text
			return p.parseRecordLiteral(name)
		}
		switch tok.text {
		case "true", "false":
			return p.addExpr(program.Expr{
				Op:    program.OpLitBool,
				Value: tok.text,
				Type:  program.TypeBool,
			}), nil
		case "func":
			// Bare top-level `func(...)` is not a valid expression — closures
			// are only valid as arguments to .map/.filter/.find.
			return 0, fmt.Errorf("closure literals are only allowed as the argument to .map/.filter/.find (got bare func)")
		}

		if p.match(tokenLParen) {
			args, err := p.parseArgs(false)
			if err != nil {
				return 0, err
			}
			return p.buildFunctionCall(tok.text, args)
		}
		return p.resolveIdent(tok.text)
	}

	return 0, fmt.Errorf("cannot parse expression: %q", p.source)
}

func (p *exprParser) parseRecordLiteral(name string) (program.ExprID, error) {
	p.next() // {
	var operands []program.ExprID
	for !p.match(tokenRBrace) {
		field, err := p.expect(tokenIdent)
		if err != nil {
			return 0, err
		}
		if _, err = p.expect(tokenColon); err != nil {
			return 0, err
		}
		value, err := p.parseConditional()
		if err != nil {
			return 0, err
		}
		key := p.addExpr(program.Expr{Op: program.OpLitString, Value: field.text, Type: program.TypeString})
		operands = append(operands, key, value)
		if p.match(tokenRBrace) {
			break
		}
		if _, err = p.expect(tokenComma); err != nil {
			return 0, err
		}
	}
	return p.addExpr(program.Expr{Op: program.OpComposite, Value: "struct:" + name, Operands: operands, Type: program.TypeAny}), nil
}

// parseSliceLiteral lowers a typed Go slice literal through the same
// OpComposite representation used by the statement lowerer. Signal
// initializers are parsed through this smaller expression parser, so without
// this path a value such as []string{} degraded to its source text.
func (p *exprParser) parseSliceLiteral() (program.ExprID, error) {
	p.next() // [
	if _, err := p.expect(tokenRBracket); err != nil {
		return 0, err
	}
	// The VM's list representation is element-type agnostic. Consume the Go
	// type spelling, while still rejecting expression operators and an empty
	// type, until the literal body begins.
	sawIdent := false
	for p.peek().kind != tokenLBrace {
		switch p.peek().kind {
		case tokenIdent:
			sawIdent = true
		case tokenDot, tokenStar, tokenLBracket, tokenRBracket:
		default:
			return 0, fmt.Errorf("invalid slice element type in %q", p.source)
		}
		p.next()
	}
	if !sawIdent {
		return 0, fmt.Errorf("slice element type required in %q", p.source)
	}
	p.next() // {

	var operands []program.ExprID
	for index := 0; !p.match(tokenRBrace); index++ {
		valueID, err := p.parseConditional()
		if err != nil {
			return 0, err
		}
		indexID := p.addExpr(program.Expr{
			Op:    program.OpLitInt,
			Value: strconv.Itoa(index),
			Type:  program.TypeInt,
		})
		operands = append(operands, indexID, valueID)
		if p.match(tokenRBrace) {
			break
		}
		if _, err := p.expect(tokenComma); err != nil {
			return 0, err
		}
		// Go permits a trailing comma in a composite literal.
		if p.match(tokenRBrace) {
			break
		}
	}
	return p.addExpr(program.Expr{
		Op:       program.OpComposite,
		Value:    "slice",
		Operands: operands,
		Type:     program.TypeAny,
	}), nil
}

func (p *exprParser) parseArgs(closuresAllowed bool) ([]program.ExprID, error) {
	var args []program.ExprID
	if p.match(tokenRParen) {
		return args, nil
	}
	for {
		argID, err := p.parseArg(closuresAllowed)
		if err != nil {
			return nil, err
		}
		args = append(args, argID)

		if p.match(tokenRParen) {
			return args, nil
		}
		if _, err := p.expect(tokenComma); err != nil {
			return nil, err
		}
	}
}

// parseArg consumes one argument. If closuresAllowed is true and the next
// token starts a `func(...)` literal, parses it as a single-param closure
// per the Phase 4 supported subset; otherwise falls through to a regular
// expression.
func (p *exprParser) parseArg(closuresAllowed bool) (program.ExprID, error) {
	if closuresAllowed && p.peek().kind == tokenIdent && p.peek().text == "func" {
		return p.parseClosureExpr()
	}
	return p.parseConditional()
}

// parseClosureExpr parses `func(<paramName>){ [return] <expression> }`,
// binding paramName to the magic `_item` prop for the duration of the body.
// Single parameter, single-statement body — broader forms are out of scope
// for Phase 4 (see gosx/docs/expressions.md).
func (p *exprParser) parseClosureExpr() (program.ExprID, error) {
	// Consume the leading `func` ident.
	if tok := p.next(); tok.kind != tokenIdent || tok.text != "func" {
		return 0, fmt.Errorf("expected 'func' to start closure, got %q", tok.text)
	}
	if _, err := p.expect(tokenLParen); err != nil {
		return 0, fmt.Errorf("closure: %w", err)
	}
	// Require exactly one parameter name; reject zero-param and multi-param.
	if p.peek().kind == tokenRParen {
		return 0, fmt.Errorf("closure must take exactly one parameter; zero-param closures are not supported in .gsx expressions")
	}
	paramTok, err := p.expect(tokenIdent)
	if err != nil {
		return 0, fmt.Errorf("closure parameter: %w", err)
	}
	if p.peek().kind == tokenComma {
		return 0, fmt.Errorf("closure must take exactly one parameter; multi-param closures are not supported in .gsx expressions")
	}
	if _, err := p.expect(tokenRParen); err != nil {
		return 0, fmt.Errorf("closure: %w", err)
	}
	if _, err := p.expect(tokenLBrace); err != nil {
		return 0, fmt.Errorf("closure body: %w", err)
	}
	// Optional leading `return` keyword. Both `func(x){ return expr }` and
	// `func(x){ expr }` are equivalent — the body is a single value expression.
	if p.peek().kind == tokenIdent && p.peek().text == "return" {
		p.next()
	}

	// Alias the parameter name to the iteration magic prop `_item` so the
	// body lowers identically to the bare-expression form `xs.map(_item * 2)`.
	// Every level iterates through the one "_item", so an outer parameter
	// would read the inner element. It is mapped to "" and reported on use.
	outer := p.closureAlias
	p.closureAlias = make(map[string]string, len(outer)+1)
	for name := range outer {
		p.closureAlias[name] = ""
	}
	p.closureAlias[paramTok.text] = "_item"
	bodyID, err := p.parseConditional()
	p.closureAlias = outer
	if err != nil {
		return 0, fmt.Errorf("closure body: %w", err)
	}

	// Optional trailing semicolon, then the closing brace.
	p.match(tokenSemi)
	// Reject anything else inside the braces — multi-statement bodies are
	// explicitly out of scope.
	if p.peek().kind != tokenRBrace {
		return 0, fmt.Errorf("closure body must contain exactly one expression; multi-statement bodies are not supported (got %q)", p.peek().text)
	}
	if _, err := p.expect(tokenRBrace); err != nil {
		return 0, fmt.Errorf("closure body: %w", err)
	}
	return bodyID, nil
}

func (p *exprParser) buildFieldAccess(receiverID program.ExprID, field string) (program.ExprID, error) {
	if strings.EqualFold(field, "length") || strings.EqualFold(field, "len") {
		return p.addExpr(program.Expr{
			Op:       program.OpLen,
			Operands: []program.ExprID{receiverID},
			Type:     program.TypeInt,
		}), nil
	}

	fieldID := p.addExpr(program.Expr{
		Op:    program.OpLitString,
		Value: field,
		Type:  program.TypeString,
	})
	return p.addExpr(program.Expr{
		Op:       program.OpIndex,
		Operands: []program.ExprID{receiverID, fieldID},
		Type:     program.TypeAny,
	}), nil
}

func (p *exprParser) buildMethodCall(receiverID program.ExprID, method string, args []program.ExprID) (program.ExprID, error) {
	normalized := strings.ToLower(method)
	if p.browserReceiver(receiverID) {
		return p.buildBrowserMethodCall(method, normalized, args)
	}
	if signalName, ok := p.signalReceiver(receiverID); ok {
		if exprID, handled, err := p.buildSignalMethodCall(signalName, normalized, args); handled {
			return exprID, err
		}
	}
	if exprID, handled, err := p.buildLengthMethodCall(receiverID, normalized, method, args); handled {
		return exprID, err
	}
	if exprID, handled, err := p.buildUnaryNamedMethod(receiverID, normalized, method, args); handled {
		return exprID, err
	}
	if exprID, handled, err := p.buildLiteralValueMethod(receiverID, normalized, args); handled {
		return exprID, err
	}
	if exprID, handled, err := p.buildFixedArityMethod(receiverID, normalized, args); handled {
		return exprID, err
	}
	return 0, fmt.Errorf("unknown method %q", method)
}

type browserMethodSpec struct {
	name       string
	minArgs    int // required effect args, excluding an optional leading guard
	maxArgs    int // maximum effect args, excluding an optional leading guard
	returnType program.ExprType
}

// browserMethodSpecs is the complete browser capability surface available to
// legacy .gsx island handlers. Keeping the allowlist beside the parser makes a
// misspelling a compile error instead of an unbound browser call at runtime.
// The optional extra argument on effect methods is a leading boolean guard;
// the WASM receiver also treats empty selectors/URLs as a safe no-op.
var browserMethodSpecs = map[string]browserMethodSpec{
	"open":            {name: "Open", minArgs: 1, maxArgs: 1, returnType: program.TypeBool},
	"close":           {name: "Close", minArgs: 1, maxArgs: 1, returnType: program.TypeBool},
	"focus":           {name: "Focus", minArgs: 1, maxArgs: 1, returnType: program.TypeBool},
	"focusmove":       {name: "FocusMove", minArgs: 2, maxArgs: 2, returnType: program.TypeBool},
	"activate":        {name: "Activate", minArgs: 1, maxArgs: 1, returnType: program.TypeBool},
	"clipboardwrite":  {name: "ClipboardWrite", minArgs: 1, maxArgs: 1, returnType: program.TypeBool},
	"navigate":        {name: "Navigate", minArgs: 1, maxArgs: 3, returnType: program.TypeBool},
	"refresh":         {name: "Refresh", minArgs: 0, maxArgs: 0, returnType: program.TypeBool},
	"submit":          {name: "Submit", minArgs: 1, maxArgs: 1, returnType: program.TypeBool},
	"preventdefault":  {name: "PreventDefault", minArgs: 0, maxArgs: 0, returnType: program.TypeBool},
	"stoppropagation": {name: "StopPropagation", minArgs: 0, maxArgs: 0, returnType: program.TypeBool},
	"scrollintoview":  {name: "ScrollIntoView", minArgs: 1, maxArgs: 2, returnType: program.TypeBool},
	"capturepointer":  {name: "CapturePointer", minArgs: 1, maxArgs: 1, returnType: program.TypeBool},
	"releasepointer":  {name: "ReleasePointer", minArgs: 1, maxArgs: 1, returnType: program.TypeBool},
}

func (p *exprParser) browserReceiver(id program.ExprID) bool {
	if p.scope == nil || !p.scope.Browser || int(id) >= len(p.exprs) {
		return false
	}
	expr := p.exprs[id]
	return expr.Op == program.OpPropGet && expr.Value == "browser"
}

func (p *exprParser) buildBrowserMethodCall(method, normalized string, args []program.ExprID) (program.ExprID, error) {
	spec, ok := browserMethodSpecs[normalized]
	if !ok {
		return 0, fmt.Errorf("unknown browser method %q", method)
	}
	argCount := len(args)
	guarded := false
	firstType := program.TypeAny
	if argCount > 0 && int(args[0]) < len(p.exprs) {
		firstType = p.exprs[args[0]].Type
	}
	if argCount > 0 && firstType == program.TypeBool {
		argCount--
		guarded = true
	}
	// A signal-derived boolean can carry TypeAny in the legacy parser. The one
	// extra source argument remains admissible and is validated by the runtime
	// receiver; statically-typed boolean guards get exact compile-time arity.
	potentialDynamicGuard := !guarded && firstType == program.TypeAny && len(args) == spec.maxArgs+1
	if (argCount < spec.minArgs || argCount > spec.maxArgs) && !potentialDynamicGuard {
		if spec.minArgs == spec.maxArgs {
			return 0, fmt.Errorf("browser.%s requires exactly %d effect arguments after an optional guard", spec.name, spec.minArgs)
		}
		return 0, fmt.Errorf("browser.%s requires %d to %d effect arguments after an optional guard", spec.name, spec.minArgs, spec.maxArgs)
	}
	return p.addExpr(program.Expr{
		Op:       program.OpHostCall,
		Operands: args,
		Value:    "browser." + spec.name,
		Type:     spec.returnType,
	}), nil
}

func (p *exprParser) buildUnaryMethod(receiverID program.ExprID, args []program.ExprID, method string, op program.OpCode, typ program.ExprType) (program.ExprID, error) {
	if len(args) != 0 {
		return 0, fmt.Errorf("%s takes no arguments", method)
	}
	return p.addExpr(program.Expr{
		Op:       op,
		Operands: []program.ExprID{receiverID},
		Type:     typ,
	}), nil
}

func (p *exprParser) buildSignalMethodCall(signalName, method string, args []program.ExprID) (program.ExprID, bool, error) {
	switch method {
	case "get":
		if len(args) != 0 {
			return 0, true, fmt.Errorf("signal Get takes no arguments")
		}
		return p.addExpr(program.Expr{
			Op:    program.OpSignalGet,
			Value: signalName,
			Type:  program.TypeAny,
		}), true, nil
	case "set":
		if len(args) != 1 {
			return 0, true, fmt.Errorf("signal Set requires exactly one argument")
		}
		return p.addExpr(program.Expr{
			Op:       program.OpSignalSet,
			Operands: []program.ExprID{args[0]},
			Value:    signalName,
			Type:     program.TypeAny,
		}), true, nil
	case "update":
		if len(args) != 1 {
			return 0, true, fmt.Errorf("signal Update requires exactly one argument")
		}
		return p.addExpr(program.Expr{
			Op:       program.OpSignalUpdate,
			Operands: []program.ExprID{args[0]},
			Value:    signalName,
			Type:     program.TypeAny,
		}), true, nil
	default:
		return 0, false, nil
	}
}

func (p *exprParser) buildLengthMethodCall(receiverID program.ExprID, normalized, method string, args []program.ExprID) (program.ExprID, bool, error) {
	if normalized != "length" && normalized != "len" {
		return 0, false, nil
	}
	if len(args) != 0 {
		return 0, true, fmt.Errorf("%s takes no arguments", method)
	}
	return p.addExpr(program.Expr{
		Op:       program.OpLen,
		Operands: []program.ExprID{receiverID},
		Type:     program.TypeInt,
	}), true, nil
}

func (p *exprParser) buildUnaryNamedMethod(receiverID program.ExprID, normalized, method string, args []program.ExprID) (program.ExprID, bool, error) {
	spec, ok := unaryMethodSpecs[normalized]
	if !ok {
		return 0, false, nil
	}
	exprID, err := p.buildUnaryMethod(receiverID, args, method, spec.op, spec.typ)
	return exprID, true, err
}

func (p *exprParser) buildLiteralValueMethod(receiverID program.ExprID, normalized string, args []program.ExprID) (program.ExprID, bool, error) {
	spec, ok := literalValueMethodSpecs[normalized]
	if !ok {
		return 0, false, nil
	}
	if len(args) != 1 {
		return 0, true, fmt.Errorf("%s requires exactly one argument", spec.display)
	}
	expr := program.Expr{
		Op:       spec.op,
		Operands: []program.ExprID{receiverID},
		Type:     spec.typ,
	}
	if literal, ok := p.stringLiteralValue(args[0]); ok {
		expr.Value = literal
	} else {
		expr.Operands = append(expr.Operands, args[0])
	}
	return p.addExpr(expr), true, nil
}

func (p *exprParser) buildFixedArityMethod(receiverID program.ExprID, normalized string, args []program.ExprID) (program.ExprID, bool, error) {
	spec, ok := fixedArityMethodSpecs[normalized]
	if !ok {
		return 0, false, nil
	}
	if len(args) != spec.arity {
		switch spec.arity {
		case 1:
			return 0, true, fmt.Errorf("%s requires exactly one argument", spec.display)
		case 2:
			return 0, true, fmt.Errorf("%s requires exactly two arguments", spec.display)
		default:
			return 0, true, fmt.Errorf("%s requires exactly %d arguments", spec.display, spec.arity)
		}
	}
	operands := make([]program.ExprID, 0, 1+len(args))
	operands = append(operands, receiverID)
	operands = append(operands, args...)
	return p.addExpr(program.Expr{
		Op:       spec.op,
		Operands: operands,
		Type:     spec.typ,
	}), true, nil
}

func (p *exprParser) buildFunctionCall(name string, args []program.ExprID) (program.ExprID, error) {
	// A declared Go handler shadows builtins and calls through the VM's
	// function registry. OpCall is reserved for registered intrinsics.
	if p.scope != nil && p.scope.Handlers[name] {
		return p.addExpr(program.Expr{
			Op:       program.OpIndirectCall,
			Operands: args,
			Value:    name,
			Type:     program.TypeAny,
		}), nil
	}
	// Keep Go's append spelling and handler shadowing. The VM already owns
	// immutable append semantics; lowering individual elements to its existing
	// operation adds no runtime opcode or browser feature dependency.
	if name == "append" {
		if len(args) == 0 {
			return 0, fmt.Errorf("append requires a slice as its first argument")
		}
		result := args[0]
		if p.exprs[result].Type != program.TypeAny {
			return 0, fmt.Errorf("append requires a slice as its first argument")
		}
		for _, item := range args[1:] {
			result = p.addExpr(program.Expr{
				Op:       program.OpAppend,
				Operands: []program.ExprID{result, item},
				Type:     program.TypeAny,
			})
		}
		return result, nil
	}
	switch strings.ToLower(name) {
	case "len":
		if len(args) != 1 {
			return 0, fmt.Errorf("len requires exactly one argument")
		}
		return p.addExpr(program.Expr{
			Op:       program.OpLen,
			Operands: []program.ExprID{args[0]},
			Type:     program.TypeInt,
		}), nil
	}
	return 0, fmt.Errorf("unknown function %q", name)
}

func (p *exprParser) resolveIdent(name string) (program.ExprID, error) {
	// Closure parameter binding takes precedence so the body lowers to a
	// PropGet on the underlying iteration magic (`_item`) regardless of the
	// parameter name the author chose.
	if aliased, ok := p.closureAlias[name]; ok {
		if aliased == "" {
			return 0, fmt.Errorf("an inner closure cannot read %q, the parameter of an outer closure; an island would read the inner element instead", name)
		}
		return p.addExpr(program.Expr{
			Op:    program.OpPropGet,
			Value: aliased,
			Type:  program.TypeAny,
		}), nil
	}
	if p.scope != nil && p.scope.rowCapture != nil {
		if index, ok := p.scope.rowCapture(name); ok {
			return p.addExpr(program.Expr{
				Op:    program.OpRowCapture,
				Value: strconv.Itoa(index),
				Type:  program.TypeAny,
			}), nil
		}
	}
	if p.scope != nil && p.scope.SignalAliases != nil {
		if signalName, ok := p.scope.SignalAliases[name]; ok && signalName != "" {
			return p.addExpr(program.Expr{
				Op:    program.OpSignalGet,
				Value: signalName,
				Type:  program.TypeAny,
			}), nil
		}
	}
	if p.scope != nil && p.scope.Signals != nil && p.scope.Signals[name] {
		return p.addExpr(program.Expr{
			Op:    program.OpSignalGet,
			Value: name,
			Type:  program.TypeAny,
		}), nil
	}
	if p.scope != nil && p.scope.Props != nil && p.scope.Props[name] {
		return p.addExpr(program.Expr{
			Op:    program.OpPropGet,
			Value: name,
			Type:  program.TypeAny,
		}), nil
	}
	if p.scope != nil && p.scope.EventFields != nil && p.scope.EventFields[name] {
		return p.addExpr(program.Expr{
			Op:    program.OpEventGet,
			Value: name,
			Type:  eventFieldType(name),
		}), nil
	}
	// Any other name reads the prop of that name. A name of Go code has none, so
	// it would be nil and a condition on it would open.
	if p.goName == nil && p.scope != nil && p.scope.goNames[name] != "" && !p.scope.Handlers[name] && !(name == "browser" && p.scope.Browser) {
		p.goName = &islandGoNameError{name: name, what: p.scope.goNames[name]}
	}
	return p.addExpr(program.Expr{
		Op:    program.OpPropGet,
		Value: name,
		Type:  program.TypeAny,
	}), nil
}

type islandGoNameError struct{ name, what string }

func (e *islandGoNameError) Error() string {
	return fmt.Sprintf("an island cannot read %q, which is %s", e.name, e.what)
}

// eventFieldType gives omitted compact event payload fields useful zero
// values. In particular, missing text fields must remain "" rather than the
// TypeAny numeric zero ("0") legacy handlers would otherwise render.
func eventFieldType(name string) program.ExprType {
	switch name {
	case "type", "value", "key", "code", "targetID", "currentTargetID", "pointerType", "eventData":
		return program.TypeString
	case "checked", "ctrlKey", "metaKey", "altKey", "shiftKey", "repeat", "editable", "isPrimary":
		return program.TypeBool
	case "selectedIndex", "pointerID", "button", "buttons", "deltaMode":
		return program.TypeInt
	case "timeStamp", "clientX", "clientY", "pressure", "width", "height",
		"offsetX", "offsetY", "elementWidth", "elementHeight", "deltaX", "deltaY":
		return program.TypeFloat
	default:
		return program.TypeAny
	}
}

func (p *exprParser) literalNumber(text string) (program.ExprID, error) {
	if isFloatLiteral(text) {
		return p.addExpr(program.Expr{
			Op:    program.OpLitFloat,
			Value: text,
			Type:  program.TypeFloat,
		}), nil
	}
	return p.addExpr(program.Expr{
		Op:    program.OpLitInt,
		Value: text,
		Type:  program.TypeInt,
	}), nil
}

func (p *exprParser) signalReceiver(id program.ExprID) (string, bool) {
	if int(id) >= len(p.exprs) {
		return "", false
	}
	expr := p.exprs[id]
	if expr.Op != program.OpSignalGet || expr.Value == "" {
		return "", false
	}
	return expr.Value, true
}

func (p *exprParser) stringLiteralValue(id program.ExprID) (string, bool) {
	if int(id) >= len(p.exprs) {
		return "", false
	}
	expr := p.exprs[id]
	if expr.Op != program.OpLitString {
		return "", false
	}
	return expr.Value, true
}

func (p *exprParser) peek() exprToken {
	if p.pos >= len(p.tokens) {
		return exprToken{kind: tokenEOF}
	}
	return p.tokens[p.pos]
}

func (p *exprParser) next() exprToken {
	tok := p.peek()
	if p.pos < len(p.tokens) {
		p.pos++
	}
	return tok
}

func (p *exprParser) match(kind exprTokenKind) bool {
	if p.peek().kind != kind {
		return false
	}
	p.pos++
	return true
}

func (p *exprParser) expect(kind exprTokenKind) (exprToken, error) {
	tok := p.peek()
	if tok.kind != kind {
		return exprToken{}, fmt.Errorf("expected %s, found %q", kind, tok.text)
	}
	p.pos++
	return tok, nil
}

// rejectDisallowed rejects expressions that are outside the island subset.
func islandExprRestrictionError(source string) error {
	source = stripExprLiterals(strings.TrimSpace(source))
	switch {
	case source == "":
		return nil
	case strings.HasPrefix(source, "go "):
		return fmt.Errorf("goroutine launch is not allowed in island expressions: %q", source)
	case disallowedGoroutineExpr(source):
		return fmt.Errorf("goroutine launch is not allowed in island expressions: %q", source)
	case strings.Contains(source, "<-"):
		return fmt.Errorf("channel operations are not allowed in island expressions: %q", source)
	case strings.Contains(source, "make(chan"):
		return fmt.Errorf("channel creation is not allowed in island expressions: %q", source)
	default:
		return nil
	}
}

// stripExprLiterals blanks string, rune, and raw-string literals
// (delimiters included), preserving length and adjacency outside them.
// Restriction checks run on the result so quoted text such as "<-" is not
// mistaken for a channel operation, while a real <- keeps its adjacency.
func stripExprLiterals(source string) string {
	b := []byte(source)
	for i := 0; i < len(b); {
		c := b[i]
		if c == '"' || c == '\'' {
			b[i] = ' '
			i++
			for i < len(b) {
				ch := b[i]
				if ch != '\n' {
					b[i] = ' '
				}
				i++
				if ch == '\\' && i < len(b) {
					if b[i] != '\n' {
						b[i] = ' '
					}
					i++
					continue
				}
				if ch == c {
					break
				}
			}
			continue
		}
		if c == '`' {
			b[i] = ' '
			i++
			for i < len(b) && b[i] != '`' {
				if b[i] != '\n' {
					b[i] = ' '
				}
				i++
			}
			if i < len(b) {
				b[i] = ' '
				i++
			}
			continue
		}
		i++
	}
	return string(b)
}

func disallowedGoroutineExpr(source string) bool {
	if idx := strings.Index(source, "go "); idx >= 0 {
		return strings.Contains(source[idx:], "func")
	}
	return false
}

type unaryMethodSpec struct {
	op  program.OpCode
	typ program.ExprType
}

var unaryMethodSpecs = map[string]unaryMethodSpec{
	"toupper":  {op: program.OpToUpper, typ: program.TypeString},
	"tolower":  {op: program.OpToLower, typ: program.TypeString},
	"trim":     {op: program.OpTrim, typ: program.TypeString},
	"tostring": {op: program.OpToString, typ: program.TypeString},
	"toint":    {op: program.OpToInt, typ: program.TypeInt},
	"tofloat":  {op: program.OpToFloat, typ: program.TypeFloat},
}

type literalValueMethodSpec struct {
	display string
	op      program.OpCode
	typ     program.ExprType
}

var literalValueMethodSpecs = map[string]literalValueMethodSpec{
	"split": {display: "Split", op: program.OpSplit, typ: program.TypeAny},
	"join":  {display: "Join", op: program.OpJoin, typ: program.TypeString},
}

type fixedArityMethodSpec struct {
	display string
	arity   int
	op      program.OpCode
	typ     program.ExprType
}

var fixedArityMethodSpecs = map[string]fixedArityMethodSpec{
	"replace":    {display: "Replace", arity: 2, op: program.OpReplace, typ: program.TypeString},
	"substring":  {display: "Substring", arity: 2, op: program.OpSubstring, typ: program.TypeString},
	"startswith": {display: "StartsWith", arity: 1, op: program.OpStartsWith, typ: program.TypeBool},
	"endswith":   {display: "EndsWith", arity: 1, op: program.OpEndsWith, typ: program.TypeBool},
	"contains":   {display: "Contains", arity: 1, op: program.OpContains, typ: program.TypeBool},
	"append":     {display: "Append", arity: 1, op: program.OpAppend, typ: program.TypeAny},
	"slice":      {display: "Slice", arity: 2, op: program.OpSlice, typ: program.TypeAny},
	"map":        {display: "map", arity: 1, op: program.OpMap, typ: program.TypeAny},
	"filter":     {display: "filter", arity: 1, op: program.OpFilter, typ: program.TypeAny},
	"find":       {display: "find", arity: 1, op: program.OpFind, typ: program.TypeAny},
}

type exprTokenKind uint8

const (
	tokenEOF exprTokenKind = iota
	tokenIdent
	tokenNumber
	tokenString
	tokenLParen
	tokenRParen
	tokenLBracket
	tokenRBracket
	tokenDot
	tokenComma
	tokenQuestion
	tokenColon
	tokenPlus
	tokenMinus
	tokenStar
	tokenSlash
	tokenPercent
	tokenBang
	tokenAndAnd
	tokenOrOr
	tokenEqEq
	tokenNotEq
	tokenLt
	tokenGt
	tokenLte
	tokenGte
	tokenLBrace
	tokenRBrace
	tokenSemi
)

func (k exprTokenKind) String() string {
	switch k {
	case tokenEOF:
		return "end of expression"
	case tokenIdent:
		return "identifier"
	case tokenNumber:
		return "number"
	case tokenString:
		return "string"
	case tokenLParen:
		return "("
	case tokenRParen:
		return ")"
	case tokenLBracket:
		return "["
	case tokenRBracket:
		return "]"
	case tokenDot:
		return "."
	case tokenComma:
		return ","
	case tokenQuestion:
		return "?"
	case tokenColon:
		return ":"
	case tokenPlus:
		return "+"
	case tokenMinus:
		return "-"
	case tokenStar:
		return "*"
	case tokenSlash:
		return "/"
	case tokenPercent:
		return "%"
	case tokenBang:
		return "!"
	case tokenAndAnd:
		return "&&"
	case tokenOrOr:
		return "||"
	case tokenEqEq:
		return "=="
	case tokenNotEq:
		return "!="
	case tokenLt:
		return "<"
	case tokenGt:
		return ">"
	case tokenLte:
		return "<="
	case tokenGte:
		return ">="
	case tokenLBrace:
		return "{"
	case tokenRBrace:
		return "}"
	case tokenSemi:
		return ";"
	default:
		return "token"
	}
}

type exprToken struct {
	kind exprTokenKind
	text string
}

// singleCharTokenText interns the one-byte string for each ASCII char that
// can appear as a single-character token. Storing the table at package scope
// lets the lexer reuse the same string headers across calls instead of
// allocating a fresh `string(ch)` per single-char token (which the previous
// implementation did 8+ times for a typical complex expression).
var singleCharTokenText = func() *[256]string {
	var t [256]string
	for i := range t {
		t[i] = string(byte(i))
	}
	return &t
}()

func lexExpr(source string) ([]exprToken, error) {
	// Most expressions tokenize to ~one token per 3 chars; pre-sizing
	// tokens here keeps the slice from doubling 3-4 times for the common
	// expression sizes we see in real islands.
	tokens := make([]exprToken, 0, len(source)/3+4)

	for i := 0; i < len(source); {
		ch := source[i]

		if isSpace(ch) {
			i++
			continue
		}

		if ch == '"' {
			start := i
			i++
			for i < len(source) {
				if source[i] == '\\' {
					i += 2
					continue
				}
				if source[i] == '"' {
					i++
					tokens = append(tokens, exprToken{kind: tokenString, text: source[start:i]})
					goto nextToken
				}
				i++
			}
			return nil, fmt.Errorf("unterminated string literal")
		}

		if isDigit(ch) {
			start := i
			if ch == '0' && i+1 < len(source) && strings.ContainsRune("xXoObB", rune(source[i+1])) {
				hex := source[i+1] == 'x' || source[i+1] == 'X'
				i += 2
				for i < len(source) && (isDigit(source[i]) || source[i] == '_' || hex && (source[i] >= 'a' && source[i] <= 'f' || source[i] >= 'A' && source[i] <= 'F')) {
					i++
				}
				tokens = append(tokens, exprToken{kind: tokenNumber, text: source[start:i]})
				goto nextToken
			}
			hasDot := false
			hasExp := false
			for i < len(source) {
				switch {
				case isDigit(source[i]) || source[i] == '_':
					i++
				case source[i] == '.' && !hasDot && !hasExp:
					hasDot = true
					i++
				case (source[i] == 'e' || source[i] == 'E') && !hasExp:
					hasExp = true
					i++
					if i < len(source) && (source[i] == '+' || source[i] == '-') {
						i++
					}
				default:
					tokens = append(tokens, exprToken{kind: tokenNumber, text: source[start:i]})
					goto nextToken
				}
			}
			tokens = append(tokens, exprToken{kind: tokenNumber, text: source[start:i]})
			goto nextToken
		}

		if isIdentStart(ch) {
			start := i
			i++
			for i < len(source) && isIdentPart(source[i]) {
				i++
			}
			tokens = append(tokens, exprToken{kind: tokenIdent, text: source[start:i]})
			goto nextToken
		}

		if i+1 < len(source) {
			switch source[i : i+2] {
			case "&&":
				tokens = append(tokens, exprToken{kind: tokenAndAnd, text: "&&"})
				i += 2
				goto nextToken
			case "||":
				tokens = append(tokens, exprToken{kind: tokenOrOr, text: "||"})
				i += 2
				goto nextToken
			case "==":
				tokens = append(tokens, exprToken{kind: tokenEqEq, text: "=="})
				i += 2
				goto nextToken
			case "!=":
				tokens = append(tokens, exprToken{kind: tokenNotEq, text: "!="})
				i += 2
				goto nextToken
			case "<=":
				tokens = append(tokens, exprToken{kind: tokenLte, text: "<="})
				i += 2
				goto nextToken
			case ">=":
				tokens = append(tokens, exprToken{kind: tokenGte, text: ">="})
				i += 2
				goto nextToken
			}
		}

		// Single-char tokens reuse the package-level text table so each
		// case is a 16-byte token-struct write with no allocation.
		switch ch {
		case '(':
			tokens = append(tokens, exprToken{kind: tokenLParen, text: singleCharTokenText[ch]})
		case ')':
			tokens = append(tokens, exprToken{kind: tokenRParen, text: singleCharTokenText[ch]})
		case '[':
			tokens = append(tokens, exprToken{kind: tokenLBracket, text: singleCharTokenText[ch]})
		case ']':
			tokens = append(tokens, exprToken{kind: tokenRBracket, text: singleCharTokenText[ch]})
		case '.':
			tokens = append(tokens, exprToken{kind: tokenDot, text: singleCharTokenText[ch]})
		case ',':
			tokens = append(tokens, exprToken{kind: tokenComma, text: singleCharTokenText[ch]})
		case '?':
			tokens = append(tokens, exprToken{kind: tokenQuestion, text: singleCharTokenText[ch]})
		case ':':
			tokens = append(tokens, exprToken{kind: tokenColon, text: singleCharTokenText[ch]})
		case '+':
			tokens = append(tokens, exprToken{kind: tokenPlus, text: singleCharTokenText[ch]})
		case '-':
			tokens = append(tokens, exprToken{kind: tokenMinus, text: singleCharTokenText[ch]})
		case '*':
			tokens = append(tokens, exprToken{kind: tokenStar, text: singleCharTokenText[ch]})
		case '/':
			tokens = append(tokens, exprToken{kind: tokenSlash, text: singleCharTokenText[ch]})
		case '%':
			tokens = append(tokens, exprToken{kind: tokenPercent, text: singleCharTokenText[ch]})
		case '!':
			tokens = append(tokens, exprToken{kind: tokenBang, text: singleCharTokenText[ch]})
		case '<':
			tokens = append(tokens, exprToken{kind: tokenLt, text: singleCharTokenText[ch]})
		case '>':
			tokens = append(tokens, exprToken{kind: tokenGt, text: singleCharTokenText[ch]})
		case '{':
			tokens = append(tokens, exprToken{kind: tokenLBrace, text: singleCharTokenText[ch]})
		case '}':
			tokens = append(tokens, exprToken{kind: tokenRBrace, text: singleCharTokenText[ch]})
		case ';':
			tokens = append(tokens, exprToken{kind: tokenSemi, text: singleCharTokenText[ch]})
		default:
			return nil, fmt.Errorf("unexpected character %q", ch)
		}
		i++

	nextToken:
	}

	tokens = append(tokens, exprToken{kind: tokenEOF})
	return tokens, nil
}

func isSpace(ch byte) bool {
	return ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r'
}

func isDigit(ch byte) bool {
	return ch >= '0' && ch <= '9'
}

func isLetter(ch byte) bool {
	return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
}

func isIdentStart(ch byte) bool {
	return isLetter(ch) || ch == '_' || ch == '$'
}

func isIdentPart(ch byte) bool {
	return isLetter(ch) || isDigit(ch) || ch == '_' || ch == '$'
}
