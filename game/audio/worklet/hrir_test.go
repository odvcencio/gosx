package worklet

import (
	"math"
	"testing"
)

func TestHRIRConvolverBilinearInterpolation(t *testing.T) {
	measurements := []HRIRMeasurement{
		{AzimuthRad: -math.Pi / 2, ElevationRad: -math.Pi / 4, Left: []float32{0}, Right: []float32{0}},
		{AzimuthRad: math.Pi / 2, ElevationRad: -math.Pi / 4, Left: []float32{1}, Right: []float32{1}},
		{AzimuthRad: -math.Pi / 2, ElevationRad: math.Pi / 4, Left: []float32{2}, Right: []float32{2}},
		{AzimuthRad: math.Pi / 2, ElevationRad: math.Pi / 4, Left: []float32{3}, Right: []float32{3}},
	}
	set, err := NewHRIRSet(measurements)
	if err != nil {
		t.Fatal(err)
	}
	convolver := NewHRIRConvolver(set)
	if !convolver.SetDirection(0, 0) {
		t.Fatal("SetDirection returned false")
	}
	var input, left, right [QuantumFrames]float32
	input[0] = 1
	convolver.ProcessQuantum(&input, &left, &right)
	if math.Abs(float64(left[0])-1.5) > 1e-5 || math.Abs(float64(right[0])-1.5) > 1e-5 {
		t.Fatalf("bilinear response = (%v, %v), want (1.5, 1.5)", left[0], right[0])
	}
}

func TestHRIRConvolverPartitionedOverlapAddAndNoAllocations(t *testing.T) {
	leftIR, rightIR := make([]float32, 260), make([]float32, 260)
	leftIR[0], leftIR[129] = 1, 0.5
	rightIR[1], rightIR[129] = 0.25, 0.75
	set, err := NewHRIRSet([]HRIRMeasurement{{AzimuthRad: 0, ElevationRad: 0, Left: leftIR, Right: rightIR}})
	if err != nil {
		t.Fatal(err)
	}
	convolver := NewHRIRConvolver(set)
	var input, left, right [QuantumFrames]float32
	input[0] = 1
	convolver.ProcessQuantum(&input, &left, &right)
	if math.Abs(float64(left[0])-1) > 1e-5 || math.Abs(float64(right[1])-0.25) > 1e-5 {
		t.Fatalf("first partition output L=%v R[1]=%v", left[0], right[1])
	}
	clear(input[:])
	convolver.ProcessQuantum(&input, &left, &right)
	if math.Abs(float64(left[1])-0.5) > 1e-5 || math.Abs(float64(right[1])-0.75) > 1e-5 {
		t.Fatalf("overlap output L[1]=%v R[1]=%v", left[1], right[1])
	}
	allocs := testing.AllocsPerRun(100, func() {
		convolver.ProcessQuantum(&input, &left, &right)
	})
	if allocs != 0 {
		t.Fatalf("ProcessQuantum allocated %v times per call", allocs)
	}
}

func TestNewHRIRSetRejectsIncompleteGrid(t *testing.T) {
	_, err := NewHRIRSet([]HRIRMeasurement{
		{AzimuthRad: 0, ElevationRad: 0, Left: []float32{1}, Right: []float32{1}},
		{AzimuthRad: 1, ElevationRad: 0, Left: []float32{1}, Right: []float32{1}},
		{AzimuthRad: 0, ElevationRad: 1, Left: []float32{1}, Right: []float32{1}},
	})
	if err == nil {
		t.Fatal("expected incomplete measurement grid to be rejected")
	}
}

func TestHRIRSetDefensivelyCopiesResponses(t *testing.T) {
	left, right := []float32{1}, []float32{0.5}
	set, err := NewHRIRSet([]HRIRMeasurement{{Left: left, Right: right}})
	if err != nil {
		t.Fatal(err)
	}
	left[0], right[0] = 0, 0
	convolver := NewHRIRConvolver(set)
	var input, outL, outR [QuantumFrames]float32
	input[0] = 1
	convolver.ProcessQuantum(&input, &outL, &outR)
	if outL[0] != 1 || outR[0] != 0.5 {
		t.Fatalf("input response mutation changed set: L=%v R=%v", outL[0], outR[0])
	}
}

// BenchmarkHRIRQuantum128 measures one allocation-free stereo render quantum.
func BenchmarkHRIRQuantum128(b *testing.B) {
	response := make([]float32, 512)
	response[0] = 1
	response[73] = 0.2
	set, err := NewHRIRSet([]HRIRMeasurement{{AzimuthRad: 0, ElevationRad: 0, Left: response, Right: response}})
	if err != nil {
		b.Fatal(err)
	}
	convolver := NewHRIRConvolver(set)
	var input, left, right [QuantumFrames]float32
	for i := range input {
		input[i] = float32(math.Sin(float64(i) * 0.1))
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		convolver.ProcessQuantum(&input, &left, &right)
	}
}
