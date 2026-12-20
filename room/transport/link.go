// Package transport provides the room-facing WebTransport link contract
// without depending on any particular network transport implementation.
package transport

import (
	"context"
	"errors"
	"io"
	"sync"
)

var (
	// ErrClosed is returned after a RoomLink has closed.
	ErrClosed = errors.New("room transport: link closed")
	// ErrInvalidAdapter indicates that a required adapter operation is missing.
	ErrInvalidAdapter = errors.New("room transport: incomplete adapter")
)

// Stream is the reliable, ordered byte-stream contract used for room
// lifecycle and control messages. A WebTransport stream can be adapted to it
// without importing this package into the transport implementation.
type Stream interface {
	io.ReadWriteCloser
	CloseWrite() error
}

// Adapter is the transport-neutral boundary between RoomLink and a concrete
// session. Function fields intentionally let callers bridge transports whose
// stream or datagram wrapper types differ, without a dependency cycle.
//
// For hub/webtransport, forward OpenStream, AcceptStream, SendDatagram,
// Close, and Closed. RecvDatagram should return Datagram.Data.
type Adapter struct {
	OpenStream   func(context.Context) (Stream, error)
	AcceptStream func(context.Context) (Stream, error)
	SendDatagram func(context.Context, []byte) error
	RecvDatagram func(context.Context) ([]byte, error)
	Close        func() error
	Closed       <-chan struct{}
}

// RoomLink carries reliable streams and latest-wins snapshots over unreliable
// datagrams. Snapshot datagrams are deliberately lossy: if a newer snapshot
// arrives while an older one is queued, only the newer one is retained.
type RoomLink struct {
	adapter Adapter
	ctx     context.Context
	cancel  context.CancelFunc

	closed           chan struct{}
	markOnce         sync.Once
	adapterCloseOnce sync.Once
	adapterCloseErr  error
	wg               sync.WaitGroup

	outMu      sync.Mutex
	outPending []byte
	outWake    chan struct{}

	inMu      sync.Mutex
	inLatest  []byte
	inPending bool
	inWake    chan struct{}

	errCh chan error
}

// NewRoomLink validates the adapter and starts bounded snapshot send/receive
// pumps. Errors from asynchronous datagram sends are available on Errors.
func NewRoomLink(adapter Adapter) (*RoomLink, error) {
	if adapter.OpenStream == nil || adapter.AcceptStream == nil ||
		adapter.SendDatagram == nil || adapter.RecvDatagram == nil ||
		adapter.Close == nil || adapter.Closed == nil {
		return nil, ErrInvalidAdapter
	}
	ctx, cancel := context.WithCancel(context.Background())
	link := &RoomLink{
		adapter: adapter,
		ctx:     ctx,
		cancel:  cancel,
		closed:  make(chan struct{}),
		outWake: make(chan struct{}, 1),
		inWake:  make(chan struct{}, 1),
		errCh:   make(chan error, 1),
	}
	link.wg.Add(3)
	go func() {
		defer link.wg.Done()
		link.sendLoop()
	}()
	go func() {
		defer link.wg.Done()
		link.recvLoop()
	}()
	go func() {
		defer link.wg.Done()
		select {
		case <-adapter.Closed:
			link.markClosed()
		case <-link.closed:
		}
	}()
	return link, nil
}

// OpenStream opens a reliable, ordered stream on the underlying session.
func (l *RoomLink) OpenStream(ctx context.Context) (Stream, error) {
	if l.isClosed() {
		return nil, ErrClosed
	}
	return l.adapter.OpenStream(ctx)
}

// AcceptStream accepts the next reliable stream on the underlying session.
func (l *RoomLink) AcceptStream(ctx context.Context) (Stream, error) {
	if l.isClosed() {
		return nil, ErrClosed
	}
	return l.adapter.AcceptStream(ctx)
}

// SendSnapshot queues a snapshot datagram. It returns once queued, not once
// delivered; a subsequently queued snapshot replaces an unsent snapshot.
func (l *RoomLink) SendSnapshot(ctx context.Context, snapshot []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if l.isClosed() {
		return ErrClosed
	}
	copyOfSnapshot := append([]byte(nil), snapshot...)
	l.outMu.Lock()
	l.outPending = copyOfSnapshot
	l.outMu.Unlock()
	select {
	case l.outWake <- struct{}{}:
	default:
	}
	return nil
}

// RecvSnapshot receives the newest available snapshot datagram. Older queued
// snapshots are coalesced away rather than delivered after newer state.
func (l *RoomLink) RecvSnapshot(ctx context.Context) ([]byte, error) {
	for {
		l.inMu.Lock()
		if l.inPending {
			snapshot := l.inLatest
			l.inLatest = nil
			l.inPending = false
			l.inMu.Unlock()
			return snapshot, nil
		}
		l.inMu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-l.closed:
			return nil, ErrClosed
		case <-l.inWake:
		}
	}
}

// Errors reports asynchronous datagram send failures. The channel is
// deliberately bounded; errors are dropped if the consumer is not keeping up.
func (l *RoomLink) Errors() <-chan error { return l.errCh }

// Closed is closed when the local link or the underlying session closes.
func (l *RoomLink) Closed() <-chan struct{} { return l.closed }

// Close closes the link and its underlying session, and waits for its
// snapshot pump goroutines to exit. It is safe to call more than once.
func (l *RoomLink) Close() error {
	l.markClosed()
	l.adapterCloseOnce.Do(func() {
		l.adapterCloseErr = l.adapter.Close()
	})
	l.wg.Wait()
	return l.adapterCloseErr
}

func (l *RoomLink) markClosed() {
	l.markOnce.Do(func() {
		close(l.closed)
		l.cancel()
	})
}

func (l *RoomLink) isClosed() bool {
	select {
	case <-l.closed:
		return true
	default:
		return false
	}
}

func (l *RoomLink) sendLoop() {
	for {
		select {
		case <-l.closed:
			return
		case <-l.outWake:
		}
		for {
			if l.isClosed() {
				return
			}
			l.outMu.Lock()
			snapshot := l.outPending
			l.outPending = nil
			l.outMu.Unlock()
			if snapshot == nil {
				break
			}
			if err := l.adapter.SendDatagram(l.ctx, snapshot); err != nil {
				if l.isClosed() {
					return
				}
				select {
				case l.errCh <- err:
				default:
				}
			}
		}
	}
}

func (l *RoomLink) recvLoop() {
	for {
		snapshot, err := l.adapter.RecvDatagram(l.ctx)
		if err != nil {
			if !l.isClosed() {
				select {
				case l.errCh <- err:
				default:
				}
				l.markClosed()
			}
			return
		}
		l.inMu.Lock()
		l.inLatest = append(l.inLatest[:0], snapshot...)
		l.inPending = true
		l.inMu.Unlock()
		select {
		case l.inWake <- struct{}{}:
		default:
		}
	}
}
