package signal

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestSignalGetSet(t *testing.T) {
	s := New(0)
	if s.Get() != 0 {
		t.Errorf("expected 0, got %d", s.Get())
	}
	s.Set(42)
	if s.Get() != 42 {
		t.Errorf("expected 42, got %d", s.Get())
	}
}

func TestSignalSubscribe(t *testing.T) {
	s := New(0)
	var called int32
	unsub := s.Subscribe(func() {
		atomic.AddInt32(&called, 1)
	})

	s.Set(1)
	if atomic.LoadInt32(&called) != 1 {
		t.Errorf("expected 1 call, got %d", called)
	}

	s.Set(2)
	if atomic.LoadInt32(&called) != 2 {
		t.Errorf("expected 2 calls, got %d", called)
	}

	unsub()
	s.Set(3)
	if atomic.LoadInt32(&called) != 2 {
		t.Errorf("expected 2 calls after unsub, got %d", called)
	}
}

func TestSignalUpdate(t *testing.T) {
	s := New(10)
	s.Update(func(v int) int { return v + 5 })
	if s.Get() != 15 {
		t.Errorf("expected 15, got %d", s.Get())
	}
}

func TestSignalEqualitySuppression(t *testing.T) {
	s := NewWithEqual(42, func(a, b int) bool { return a == b })
	var called int32
	s.Subscribe(func() { atomic.AddInt32(&called, 1) })

	s.Set(42) // same value, should not notify
	if atomic.LoadInt32(&called) != 0 {
		t.Errorf("expected 0 calls for same value, got %d", called)
	}

	s.Set(43) // different value
	if atomic.LoadInt32(&called) != 1 {
		t.Errorf("expected 1 call, got %d", called)
	}
}

func TestComputedDerive(t *testing.T) {
	a := New(2)
	b := New(3)
	sum := Derive(func() int {
		return a.Get() + b.Get()
	})

	if sum.Get() != 5 {
		t.Errorf("expected 5, got %d", sum.Get())
	}

	a.Set(10)
	if sum.Get() != 13 {
		t.Errorf("expected 13, got %d", sum.Get())
	}

	b.Set(20)
	if sum.Get() != 30 {
		t.Errorf("expected 30, got %d", sum.Get())
	}

	sum.Stop()
}

func TestComputedSubscribe(t *testing.T) {
	a := New(1)
	doubled := Derive(func() int { return a.Get() * 2 })
	defer doubled.Stop()

	var called int32
	doubled.Subscribe(func() { atomic.AddInt32(&called, 1) })

	a.Set(5)
	// Computed propagates change
	if doubled.Get() != 10 {
		t.Errorf("expected 10, got %d", doubled.Get())
	}
}

func TestBatch(t *testing.T) {
	s := New(0)
	var calls int32
	s.Subscribe(func() { atomic.AddInt32(&calls, 1) })

	Batch(func() {
		s.Set(1)
		s.Set(2)
		s.Set(3)
	})

	// All notifications should fire, but after the batch
	if s.Get() != 3 {
		t.Errorf("expected 3, got %d", s.Get())
	}
}

func TestBatchUnsubscribeAndResubscribe(t *testing.T) {
	s := New(0)
	var calls []string
	unsubscribeA := s.Subscribe(func() { calls = append(calls, "a") })
	unsubscribeB := s.Subscribe(func() { calls = append(calls, "b") })
	s.Subscribe(func() { calls = append(calls, "c") })

	Batch(func() {
		s.Set(1)
		unsubscribeB()
		s.Subscribe(func() { calls = append(calls, "b-new") })
		Batch(func() { s.Set(2) })
		unsubscribeA()
	})

	want := []string{"c", "c", "b-new"}
	if len(calls) != len(want) {
		t.Fatalf("callbacks = %v, want %v", calls, want)
	}
	for i := range want {
		if calls[i] != want[i] {
			t.Fatalf("callbacks = %v, want %v", calls, want)
		}
	}

	s.Set(3)
	want = append(want, "c", "b-new")
	if len(calls) != len(want) {
		t.Fatalf("callbacks after resubscription = %v, want %v", calls, want)
	}
	for i := range want {
		if calls[i] != want[i] {
			t.Fatalf("callbacks after resubscription = %v, want %v", calls, want)
		}
	}
}

func TestBatchDoesNotRunDisposedEffect(t *testing.T) {
	s := New(0)
	var runs int
	effect := Watch(func() {
		s.Get()
		runs++
	})

	Batch(func() {
		s.Set(1)
		effect.Dispose()
	})

	if runs != 1 {
		t.Fatalf("effect runs = %d, want 1 after disposal", runs)
	}
}

func TestEffect(t *testing.T) {
	s := New(0)
	var lastSeen int
	e := Watch(func() {
		lastSeen = s.Get()
	})

	if lastSeen != 0 {
		t.Errorf("expected initial 0, got %d", lastSeen)
	}

	s.Set(42)
	if lastSeen != 42 {
		t.Errorf("expected 42, got %d", lastSeen)
	}

	e.Dispose()
	s.Set(100)
	if lastSeen != 42 {
		t.Errorf("expected 42 after dispose, got %d", lastSeen)
	}
}

func TestSignalString(t *testing.T) {
	s := New("hello")
	if s.Get() != "hello" {
		t.Errorf("expected hello, got %s", s.Get())
	}
	s.Set("world")
	if s.Get() != "world" {
		t.Errorf("expected world, got %s", s.Get())
	}
}

func TestSignalSetWithIncomparableInterfaceContents(t *testing.T) {
	type boxed struct{ Value any }
	s := New(boxed{Value: []int{1}})
	// Equality of dynamically incomparable values panics (see
	// TestComputedEqualityPanicDoesNotPoisonRefresh); the panic must
	// propagate without leaving the signal locked.
	var caught any
	func() {
		defer func() { caught = recover() }()
		s.Set(boxed{Value: []int{2}})
	}()
	if caught == nil {
		t.Fatal("expected equality of dynamically incomparable values to panic")
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = s.Get()
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Get with incomparable interface contents blocked (mutex left locked?)")
	}
}

func TestSignalSetRecoversFromPanickingComparator(t *testing.T) {
	s := NewWithEqual(0, func(a, b int) bool { panic("comparator boom") })
	func() {
		defer func() { _ = recover() }()
		s.Set(1)
	}()
	done := make(chan int)
	go func() { done <- s.Get() }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Get blocked after panicking comparator (mutex left locked)")
	}
}

func TestWatchObservesUpdateBetweenReadAndSubscribe(t *testing.T) {
	s := New(0)
	read := make(chan struct{})
	release := make(chan struct{})
	observed := make(chan int, 4)
	var first atomic.Int32
	watchDone := make(chan *Effect, 1)
	go func() {
		watchDone <- Watch(func() {
			v := s.Get()
			observed <- v
			if first.CompareAndSwap(0, 1) {
				close(read)
				<-release
			}
		})
	}()

	<-read
	s.Set(1)
	close(release)

	var effect *Effect
	select {
	case effect = <-watchDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Watch did not return after the effect was released")
	}
	defer effect.Dispose()

	deadline := time.After(2 * time.Second)
	for {
		select {
		case v := <-observed:
			if v == 1 {
				return
			}
		case <-deadline:
			t.Fatal("effect never observed the update made before subscription")
		}
	}
}
