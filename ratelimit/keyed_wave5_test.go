package ratelimit

import (
	"fmt"
	"testing"
	"time"
)

func TestKeyedMinExpiresTracksCapacityAndReclaimsExpired(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	limiter := NewKeyed(2, func() time.Time { return now })

	if !limiter.Allow("a", 1, time.Second) {
		t.Fatal("expected a to succeed")
	}
	if !limiter.Allow("b", 1, 2*time.Second) {
		t.Fatal("expected b to succeed")
	}
	if limiter.Allow("c", 1, time.Second) {
		t.Fatal("expected c to be rejected while full")
	}

	now = now.Add(1500 * time.Millisecond)
	if !limiter.Allow("c", 1, time.Second) {
		t.Fatal("expected c to succeed after a expired")
	}
	if len(limiter.entries) != 2 {
		t.Fatalf("entries = %d, want 2", len(limiter.entries))
	}

	big := NewKeyed(100, func() time.Time { return now })
	for i := 0; i < 100; i++ {
		if !big.Allow(fmt.Sprintf("k%d", i), 1, time.Minute) {
			t.Fatalf("key %d rejected unexpectedly", i)
		}
	}
	if big.Allow("overflow", 1, time.Minute) {
		t.Fatal("expected overflow key to be rejected when full and unexpired")
	}
}
