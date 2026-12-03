package aot

import "m31labs.dev/gosx/island/program"

// opcodeArity is the complete profile allowlist. Unsupported VM instructions
// never acquire an implementation through an arity or result-type default.
func opcodeArity(op program.OpCode) (min, max int, ok bool) {
	switch op {
	case program.OpLitString, program.OpLitInt, program.OpLitBool,
		program.OpPropGet, program.OpEventGet, program.OpSignalGet:
		return 0, 0, true
	case program.OpSignalSet, program.OpNeg, program.OpNot, program.OpToString, program.OpLen:
		return 1, 1, true
	case program.OpAdd, program.OpSub, program.OpMul, program.OpDiv, program.OpMod,
		program.OpEq, program.OpNeq, program.OpLt, program.OpGt, program.OpLte, program.OpGte,
		program.OpAnd, program.OpOr, program.OpConcat, program.OpIndex:
		return 2, 2, true
	case program.OpCond:
		return 3, 3, true
	case program.OpFormat, program.OpSeq:
		return 0, 64, true
	default:
		return 0, 0, false
	}
}

func esmOpcodeArity(op program.OpCode) (min, max int, ok bool) {
	if min, max, ok := opcodeArity(op); ok {
		return min, max, true
	}
	switch op {
	case program.OpLitFloat:
		return 0, 0, true
	case program.OpToInt, program.OpToFloat, program.OpToUpper, program.OpToLower, program.OpTrim:
		return 1, 1, true
	case program.OpAppend, program.OpContains, program.OpStartsWith, program.OpEndsWith, program.OpRange:
		return 2, 2, true
	case program.OpSlice, program.OpSubstring, program.OpReplace:
		return 3, 3, true
	case program.OpComposite:
		return 0, 64, true
	default:
		return 0, 0, false
	}
}

func opcodeRules(p *program.Program) *rejection {
	for i, e := range p.Exprs {
		min, max, ok := opcodeArity(e.Op)
		if !ok {
			return reject("opcode_unsupported", "expressions", i)
		}
		if len(e.Operands) < min || len(e.Operands) > max {
			return reject("arity", "expressions", i)
		}
	}
	return nil
}
