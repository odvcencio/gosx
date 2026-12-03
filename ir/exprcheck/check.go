// Package exprcheck defines target support for scalar expression operations.
package exprcheck

import "fmt"

type Target string

const (
	Route     Target = "route"
	Transpile Target = "transpile"
	VM        Target = "client-vm"
)

// Span uses zero-based byte offsets in the source file, with an exclusive end.
type Span struct{ Start, End int }

// Diagnostic identifies both the rejected source and the evaluator target.
type Diagnostic struct {
	File   string
	Span   Span
	Target Target
	Reason string
}

func (d Diagnostic) Error() string {
	return fmt.Sprintf("%s:%d:%d: %s: %s", d.File, d.Span.Start, d.Span.End, d.Target, d.Reason)
}

// Operand retains Go's static type and whether a value is an untyped literal.
// An empty Type means the caller has no type information; it is not a rejection.
type Operand struct {
	Type    string
	Literal bool
}

// Operation describes one unary or binary expression after syntax lowering.
type Operation struct {
	File     string
	Span     Span
	Operator string
	Operands []Operand
}

// Check returns the first support diagnostic for an operation. Dynamic targets
// accept scalar coercion; transpile retains Go's static operand restrictions.
func Check(target Target, op Operation) *Diagnostic {
	reject := func(reason string) *Diagnostic {
		return &Diagnostic{File: op.File, Span: op.Span, Target: target, Reason: reason}
	}
	if target != Route && target != Transpile && target != VM {
		return reject("unknown expression target")
	}
	switch op.Operator {
	case "+", "-", "*", "/", "%", "==", "!=", "<", ">", "<=", ">=", "&&", "||", "!", "index":
	case "&", "|", "^", "&^", "<<", ">>":
		// These operators retain their native Go lowering. Neither dynamic
		// evaluator implements them, but the transpiler has always supported them.
		if target != Transpile {
			return reject("unsupported expression operator " + op.Operator)
		}
		for _, v := range op.Operands {
			if scalarType(v.Type) && (!numericType(v.Type) || v.Type == "float32" || v.Type == "float64") {
				return reject("generated Go requires integer bitwise operands")
			}
		}
		return nil
	default:
		return reject("unsupported expression operator " + op.Operator)
	}
	if target != Transpile {
		return nil
	}
	if op.Operator == "!" || op.Operator == "&&" || op.Operator == "||" {
		for _, v := range op.Operands {
			if (scalarType(v.Type) || v.Type == "nil") && v.Type != "bool" {
				return reject("logical operators require boolean operands in generated Go")
			}
		}
	}
	if op.Operator == "-" || op.Operator == "*" || op.Operator == "/" || op.Operator == "%" || op.Operator == "+" {
		for _, v := range op.Operands {
			if v.Type == "bool" || v.Type == "nil" || (v.Type == "string" && (op.Operator != "+" || len(op.Operands) == 1)) {
				return reject("generated Go does not support " + op.Operator + " on " + v.Type)
			}
			if op.Operator == "%" && (v.Type == "float32" || v.Type == "float64") {
				return reject("generated Go requires integer remainder operands")
			}
		}
	}
	if len(op.Operands) != 2 || op.Operator == "index" {
		return nil
	}
	a, b := op.Operands[0], op.Operands[1]
	if a.Type == "" || b.Type == "" || a.Type == b.Type {
		return nil
	}
	if a.Type == "nil" || b.Type == "nil" {
		other := a.Type
		if other == "nil" {
			other = b.Type
		}
		if scalarType(other) {
			return reject("generated Go cannot compare " + other + " with nil")
		}
		return nil
	}
	if scalarType(a.Type) && scalarType(b.Type) {
		if a.Literal && numericType(a.Type) && numericType(b.Type) {
			return nil
		}
		if b.Literal && numericType(a.Type) && numericType(b.Type) {
			return nil
		}
		return reject("generated Go requires compatible operand types, got " + a.Type + " and " + b.Type)
	}
	return nil
}
func numericType(typ string) bool {
	switch typ {
	case "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr", "float32", "float64", "byte", "rune":
		return true
	}
	return false
}
func scalarType(typ string) bool { return typ == "string" || typ == "bool" || numericType(typ) }
