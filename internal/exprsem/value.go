// Package exprsem defines the expression rules shared by GoSX evaluators.
// Host adapters supply scalar views; the kernel has no dependency on Go's
// runtime type inspection or on a particular evaluator's value layout.
package exprsem

import (
	"math"
	"math/big"
	"strconv"
	"strings"
)

type Kind uint8

const (
	Nil Kind = iota
	Bool
	Int
	Uint
	Float
	String
	Collection
	Opaque
)

// Value is the boundary between host values and expression semantics.
type Value interface{ ExprScalar() Scalar }

// Scalar preserves integer bits and float precision across host boundaries.
// Length and B describe collections and opaque host objects.
type Scalar struct {
	Kind      Kind
	I         int64
	U         uint64
	F         float64
	S         string
	B         bool
	Precision int
	Length    int
}

func (s Scalar) ExprScalar() Scalar { return s }
func (s Scalar) Native() any {
	switch s.Kind {
	case Bool:
		return s.B
	case Int:
		return s.I
	case Uint:
		return s.U
	case Float:
		return s.F
	case String:
		return s.S
	default:
		return nil
	}
}
func IsNumber(v Scalar) bool { return v.Kind == Int || v.Kind == Uint || v.Kind == Float }
func Truth(s Scalar) bool {
	switch s.Kind {
	case Nil:
		return false
	case Bool, Opaque:
		return s.B
	case Int:
		return s.I != 0
	case Uint:
		return s.U != 0
	case Float:
		return s.F != 0
	case String:
		return s.S != "" && s.S != "0" && s.S != "false"
	case Collection:
		return s.Length != 0
	}
	return false
}
func Number(s Scalar) float64 {
	switch s.Kind {
	case Int:
		return float64(s.I)
	case Uint:
		return float64(s.U)
	case Float:
		return s.F
	case Bool:
		if s.B {
			return 1
		}
	case String:
		n, err := strconv.ParseFloat(strings.TrimSpace(s.S), 64)
		if err != nil {
			return 0
		}
		return n
	}
	return 0
}

// Format formats scalars. Aggregate and host-specific formatting belongs to
// the adapter, which supplies its already formatted text in S.
func Format(s Scalar) string {
	switch s.Kind {
	case Nil:
		return ""
	case Bool:
		return strconv.FormatBool(s.B)
	case Int:
		return strconv.FormatInt(s.I, 10)
	case Uint:
		return strconv.FormatUint(s.U, 10)
	case Float:
		precision := s.Precision
		if precision == 0 {
			precision = 64
		}
		return strconv.FormatFloat(s.F, 'g', -1, precision)
	default:
		return s.S
	}
}
func Binary(op string, x, y Scalar) Scalar {
	switch op {
	case "&&":
		return Scalar{Kind: Bool, B: Truth(x) && Truth(y)}
	case "||":
		return Scalar{Kind: Bool, B: Truth(x) || Truth(y)}
	case "==", "!=":
		eq, _ := Equal(x, y)
		if op == "!=" {
			eq = !eq
		}
		return Scalar{Kind: Bool, B: eq}
	case "<", ">", "<=", ">=":
		if x.Kind != String && y.Kind != String && (math.IsNaN(Number(x)) || math.IsNaN(Number(y))) {
			return Scalar{Kind: Bool}
		}
		c := Compare(x, y)
		result := false
		switch op {
		case "<":
			result = c < 0
		case ">":
			result = c > 0
		case "<=":
			result = c <= 0
		case ">=":
			result = c >= 0
		}
		return Scalar{Kind: Bool, B: result}
	}
	if op == "+" && (x.Kind == String || y.Kind == String) {
		return Scalar{Kind: String, S: Format(x) + Format(y)}
	}
	if (x.Kind == Int || x.Kind == Uint) && (y.Kind == Int || y.Kind == Uint) {
		if x.Kind == Uint || y.Kind == Uint {
			l, r := uint64(x.I), uint64(y.I)
			if x.Kind == Uint {
				l = x.U
			}
			if y.Kind == Uint {
				r = y.U
			}
			return Scalar{Kind: Uint, U: integer(op, l, r)}
		}
		return Scalar{Kind: Int, I: integer(op, x.I, y.I)}
	}
	l, r := Number(x), Number(y)
	var n float64
	switch op {
	case "+":
		n = l + r
	case "-":
		n = l - r
	case "*":
		n = l * r
	case "/":
		if r != 0 {
			n = l / r
		}
	case "%":
		if r != 0 {
			n = math.Mod(l, r)
		}
	default:
		return Scalar{}
	}
	return Scalar{Kind: Float, F: n}
}
func integer[T int64 | uint64](op string, a, b T) T {
	switch op {
	case "+":
		return a + b
	case "-":
		return a - b
	case "*":
		return a * b
	case "/":
		if b != 0 {
			return a / b
		}
	case "%":
		if b != 0 {
			return a % b
		}
	}
	return 0
}
func Unary(op string, s Scalar) Scalar {
	switch op {
	case "!":
		return Scalar{Kind: Bool, B: !Truth(s)}
	case "+", "-":
		if s.Kind == Int {
			if op == "-" {
				s.I = -s.I
			}
			return s
		}
		if s.Kind == Uint {
			if op == "-" {
				s.U = -s.U
			}
			return s
		}
		n := Number(s)
		if op == "-" {
			n = -n
		}
		return Scalar{Kind: Float, F: n}
	}
	return Scalar{}
}

// Index checks bounds before converting to the host int width. A rejected
// sequential lookup yields the element's typed zero, supplied by the adapter.
func Index(s Scalar, length int) (int, bool) {
	if s.Kind == Nil {
		return 0, false
	}
	if s.Kind == Uint {
		if s.U >= uint64(length) {
			return 0, false
		}
		return int(s.U), true
	}
	var n int64
	if s.Kind == Int {
		n = s.I
	} else {
		f := Number(s)
		if math.IsNaN(f) || f < 0 || f >= float64(length) {
			return 0, false
		}
		n = int64(f)
	}
	if n < 0 || n >= int64(length) {
		return 0, false
	}
	return int(n), true
}

// Equal returns handled=false for aggregate/opaque values. Their host adapter
// retains structural or identity equality; scalar coercion always runs here.
func Equal(x, y Scalar) (equal, handled bool) {
	if x.Kind == Nil || y.Kind == Nil {
		if x.Kind == Nil && y.Kind == String {
			return y.S == "", true
		}
		if y.Kind == Nil && x.Kind == String {
			return x.S == "", true
		}
		return x.Kind == Nil && y.Kind == Nil, true
	}
	if IsNumber(x) || IsNumber(y) {
		if x.Kind == Float && y.Kind == Float {
			return x.F == y.F, true
		}
		if (x.Kind == Int || x.Kind == Uint) && (y.Kind == Int || y.Kind == Uint) {
			return Compare(x, y) == 0, true
		}
		if x.Kind == String && y.Kind == Float {
			return floatString(y, x), true
		}
		if y.Kind == String && x.Kind == Float {
			return floatString(x, y), true
		}
		l, lok := ExactNumber(x)
		r, rok := ExactNumber(y)
		return lok && rok && l.Cmp(r) == 0, true
	}
	if x.Kind == String && y.Kind == String {
		return x.S == y.S, true
	}
	if x.Kind == Bool && y.Kind == Bool {
		return x.B == y.B, true
	}
	if x.Kind == Collection || y.Kind == Collection || x.Kind == Opaque || y.Kind == Opaque {
		return false, false
	}
	return false, true
}
func floatString(n, s Scalar) bool {
	precision := n.Precision
	if precision == 0 {
		precision = 64
	}
	_, f, ok := ParseNumericString(s.S, precision)
	return ok && n.F == f
}

// ExactNumber preserves identifiers, including values beyond float64's integer
// range. Strings must parse completely and have bounded exponents.
func ExactNumber(s Scalar) (*big.Rat, bool) {
	n := new(big.Rat)
	switch s.Kind {
	case Int:
		return n.SetInt64(s.I), true
	case Uint:
		return n.SetInt(new(big.Int).SetUint64(s.U)), true
	case Float:
		n = n.SetFloat64(s.F)
		return n, n != nil
	case String:
		text, _, ok := ParseNumericString(s.S, 64)
		if !ok {
			return nil, false
		}
		return n.SetString(text)
	}
	return nil, false
}
func ParseNumericString(value string, bitSize int) (text string, number float64, ok bool) {
	text = strings.TrimSpace(value)
	if len(text) == 0 || len(text) > 128 {
		return "", 0, false
	}
	markers := "eE"
	unsigned := strings.TrimLeft(text, "+-")
	if strings.HasPrefix(unsigned, "0x") || strings.HasPrefix(unsigned, "0X") {
		markers = "pP"
	}
	if i := strings.IndexAny(text, markers); i >= 0 {
		exponent, err := strconv.ParseInt(text[i+1:], 10, 32)
		if err != nil || exponent < -4096 || exponent > 4096 {
			return "", 0, false
		}
	}
	number, err := strconv.ParseFloat(text, bitSize)
	if err != nil || math.IsInf(number, 0) || math.IsNaN(number) {
		return "", 0, false
	}
	return text, number, true
}
func Compare(x, y Scalar) int {
	if (x.Kind == Int || x.Kind == Uint) && (y.Kind == Int || y.Kind == Uint) {
		xn, yn := x.Kind == Int && x.I < 0, y.Kind == Int && y.I < 0
		if xn != yn {
			if xn {
				return -1
			}
			return 1
		}
		if xn {
			if x.I < y.I {
				return -1
			}
			if x.I > y.I {
				return 1
			}
			return 0
		}
		l, r := x.U, y.U
		if x.Kind == Int {
			l = uint64(x.I)
		}
		if y.Kind == Int {
			r = uint64(y.I)
		}
		if l < r {
			return -1
		}
		if l > r {
			return 1
		}
		return 0
	}
	// Mixed integer/float: compare exactly for finite floats so values
	// above 2^53 agree with Equal (which uses ExactNumber).
	if ((x.Kind == Int || x.Kind == Uint) && y.Kind == Float) || ((y.Kind == Int || y.Kind == Uint) && x.Kind == Float) {
		f := y.F
		if x.Kind == Float {
			f = x.F
		}
		if !math.IsInf(f, 0) && !math.IsNaN(f) {
			if l, lok := ExactNumber(x); lok {
				if r, rok := ExactNumber(y); rok {
					return l.Cmp(r)
				}
			}
		}
	}
	if x.Kind == String || y.Kind == String {
		return strings.Compare(Format(x), Format(y))
	}
	l, r := Number(x), Number(y)
	if math.IsNaN(l) || math.IsNaN(r) {
		return 2
	}
	if l < r {
		return -1
	}
	if l > r {
		return 1
	}
	return 0
}

// NeedsRight implements short-circuit admission for source evaluators. Bytecode
// and route may already have evaluated both operands before calling Binary.
func NeedsRight(op string, left Scalar) bool {
	if op == "&&" {
		return Truth(left)
	}
	if op == "||" {
		return !Truth(left)
	}
	return true
}
