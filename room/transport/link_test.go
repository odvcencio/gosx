package transport

import (
	"context"
	"errors"
	"io"
	"sync"
	"testing"
	"time"
)

type testSession struct {
	closed      chan struct{}
	incoming    chan []byte
	outgoing    chan []byte
	firstSend   chan struct{}
	releaseSend chan struct{}
	once        sync.Once
}

func newTestSession() *testSession {
	return &testSession{
		closed:      make(chan struct{}),
		incoming:    make(chan []byte, 8),
		outgoing:    make(chan []byte, 8),
		firstSend:   make(chan struct{}, 1),
		releaseSend: make(chan struct{}),
	}
}

func (s *testSession) adapter() Adapter {
	return Adapter{
		OpenStream: func(context.Context) (Stream, error) { return nil, errors.New("unused") },
		AcceptStream: func(context.Context) (Stream, error) {
			return nil, errors.New("unused")
		},
		SendDatagram: func(ctx context.Context, data []byte) error {
			select {
			case s.firstSend <- struct{}{}:
			default:
			}
			select {
			case <-s.releaseSend:
			case <-ctx.Done():
				return ctx.Err()
			}
			select {
			case s.outgoing <- append([]byte(nil), data...):
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
		RecvDatagram: func(ctx context.Context) ([]byte, error) {
			select {
			case data := <-s.incoming:
				return data, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		},
		Close: func() error {
			s.once.Do(func() { close(s.closed) })
			return nil
		},
		Closed: s.closed,
	}
}

func TestRoomLinkCoalescesSnapshotDatagrams(t *testing.T) {
	session := newTestSession()
	link, err := NewRoomLink(session.adapter())
	if err != nil {
		t.Fatal(err)
	}
	defer link.Close()

	for _, payload := range []string{"old", "newer"} {
		if err := link.SendSnapshot(context.Background(), []byte(payload)); err != nil {
			t.Fatal(err)
		}
		if payload == "old" {
			select {
			case <-session.firstSend:
			case <-time.After(10 * time.Second):
				t.Fatal("send loop did not start")
			}
		}
	}
	if err := link.SendSnapshot(context.Background(), []byte("latest")); err != nil {
		t.Fatal(err)
	}
	close(session.releaseSend)
	for _, want := range []string{"old", "latest"} {
		select {
		case got := <-session.outgoing:
			if string(got) != want {
				t.Fatalf("sent snapshot = %q, want %q", got, want)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("timed out waiting for snapshot %q", want)
		}
	}
}

func TestRoomLinkReceivesLatestSnapshotAndCloses(t *testing.T) {
	session := newTestSession()
	link, err := NewRoomLink(session.adapter())
	if err != nil {
		t.Fatal(err)
	}
	defer link.Close()

	session.incoming <- []byte("stale")
	session.incoming <- []byte("fresh")
	deadline := time.After(10 * time.Second)
	for {
		link.inMu.Lock()
		ready := link.inPending && string(link.inLatest) == "fresh"
		link.inMu.Unlock()
		if ready {
			break
		}
		select {
		case <-deadline:
			t.Fatal("receive loop did not coalesce to newest snapshot")
		case <-time.After(time.Millisecond):
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	got, err := link.RecvSnapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "fresh" {
		t.Fatalf("received snapshot = %q, want fresh", got)
	}

	if err := link.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := link.RecvSnapshot(ctx); !errors.Is(err, ErrClosed) {
		t.Fatalf("RecvSnapshot after Close = %v, want ErrClosed", err)
	}
}

func TestRoomLinkRequiresAdapterAndForwardsReliableStreams(t *testing.T) {
	if _, err := NewRoomLink(Adapter{}); !errors.Is(err, ErrInvalidAdapter) {
		t.Fatalf("NewRoomLink error = %v, want ErrInvalidAdapter", err)
	}

	session := newTestSession()
	stream := &testStream{}
	adapter := session.adapter()
	adapter.OpenStream = func(context.Context) (Stream, error) { return stream, nil }
	link, err := NewRoomLink(adapter)
	if err != nil {
		t.Fatal(err)
	}
	defer link.Close()
	got, err := link.OpenStream(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got != stream {
		t.Fatal("OpenStream returned a different stream")
	}
}

func TestRoomLinkCloseAfterExternalSessionCloseIsIdempotent(t *testing.T) {
	session := newTestSession()
	closeCalls := 0
	var mu sync.Mutex
	wantErr := errors.New("adapter close failed")
	adapter := session.adapter()
	adapter.Close = func() error {
		mu.Lock()
		closeCalls++
		mu.Unlock()
		return wantErr
	}

	link, err := NewRoomLink(adapter)
	if err != nil {
		t.Fatal(err)
	}

	close(session.closed)
	select {
	case <-link.Closed():
	case <-time.After(10 * time.Second):
		t.Fatal("link did not close after adapter.Closed")
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := link.RecvSnapshot(ctx); !errors.Is(err, ErrClosed) {
		t.Fatalf("RecvSnapshot after external close = %v, want ErrClosed", err)
	}

	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := range errs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = link.Close()
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		if !errors.Is(err, wantErr) {
			t.Fatalf("Close[%d] = %v, want %v", i, err, wantErr)
		}
	}
	mu.Lock()
	gotCalls := closeCalls
	mu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("adapter.Close called %d times, want 1", gotCalls)
	}
}

type testStream struct {
	io.ReadWriteCloser
}

func (s *testStream) CloseWrite() error { return nil }
