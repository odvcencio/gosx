package ratelimit

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestKeyedWindowCapacityAndIsolation(t *testing.T) {
	now := time.Unix(100, 0)
	l := NewKeyed(2, func() time.Time { return now })
	//lint:ignore SA4000 each call uses up one slot, so the operands differ
	if !l.Allow("a", 2, time.Minute) || !l.Allow("a", 2, time.Minute) || l.Allow("a", 2, time.Minute) {
		t.Fatal("limit")
	}
	if !l.Allow("b", 1, time.Minute) || l.Allow("c", 1, time.Minute) {
		t.Fatal("capacity")
	}
	now = now.Add(time.Minute)
	if !l.Allow("c", 1, time.Minute) || !l.Allow("a", 2, time.Minute) {
		t.Fatal("expired entries not reclaimed")
	}
	if l.Allow("bad", 0, time.Minute) || l.Allow("bad", 1, 0) {
		t.Fatal("invalid policy")
	}
}
func TestKeyedConcurrentAdmissionAcrossShardsRespectsCapacity(t *testing.T) {
	const capacity = 73
	l := NewKeyed(capacity, time.Now)
	var accepted atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range 1000 {
		wg.Go(func() {
			<-start
			if l.Allow(fmt.Sprintf("identity-%d", i), 1, time.Hour) {
				accepted.Add(1)
			}
		})
	}
	close(start)
	wg.Wait()
	if got := accepted.Load(); got != capacity {
		t.Fatalf("accepted %d distinct keys, want capacity %d", got, capacity)
	}
}
