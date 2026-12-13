//go:build js && wasm

package kernel

import (
	"testing"

	audiohost "m31labs.dev/gosx/game/audio/host"
)

type countingGain struct{ disconnects int }

func (g *countingGain) Connect(audiohost.Node) {}
func (g *countingGain) Disconnect()            { g.disconnects++ }
func (g *countingGain) SetGain(float64)        {}

func TestNodeCloseCleansUpAfterProcessorError(t *testing.T) {
	gain := &countingGain{}
	n := &Node{gain: gain, ready: make(chan struct{}), failed: make(chan struct{})}
	n.fail("processor died") // sets the processor-side Closed state
	if !n.State().Closed {
		t.Fatal("expected the error to mark the state closed")
	}
	if err := n.Close(); err != nil {
		t.Fatal(err)
	}
	if gain.disconnects != 1 {
		t.Fatalf("gain disconnects = %d, want 1 (cleanup ran despite the processor error)", gain.disconnects)
	}
	if err := n.Close(); err != nil {
		t.Fatal(err)
	}
	if gain.disconnects != 1 {
		t.Fatalf("second Close disconnected again: %d", gain.disconnects)
	}
}
