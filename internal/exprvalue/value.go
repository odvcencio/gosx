// Package exprvalue adapts native Go values at the server boundary.
package exprvalue

import (
	"fmt"
	"m31labs.dev/gosx/internal/exprsem"
	"reflect"
)

func Scalar(value any) exprsem.Scalar {
	v := reflect.ValueOf(value)
	seen := map[uintptr]bool{}
	for v.IsValid() && (v.Kind() == reflect.Interface || v.Kind() == reflect.Pointer) {
		if v.IsNil() {
			return exprsem.Scalar{}
		}
		if v.Kind() == reflect.Pointer {
			ptr := v.Pointer()
			if seen[ptr] {
				return exprsem.Scalar{Kind: exprsem.Opaque, B: true}
			}
			seen[ptr] = true
		}
		v = v.Elem()
	}
	if !v.IsValid() {
		return exprsem.Scalar{}
	}
	switch v.Kind() {
	case reflect.Bool:
		return exprsem.Scalar{Kind: exprsem.Bool, B: v.Bool()}
	case reflect.String:
		return exprsem.Scalar{Kind: exprsem.String, S: v.String()}
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return exprsem.Scalar{Kind: exprsem.Int, I: v.Int()}
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return exprsem.Scalar{Kind: exprsem.Uint, U: v.Uint()}
	case reflect.Float32, reflect.Float64:
		return exprsem.Scalar{Kind: exprsem.Float, F: v.Float(), Precision: v.Type().Bits()}
	case reflect.Slice, reflect.Map:
		if v.IsNil() {
			return exprsem.Scalar{}
		}
		return exprsem.Scalar{Kind: exprsem.Collection, Length: v.Len()}
	case reflect.Array:
		return exprsem.Scalar{Kind: exprsem.Collection, Length: v.Len()}
	case reflect.Chan, reflect.Func, reflect.UnsafePointer:
		if v.IsNil() {
			return exprsem.Scalar{}
		}
	}
	return exprsem.Scalar{Kind: exprsem.Opaque, B: !v.IsZero() || v.Kind() == reflect.Struct}
}
func Format(value any) string {
	s := Scalar(value)
	if s.Kind == exprsem.Collection || s.Kind == exprsem.Opaque {
		return fmt.Sprint(value)
	}
	if stringer, ok := value.(fmt.Stringer); ok && s.Kind != exprsem.Nil {
		return stringer.String()
	}
	return exprsem.Format(s)
}
func Equal(a, b any) bool {
	if eq, ok := exprsem.Equal(Scalar(a), Scalar(b)); ok {
		return eq
	}
	return reflect.DeepEqual(a, b)
}
