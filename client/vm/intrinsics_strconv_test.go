package vm

import (
	"testing"
)

func TestStrconvItoa(t *testing.T) {
	fn, _ := LookupIntrinsic("strconv.Itoa")
	v, _ := fn([]Value{IntVal(42)})
	if v.Text() != "42" {
		t.Errorf("Itoa(42) = %q, want 42", v.Text())
	}
}

func TestStrconvAtoiOK(t *testing.T) {
	fn, _ := LookupIntrinsic("strconv.Atoi")
	v, err := fn([]Value{StringVal("42")})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if int(v.num) != 42 {
		t.Errorf("Atoi(\"42\") = %f, want 42", v.num)
	}
}

func TestStrconvAtoiError(t *testing.T) {
	fn, _ := LookupIntrinsic("strconv.Atoi")
	if _, err := fn([]Value{StringVal("abc")}); err == nil {
		t.Error("Atoi(\"abc\") should error")
	}
}

func TestStrconvFormatFloat(t *testing.T) {
	fn, _ := LookupIntrinsic("strconv.FormatFloat")
	// Go: strconv.FormatFloat(3.14, 'f', 2, 64) = "3.14"
	v, err := fn([]Value{FloatVal(3.14), StringVal("f"), IntVal(2), IntVal(64)})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if v.Text() != "3.14" {
		t.Errorf("FormatFloat = %q, want 3.14", v.Text())
	}
}

func TestStrconvParseFloat(t *testing.T) {
	fn, _ := LookupIntrinsic("strconv.ParseFloat")
	v, err := fn([]Value{StringVal("2.5"), IntVal(64)})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if v.num != 2.5 {
		t.Errorf("ParseFloat(\"2.5\") = %f, want 2.5", v.num)
	}
}

// TestStrconvFormatFloatIntegerFormatByte pins that a Go character literal
// ('f' lowered as an integer) selects the format, not just a string "f".
func TestStrconvFormatFloatIntegerFormatByte(t *testing.T) {
	fn, _ := LookupIntrinsic("strconv.FormatFloat")
	v, err := fn([]Value{FloatVal(12.75), IntVal('f'), IntVal(1), IntVal(64)})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if v.Text() != "12.8" {
		t.Errorf("FormatFloat(12.75, 'f', 1, 64) = %q, want %q", v.Text(), "12.8")
	}
}
