// Package webtransport provides a WebTransport session abstraction supporting
// unreliable datagrams and reliable ordered bidirectional streams, with
// automatic WebSocket fallback (FallbackWebSocket) when HTTP/3 WebTransport
// is unavailable.
package webtransport

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/quic-go/quic-go"
)

const (
	// DefaultMaxDatagramSize is the default maximum payload size in bytes for
	// an unreliable datagram.
	DefaultMaxDatagramSize = 1200

	// DefaultDatagramQueue is the default number of inbound datagrams buffered
	// before older datagrams are dropped.
	DefaultDatagramQueue = 128

	// DefaultAcceptQueue is the default capacity of the accepted stream/session
	// queues.
	DefaultAcceptQueue = 64

	// FallbackSubprotocol is the WebSocket subprotocol advertised when dialing
	// or accepting a FallbackWebSocket multiplexed session.
	FallbackSubprotocol = "gosx-wt-fallback-v1"
)

// Package errors. Test with errors.Is.
var (
	ErrClosed                  = errors.New("webtransport: session closed")
	ErrDatagramTooLarge        = errors.New("webtransport: datagram exceeds MaxDatagramSize")
	ErrWebTransportUnavailable = errors.New("webtransport: HTTP/3 WebTransport unavailable")
	ErrInvalidEndpoint         = errors.New("webtransport: invalid endpoint URL")
	ErrStreamReset             = errors.New("webtransport: stream reset")
)

// Mode identifies the active wire transport behind a Transport session.
type Mode uint8

const (
	ModeWebTransport Mode = 1
	ModeWebSocket    Mode = 2
)

// String returns a human-readable transport mode name.
func (m Mode) String() string {
	switch m {
	case ModeWebTransport:
		return "webtransport"
	case ModeWebSocket:
		return "websocket"
	default:
		return "unknown"
	}
}

// FallbackPolicy controls how Dialer falls back from WebTransport to WebSocket.
type FallbackPolicy uint8

const (
	// FallbackAuto attempts WebTransport first and automatically falls back to
	// FallbackWebSocket when WebTransport is unavailable or fails.
	FallbackAuto FallbackPolicy = iota
	// FallbackOnly skips WebTransport and dials FallbackWebSocket directly.
	FallbackOnly
	// FallbackDisabled requires WebTransport and returns an error if it fails.
	FallbackDisabled
)

// Datagram represents one unreliable datagram message.
type Datagram struct {
	Data       []byte
	ReceivedAt time.Time
}

// Stream is a reliable, ordered, bidirectional byte stream inside a Transport.
type Stream interface {
	io.ReadWriteCloser
	ID() uint32
	CloseWrite() error
}

// Stats holds diagnostic counters for a Transport session.
type Stats struct {
	Mode             Mode
	DatagramsSent    uint64
	DatagramsRecv    uint64
	DatagramsDropped uint64
	StreamsOpened    uint64
	StreamsAccepted  uint64
	BytesSent        uint64
	BytesRecv        uint64
}

// Transport is a unified session abstraction supporting both unreliable
// datagrams and reliable ordered bidirectional streams over either native
// WebTransport or FallbackWebSocket.
type Transport interface {
	Mode() Mode
	SendDatagram(ctx context.Context, data []byte) error
	RecvDatagram(ctx context.Context) (Datagram, error)
	OpenStream(ctx context.Context) (Stream, error)
	AcceptStream(ctx context.Context) (Stream, error)
	Close() error
	Closed() <-chan struct{}
	Stats() Stats
}

// SessionConfig configures datagram and stream queue bounds on a session.
type SessionConfig struct {
	MaxDatagramSize int
	DatagramQueue   int
	AcceptQueue     int
}

func normalizeSessionConfig(cfg SessionConfig) SessionConfig {
	if cfg.MaxDatagramSize <= 0 {
		cfg.MaxDatagramSize = DefaultMaxDatagramSize
	}
	if cfg.DatagramQueue <= 0 {
		cfg.DatagramQueue = DefaultDatagramQueue
	}
	if cfg.AcceptQueue <= 0 {
		cfg.AcceptQueue = DefaultAcceptQueue
	}
	return cfg
}

// RawWebTransportSession is the driver interface implemented by an HTTP/3 /
// QUIC WebTransport backend.
type RawWebTransportSession interface {
	SendDatagram(ctx context.Context, data []byte) error
	RecvDatagram(ctx context.Context) ([]byte, error)
	OpenStream(ctx context.Context) (Stream, error)
	AcceptStream(ctx context.Context) (Stream, error)
	Close() error
	Closed() <-chan struct{}
}

type wtWrapper struct {
	raw RawWebTransportSession
	cfg SessionConfig

	dgramSent atomic.Uint64
	dgramRecv atomic.Uint64
	dgramDrop atomic.Uint64
	strOpen   atomic.Uint64
	strAccept atomic.Uint64
	bytesSent atomic.Uint64
	bytesRecv atomic.Uint64
}

// WrapWebTransport adapts a RawWebTransportSession into a Transport reporting
// ModeWebTransport with bounded datagram enforcement and diagnostics.
func WrapWebTransport(raw RawWebTransportSession, cfg SessionConfig) Transport {
	return &wtWrapper{
		raw: raw,
		cfg: normalizeSessionConfig(cfg),
	}
}

func (w *wtWrapper) Mode() Mode { return ModeWebTransport }

func (w *wtWrapper) SendDatagram(ctx context.Context, data []byte) error {
	if len(data) > w.cfg.MaxDatagramSize {
		w.dgramDrop.Add(1)
		return ErrDatagramTooLarge
	}
	if err := w.raw.SendDatagram(ctx, data); err != nil {
		w.dgramDrop.Add(1)
		return err
	}
	w.dgramSent.Add(1)
	w.bytesSent.Add(uint64(len(data)))
	return nil
}

func (w *wtWrapper) RecvDatagram(ctx context.Context) (Datagram, error) {
	b, err := w.raw.RecvDatagram(ctx)
	if err != nil {
		return Datagram{}, err
	}
	w.dgramRecv.Add(1)
	w.bytesRecv.Add(uint64(len(b)))
	return Datagram{Data: b, ReceivedAt: time.Now()}, nil
}

func (w *wtWrapper) OpenStream(ctx context.Context) (Stream, error) {
	st, err := w.raw.OpenStream(ctx)
	if err != nil {
		return nil, err
	}
	w.strOpen.Add(1)
	return st, nil
}

func (w *wtWrapper) AcceptStream(ctx context.Context) (Stream, error) {
	st, err := w.raw.AcceptStream(ctx)
	if err != nil {
		return nil, err
	}
	w.strAccept.Add(1)
	return st, nil
}

func (w *wtWrapper) Close() error            { return w.raw.Close() }
func (w *wtWrapper) Closed() <-chan struct{} { return w.raw.Closed() }

func (w *wtWrapper) Stats() Stats {
	return Stats{
		Mode:             ModeWebTransport,
		DatagramsSent:    w.dgramSent.Load(),
		DatagramsRecv:    w.dgramRecv.Load(),
		DatagramsDropped: w.dgramDrop.Load(),
		StreamsOpened:    w.strOpen.Load(),
		StreamsAccepted:  w.strAccept.Load(),
		BytesSent:        w.bytesSent.Load(),
		BytesRecv:        w.bytesRecv.Load(),
	}
}

// ---- Multiplexed WebSocket Fallback (FallbackWebSocket) ----

const (
	wsFrameDatagram    byte = 0x01
	wsFrameStreamOpen  byte = 0x02
	wsFrameStreamData  byte = 0x03
	wsFrameStreamClose byte = 0x04
	wsFrameStreamReset byte = 0x05
)

// Fallback receive budgets. The sender side chunks stream writes into
// fallbackStreamChunk-sized frames, so legitimate large writes still work;
// the receiver bounds how much unread data it retains per stream and per
// session, and resets a stream (rather than buffering without limit) when
// a peer exceeds the budget. fallbackMaxMessageBytes bounds a single
// WebSocket message materialized by ReadMessage (including frames from
// older peers that do not chunk).
const (
	fallbackStreamChunk      = 4 << 10
	fallbackMaxMessageBytes  = 1 << 20
	fallbackMaxStreamBuffer  = 1 << 20
	fallbackMaxSessionBuffer = 4 << 20
)

type dgramQueue struct {
	mu      sync.Mutex
	items   []Datagram
	cap     int
	notify  chan struct{}
	closed  bool
	dropped uint64
}

func newDgramQueue(capacity int) *dgramQueue {
	return &dgramQueue{
		cap:    capacity,
		notify: make(chan struct{}, 1),
	}
}

func (q *dgramQueue) push(d Datagram) bool {
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return false
	}
	droppedOld := false
	if len(q.items) >= q.cap {
		// Drop oldest unreliable datagram so fresh datagrams are preserved
		// and reliable streams are never backpressured.
		copy(q.items, q.items[1:])
		q.items[len(q.items)-1] = d
		q.dropped++
		droppedOld = true
	} else {
		q.items = append(q.items, d)
	}
	q.mu.Unlock()
	// Evictions are counted exactly once, by q.dropped above. The return
	// value reports only whether the datagram was queued (false when the
	// queue is closed), so callers do not double-count an eviction.
	_ = droppedOld
	select {
	case q.notify <- struct{}{}:
	default:
	}
	return true
}

func (q *dgramQueue) pop(ctx context.Context, sessionClosed <-chan struct{}) (Datagram, error) {
	for {
		q.mu.Lock()
		if len(q.items) > 0 {
			d := q.items[0]
			q.items = q.items[1:]
			q.mu.Unlock()
			return d, nil
		}
		if q.closed {
			q.mu.Unlock()
			return Datagram{}, ErrClosed
		}
		q.mu.Unlock()

		select {
		case <-ctx.Done():
			return Datagram{}, ctx.Err()
		case <-sessionClosed:
			return Datagram{}, ErrClosed
		case <-q.notify:
		}
	}
}

func (q *dgramQueue) close() {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	select {
	case q.notify <- struct{}{}:
	default:
	}
}

type wsStream struct {
	id       uint32
	sendFn   func(kind byte, id uint32, payload []byte) error
	removeFn func(id uint32)

	mu         sync.Mutex
	sendMu     sync.Mutex
	buf        []byte
	eof        bool
	reset      bool
	writeClose bool
	closed     bool
	readable   chan struct{}
	// maxBuf bounds unread buffered bytes (0 = fallbackMaxStreamBuffer);
	// owner, when set, additionally enforces the session-wide budget.
	// Both are only accessed under mu (owner is set before publication).
	maxBuf int
	owner  *FallbackWebSocket
}

func newWSStream(id uint32, sendFn func(byte, uint32, []byte) error, removeFn func(uint32)) *wsStream {
	return &wsStream{
		id:       id,
		sendFn:   sendFn,
		removeFn: removeFn,
		readable: make(chan struct{}, 1),
	}
}

func (s *wsStream) ID() uint32 { return s.id }

// pushData buffers inbound stream data. It reports whether the stream
// overflowed its receive budget and was reset (buffer dropped), in which
// case the caller should send a reset frame to the peer.
func (s *wsStream) pushData(data []byte) bool {
	s.mu.Lock()
	if s.closed || s.eof || s.reset {
		s.mu.Unlock()
		s.notifyReadable()
		return false
	}
	limit := s.maxBuf
	if limit <= 0 {
		limit = fallbackMaxStreamBuffer
	}
	overflow := len(s.buf)+len(data) > limit ||
		(s.owner != nil && !s.owner.tryReserveRecv(len(data)))
	if overflow {
		dropped := len(s.buf)
		s.buf = nil
		s.reset = true
		s.mu.Unlock()
		if s.owner != nil {
			s.owner.releaseRecv(dropped)
		}
		s.notifyReadable()
		return true
	}
	s.buf = append(s.buf, data...)
	s.mu.Unlock()
	s.notifyReadable()
	return false
}

func (s *wsStream) notifyReadable() {
	select {
	case s.readable <- struct{}{}:
	default:
	}
}

func (s *wsStream) markEOF(reset bool) {
	s.mu.Lock()
	if reset {
		s.reset = true
	} else {
		s.eof = true
	}
	s.mu.Unlock()
	select {
	case s.readable <- struct{}{}:
	default:
	}
}

func (s *wsStream) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		s.mu.Lock()
		if len(s.buf) > 0 {
			n := copy(p, s.buf)
			copy(s.buf, s.buf[n:])
			s.buf = s.buf[:len(s.buf)-n]
			if s.owner != nil {
				s.owner.releaseRecv(n)
			}
			s.mu.Unlock()
			return n, nil
		}
		if s.reset {
			s.mu.Unlock()
			return 0, ErrStreamReset
		}
		if s.eof {
			s.mu.Unlock()
			return 0, io.EOF
		}
		if s.closed {
			s.mu.Unlock()
			return 0, ErrClosed
		}
		s.mu.Unlock()

		<-s.readable
	}
}

func (s *wsStream) Write(p []byte) (int, error) {
	s.mu.Lock()
	closed := s.closed || s.writeClose || s.reset
	s.mu.Unlock()
	if closed {
		return 0, ErrClosed
	}
	if len(p) == 0 {
		return 0, nil
	}
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	s.mu.Lock()
	closed = s.closed || s.writeClose || s.reset
	s.mu.Unlock()
	if closed {
		return 0, ErrClosed
	}
	if err := s.sendFn(wsFrameStreamData, s.id, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (s *wsStream) CloseWrite() error {
	s.mu.Lock()
	if s.writeClose || s.closed {
		s.mu.Unlock()
		return nil
	}
	s.writeClose = true
	s.mu.Unlock()
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	return s.sendFn(wsFrameStreamClose, s.id, nil)
}

func (s *wsStream) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	alreadyWriteClosed := s.writeClose
	s.closed = true
	s.writeClose = true
	s.mu.Unlock()

	select {
	case s.readable <- struct{}{}:
	default:
	}
	if !alreadyWriteClosed {
		s.sendMu.Lock()
		_ = s.sendFn(wsFrameStreamClose, s.id, nil)
		s.sendMu.Unlock()
	}
	if s.removeFn != nil {
		s.removeFn(s.id)
	}
	return nil
}

// FallbackWebSocket multiplexes unreliable datagrams and reliable ordered
// streams over a single gorilla/websocket connection.
type FallbackWebSocket struct {
	conn *websocket.Conn
	cfg  SessionConfig
	// writeFrame is reused only while writeMu is held; recvFrame is owned by
	// the sole reader goroutine and bounds materialized inbound messages.
	writeFrame []byte
	recvFrame  []byte

	writeMu   sync.Mutex
	mu        sync.Mutex
	streams   map[uint32]*wsStream
	nextID    uint32
	dgrams    *dgramQueue
	acceptCh  chan Stream
	closed    chan struct{}
	closeOnce sync.Once
	closeErr  error

	// recvMu guards recvBuffered, the total unread stream bytes retained
	// across all streams of this session. maxRecvBuffered overrides the
	// default session budget when > 0.
	recvMu          sync.Mutex
	recvBuffered    int
	maxRecvBuffered int

	dgramSent atomic.Uint64
	dgramRecv atomic.Uint64
	dgramDrop atomic.Uint64
	strOpen   atomic.Uint64
	strAccept atomic.Uint64
	bytesSent atomic.Uint64
	bytesRecv atomic.Uint64
}

var _ Transport = (*FallbackWebSocket)(nil)

// NewFallbackWebSocket wraps an upgraded or dialed *websocket.Conn as a
// Transport operating in ModeWebSocket.
func NewFallbackWebSocket(conn *websocket.Conn, isClient bool, cfg SessionConfig) *FallbackWebSocket {
	cfg = normalizeSessionConfig(cfg)
	startID := uint32(2)
	if isClient {
		startID = 1
	}
	fb := &FallbackWebSocket{
		conn:     conn,
		cfg:      cfg,
		streams:  make(map[uint32]*wsStream),
		nextID:   startID,
		dgrams:   newDgramQueue(cfg.DatagramQueue),
		acceptCh: make(chan Stream, cfg.AcceptQueue),
		closed:   make(chan struct{}),
	}
	// Bound a single inbound WebSocket message so a peer cannot make the
	// reader materialize unbounded messages in memory.
	readLimit := int64(fallbackMaxMessageBytes)
	if want := int64(cfg.MaxDatagramSize) + 64; want > readLimit {
		readLimit = want
	}
	conn.SetReadLimit(readLimit)
	fb.writeFrame = make([]byte, max(cfg.MaxDatagramSize+1, fallbackStreamChunk+5))
	fb.recvFrame = make([]byte, int(readLimit))
	go fb.readLoop()
	return fb
}

func (f *FallbackWebSocket) Mode() Mode { return ModeWebSocket }

// tryReserveRecv accounts n newly buffered stream bytes against the
// session budget, reporting false when the budget would be exceeded.
func (f *FallbackWebSocket) tryReserveRecv(n int) bool {
	limit := f.maxRecvBuffered
	if limit <= 0 {
		limit = fallbackMaxSessionBuffer
	}
	f.recvMu.Lock()
	defer f.recvMu.Unlock()
	if f.recvBuffered+n > limit {
		return false
	}
	f.recvBuffered += n
	return true
}

func (f *FallbackWebSocket) releaseRecv(n int) {
	f.recvMu.Lock()
	f.recvBuffered -= n
	if f.recvBuffered < 0 {
		f.recvBuffered = 0
	}
	f.recvMu.Unlock()
}

func (f *FallbackWebSocket) Closed() <-chan struct{} { return f.closed }

func (f *FallbackWebSocket) isClosed() bool {
	select {
	case <-f.closed:
		return true
	default:
		return false
	}
}

func (f *FallbackWebSocket) sendFrame(kind byte, id uint32, payload []byte) error {
	return f.sendFrameDeadline(kind, id, payload, time.Time{})
}

// sendFrameDeadline writes one frame (chunking large stream payloads) with
// the deadline set, used, and cleared entirely under writeMu: Gorilla's
// write deadline is mutable connection state, so setting it outside the
// lock races with concurrent writers.
func (f *FallbackWebSocket) sendFrameDeadline(kind byte, id uint32, payload []byte, deadline time.Time) error {
	if f.isClosed() {
		return ErrClosed
	}
	total := len(payload)
	for {
		chunk := payload
		if kind == wsFrameStreamData && len(chunk) > fallbackStreamChunk {
			chunk = chunk[:fallbackStreamChunk]
		}

		// Bound the write critical section to one frame so datagrams can
		// interleave between chunks of a large reliable stream transfer.
		f.writeMu.Lock()
		if f.isClosed() {
			f.writeMu.Unlock()
			return ErrClosed
		}
		if !deadline.IsZero() {
			if err := f.conn.SetWriteDeadline(deadline); err != nil {
				f.writeMu.Unlock()
				return err
			}
		}
		var frame []byte
		if kind == wsFrameDatagram {
			frame = f.writeFrame[:1+len(chunk)]
			frame[0] = kind
			copy(frame[1:], chunk)
		} else {
			frame = f.writeFrame[:5+len(chunk)]
			frame[0] = kind
			binary.BigEndian.PutUint32(frame[1:5], id)
			copy(frame[5:], chunk)
		}
		err := f.conn.WriteMessage(websocket.BinaryMessage, frame)
		if !deadline.IsZero() {
			_ = f.conn.SetWriteDeadline(time.Time{})
		}
		f.writeMu.Unlock()
		if err != nil {
			return err
		}
		if len(payload) <= len(chunk) {
			break
		}
		payload = payload[len(chunk):]
		runtime.Gosched()
	}
	if kind == wsFrameStreamData || kind == wsFrameDatagram {
		f.bytesSent.Add(uint64(total))
	}
	return nil
}

func (f *FallbackWebSocket) SendDatagram(ctx context.Context, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if f.isClosed() {
		return ErrClosed
	}
	if len(data) > f.cfg.MaxDatagramSize {
		f.dgramDrop.Add(1)
		return ErrDatagramTooLarge
	}
	var deadline time.Time
	if dl, ok := ctx.Deadline(); ok {
		deadline = dl
	}
	if err := f.sendFrameDeadline(wsFrameDatagram, 0, data, deadline); err != nil {
		f.dgramDrop.Add(1)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	f.dgramSent.Add(1)
	return nil
}

func (f *FallbackWebSocket) RecvDatagram(ctx context.Context) (Datagram, error) {
	d, err := f.dgrams.pop(ctx, f.closed)
	if err != nil {
		return Datagram{}, err
	}
	f.dgramRecv.Add(1)
	return d, nil
}

func (f *FallbackWebSocket) OpenStream(ctx context.Context) (Stream, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f.mu.Lock()
	if f.isClosed() {
		f.mu.Unlock()
		return nil, ErrClosed
	}
	id := f.nextID
	f.nextID += 2
	st := newWSStream(id, f.sendFrame, f.removeStream)
	st.owner = f
	f.streams[id] = st
	f.mu.Unlock()

	if err := f.sendFrame(wsFrameStreamOpen, id, nil); err != nil {
		f.removeStream(id)
		return nil, err
	}
	f.strOpen.Add(1)
	return st, nil
}

func (f *FallbackWebSocket) AcceptStream(ctx context.Context) (Stream, error) {
	select {
	case st, ok := <-f.acceptCh:
		if !ok {
			return nil, ErrClosed
		}
		f.strAccept.Add(1)
		return st, nil
	case <-f.closed:
		return nil, ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (f *FallbackWebSocket) removeStream(id uint32) {
	f.mu.Lock()
	delete(f.streams, id)
	f.mu.Unlock()
}

func (f *FallbackWebSocket) readLoop() {
	defer func() {
		_ = f.Close()
	}()
	for {
		msgType, reader, err := f.conn.NextReader()
		if err != nil {
			return
		}
		n, readErr := io.ReadFull(reader, f.recvFrame)
		if readErr == nil {
			var extra [1]byte
			m, probeErr := reader.Read(extra[:])
			if m != 0 {
				if _, err := io.Copy(io.Discard, reader); err != nil {
					return
				}
				continue
			}
			if probeErr != io.EOF {
				return
			}
		} else if readErr != io.ErrUnexpectedEOF && readErr != io.EOF {
			return
		}
		data := f.recvFrame[:n]
		if msgType != websocket.BinaryMessage || len(data) < 1 {
			continue
		}
		switch data[0] {
		case wsFrameDatagram:
			payload := append([]byte(nil), data[1:]...)
			if len(payload) > f.cfg.MaxDatagramSize {
				f.dgramDrop.Add(1)
				continue
			}
			f.bytesRecv.Add(uint64(len(payload)))
			if !f.dgrams.push(Datagram{Data: payload, ReceivedAt: time.Now()}) {
				f.dgramDrop.Add(1)
			}
		case wsFrameStreamOpen:
			if len(data) < 5 {
				continue
			}
			id := binary.BigEndian.Uint32(data[1:5])
			f.mu.Lock()
			_, exists := f.streams[id]
			if !exists && !f.isClosed() {
				st := newWSStream(id, f.sendFrame, f.removeStream)
				st.owner = f
				f.streams[id] = st
				f.mu.Unlock()
				select {
				case f.acceptCh <- st:
				case <-f.closed:
					return
				}
			} else {
				f.mu.Unlock()
			}
		case wsFrameStreamData:
			if len(data) < 5 {
				continue
			}
			id := binary.BigEndian.Uint32(data[1:5])
			payload := data[5:]
			f.bytesRecv.Add(uint64(len(payload)))
			f.mu.Lock()
			st := f.streams[id]
			f.mu.Unlock()
			if st != nil && st.pushData(payload) {
				// Receive budget exceeded: tell the peer to reset
				// its sender side instead of buffering without limit.
				_ = f.sendFrame(wsFrameStreamReset, id, nil)
			}
		case wsFrameStreamClose, wsFrameStreamReset:
			if len(data) < 5 {
				continue
			}
			id := binary.BigEndian.Uint32(data[1:5])
			f.mu.Lock()
			st := f.streams[id]
			f.mu.Unlock()
			if st != nil {
				st.markEOF(data[0] == wsFrameStreamReset)
			}
		}
	}
}

func (f *FallbackWebSocket) Close() error {
	f.closeOnce.Do(func() {
		close(f.closed)
		f.dgrams.close()
		// No SetWriteDeadline here: it races with a writer holding
		// writeMu. conn.Close below interrupts any blocked writer.
		if f.writeMu.TryLock() {
			_ = f.conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
				time.Now().Add(100*time.Millisecond),
			)
			f.closeErr = f.conn.Close()
			f.writeMu.Unlock()
		} else {
			f.closeErr = f.conn.Close()
		}

		f.mu.Lock()
		for _, st := range f.streams {
			st.markEOF(true)
		}
		f.streams = map[uint32]*wsStream{}
		f.mu.Unlock()
	})
	return f.closeErr
}

func (f *FallbackWebSocket) Stats() Stats {
	f.dgrams.mu.Lock()
	qDrop := f.dgrams.dropped
	f.dgrams.mu.Unlock()
	return Stats{
		Mode:             ModeWebSocket,
		DatagramsSent:    f.dgramSent.Load(),
		DatagramsRecv:    f.dgramRecv.Load(),
		DatagramsDropped: f.dgramDrop.Load() + qDrop,
		StreamsOpened:    f.strOpen.Load(),
		StreamsAccepted:  f.strAccept.Load(),
		BytesSent:        f.bytesSent.Load(),
		BytesRecv:        f.bytesRecv.Load(),
	}
}

// ---- In-Memory WebTransport Pair (for drivers and offline testing) ----

type memStream struct {
	id        uint32
	peer      *memStream
	mu        sync.Mutex
	buf       []byte
	eof       bool
	closed    bool
	readable  chan struct{}
	closeOnce sync.Once
}

func newMemStreamPair(id uint32) (*memStream, *memStream) {
	a := &memStream{id: id, readable: make(chan struct{}, 1)}
	b := &memStream{id: id, readable: make(chan struct{}, 1)}
	a.peer, b.peer = b, a
	return a, b
}

func (s *memStream) ID() uint32 { return s.id }

func (s *memStream) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		s.mu.Lock()
		if len(s.buf) > 0 {
			n := copy(p, s.buf)
			copy(s.buf, s.buf[n:])
			s.buf = s.buf[:len(s.buf)-n]
			s.mu.Unlock()
			return n, nil
		}
		if s.eof {
			s.mu.Unlock()
			return 0, io.EOF
		}
		if s.closed {
			s.mu.Unlock()
			return 0, ErrClosed
		}
		s.mu.Unlock()
		<-s.readable
	}
}

func (s *memStream) Write(p []byte) (int, error) {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return 0, ErrClosed
	}
	s.peer.mu.Lock()
	if s.peer.closed || s.peer.eof {
		s.peer.mu.Unlock()
		return 0, ErrClosed
	}
	s.peer.buf = append(s.peer.buf, p...)
	s.peer.mu.Unlock()
	select {
	case s.peer.readable <- struct{}{}:
	default:
	}
	return len(p), nil
}

func (s *memStream) CloseWrite() error {
	s.peer.mu.Lock()
	s.peer.eof = true
	s.peer.mu.Unlock()
	select {
	case s.peer.readable <- struct{}{}:
	default:
	}
	return nil
}

func (s *memStream) Close() error {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()
		select {
		case s.readable <- struct{}{}:
		default:
		}
		_ = s.CloseWrite()
	})
	return nil
}

type memRawSession struct {
	cfg      SessionConfig
	peer     *memRawSession
	dgrams   *dgramQueue
	acceptCh chan Stream
	closed   chan struct{}
	once     sync.Once
	nextID   atomic.Uint32
}

// NewMemoryPair returns a connected pair of ModeWebTransport sessions using an
// in-memory reliable stream and bounded datagram pipe. Useful for tests and
// custom drivers.
func NewMemoryPair(cfg SessionConfig) (client Transport, server Transport) {
	cfg = normalizeSessionConfig(cfg)
	a := &memRawSession{
		cfg:      cfg,
		dgrams:   newDgramQueue(cfg.DatagramQueue),
		acceptCh: make(chan Stream, cfg.AcceptQueue),
		closed:   make(chan struct{}),
	}
	b := &memRawSession{
		cfg:      cfg,
		dgrams:   newDgramQueue(cfg.DatagramQueue),
		acceptCh: make(chan Stream, cfg.AcceptQueue),
		closed:   make(chan struct{}),
	}
	a.nextID.Store(1)
	b.nextID.Store(2)
	a.peer, b.peer = b, a
	return WrapWebTransport(a, cfg), WrapWebTransport(b, cfg)
}

func (m *memRawSession) Closed() <-chan struct{} { return m.closed }

func (m *memRawSession) SendDatagram(ctx context.Context, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case <-m.closed:
		return ErrClosed
	case <-m.peer.closed:
		return ErrClosed
	default:
	}
	cp := append([]byte(nil), data...)
	m.peer.dgrams.push(Datagram{Data: cp, ReceivedAt: time.Now()})
	return nil
}

func (m *memRawSession) RecvDatagram(ctx context.Context) ([]byte, error) {
	d, err := m.dgrams.pop(ctx, m.closed)
	if err != nil {
		return nil, err
	}
	return d.Data, nil
}

func (m *memRawSession) OpenStream(ctx context.Context) (Stream, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case <-m.closed:
		return nil, ErrClosed
	case <-m.peer.closed:
		return nil, ErrClosed
	default:
	}
	id := m.nextID.Add(2) - 2
	loc, rem := newMemStreamPair(id)
	select {
	case m.peer.acceptCh <- rem:
		return loc, nil
	case <-m.closed:
		_ = loc.Close()
		_ = rem.Close()
		return nil, ErrClosed
	case <-m.peer.closed:
		_ = loc.Close()
		_ = rem.Close()
		return nil, ErrClosed
	case <-ctx.Done():
		_ = loc.Close()
		_ = rem.Close()
		return nil, ctx.Err()
	}
}

func (m *memRawSession) AcceptStream(ctx context.Context) (Stream, error) {
	select {
	case st := <-m.acceptCh:
		return st, nil
	case <-m.closed:
		return nil, ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (m *memRawSession) Close() error {
	m.once.Do(func() {
		close(m.closed)
		m.dgrams.close()
	})
	return nil
}

// ---- Dialer and Acceptor ----

// WebTransportDialFunc dials a native HTTP/3 WebTransport endpoint.
type WebTransportDialFunc func(ctx context.Context, endpoint string, headers http.Header) (Transport, error)

// WebTransportUpgradeFunc handles an incoming HTTP/3 WebTransport CONNECT
// request, returning (transport, true, nil) when upgraded.
type WebTransportUpgradeFunc func(w http.ResponseWriter, r *http.Request) (Transport, bool, error)

// DialerConfig configures a Dialer.
type DialerConfig struct {
	Policy             FallbackPolicy
	WebTransportDial   WebTransportDialFunc
	TLSClientConfig    *tls.Config
	QUICConfig         *quic.Config
	EnableWebTransport bool
	WebSocketDialer    *websocket.Dialer
	FallbackURL        string
	Headers            http.Header
	HandshakeTimeout   time.Duration
	Session            SessionConfig
}

// Dialer establishes a Transport session, preferring WebTransport and
// automatically falling back to FallbackWebSocket under FallbackAuto.
type Dialer struct {
	cfg DialerConfig
}

// NewDialer creates a Dialer for cfg.
func NewDialer(cfg DialerConfig) *Dialer {
	if cfg.HandshakeTimeout <= 0 {
		cfg.HandshakeTimeout = 5 * time.Second
	}
	cfg.Session = normalizeSessionConfig(cfg.Session)
	return &Dialer{cfg: cfg}
}

// Dial connects to endpoint, returning a Transport over WebTransport when
// available or over FallbackWebSocket when permitted by Policy.
func (d *Dialer) Dial(ctx context.Context, endpoint string) (Transport, error) {
	if strings.TrimSpace(endpoint) == "" {
		return nil, ErrInvalidEndpoint
	}
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("%w: %q", ErrInvalidEndpoint, endpoint)
	}

	if d.cfg.Policy != FallbackOnly {
		wtCtx, cancel := context.WithCancel(ctx)
		var timer *time.Timer
		if d.cfg.HandshakeTimeout > 0 {
			timer = time.AfterFunc(d.cfg.HandshakeTimeout, cancel)
		}
		var tr Transport
		var wtErr error
		if d.cfg.WebTransportDial != nil {
			tr, wtErr = d.cfg.WebTransportDial(wtCtx, endpoint, d.cfg.Headers)
		} else if d.cfg.EnableWebTransport || d.cfg.TLSClientConfig != nil {
			tr, wtErr = DialQUICWithConfig(wtCtx, endpoint, d.cfg.Headers, d.cfg.TLSClientConfig, d.cfg.QUICConfig, d.cfg.Session)
		} else {
			wtErr = ErrWebTransportUnavailable
		}
		if timer != nil {
			timer.Stop()
		}
		if wtErr == nil && tr != nil {
			go func() {
				<-tr.Closed()
				cancel()
			}()
			return tr, nil
		}
		cancel()
		if d.cfg.Policy == FallbackDisabled {
			return nil, wtErr
		}
	}

	wsURL, err := resolveFallbackURL(endpoint, d.cfg.FallbackURL)
	if err != nil {
		return nil, err
	}
	dialer := websocket.DefaultDialer
	if d.cfg.WebSocketDialer != nil {
		dialer = d.cfg.WebSocketDialer
	}
	cp := *dialer
	cp.HandshakeTimeout = d.cfg.HandshakeTimeout
	if len(cp.Subprotocols) == 0 {
		cp.Subprotocols = []string{FallbackSubprotocol}
	}
	wsCtx, cancel := context.WithTimeout(ctx, d.cfg.HandshakeTimeout)
	defer cancel()
	conn, _, err := cp.DialContext(wsCtx, wsURL, d.cfg.Headers)
	if err != nil {
		return nil, err
	}
	return NewFallbackWebSocket(conn, true, d.cfg.Session), nil
}

func resolveFallbackURL(endpoint, explicit string) (string, error) {
	raw := endpoint
	if strings.TrimSpace(explicit) != "" {
		raw = explicit
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("%w: %q", ErrInvalidEndpoint, raw)
	}
	switch strings.ToLower(u.Scheme) {
	case "https", "webtransport":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "wss", "ws":
	default:
		return "", fmt.Errorf("%w: unsupported scheme %q", ErrInvalidEndpoint, u.Scheme)
	}
	return u.String(), nil
}

// AcceptorConfig configures an Acceptor HTTP handler.
type AcceptorConfig struct {
	Session             SessionConfig
	CheckOrigin         func(*http.Request) bool
	WebTransportUpgrade WebTransportUpgradeFunc
	OnSession           func(Transport)
	AcceptQueue         int
}

// Acceptor is an http.Handler that accepts both HTTP/3 WebTransport sessions
// (when WebTransportUpgrade is configured) and FallbackWebSocket upgrades.
type Acceptor struct {
	cfg      AcceptorConfig
	upgrader websocket.Upgrader
	acceptCh chan Transport
	closed   chan struct{}
	once     sync.Once
	sessMu   sync.Mutex
	sessions map[Transport]struct{}
}

// NewAcceptor constructs an Acceptor.
func NewAcceptor(cfg AcceptorConfig) *Acceptor {
	cfg.Session = normalizeSessionConfig(cfg.Session)
	if cfg.AcceptQueue <= 0 {
		cfg.AcceptQueue = DefaultAcceptQueue
	}
	a := &Acceptor{
		cfg: cfg,
		upgrader: websocket.Upgrader{
			CheckOrigin:  cfg.CheckOrigin,
			Subprotocols: []string{FallbackSubprotocol},
		},
		acceptCh: make(chan Transport, cfg.AcceptQueue),
		closed:   make(chan struct{}),
		sessions: make(map[Transport]struct{}),
	}
	return a
}

// ServeHTTP handles incoming WebTransport or WebSocket fallback requests.
func (a *Acceptor) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	select {
	case <-a.closed:
		http.Error(w, "acceptor closed", http.StatusServiceUnavailable)
		return
	default:
	}

	if a.cfg.WebTransportUpgrade != nil {
		tr, handled, err := a.cfg.WebTransportUpgrade(w, r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if handled && tr != nil {
			a.enqueue(r.Context(), tr)
			if r.ProtoMajor == 3 {
				select {
				case <-tr.Closed():
				case <-a.closed:
					_ = tr.Close()
				case <-r.Context().Done():
					_ = tr.Close()
				}
			}
			return
		}
	}

	if websocket.IsWebSocketUpgrade(r) {
		conn, err := a.upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		tr := NewFallbackWebSocket(conn, false, a.cfg.Session)
		a.enqueue(r.Context(), tr)
		return
	}

	w.Header().Set("Upgrade", "websocket")
	http.Error(w, "webtransport or websocket upgrade required", http.StatusUpgradeRequired)
}

func (a *Acceptor) trackSession(tr Transport) bool {
	a.sessMu.Lock()
	defer a.sessMu.Unlock()
	select {
	case <-a.closed:
		return false
	default:
	}
	a.sessions[tr] = struct{}{}
	go func() {
		<-tr.Closed()
		a.sessMu.Lock()
		delete(a.sessions, tr)
		a.sessMu.Unlock()
	}()
	return true
}

func (a *Acceptor) enqueue(ctx context.Context, tr Transport) {
	if !a.trackSession(tr) {
		_ = tr.Close()
		return
	}
	if a.cfg.OnSession != nil {
		a.cfg.OnSession(tr)
	}
	select {
	case a.acceptCh <- tr:
	case <-ctx.Done():
		_ = tr.Close()
	case <-a.closed:
		_ = tr.Close()
	}
}

// Accept waits for and returns the next accepted Transport session.
func (a *Acceptor) Accept(ctx context.Context) (Transport, error) {
	select {
	case tr := <-a.acceptCh:
		return tr, nil
	case <-a.closed:
		return nil, ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Close shuts down the Acceptor, stops accepting new sessions, and closes all
// active tracked sessions.
func (a *Acceptor) Close() error {
	a.once.Do(func() {
		close(a.closed)
		a.sessMu.Lock()
		active := make([]Transport, 0, len(a.sessions))
		for tr := range a.sessions {
			active = append(active, tr)
		}
		a.sessions = make(map[Transport]struct{})
		a.sessMu.Unlock()
		for _, tr := range active {
			_ = tr.Close()
		}
		for {
			select {
			case tr := <-a.acceptCh:
				_ = tr.Close()
			default:
				return
			}
		}
	})
	return nil
}
