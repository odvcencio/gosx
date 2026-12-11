package field

import (
	"testing"
	"time"

	"m31labs.dev/gosx/hub"
)

func TestPublishSubscribeField(t *testing.T) {
	h := hub.New("test-fields")

	ch := SubscribeField(h, "wind")
	source := FromFunc([3]int{4, 4, 4}, 3,
		AABB{Max: [3]float32{1, 1, 1}},
		func(x, y, z float32) []float32 { return []float32{1, 0, 0} },
	)
	if err := PublishField(h, "wind", source, QuantizeOptions{BitWidth: 6}); err != nil {
		t.Fatal(err)
	}

	select {
	case got := <-ch:
		if got.Resolution != source.Resolution {
			t.Errorf("resolution mismatch: %v vs %v", got.Resolution, source.Resolution)
		}
		if got.Components != 3 {
			t.Errorf("components = %d, want 3", got.Components)
		}
		v := got.SampleVec3(0.5, 0.5, 0.5)
		if v[0] < 0.9 || v[0] > 1.1 {
			t.Errorf("vx = %f, want ~1", v[0])
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for field update")
	}
}

func TestPublishSubscribeDelta(t *testing.T) {
	h := hub.New("test-fields-delta")
	ch := SubscribeField(h, "wind")

	first := FromFunc([3]int{4, 4, 4}, 1,
		AABB{Max: [3]float32{1, 1, 1}},
		func(x, y, z float32) []float32 { return []float32{0.5} },
	)
	second := FromFunc([3]int{4, 4, 4}, 1,
		AABB{Max: [3]float32{1, 1, 1}},
		func(x, y, z float32) []float32 { return []float32{0.6} },
	)

	if err := PublishField(h, "wind", first, QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	<-ch // drain first
	if err := PublishField(h, "wind", second, QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}

	select {
	case got := <-ch:
		v := got.SampleScalar(0.5, 0.5, 0.5)
		if v < 0.55 || v > 0.65 {
			t.Errorf("delta-applied scalar = %f, want ~0.6", v)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for delta update")
	}
}

func TestPublishFieldValidationReturnsError(t *testing.T) {
	h := hub.New("test-fields-invalid")
	if err := PublishField(h, "wind", nil, QuantizeOptions{BitWidth: 8}); err == nil {
		t.Fatal("PublishField accepted nil field")
	}
	source := New([3]int{2, 2, 2}, 1, AABB{Max: [3]float32{1, 1, 1}})
	if err := PublishField(h, "wind", source, QuantizeOptions{BitWidth: 3}); err == nil {
		t.Fatal("PublishField accepted invalid quantize options")
	}
}

func scalarFieldForStream(v float32) *Field {
	f := New([3]int{1, 1, 1}, 1, AABB{Max: [3]float32{1, 1, 1}})
	f.Data[0] = v
	return f
}

func TestPublishFieldBufferReuseDoesNotCorruptNextDelta(t *testing.T) {
	h := hub.New("test-fields-reuse")
	ch := SubscribeField(h, "density")
	src := scalarFieldForStream(1)
	if err := PublishField(h, "density", src, QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	<-ch
	src.Data[0] = 2 // caller reuses its buffer
	if err := PublishField(h, "density", src, QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-ch:
		if got.Data[0] != 2 {
			t.Fatalf("local subscriber = %v, want 2 (wire receiver reconstructs 2)", got.Data[0])
		}
	case <-time.After(time.Second):
		t.Fatal("timed out")
	}
}

func TestPublishFieldConcurrentDeltasChain(t *testing.T) {
	h := hub.New("test-fields-concurrent")
	q0, err := quantizeAndDispatch(h, "density", scalarFieldForStream(0), QuantizeOptions{BitWidth: 8})
	if err != nil {
		t.Fatal(err)
	}
	base, err := q0.DecompressChecked()
	if err != nil {
		t.Fatal(err)
	}
	results := make(chan *Quantized, 2)
	for _, v := range []float32{2, 5} {
		go func(v float32) {
			q, err := quantizeAndDispatch(h, "density", scalarFieldForStream(v), QuantizeOptions{BitWidth: 8})
			if err == nil {
				results <- q
			}
		}(v)
	}
	qs := []*Quantized{<-results, <-results}
	inSet := func(v float32) bool { return v == 2 || v == 5 }
	// Exactly the internal delivery order must chain 0 -> one published
	// value -> the other. With both deltas computed against the same
	// predecessor, the second application lands on 7 (or the intermediate
	// is not a published value) in both orders.
	chains := false
	for _, order := range [][2]int{{0, 1}, {1, 0}} {
		first, err := ApplyDeltaChecked(base, qs[order[0]])
		if err != nil || !inSet(first.Data[0]) {
			continue
		}
		second, err := ApplyDeltaChecked(first, qs[order[1]])
		if err != nil {
			continue
		}
		if inSet(second.Data[0]) && second.Data[0] != first.Data[0] {
			chains = true
		}
	}
	if !chains {
		t.Fatal("concurrent deltas do not chain: both were computed against the same baseline")
	}
}

func TestLateSubscriberReceivesBaselineAndKeyframe(t *testing.T) {
	h := hub.New("test-fields-late")
	if err := PublishField(h, "density", scalarFieldForStream(10), QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	ch := SubscribeField(h, "density")
	select {
	case got := <-ch:
		if got.Data[0] != 10 {
			t.Fatalf("late subscriber baseline = %v, want 10", got.Data[0])
		}
	case <-time.After(time.Second):
		t.Fatal("late subscriber received no baseline")
	}
	// The next publish after a late join is a keyframe on the wire.
	q, err := quantizeAndDispatch(h, "density", scalarFieldForStream(11), QuantizeOptions{BitWidth: 8})
	if err != nil {
		t.Fatal(err)
	}
	if q.IsDelta {
		t.Fatal("publish after late join is a delta; a wire receiver that missed the baseline cannot apply it")
	}
	select {
	case got := <-ch:
		if got.Data[0] != 11 {
			t.Fatalf("late subscriber after keyframe = %v, want 11", got.Data[0])
		}
	case <-time.After(time.Second):
		t.Fatal("timed out")
	}
}
