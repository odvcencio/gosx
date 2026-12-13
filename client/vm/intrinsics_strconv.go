// strconv.* intrinsics — Slice X.B. Itoa, Atoi, FormatFloat, ParseFloat.
//
// Atoi and ParseFloat surface conversion errors as intrinsic errors;
// the VM's evalControlExpr path turns them into structured diagnostics
// and a zero return. This matches Go's behavior (callers must check err)
// without forcing the lowerer to emit explicit error checks.

package vm

import (
	"errors"
	"strconv"
)

func init() {
	RegisterIntrinsic("strconv.Itoa", func(args []Value) (Value, error) {
		if len(args) != 1 {
			return Value{}, errors.New("strconv.Itoa expects 1 argument")
		}
		return StringVal(strconv.FormatInt(args[0].integer(), 10)), nil
	})
	RegisterIntrinsic("strconv.Atoi", func(args []Value) (Value, error) {
		if len(args) != 1 {
			return Value{}, errors.New("strconv.Atoi expects 1 argument")
		}
		n, err := strconv.ParseInt(args[0].text(), 10, 64)
		if err != nil {
			return Value{}, err
		}
		return Int64Val(n), nil
	})
	RegisterIntrinsic("strconv.FormatFloat", func(args []Value) (Value, error) {
		// Go signature: FormatFloat(f float64, fmt byte, prec, bitSize int)
		if len(args) != 4 {
			return Value{}, errors.New("strconv.FormatFloat expects 4 arguments")
		}
		// fmt byte arrives as a single-char string from hand-built programs
		// and as an integer from the Go lowerer (a character literal).
		var format byte = 'g'
		if spec := args[1].text(); spec != "" {
			format = spec[0]
		} else if n := args[1].integer(); n != 0 {
			format = byte(n)
		}
		return StringVal(strconv.FormatFloat(args[0].number(), format, int(args[2].integer()), int(args[3].integer()))), nil
	})
	RegisterIntrinsic("strconv.ParseFloat", func(args []Value) (Value, error) {
		// Go signature: ParseFloat(s string, bitSize int)
		if len(args) != 2 {
			return Value{}, errors.New("strconv.ParseFloat expects 2 arguments")
		}
		f, err := strconv.ParseFloat(args[0].text(), int(args[1].integer()))
		if err != nil {
			return Value{}, err
		}
		return FloatVal(f), nil
	})
}
