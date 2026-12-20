package parity

import (
	"bytes"
	"math"
	"testing"
)

func TestCrossArchTraceCanonicalRoundTrip(t *testing.T) {
	trace := NewCrossArchTrace()
	trace.Physics.Steps = []Hash{{1}, {2}}
	trace.Navmesh.Steps = []Hash{{3}}
	trace.HeadlessGPU = []HashRecord{{Name: "frame-0", Hash: Hash{4}}}

	canonical, err := trace.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := UnmarshalCrossArchTrace(canonical)
	if err != nil {
		t.Fatal(err)
	}
	reencoded, err := decoded.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(canonical, reencoded) {
		t.Fatalf("canonical receipt changed after round trip:\n%s\n%s", canonical, reencoded)
	}
	if trace.Digest() != decoded.Digest() {
		t.Fatal("receipt digest changed after round trip")
	}
	if decoded.GOOS == "" || decoded.GOARCH == "" || decoded.Version != CrossArchTraceVersion {
		t.Fatalf("missing provenance or schema version: %+v", decoded)
	}
}

func TestCrossArchTraceNormalizesNilCollections(t *testing.T) {
	a := NewCrossArchTrace()
	b := a
	b.Physics.Steps = nil
	b.Navmesh.Steps = nil
	b.Crowd.Steps = nil
	b.Animation.Steps = nil
	b.RNG.Steps = nil
	b.HeadlessGPU = nil
	got, err := b.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	want, err := a.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("nil and empty collections have different canonical forms:\n%s\n%s", got, want)
	}
}

func TestCompareFloat64Tolerance(t *testing.T) {
	if d := CompareFloat64([]float64{1, 2, math.Inf(1)}, []float64{1.0001, 2, math.Inf(1)}, 0.0001); d != nil {
		t.Fatalf("values within tolerance diverged: %v", d)
	}
	if d := CompareFloat64([]float64{1, math.NaN()}, []float64{1, math.NaN()}, 1); d == nil || d.Index != 1 {
		t.Fatalf("NaN should diverge at index 1, got %v", d)
	}
	if d := CompareFloat64([]float64{1, 2}, []float64{1}, 0); d == nil || d.Index != 1 || d.WantLen != 2 || d.GotLen != 1 {
		t.Fatalf("expected length divergence at index 1, got %+v", d)
	}
	for _, tolerance := range []float64{-1, math.NaN(), math.Inf(1)} {
		if d := CompareFloat64(nil, nil, tolerance); d == nil || d.Index != -1 {
			t.Fatalf("invalid tolerance %g should be rejected, got %v", tolerance, d)
		}
	}
}
