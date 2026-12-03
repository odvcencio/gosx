package gosx

import (
	"reflect"

	"m31labs.dev/gosx/internal/exprvalue"
	"m31labs.dev/gosx/internal/exprsem"
)

// expressionScalar is the set of scalar Go types whose arithmetic can be
// emitted with a statically typed result by the transpiler.
type expressionScalar interface {
	~int | ~int8 | ~int16 | ~int32 | ~int64 | ~uint | ~uint8 | ~uint16 | ~uint32 | ~uint64 | ~uintptr | ~float32 | ~float64 | ~string
}

// ExprArithmetic evaluates an expression operation while preserving its Go
// result type. It is used by generated code, including named scalar types.
func ExprArithmetic[T expressionScalar](op string, a, b T) T {
	result := exprsem.Binary(op, exprvalue.Scalar(a), exprvalue.Scalar(b)).Native()
	return reflect.ValueOf(result).Convert(reflect.TypeFor[T]()).Interface().(T)
}

// ExprUnary evaluates a numeric unary operation for generated Go code.
func ExprUnary[T expressionScalar](op string, v T) T {
	result := exprsem.Unary(op, exprvalue.Scalar(v)).Native()
	return reflect.ValueOf(result).Convert(reflect.TypeFor[T]()).Interface().(T)
}

// ExprCompare evaluates a scalar comparison for generated Go code. Its common
// type parameter preserves Go's assignment rules for operands and constants.
func ExprCompare[T comparable](op string, a, b T) bool {
	if op == "==" {
		return exprvalue.Equal(a, b)
	}
	if op == "!=" {
		return !exprvalue.Equal(a, b)
	}
	return exprsem.Binary(op, exprvalue.Scalar(a), exprvalue.Scalar(b)).B
}

// ExprNot evaluates boolean negation for generated Go code.
func ExprNot(v bool) bool { return exprsem.Unary("!", exprvalue.Scalar(v)).B }

// ExprLogical evaluates a boolean operation for generated Go code.
func ExprLogical(op string, a bool, right func() bool) bool {
	left := exprvalue.Scalar(a)
	if !exprsem.NeedsRight(op, left) {
		return a
	}
	return exprsem.Binary(op, left, exprvalue.Scalar(right())).B
}

// ExprIndex reads a slice element, returning its typed zero outside the bounds.
func ExprIndex[S ~[]E, E any, I ~int | ~int8 | ~int16 | ~int32 | ~int64 | ~uint | ~uint8 | ~uint16 | ~uint32 | ~uint64 | ~uintptr](values S, index I) E {
	if i, ok := exprsem.Index(exprvalue.Scalar(index), len(values)); ok {
		return values[i]
	}
	var zero E
	return zero
}
