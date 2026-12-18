package camera

import (
	"math"
	"testing"
)

func TestFloatingOriginPrecision(t *testing.T) {
	var origin FloatingOrigin
	_, changed := origin.Update([3]float64{1e12 + 123, -1e12 - 300, 17})
	if !changed {
		t.Fatal("expected initial origin shift")
	}
	point := [3]float64{1e12 + 123.25, -1e12 - 300.5, 17.75}
	relative := origin.Relative(point)
	if relative != ([3]float32{123.25, -300.5, 17.75}) {
		t.Fatalf("relative = %v", relative)
	}
	back := origin.Absolute(relative)
	for i := range point {
		if math.Abs(back[i]-point[i]) > 0.001 {
			t.Fatalf("round trip axis %d: got %.12f want %.12f", i, back[i], point[i])
		}
	}
}

func TestFloatingOriginNegativeAndBoundaries(t *testing.T) {
	f := NewFloatingOrigin(16)
	shift, changed := f.Update([3]float64{-8, 8, 7.9})
	if !changed || shift != ([3]float64{-16, 16, 0}) {
		t.Fatalf("boundary shift = %v changed=%v", shift, changed)
	}
	if got := f.Origin(); got != ([3]float64{-16, 16, 0}) {
		t.Fatalf("origin = %v", got)
	}
}

func TestFloatingOriginInvalidAndZeroValue(t *testing.T) {
	var f FloatingOrigin
	if _, changed := f.Update([3]float64{1024, 0, 0}); !changed {
		t.Fatal("zero value should use default cell")
	}
	before := f.Origin()
	if shift, changed := f.Update([3]float64{math.NaN(), 0, 0}); changed || shift != ([3]float64{}) || f.Origin() != before {
		t.Fatal("non-finite position changed origin")
	}
	defaultOrigin := NewFloatingOrigin(0)
	if got := defaultOrigin.cellSize(); got != 1024 {
		t.Fatalf("default step = %v", got)
	}
}

func TestFloatingOriginTransformAndNoAllocation(t *testing.T) {
	f := NewFloatingOrigin(1024)
	f.Update([3]float64{1e12, -1e12, 0})
	m := [16]float64{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1e12 + 1, -1e12 + 2, 3, 1}
	got := f.RelativeTransform(m)
	for i := 0; i < 12; i++ {
		if got[i] != float32(m[i]) {
			t.Fatalf("matrix entry %d changed", i)
		}
	}
	if got[12] != 1 || got[13] != 2 || got[14] != 3 || got[15] != 1 {
		t.Fatalf("relative transform = %v", got)
	}
	if allocations := testing.AllocsPerRun(100, func() { f.RelativeTransform(m); f.Relative([3]float64{m[12], m[13], m[14]}) }); allocations != 0 {
		t.Fatalf("allocations = %v", allocations)
	}
}

func TestFloatingOriginRoundingAndOverflow(t *testing.T) {
	for _, tc := range []struct{ input, want float64 }{{11.5, 8}, {12, 16}, {.6, .5}} {
		f := NewFloatingOrigin(tc.input)
		if got := f.cellSize(); got != tc.want {
			t.Fatalf("step %g rounded to %g, want %g", tc.input, got, tc.want)
		}
	}
	f := NewFloatingOrigin(1)
	f.Update([3]float64{math.MaxFloat64})
	if delta, moved := f.Update([3]float64{-math.MaxFloat64}); moved || delta != ([3]float64{}) || f.Origin()[0] != math.MaxFloat64 {
		t.Fatal("overflow changed the origin")
	}
}
