package exprsem

import (
	"math"
	"testing"
)

func TestNumericStringEquality(t *testing.T) {
	tests := []struct {
		name   string
		number Scalar
		text   string
		want   bool
	}{
		{"exact integer", Scalar{Kind: Int, I: 9007199254740993}, "9007199254740993", true},
		{"adjacent integer", Scalar{Kind: Int, I: 9007199254740993}, "9007199254740992", false},
		{"fractional integer", Scalar{Kind: Int, I: 1}, "1.00000000000000001", false},
		{"fractional float", Scalar{Kind: Float, F: 19.99}, "19.99", true},
		{"float32 precision", Scalar{Kind: Float, F: float64(float32(19.99)), Precision: 32}, "19.99", true},
		{"unsigned", Scalar{Kind: Uint, U: math.MaxUint64}, "18446744073709551615", true},
		{"signed unsigned", Scalar{Kind: Int, I: -1}, "18446744073709551615", false},
		{"invalid", Scalar{Kind: Int}, "abc", false},
		{"suffix", Scalar{Kind: Float, F: 19.99}, "19.99suffix", false},
		{"bounded exponent", Scalar{Kind: Int}, "0x1p-10000000", false},
		{"nonfinite", Scalar{Kind: Float, F: math.Inf(1)}, "Inf", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			text := Scalar{Kind: String, S: tt.text}
			for _, pair := range [][2]Scalar{{tt.number, text}, {text, tt.number}} {
				got, handled := Equal(pair[0], pair[1])
				if !handled || got != tt.want {
					t.Fatalf("Equal(%v,%v)=(%v,%v), want %v", pair[0], pair[1], got, handled, tt.want)
				}
			}
		})
	}
}
func TestBoundsAndTruth(t *testing.T) {
	for _, index := range []Scalar{{Kind: Int, I: -1}, {Kind: Int, I: 3}, {Kind: Int, I: 1 << 32}, {Kind: Uint, U: math.MaxUint64}, {Kind: Float, F: math.NaN()}} {
		if i, ok := Index(index, 3); ok {
			t.Fatalf("accepted out-of-range index %v as %d", index, i)
		}
	}
	if i, ok := Index(Scalar{Kind: Int, I: 2}, 3); !ok || i != 2 {
		t.Fatal("in-bounds index rejected")
	}
	for _, s := range []string{"", "0", "false"} {
		if Truth(Scalar{Kind: String, S: s}) {
			t.Fatalf("truthy %q", s)
		}
	}
	if eq, _ := Equal(Scalar{}, Scalar{Kind: String}); !eq {
		t.Fatal("nil must equal an empty string")
	}
	for _, op := range []string{"<", ">", "<=", ">="} {
		if Binary(op, Scalar{Kind: Float, F: math.NaN()}, Scalar{Kind: Int}).B {
			t.Fatalf("NaN %s 0", op)
		}
	}
}
func TestIntegerArithmeticAndZero(t *testing.T) {
	a, b := Scalar{Kind: Int, I: 9007199254740993}, Scalar{Kind: Int, I: 2}
	if got := Binary("+", a, b).I; got != 9007199254740995 {
		t.Fatalf("integer rounded to %d", got)
	}
	if got := Binary("/", a, b).I; got != 4503599627370496 {
		t.Fatalf("integer division=%d", got)
	}
	for _, op := range []string{"/", "%"} {
		if got := Binary(op, a, Scalar{Kind: Int}); got.Kind != Int || got.I != 0 {
			t.Fatalf("zero divisor: %v", got)
		}
	}
	if got := Binary("%", Scalar{Kind: Float, F: 10.5}, Scalar{Kind: Float, F: 3}).F; got != 1.5 {
		t.Fatalf("float modulo=%v", got)
	}
}

func TestMixedIntFloatOrderingExactAbove2Pow53(t *testing.T) {
	a := Scalar{Kind: Int, I: 9007199254740993}
	b := Scalar{Kind: Float, F: 9007199254740992}
	for _, tc := range []struct {
		x, y       Scalar
		gt, le, eq bool
	}{
		{a, b, true, false, false},
		{b, a, false, true, false},
	} {
		if got := Binary(">", tc.x, tc.y).B; got != tc.gt {
			t.Fatalf("> (%v,%v)=%v want %v", tc.x, tc.y, got, tc.gt)
		}
		if got := Binary("<=", tc.x, tc.y).B; got != tc.le {
			t.Fatalf("<= (%v,%v)=%v want %v", tc.x, tc.y, got, tc.le)
		}
		if got := Binary("==", tc.x, tc.y).B; got != tc.eq {
			t.Fatalf("== (%v,%v)=%v want %v", tc.x, tc.y, got, tc.eq)
		}
	}
}

func TestEqualFloatInfinities(t *testing.T) {
	pos := Scalar{Kind: Float, F: math.Inf(1)}
	neg := Scalar{Kind: Float, F: math.Inf(-1)}
	nan := Scalar{Kind: Float, F: math.NaN()}
	for _, tc := range []struct {
		x, y   Scalar
		wantEq bool
	}{
		{pos, pos, true},
		{neg, neg, true},
		{pos, neg, false},
		{nan, nan, false},
	} {
		if eq, handled := Equal(tc.x, tc.y); !handled || eq != tc.wantEq {
			t.Fatalf("Equal(%v,%v)=(%v,%v) want %v", tc.x.F, tc.y.F, eq, handled, tc.wantEq)
		}
		if got := Binary("!=", tc.x, tc.y).B; got == tc.wantEq {
			t.Fatalf("!= inconsistent with == for %v,%v", tc.x.F, tc.y.F)
		}
	}
}
