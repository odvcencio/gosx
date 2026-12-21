//go:build !js || !wasm

package sim

import (
	"bytes"
	"encoding/binary"
	"testing"

	"m31labs.dev/gosx/hub"
)

type slimRunnerSimulation struct {
	frame         uint64
	payload       []byte
	snapshotCalls int
	stateCalls    int
}

func (s *slimRunnerSimulation) Tick(map[string]Input) { s.frame++ }
func (s *slimRunnerSimulation) Restore([]byte)        {}

func (s *slimRunnerSimulation) Snapshot() []byte {
	s.snapshotCalls++
	return s.snapshotBytes()
}

func (s *slimRunnerSimulation) State() []byte {
	s.stateCalls++
	return s.stateBytes()
}

func (s *slimRunnerSimulation) snapshotBytes() []byte {
	return s.slimBytes('P')
}

func (s *slimRunnerSimulation) stateBytes() []byte {
	return s.slimBytes('T')
}

func (s *slimRunnerSimulation) slimBytes(kind byte) []byte {
	out := make([]byte, 9+len(s.payload))
	out[0] = kind
	binary.LittleEndian.PutUint64(out[1:9], s.frame)
	copy(out[9:], s.payload)
	return out
}

type slimLegacySimulation struct{ *slimRunnerSimulation }

type slimCombinedSimulation struct {
	*slimRunnerSimulation
	combinedCalls int
}

func (s *slimCombinedSimulation) SnapshotAndState() (snapshot, state []byte) {
	s.combinedCalls++
	return s.snapshotBytes(), s.stateBytes()
}

func TestRunnerSnapshotStateProviderParity(t *testing.T) {
	provider := &slimCombinedSimulation{slimRunnerSimulation: &slimRunnerSimulation{payload: []byte("same simulation payload")}}
	legacy := &slimLegacySimulation{slimRunnerSimulation: &slimRunnerSimulation{payload: []byte("same simulation payload")}}
	var providerBroadcast, legacyBroadcast []byte

	providerRunner := New(hub.New("slim-provider"), provider, Options{
		DisableReplay: true,
		Broadcaster: BroadcasterFunc(func(_ *hub.Hub, _ uint64, state []byte) {
			providerBroadcast = append([]byte(nil), state...)
		}),
	})
	legacyRunner := New(hub.New("slim-legacy"), legacy, Options{
		DisableReplay: true,
		Broadcaster: BroadcasterFunc(func(_ *hub.Hub, _ uint64, state []byte) {
			legacyBroadcast = append([]byte(nil), state...)
		}),
	})

	providerFrame, providerSize, _ := providerRunner.tickOnce()
	legacyFrame, legacySize, _ := legacyRunner.tickOnce()
	providerSnapshot, providerOK := providerRunner.SnapshotAt(1)
	legacySnapshot, legacyOK := legacyRunner.SnapshotAt(1)
	if !providerOK || !legacyOK || providerFrame != legacyFrame || providerFrame != 1 {
		t.Fatalf("frames/snapshots: frame=%d legacy=%d provider=%v legacy=%v", providerFrame, legacyFrame, providerOK, legacyOK)
	}
	if !bytes.Equal(providerSnapshot, legacySnapshot) || !bytes.Equal(providerBroadcast, legacyBroadcast) || providerSize != legacySize {
		t.Fatalf("provider output differs: snapshot=%v broadcast=%v sizes=%d/%d", bytes.Equal(providerSnapshot, legacySnapshot), bytes.Equal(providerBroadcast, legacyBroadcast), providerSize, legacySize)
	}
	if provider.combinedCalls != 1 || provider.snapshotCalls != 0 || provider.stateCalls != 0 {
		t.Fatalf("provider calls: combined=%d snapshot=%d state=%d", provider.combinedCalls, provider.snapshotCalls, provider.stateCalls)
	}
	if legacy.snapshotCalls != 1 || legacy.stateCalls != 1 {
		t.Fatalf("legacy calls: snapshot=%d state=%d", legacy.snapshotCalls, legacy.stateCalls)
	}
}

func TestDrainInputsEmptyReturnsNilWithoutAllocation(t *testing.T) {
	for _, queue := range []bool{false, true} {
		runner := New(hub.New("empty-inputs"), &slimLegacySimulation{slimRunnerSimulation: &slimRunnerSimulation{}}, Options{
			DisableReplay: true,
			InputQueue:    queue,
		})
		if inputs := runner.DrainInputs(); inputs != nil {
			t.Fatalf("InputQueue=%v: empty DrainInputs returned %#v, want nil", queue, inputs)
		}
		if allocs := testing.AllocsPerRun(100, func() {
			if inputs := runner.DrainInputs(); inputs != nil {
				t.Fatalf("InputQueue=%v: empty DrainInputs returned %#v, want nil", queue, inputs)
			}
		}); allocs != 0 {
			t.Fatalf("InputQueue=%v: empty DrainInputs allocated %v times, want 0", queue, allocs)
		}
	}
}

func BenchmarkSimRunnerSlimTickOnce(b *testing.B) {
	simulation := &slimCombinedSimulation{slimRunnerSimulation: &slimRunnerSimulation{payload: make([]byte, 8*1024)}}
	runner := New(hub.New("slim-benchmark"), simulation, Options{
		DisableReplay: true,
		Broadcaster:   BroadcasterFunc(func(*hub.Hub, uint64, []byte) {}),
	})
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		runner.tickOnce()
	}
}
