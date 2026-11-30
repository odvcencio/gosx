package signal

import "testing"

func TestSignalUpdateAllowsReentrantGetAndComputedRead(t *testing.T) {
	s := New(10)
	doubled := Derive(func() int { return s.Get() * 2 })
	defer doubled.Stop()

	called := 0
	s.Update(func(cur int) int {
		called++
		// Must not deadlock when reading s or derived Computed inside fn.
		_ = doubled.Get()
		return s.Get() + 5
	})
	if called != 1 || s.Get() != 15 || doubled.Get() != 30 {
		t.Fatalf("called=%d s.Get()=%d doubled=%d, want 1, 15, 30", called, s.Get(), doubled.Get())
	}

	revBefore := s.Revision()
	s.Update(func(cur int) int { return cur })
	if s.Revision() != revBefore {
		t.Fatalf("identity Update incremented revision from %d to %d", revBefore, s.Revision())
	}
}
