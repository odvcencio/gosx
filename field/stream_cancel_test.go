package field

import (
	"sync"
	"testing"

	"m31labs.dev/gosx/hub"
)

func TestSubscribeFieldWithCancel(t *testing.T) {
	h := hub.New("field-cancel")
	ch, cancel := SubscribeFieldWithCancel(h, "density")
	cancel()
	cancel() // cancellation is idempotent

	if err := PublishField(h, "density", scalarFieldForStream(1), QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-ch:
		t.Fatalf("cancelled subscriber received update: %v", got)
	default:
	}
	state := topicStateFor(h, "density")
	state.mu.Lock()
	defer state.mu.Unlock()
	if len(state.subscribers) != 0 {
		t.Fatalf("subscriber references remain after cancellation: %d", len(state.subscribers))
	}
}

func TestSubscribeFieldCancelConcurrentWithBroadcast(t *testing.T) {
	h := hub.New("field-cancel-concurrent")
	_, cancel := SubscribeFieldWithCancel(h, "density")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				if err := PublishField(h, "density", scalarFieldForStream(float32(j)), QuantizeOptions{BitWidth: 8}); err != nil {
					t.Errorf("PublishField: %v", err)
					return
				}
			}
		}()
	}
	var cancels sync.WaitGroup
	for i := 0; i < 8; i++ {
		cancels.Add(1)
		go func() { defer cancels.Done(); cancel() }()
	}
	wg.Wait()
	cancels.Wait()
	cancel()

	state := topicStateFor(h, "density")
	state.mu.Lock()
	defer state.mu.Unlock()
	for _, subscriber := range state.subscribers {
		if subscriber != nil {
			t.Fatal("cancelled subscriber remains registered")
		}
	}
}
