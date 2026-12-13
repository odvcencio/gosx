package exprvalue

import (
	"testing"
	"time"

	"m31labs.dev/gosx/internal/exprsem"
)

func TestScalarSelfReferentialPointerTerminates(t *testing.T) {
	var v any
	v = &v
	done := make(chan exprsem.Scalar, 1)
	go func() { done <- Scalar(&v) }()
	select {
	case got := <-done:
		if got.Kind != exprsem.Opaque {
			t.Fatalf("cyclic Scalar.Kind = %v, want Opaque", got.Kind)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Scalar did not terminate on cyclic value")
	}
	// Ordinary pointer chain still unwraps.
	x := 42
	p := &x
	if got := Scalar(&p); got.Kind != exprsem.Int || got.I != 42 {
		t.Fatalf("pointer chain Scalar = %+v, want Int 42", got)
	}
	if !Equal(&v, &v) {
		t.Fatal("cyclic values with same shape should compare equal via DeepEqual fallback")
	}
}
