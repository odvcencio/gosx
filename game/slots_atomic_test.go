package game

import (
	"errors"
	"sync"
	"testing"

	"m31labs.dev/gosx/game/storage"
)

// plainBackend hides every optional interface of the backend it wraps.
type plainBackend struct{ storage.Backend }

func TestSaveBytesIfSeqNeedsAnAtomicBackend(t *testing.T) {
	b := storage.NewMemoryBackend()
	s, _ := newSlots(plainBackend{b})
	_, err := s.SaveBytesIfSeq("career", 0, SaveAuto, "", []byte(`{"week":1}`))
	if err == nil {
		t.Fatal("a backend that cannot compare and write atomically accepted a sequence-checked save")
	}
	if keys, _ := b.Keys("", 100); len(keys) != 0 {
		t.Fatalf("refused save still wrote %v", keys)
	}
}

func TestSaveBytesIfSeqAllowsOneWinnerOnMemoryBackend(t *testing.T) {
	b := storage.NewMemoryBackend()
	s, _ := newSlots(b)
	const writers = 24
	var wg sync.WaitGroup
	results := make(chan error, writers)
	start := make(chan struct{})
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, err := s.SaveBytesIfSeq("career", 0, SaveAuto, "", []byte(`{"week":1}`))
			results <- err
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	wins := 0
	for err := range results {
		switch {
		case err == nil:
			wins++
		case !errors.Is(err, ErrSaveConflict):
			t.Fatalf("loser got %v, want ErrSaveConflict", err)
		}
	}
	if wins != 1 {
		t.Fatalf("%d writers succeeded with the same expected sequence, want exactly 1", wins)
	}
}
