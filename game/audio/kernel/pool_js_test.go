//go:build js && wasm

package kernel

import (
	"errors"
	"testing"
	"time"
)

func TestPoolDropsFailedStoreWaiters(t *testing.T) {
	const sample = "0000000000000001"
	p := &Pool{
		timeout: 5 * time.Millisecond,
		held:    make(map[string]bool),
		waiting: make(map[string][]chan error),
	}
	expected := errors.New("port refused the message")
	if err := p.awaitStored(sample, func() error { return expected }); !errors.Is(err, expected) {
		t.Fatalf("post error = %v, want %v", err, expected)
	}
	if len(p.waiting) != 0 {
		t.Fatal("post error left a pending acknowledgment")
	}
	if err := p.awaitStored(sample, func() error { return nil }); err == nil {
		t.Fatal("missing acknowledgment did not time out")
	}
	if len(p.waiting) != 0 {
		t.Fatal("timeout left a pending acknowledgment")
	}
	if err := p.awaitStored(sample, func() error {
		p.finish(sample, nil)
		return nil
	}); err != nil {
		t.Fatalf("retry did not receive its acknowledgment: %v", err)
	}
	if !p.held[sample] || len(p.waiting) != 0 {
		t.Fatalf("successful retry left inconsistent state: held=%v waiting=%v", p.held, p.waiting)
	}
}
