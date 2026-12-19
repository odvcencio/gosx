package parity

import (
	_ "embed"
	"os"
	"testing"

	"m31labs.dev/gosx/det"
)

//go:embed testdata/corpus.json
var corpusGolden []byte

// TestCorpusMatchesGolden runs the built-in corpus and demands the recorded
// hashes. The golden file is embedded, so the compiled test binary can be
// copied to another machine (for example an Apple Silicon Mac) and run alone.
//
// Set DET_PARITY_REGEN=path to write the golden file to path from this run.
func TestCorpusMatchesGolden(t *testing.T) {
	got := RunCorpus()
	if path := os.Getenv("DET_PARITY_REGEN"); path != "" {
		b, err := got.Marshal()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("wrote %s", path)
		return
	}
	want, err := Unmarshal(corpusGolden)
	if err != nil {
		t.Fatal(err)
	}
	if d := Compare(want, got); d != nil {
		t.Fatalf("corpus differs from the golden trace: %v\nThis platform does not reproduce the recorded bits.", d)
	}
	t.Logf("corpus digest %s over %d steps", got.Digest(), len(got.Steps))
}

func TestRecorderAndCompare(t *testing.T) {
	v := 1.0
	mk := func(vals ...float64) Trace {
		r := NewRecorder("t", func(dst []byte) []byte { return AppendFloat64(dst, v) })
		for _, x := range vals {
			v = x
			r.Step()
		}
		return r.Trace()
	}
	a := mk(1, 2, 3)
	if d := Compare(a, mk(1, 2, 3)); d != nil {
		t.Fatalf("identical runs diverge: %v", d)
	}
	d := Compare(a, mk(1, 2.0000000000000004, 3))
	if d == nil || d.Step != 1 {
		t.Fatalf("want divergence at step 1, got %v", d)
	}
	if d := Compare(a, mk(1, 2)); d == nil || d.Step != 2 || d.WantLen != 3 || d.GotLen != 2 {
		t.Fatalf("want length divergence at step 2, got %+v", d)
	}
	if mk(0).Steps[0] == mk(negZero()).Steps[0] {
		t.Fatal("the sign of zero must change the hash")
	}
}

func negZero() float64 {
	z := 0.0
	return -z
}

func TestSeededLongSessionCheckpointRestore(t *testing.T) {
	const steps = 4096
	const checkpointInterval = 1024

	for _, seed := range []uint64{0x243F6A8885A308D3, 0x13198A2E03707344} {
		inputs := seededReplayInputs(seed, steps)
		want, checkpoints := recordSeededSession(inputs, checkpointInterval)
		if len(want.Steps) != steps {
			t.Fatalf("seed %#x: recorded %d steps, want %d", seed, len(want.Steps), steps)
		}

		for _, checkpoint := range checkpoints {
			got := replaySeededFromCheckpoint(checkpoint, inputs)
			wantSuffix := Trace{Name: want.Name, Steps: want.Steps[checkpoint.step:]}
			requireSeededTraceMatch(t, "restored session", wantSuffix, got, inputs, checkpoint.step)
		}

		// Perturb one known input after restoring an earlier checkpoint. The
		// trace must identify that exact step as its first divergence.
		checkpoint := checkpoints[1]
		const divergentStep = 2065
		changedInputs := append([]seededReplayInput(nil), inputs...)
		changedInputs[divergentStep].x += 0.125
		got := replaySeededFromCheckpoint(checkpoint, changedInputs)
		wantSuffix := Trace{Name: want.Name, Steps: want.Steps[checkpoint.step:]}
		d := Compare(wantSuffix, got)
		if d == nil {
			t.Fatalf("seed %#x: changing input at step %d (%#v) did not change its hash", seed, divergentStep, changedInputs[divergentStep])
		}
		first := checkpoint.step + d.Step
		if first != divergentStep {
			if first >= 0 && first < len(changedInputs) {
				t.Fatalf("seed %#x: first divergence at step %d for input %#v, want step %d for input %#v: %v", seed, first, changedInputs[first], divergentStep, changedInputs[divergentStep], d)
			}
			t.Fatalf("seed %#x: first divergence at step %d, want step %d for input %#v: %v", seed, first, divergentStep, changedInputs[divergentStep], d)
		}
	}
}

type seededReplayInput struct {
	x, y float64
}

type seededReplayWorld struct {
	x, y, vx, vy, angle float64
}

type seededReplayCheckpoint struct {
	step  int
	world seededReplayWorld
}

func seededReplayInputs(seed uint64, count int) []seededReplayInput {
	next := func() uint64 {
		seed ^= seed >> 12
		seed ^= seed << 25
		seed ^= seed >> 27
		return seed * 0x2545F4914F6CDD1D
	}
	unit := func() float64 { return float64(next()>>11) / float64(uint64(1)<<53) }
	inputs := make([]seededReplayInput, count)
	for i := range inputs {
		inputs[i] = seededReplayInput{x: 2*unit() - 1, y: 2*unit() - 1}
	}
	return inputs
}

func (w *seededReplayWorld) advance(input seededReplayInput) {
	const dt = 1.0 / 60.0
	distance := det.Hypot(w.x, w.y)
	bearing := det.Atan2(w.y, w.x)
	pull := det.Tanh(distance * 0.05)
	fx := float64(det.MulAdd(det.Sin(w.angle), 0.25, input.x-pull*det.Cos(bearing)))
	fy := float64(det.MulAdd(det.Cos(w.angle), 0.25, input.y-pull*det.Sin(bearing)))
	decay := det.Exp(-0.35 * dt)
	w.vx = float64(det.MulAdd(fx, dt, w.vx) * decay)
	w.vy = float64(det.MulAdd(fy, dt, w.vy) * decay)
	w.x = det.MulAdd(w.vx, dt, w.x)
	w.y = det.MulAdd(w.vy, dt, w.y)
	w.angle = det.MulAdd(det.Atan2(input.y, input.x), dt, w.angle)
}

func seededReplayRecorder(world *seededReplayWorld) *Recorder {
	return NewRecorder("seeded-long-session", func(dst []byte) []byte {
		dst = AppendFloat64(dst, world.x)
		dst = AppendFloat64(dst, world.y)
		dst = AppendFloat64(dst, world.vx)
		dst = AppendFloat64(dst, world.vy)
		return AppendFloat64(dst, world.angle)
	})
}

func recordSeededSession(inputs []seededReplayInput, checkpointInterval int) (Trace, []seededReplayCheckpoint) {
	world := seededReplayWorld{x: inputs[0].x, y: inputs[0].y}
	recorder := seededReplayRecorder(&world)
	checkpoints := []seededReplayCheckpoint{{step: 0, world: world}}
	for i, input := range inputs {
		world.advance(input)
		recorder.Step()
		step := i + 1
		if step%checkpointInterval == 0 && step < len(inputs) {
			checkpoints = append(checkpoints, seededReplayCheckpoint{step: step, world: world})
		}
	}
	return recorder.Trace(), checkpoints
}

func replaySeededFromCheckpoint(checkpoint seededReplayCheckpoint, inputs []seededReplayInput) Trace {
	world := checkpoint.world
	recorder := seededReplayRecorder(&world)
	for _, input := range inputs[checkpoint.step:] {
		world.advance(input)
		recorder.Step()
	}
	return recorder.Trace()
}

func requireSeededTraceMatch(t *testing.T, label string, want, got Trace, inputs []seededReplayInput, stepOffset int) {
	t.Helper()
	if d := Compare(want, got); d != nil {
		step := stepOffset + d.Step
		if step >= 0 && step < len(inputs) {
			t.Fatalf("%s: first divergence at step %d for input %#v: %v", label, step, inputs[step], d)
		}
		t.Fatalf("%s: first divergence at step %d after the input sequence: %v", label, step, d)
	}
}

func TestTraceJSONRoundTrip(t *testing.T) {
	tr := RunCorpus()
	b, err := tr.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	back, err := Unmarshal(b)
	if err != nil {
		t.Fatal(err)
	}
	if d := Compare(tr, back); d != nil || tr.Digest() != back.Digest() {
		t.Fatalf("round trip changed the trace: %v", d)
	}
}
