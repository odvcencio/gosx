//go:build js && wasm

package animgraph

import (
	"errors"
	"syscall/js"
	"testing"
)

// fakeRuntime installs a stand-in for the Scene3D animation runtime in the
// wasm host. batched selects the batch-writing runtime; otherwise the third
// argument is ignored, as an older runtime does. small makes the batch buffer
// look too small to fit.
type fakeRuntime struct {
	batched, small bool
	rejected       string
	tailSentinel   float64
	ids            []string
	calls          map[string]int
	feedback       map[string][]float64
	funcs          []js.Func
}

func (f *fakeRuntime) install(t *testing.T) {
	t.Helper()
	f.calls = map[string]int{}
	scene := js.Global().Get("Object").New()
	set := func(name string, fn func(args []js.Value) any) {
		jf := js.FuncOf(func(_ js.Value, args []js.Value) any { f.calls[name]++; return fn(args) })
		f.funcs = append(f.funcs, jf)
		scene.Set(name, jf)
	}
	set("defineAnimationRig", func([]js.Value) any { return true })
	fill := func(out js.Value) int {
		if f.small {
			out.SetIndex(0, 0)
			out.SetIndex(1, 1<<20)
			out.SetIndex(2, 0)
			out.SetIndex(3, 1)
			return 0
		}
		at := batchHeader
		out.SetIndex(0, 0)
		out.SetIndex(2, len(f.ids))
		out.SetIndex(3, 1)
		for _, id := range f.ids {
			vals := f.feedback[id]
			out.SetIndex(at, len(vals))
			at++
			for _, v := range vals {
				out.SetIndex(at, v)
				at++
			}
		}
		out.SetIndex(1, at)
		return at
	}
	set("dispatchAnimationFrame", func(args []js.Value) any {
		result := js.Global().Get("Object").New()
		result.Set("applied", f.rejected == "")
		if f.rejected != "" {
			result.Set("reason", f.rejected)
		}
		if f.batched && len(args) > 2 {
			if f.rejected != "" {
				args[2].SetIndex(0, 1)
				args[2].SetIndex(3, 1)
			} else {
				used := fill(args[2])
				if f.tailSentinel != 0 {
					args[2].SetIndex(used, f.tailSentinel)
				}
			}
		}
		return result
	})
	set("animationFeedbackBatch", func(args []js.Value) any {
		f.small = false
		return fill(args[1])
	})
	set("animationFeedback", func(args []js.Value) any {
		vals, ok := f.feedback[args[1].String()]
		if !ok {
			return 0
		}
		for i, v := range vals {
			args[2].SetIndex(i, v)
		}
		return len(vals)
	})
	root := js.Global().Get("Object").New()
	root.Set("scene3d", scene)
	js.Global().Set("__gosx", root)
}

func (f *fakeRuntime) remove() {
	js.Global().Delete("__gosx")
	for _, fn := range f.funcs {
		fn.Release()
	}
}

// feedbackVals builds a feedback record with no IK or look-at chains, the
// given rig hash and root position.
func feedbackVals(hash uint32, x float64) []float64 {
	return []float64{float64(hash), 0, 0, x, 2, 3, 42}
}

func twoInstances(t *testing.T) (*Instance, *Instance) {
	t.Helper()
	p := Graph{Clips: []Clip{{Name: "Idle", Duration: 1, Loop: true}}, Layers: []Layer{{Name: "base", Machine: StateMachine{Entry: "Idle", States: []State{{Name: "Idle", Clip: "Idle"}}}}}}.MustCompile()
	a, b := p.New("a"), p.New("b")
	return a, b
}

func resetDispatch() {
	dispatchMu.Lock()
	dispatch = dispatcher{}
	dispatchMu.Unlock()
}

func TestDispatchReadsAllFeedbackInOneCall(t *testing.T) {
	a, b := twoInstances(t)
	f := &fakeRuntime{batched: true, ids: []string{"a", "b"}, feedback: map[string][]float64{"a": feedbackVals(a.prog.rigHash, 1), "b": feedbackVals(a.prog.rigHash, 5)}}
	f.install(t)
	defer f.remove()
	resetDispatch()
	if err := Dispatch("scene", a, b); err != nil {
		t.Fatal(err)
	}
	if got := f.calls["animationFeedback"]; got != 0 {
		t.Fatalf("per-model feedback calls = %d, want 0", got)
	}
	if got := f.calls["dispatchAnimationFrame"]; got != 1 {
		t.Fatalf("dispatch calls = %d, want 1", got)
	}
	if fa, fb := a.Feedback(), b.Feedback(); !fa.Valid || !fb.Valid || fa.Root[0] != 1 || fb.Root[0] != 5 || fb.EvalMicros != 42 {
		t.Fatalf("feedback a=%+v b=%+v", fa, fb)
	}
}

func TestDispatchBatchedMatchesPerModelReads(t *testing.T) {
	a, b := twoInstances(t)
	fb := map[string][]float64{"a": feedbackVals(a.prog.rigHash, 1), "b": feedbackVals(a.prog.rigHash, 5)}
	f := &fakeRuntime{batched: true, ids: []string{"a", "b"}, feedback: fb}
	f.install(t)
	resetDispatch()
	if err := Dispatch("scene", a, b); err != nil {
		t.Fatal(err)
	}
	batchA, batchB := *a.Feedback(), *b.Feedback()
	f.remove()
	a2, b2 := twoInstances(t)
	old := &fakeRuntime{batched: false, ids: []string{"a", "b"}, feedback: fb}
	old.install(t)
	defer old.remove()
	resetDispatch()
	if err := Dispatch("scene", a2, b2); err != nil {
		t.Fatal(err)
	}
	if old.calls["animationFeedback"] != 2 {
		t.Fatalf("older runtime: per-model calls = %d, want 2", old.calls["animationFeedback"])
	}
	if *a2.Feedback() != batchA || *b2.Feedback() != batchB {
		t.Fatalf("batched and per-model feedback differ:\n%+v\n%+v", *a2.Feedback(), batchA)
	}
}

func TestDispatchGrowsAnUndersizedBuffer(t *testing.T) {
	a, b := twoInstances(t)
	f := &fakeRuntime{batched: true, small: true, ids: []string{"a", "b"}, feedback: map[string][]float64{"a": feedbackVals(a.prog.rigHash, 1), "b": feedbackVals(a.prog.rigHash, 5)}}
	f.install(t)
	defer f.remove()
	resetDispatch()
	if err := Dispatch("scene", a, b); err != nil {
		t.Fatal(err)
	}
	if f.calls["animationFeedbackBatch"] != 1 || b.Feedback().Root[0] != 5 {
		t.Fatalf("batch re-reads = %d, b root = %v", f.calls["animationFeedbackBatch"], b.Feedback().Root)
	}
}

func TestDispatchBoundsFeedbackAfterLargeThenSmallBatch(t *testing.T) {
	a, b := twoInstances(t)
	f := &fakeRuntime{batched: true, ids: []string{"a", "b"}, feedback: map[string][]float64{
		"a": feedbackVals(a.prog.rigHash, 1),
		"b": feedbackVals(a.prog.rigHash, 5),
	}}
	f.install(t)
	defer f.remove()
	resetDispatch()
	if err := Dispatch("scene", a, b); err != nil {
		t.Fatal(err)
	}
	capacity := dispatch.fb.Get("length").Int()
	f.ids = []string{"a"}
	f.feedback["a"] = feedbackVals(a.prog.rigHash, 9)
	f.tailSentinel = -12345
	if err := Dispatch("scene", a); err != nil {
		t.Fatal(err)
	}
	wantUsed := batchHeader + 1 + len(f.feedback["a"])
	if dispatch.fb.Get("length").Int() != capacity {
		t.Fatalf("feedback capacity changed from %d to %d", capacity, dispatch.fb.Get("length").Int())
	}
	if dispatch.feedbackLimit != wantUsed {
		t.Fatalf("feedback limit = %d, want %d", dispatch.feedbackLimit, wantUsed)
	}
	if dispatch.vals[wantUsed] == f.tailSentinel {
		t.Fatalf("decoded stale tail value %v beyond used prefix %d", f.tailSentinel, wantUsed)
	}
	if a.Feedback().Root[0] != 9 || b.Feedback().Root[0] != 5 {
		t.Fatalf("feedback after smaller batch: a=%+v b=%+v", a.Feedback(), b.Feedback())
	}
}

func TestDispatchHandlesNilModelAndZeroFeedback(t *testing.T) {
	a, _ := twoInstances(t)
	f := &fakeRuntime{batched: true, ids: []string{"a"}, feedback: map[string][]float64{"a": []float64{}}}
	f.install(t)
	defer f.remove()
	resetDispatch()
	before := *a.Feedback()
	if err := Dispatch("scene", nil, a); err == nil {
		t.Fatal("Dispatch with a nil model succeeded, want rejection")
	}
	if got := *a.Feedback(); got != before {
		t.Fatalf("nil-model rejection contaminated feedback: got %+v, want %+v", got, before)
	}
	if got := f.calls["dispatchAnimationFrame"]; got != 0 {
		t.Fatalf("nil-model rejection dispatched a frame %d times, want 0", got)
	}

	if err := Dispatch("scene", a); err != nil {
		t.Fatal(err)
	}
	if dispatch.feedbackLimit != batchHeader+1 {
		t.Fatalf("zero-feedback limit = %d, want %d", dispatch.feedbackLimit, batchHeader+1)
	}
	if a.Feedback().Valid {
		t.Fatalf("zero feedback unexpectedly valid: %+v", a.Feedback())
	}
}

func TestDispatchReportsRejectedFrames(t *testing.T) {
	a, _ := twoInstances(t)
	for _, batched := range []bool{true, false} {
		f := &fakeRuntime{batched: batched, rejected: "unknown-model", ids: []string{"a"}}
		f.install(t)
		resetDispatch()
		err := Dispatch("scene", a)
		f.remove()
		if err == nil || errors.Is(err, ErrNotReady) {
			t.Fatalf("batched=%v: err = %v, want a rejection", batched, err)
		}
		f = &fakeRuntime{batched: batched, rejected: "not-ready", ids: []string{"a"}}
		f.install(t)
		resetDispatch()
		err = Dispatch("scene", a)
		f.remove()
		if !errors.Is(err, ErrNotReady) {
			t.Fatalf("batched=%v: err = %v, want ErrNotReady", batched, err)
		}
	}
}
