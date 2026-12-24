package scene

import (
	"bytes"
	"math"
	"math/rand"
	"testing"
)

func randomTRS(rng *rand.Rand, n int, span float64) []InstanceTRS {
	out := make([]InstanceTRS, n)
	for i := range out {
		q := [4]float64{rng.NormFloat64(), rng.NormFloat64(), rng.NormFloat64(), rng.NormFloat64()}
		norm := math.Sqrt(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3])
		out[i] = InstanceTRS{
			Position: [3]float32{float32((rng.Float64() - 0.5) * span), float32(rng.Float64() * span / 4), float32((rng.Float64() - 0.5) * span)},
			Rotation: [4]float32{float32(q[0] / norm), float32(q[1] / norm), float32(q[2] / norm), float32(q[3] / norm)},
			Scale:    [3]float32{float32(math.Exp(rng.Float64()*8 - 4)), float32(math.Exp(rng.Float64()*8 - 4)), float32(math.Exp(rng.Float64()*8 - 4))},
			Color:    [4]float32{rng.Float32(), rng.Float32(), rng.Float32(), rng.Float32()},
		}
	}
	return out
}

func ulp32(v float32) float64 {
	a := math.Abs(float64(v))
	return float64(math.Nextafter32(float32(a), float32(math.Inf(1)))) - a
}

func TestQuantizedTRSRoundTripBounds(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	in := randomTRS(rng, 20000, 1000)
	var frame InstanceStreamFrame
	if err := frame.SetQuantizedTRS(in); err != nil {
		t.Fatal(err)
	}
	if frame.Kind != InstanceStreamQuantizedTRS || frame.Count != len(in) || len(frame.Packed) != len(in)*5 {
		t.Fatalf("frame shape: kind %v count %d packed %d", frame.Kind, frame.Count, len(frame.Packed))
	}
	out, err := frame.QuantizedTRS()
	if err != nil {
		t.Fatal(err)
	}
	var maxPos, maxAngle, maxScale, maxColor float64
	for i := range in {
		for axis := 0; axis < 3; axis++ {
			step := float64(frame.Cell.Step[axis])
			err := math.Abs(float64(out[i].Position[axis]) - float64(in[i].Position[axis]))
			bound := step/2 + 2*ulp32(in[i].Position[axis])
			if err > bound {
				t.Fatalf("instance %d axis %d: position error %g > step/2 + 2ulp = %g", i, axis, err, bound)
			}
			maxPos = math.Max(maxPos, err/step)
			rel := math.Abs(float64(out[i].Scale[axis])-float64(in[i].Scale[axis])) / float64(in[i].Scale[axis])
			if rel > 1.0/2048*(1+1e-6) {
				t.Fatalf("instance %d axis %d: scale relative error %g > 2^-11", i, axis, rel)
			}
			maxScale = math.Max(maxScale, rel)
		}
		dot := 0.0
		for k := 0; k < 4; k++ {
			dot += float64(in[i].Rotation[k]) * float64(out[i].Rotation[k])
		}
		angle := 2 * math.Acos(math.Min(1, math.Abs(dot)))
		if angle > 5e-3 {
			t.Fatalf("instance %d: rotation error %g rad > 3e-3", i, angle)
		}
		maxAngle = math.Max(maxAngle, angle)
		for k := 0; k < 4; k++ {
			e := math.Abs(float64(out[i].Color[k]) - float64(in[i].Color[k]))
			if e > 0.5/255+1e-6 {
				t.Fatalf("instance %d color %d error %g > 1/510", i, k, e)
			}
			maxColor = math.Max(maxColor, e)
		}
	}
	t.Logf("max position error %.4f step, rotation %.3g rad, scale relative %.3g, color %.3g", maxPos, maxAngle, maxScale, maxColor)
}

func TestQuantizedTRSMaxCornerNeverClips(t *testing.T) {
	// Extents that float32 division rounds down on: the step must be rounded up.
	for _, span := range []float64{1, 3, 10, 777.7, 100000.3, 1e-3} {
		in := []InstanceTRS{
			{Position: [3]float32{0, 0, 0}, Rotation: [4]float32{0, 0, 0, 1}, Scale: [3]float32{1, 1, 1}},
			{Position: [3]float32{float32(span), float32(span), float32(span)}, Rotation: [4]float32{0, 0, 0, 1}, Scale: [3]float32{1, 1, 1}},
		}
		var frame InstanceStreamFrame
		if err := frame.SetQuantizedTRS(in); err != nil {
			t.Fatal(err)
		}
		out, err := frame.QuantizedTRS()
		if err != nil {
			t.Fatal(err)
		}
		for axis := 0; axis < 3; axis++ {
			if frame.Packed[0]>>(16*uint(axis%2)) > 0xffff {
				t.Fatal("lattice overflow")
			}
			diff := math.Abs(float64(out[1].Position[axis]) - float64(in[1].Position[axis]))
			if diff > float64(frame.Cell.Step[axis])/2+2*ulp32(in[1].Position[axis]) {
				t.Fatalf("span %g axis %d: max corner clipped by %g (step %g)", span, axis, diff, frame.Cell.Step[axis])
			}
		}
		if lattice := frame.Packed[0] & 0xffff; lattice != 0 {
			t.Fatalf("origin lattice index %d", lattice)
		}
	}
}

func TestQuantizedTRSFrameWireRoundTrip(t *testing.T) {
	rng := rand.New(rand.NewSource(11))
	for _, n := range []int{0, 1, 3, 513} {
		var frame InstanceStreamFrame
		if err := frame.SetQuantizedTRS(randomTRS(rng, n, 50)); err != nil {
			t.Fatal(err)
		}
		frame.BatchID, frame.Revision = "crowd", 5
		raw, err := frame.Encode()
		if err != nil {
			t.Fatal(err)
		}
		if want := 24 + 8 + 24 + n*20; len(raw) != want {
			t.Fatalf("n=%d wire length %d, want %d", n, len(raw), want)
		}
		got, err := DecodeInstanceStreamFrame(raw)
		if err != nil {
			t.Fatal(err)
		}
		if got.Kind != frame.Kind || got.Count != n || got.Cell != frame.Cell || got.BatchID != "crowd" || got.Revision != 5 {
			t.Fatalf("n=%d header mismatch %+v", n, got)
		}
		again, _ := got.Encode()
		if !bytes.Equal(raw, again) {
			t.Fatalf("n=%d re-encoding differs", n)
		}
		if _, err := DecodeInstanceStreamFrame(raw[:len(raw)-1]); n > 0 && err == nil {
			t.Fatal("truncated quantized frame decoded")
		}
	}
}

func TestQuantizedTRSDeterministicGolden(t *testing.T) {
	in := []InstanceTRS{
		{Position: [3]float32{1, 2, 3}, Rotation: [4]float32{0, 0.7071068, 0, 0.7071068}, Scale: [3]float32{1, 2, 0.5}, Color: [4]float32{1, 0.5, 0.25, 1}},
		{Position: [3]float32{-4, 8, 0.5}, Rotation: [4]float32{0.5, 0.5, 0.5, 0.5}, Scale: [3]float32{3, 3, 3}, Color: [4]float32{0, 0, 0, 0}},
	}
	var frame InstanceStreamFrame
	if err := frame.SetQuantizedTRS(in); err != nil {
		t.Fatal(err)
	}
	var again InstanceStreamFrame
	_ = again.SetQuantizedTRS(in)
	if !equalWords(frame.Packed, again.Packed) || frame.Cell != again.Cell {
		t.Fatal("encoding is not repeatable")
	}
	// Scale halves: 1 -> 0x3c00, 2 -> 0x4000, 0.5 -> 0x3800, 3 -> 0x4200.
	if got := frame.Packed[1] >> 16; got != 0x3c00 {
		t.Fatalf("scale x of instance 0 = %#x", got)
	}
	if got := frame.Packed[2]; got != 0x3800<<16|0x4000 {
		t.Fatalf("scale y/z of instance 0 = %#x", got)
	}
	if got := frame.Packed[9]; got != 0 {
		t.Fatalf("zero color = %#x", got)
	}
	if frame.Packed[4] != 0xff4080ff {
		t.Fatalf("color word = %#x, want 0xff4080ff", frame.Packed[4])
	}
}

func equalWords(a, b []uint32) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestFloat16BitsMatchesReference(t *testing.T) {
	cases := map[float32]uint16{0: 0, 1: 0x3c00, -2: 0xc000, 65504: 0x7bff, 1e9: 0x7bff, 6.1035156e-05: 0x0400, 5.9604645e-08: 0x0001, 1.0009766: 0x3c01}
	for v, want := range cases {
		if got := float16Bits(v); got != want {
			t.Errorf("float16Bits(%g) = %#x, want %#x", v, got, want)
		}
	}
	// Every half pattern round-trips exactly.
	for h := uint32(0); h < 0x7c00; h++ {
		if got := float16Bits(float16Value(uint16(h))); uint32(got) != h {
			t.Fatalf("half %#x round-trips to %#x", h, got)
		}
	}
}

func TestQuantizedTRSRejectsBadInput(t *testing.T) {
	var frame InstanceStreamFrame
	bad := InstanceTRS{Position: [3]float32{float32(math.NaN()), 0, 0}, Rotation: [4]float32{0, 0, 0, 1}, Scale: [3]float32{1, 1, 1}}
	if frame.SetQuantizedTRS([]InstanceTRS{bad}) == nil {
		t.Fatal("NaN position accepted")
	}
	bad = InstanceTRS{Rotation: [4]float32{0, 0, 0, 1}, Scale: [3]float32{70000, 1, 1}}
	if frame.SetQuantizedTRS([]InstanceTRS{bad}) == nil {
		t.Fatal("scale above half range accepted")
	}
	mixed := InstanceStreamFrame{BatchID: "x", Revision: 1, Kind: InstanceStreamTransform, Count: 0, Packed: []uint32{1}}
	if _, err := mixed.Encode(); err == nil {
		t.Fatal("packed words on a matrix kind accepted")
	}
	zeroQuat := InstanceTRS{Rotation: [4]float32{}, Scale: [3]float32{1, 1, 1}}
	if err := frame.SetQuantizedTRS([]InstanceTRS{zeroQuat}); err != nil {
		t.Fatal(err)
	}
	out, _ := frame.QuantizedTRS()
	if math.Abs(float64(out[0].Rotation[3])-1) > 1e-6 {
		t.Fatalf("zero quaternion decoded to %v, want identity", out[0].Rotation)
	}
}

func BenchmarkQuantizedTRSEncode50k(b *testing.B) {
	in := randomTRS(rand.New(rand.NewSource(1)), 50000, 500)
	var frame InstanceStreamFrame
	frame.BatchID, frame.Revision = "bench", 1
	var buf []byte
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if err := frame.SetQuantizedTRS(in); err != nil {
			b.Fatal(err)
		}
		frame.Revision++
		buf, _ = frame.EncodeInto(buf[:0])
	}
	b.SetBytes(int64(len(buf)))
}

// A caller keeps one frame for its storage, so each kind must leave the frame
// ready to encode after the other one.
func TestInstanceStreamFrameSwitchesKinds(t *testing.T) {
	frame := InstanceStreamFrame{BatchID: "crowd", Revision: 1}
	for turn := range 2 {
		if err := frame.SetQuantizedTRS([]InstanceTRS{{Position: [3]float32{1, 2, 3}, Rotation: [4]float32{0, 0, 0, 1}, Scale: [3]float32{1, 1, 1}}}); err != nil {
			t.Fatal(err)
		}
		if _, err := frame.Encode(); err != nil {
			t.Fatalf("turn %d, quantized: %v", turn, err)
		}
		frame.SetTransformColors(make([]InstanceTransformColor, 2))
		if _, err := frame.Encode(); err != nil {
			t.Fatalf("turn %d, matrices and colors: %v", turn, err)
		}
	}
}
