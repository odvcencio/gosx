package game

import (
	"bytes"
	"strconv"
	"testing"
	"time"

	"m31labs.dev/gosx/physics"
)

func newSlimPhysicsRuntime(jsonSnapshots bool) *Runtime {
	world := physics.NewWorld(physics.WorldConfig{FixedTimestep: 1.0 / 60.0})
	for i := 0; i < 48; i++ {
		world.AddBody(physics.BodyConfig{
			ID:       "body-" + strconv.Itoa(i),
			Mass:     1,
			Velocity: physics.Vec3{X: float64(i) * 0.1, Y: float64(i) * 0.02},
		})
	}
	runtime := New(Config{Physics: world, FixedStep: time.Second / 60, JSONSnapshots: jsonSnapshots})
	runtime.frame = Frame{Index: 42, Time: time.Second*3 + 1234567}
	runtime.SetTimeScale(1.25)
	runtime.SetPaused(true)
	runtime.clock.feel = ClockFeelState{HitstopTicks: 2, SlowTicks: 4, SlowScale: 0.5, HalfRemainder: true}
	return runtime
}

func TestRuntimeSnapshotAndStateByteParity(t *testing.T) {
	for _, jsonSnapshots := range []bool{false, true} {
		name := "binary"
		if jsonSnapshots {
			name = "json"
		}
		t.Run(name, func(t *testing.T) {
			runtime := newSlimPhysicsRuntime(jsonSnapshots)
			snapshot, state := runtime.SnapshotAndState()
			wantSnapshot, wantState := runtime.Snapshot(), runtime.State()
			if !bytes.Equal(snapshot, wantSnapshot) || !bytes.Equal(state, wantState) {
				t.Fatalf("combined payload differs from separate calls: snapshot=%v state=%v", bytes.Equal(snapshot, wantSnapshot), bytes.Equal(state, wantState))
			}
			if len(snapshot) == 0 || len(state) == 0 || &snapshot[0] == &state[0] {
				t.Fatal("combined results are empty or share backing storage")
			}
			stateFirst := state[0]
			snapshot[0] ^= 0xff
			if state[0] != stateFirst {
				t.Fatal("mutating snapshot also changed broadcast state")
			}
		})
	}
}

func TestRuntimeSnapshotAndStatePreservesBinaryHeader(t *testing.T) {
	runtime := newSlimPhysicsRuntime(false)
	snapshot, state := runtime.SnapshotAndState()
	if len(snapshot) < 5 {
		t.Fatalf("snapshot length=%d, want at least 5", len(snapshot))
	}
	if string(snapshot[:4]) != binaryRuntimeMagicFeel || snapshot[4] != 0x0f {
		t.Fatalf("snapshot header = %q flags=%#x, want %q flags=0x0f", snapshot[:4], snapshot[4], binaryRuntimeMagicFeel)
	}
	if len(state) < 5 {
		t.Fatalf("state length=%d, want at least 5", len(state))
	}
	if string(state[:4]) != binaryRuntimeMagic || state[4] != 0x06 {
		t.Fatalf("state header = %q flags=%#x, want %q flags=0x06", state[:4], state[4], binaryRuntimeMagic)
	}
	decoded, physicsBytes, err := decodeBinaryRuntimeState(snapshot)
	if err != nil || decoded.Version != 3 || len(physicsBytes) == 0 {
		t.Fatalf("combined snapshot is not restorable: version=%d physics=%d err=%v", decoded.Version, len(physicsBytes), err)
	}
}

var slimGameSnapshotSink, slimGameStateSink []byte

func BenchmarkGameRuntimeSlimSnapshotAndState(b *testing.B) {
	runtime := newSlimPhysicsRuntime(false)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		slimGameSnapshotSink, slimGameStateSink = runtime.SnapshotAndState()
	}
}
