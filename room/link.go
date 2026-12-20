package room

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"sync"

	"m31labs.dev/gosx/hub"
	roomtransport "m31labs.dev/gosx/room/transport"
	"m31labs.dev/gosx/room/wire"
)

// link is one client connection attached to a room: a hub WebSocket client or
// an in-process LocalConn. Room calls these with Room.mu held, so they must not
// block or call back into the room.
type link interface {
	id() string
	// sendReliable delivers one lifecycle frame in order. It copies frame.
	sendReliable(frame []byte)
	// local reports whether the room must offer snapshots to this link itself.
	// Hub links get snapshots through Hub.BroadcastBinarySnapshot.
	local() *LocalConn
	// offerSnapshot supplies a retained keyframe and newest delta for this link.
	offerSnapshot(epoch uint64, baseline, delta []byte)
	// offerSupplemental replaces the pending supplemental entity view.
	offerSupplemental(frame []byte)
	// close ends the connection with a WebSocket close code. It may block, so
	// Room calls it after releasing Room.mu.
	close(code int, reason string)
}

type hubLink struct {
	h        *hub.Hub
	clientID string
}

func (l hubLink) id() string               { return l.clientID }
func (l hubLink) sendReliable(f []byte)    { l.h.SendBinary(l.clientID, f) }
func (l hubLink) local() *LocalConn        { return nil }
func (l hubLink) close(code int, r string) { l.h.DisconnectWithCode(l.clientID, code, r) }
func (l hubLink) offerSnapshot(epoch uint64, baseline, delta []byte) {
	l.h.OfferBinarySnapshot(l.clientID, epoch, baseline, delta)
}
func (l hubLink) offerSupplemental(frame []byte) {
	l.h.OfferBinarySnapshotSupplemental(l.clientID, frame)
}

// ErrConnClosed is returned by LocalConn.Send after the connection closed.
var ErrConnClosed = errors.New("room: connection closed")

// ErrInvalidRoomLink reports a nil, duplicate, or rejected room transport link.
var ErrInvalidRoomLink = errors.New("room: invalid or already attached transport link")

type directRoomLink interface {
	roomDirectSendReliable(frame []byte)
	roomDirectOfferSnapshot(epoch uint64, baseline, delta []byte)
	roomDirectOfferSupplemental(frame []byte)
}

// RoomTransportSnapshot bundles the room's latest authoritative snapshot pair
// and supplemental AOI view into one latest-wins datagram.
type RoomTransportSnapshot struct {
	Epoch    uint64
	Baseline []byte
	Delta    []byte
	AOI      []byte
}

const roomTransportSnapshotVersion = 1

// DecodeRoomTransportSnapshot decodes one datagram emitted by a RoomLink room
// adapter. Returned frame slices alias datagram.
func DecodeRoomTransportSnapshot(datagram []byte) (RoomTransportSnapshot, error) {
	var snapshot RoomTransportSnapshot
	if len(datagram) < 3 || datagram[0] != wire.Prefix || datagram[1] != 's' || datagram[2] != roomTransportSnapshotVersion {
		return snapshot, wire.ErrMalformed
	}
	off := 3
	var ok bool
	if snapshot.Epoch, ok = readTransportUint(datagram, &off); !ok {
		return RoomTransportSnapshot{}, wire.ErrMalformed
	}
	frames := []*[]byte{&snapshot.Baseline, &snapshot.Delta, &snapshot.AOI}
	for _, dst := range frames {
		n, valid := readTransportUint(datagram, &off)
		if !valid || n > uint64(len(datagram)-off) {
			return RoomTransportSnapshot{}, wire.ErrMalformed
		}
		*dst = datagram[off : off+int(n)]
		off += int(n)
	}
	if off != len(datagram) {
		return RoomTransportSnapshot{}, wire.ErrMalformed
	}
	return snapshot, nil
}

func readTransportUint(frame []byte, off *int) (uint64, bool) {
	if *off >= len(frame) {
		return 0, false
	}
	v, n := binary.Uvarint(frame[*off:])
	if n <= 0 {
		return 0, false
	}
	*off += n
	return v, true
}

// transportRoomLink adapts the transport-neutral RoomLink to Room's private
// link contract. Each reliable frame uses one ordered stream; snapshots and
// supplemental AOI state share a coalesced datagram envelope.
type transportRoomLink struct {
	room      *Room
	clientID  string
	transport *roomtransport.RoomLink
	ctx       context.Context
	cancel    context.CancelFunc

	mu       sync.Mutex
	queue    [][]byte
	closed   bool
	closing  bool
	wake     chan struct{}
	closeOne sync.Once

	snapshotMu sync.Mutex
	epoch      uint64
	baseline   []byte
	delta      []byte
	aoi        []byte
}

func newTransportRoomLink(r *Room, clientID string, transport *roomtransport.RoomLink) *transportRoomLink {
	ctx, cancel := context.WithCancel(context.Background())
	return &transportRoomLink{
		room: r, clientID: clientID, transport: transport, ctx: ctx, cancel: cancel,
		wake: make(chan struct{}, 1),
	}
}

func (l *transportRoomLink) start() {
	go l.sendLoop()
	go l.recvLoop()
	go func() {
		select {
		case <-l.transport.Closed():
			l.fail()
		case <-l.ctx.Done():
		}
	}()
}

func (l *transportRoomLink) id() string        { return l.clientID }
func (l *transportRoomLink) local() *LocalConn { return nil }

func (l *transportRoomLink) sendReliable(frame []byte) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	if len(l.queue) >= 256 {
		l.mu.Unlock()
		go l.fail()
		return
	}
	l.queue = append(l.queue, append([]byte(nil), frame...))
	l.mu.Unlock()
	select {
	case l.wake <- struct{}{}:
	default:
	}
}

func (l *transportRoomLink) roomDirectSendReliable(frame []byte) { l.sendReliable(frame) }

func (l *transportRoomLink) offerSnapshot(epoch uint64, baseline, delta []byte) {
	l.snapshotMu.Lock()
	if epoch < l.epoch {
		l.snapshotMu.Unlock()
		return
	}
	if epoch > l.epoch {
		l.epoch, l.baseline = epoch, baseline
		l.delta = nil
	}
	if delta != nil {
		l.delta = delta
	}
	l.snapshotMu.Unlock()
	l.sendDatagram()
}

func (l *transportRoomLink) roomDirectOfferSnapshot(epoch uint64, baseline, delta []byte) {
	l.offerSnapshot(epoch, baseline, delta)
}

func (l *transportRoomLink) offerSupplemental(frame []byte) {
	l.snapshotMu.Lock()
	l.aoi = frame
	l.snapshotMu.Unlock()
	l.sendDatagram()
}

func (l *transportRoomLink) roomDirectOfferSupplemental(frame []byte) { l.offerSupplemental(frame) }

func (l *transportRoomLink) sendDatagram() {
	l.snapshotMu.Lock()
	packet := appendRoomTransportSnapshot(nil, l.epoch, l.baseline, l.delta, l.aoi)
	l.snapshotMu.Unlock()
	if err := l.transport.SendSnapshot(context.Background(), packet); err != nil {
		go l.fail()
	}
}

func appendRoomTransportSnapshot(dst []byte, epoch uint64, baseline, delta, aoi []byte) []byte {
	dst = append(dst, wire.Prefix, 's', roomTransportSnapshotVersion)
	dst = binary.AppendUvarint(dst, epoch)
	for _, frame := range [][]byte{baseline, delta, aoi} {
		dst = binary.AppendUvarint(dst, uint64(len(frame)))
		dst = append(dst, frame...)
	}
	return dst
}

func (l *transportRoomLink) close(int, string) {
	l.mu.Lock()
	l.closed = true
	l.closing = true
	l.mu.Unlock()
	select {
	case l.wake <- struct{}{}:
	default:
	}
}

func (l *transportRoomLink) abort() {
	l.closeOne.Do(func() {
		l.mu.Lock()
		l.closed = true
		l.closing = true
		l.mu.Unlock()
		l.cancel()
		_ = l.transport.Close()
	})
}

func (l *transportRoomLink) fail() {
	l.abort()
	l.room.detach(l.clientID)
}

func (l *transportRoomLink) sendLoop() {
	for {
		select {
		case <-l.ctx.Done():
			return
		case <-l.wake:
		}
		for {
			l.mu.Lock()
			if len(l.queue) == 0 {
				closing := l.closing
				l.mu.Unlock()
				if closing {
					l.abort()
					return
				}
				break
			}
			frame := l.queue[0]
			copy(l.queue, l.queue[1:])
			l.queue[len(l.queue)-1] = nil
			l.queue = l.queue[:len(l.queue)-1]
			l.mu.Unlock()
			stream, err := l.transport.OpenStream(l.ctx)
			if err == nil {
				_, err = io.Copy(stream, bytes.NewReader(frame))
				if err == nil {
					err = stream.CloseWrite()
				}
				closeErr := stream.Close()
				if err == nil {
					err = closeErr
				}
			}
			if err != nil {
				l.fail()
				return
			}
		}
	}
}

func (l *transportRoomLink) recvLoop() {
	for {
		stream, err := l.transport.AcceptStream(l.ctx)
		if err != nil {
			if l.ctx.Err() == nil {
				l.fail()
			}
			return
		}
		frame, readErr := io.ReadAll(io.LimitReader(stream, wire.MaxClientFrame+1))
		_ = stream.Close()
		if readErr != nil || len(frame) > wire.MaxClientFrame {
			continue
		}
		l.room.onFrame(l.clientID, frame)
	}
}

// LocalConn is an in-process client connection to a room, with the same frames
// and delivery rules as a WebSocket client: lifecycle frames arrive in order,
// and snapshots coalesce so a slow reader gets the newest keyframe and delta
// instead of a backlog. Use it for headless clients (load tests, server-side
// agents) and for deterministic tests that put a simulated network between a
// netsync client and a room. Its methods match netsync.Conn.
//
// Send hands a frame to the room synchronously. Poll delivers what the room
// sent since the last Poll. LocalConn is safe for concurrent use.
type LocalConn struct {
	room     *Room
	clientID string

	mu       sync.Mutex
	reliable [][]byte
	epoch    uint64 // epoch of the pending or last delivered baseline
	baseline []byte // pending keyframe for epoch, nil once delivered
	delta    []byte // pending delta for epoch
	aoi      []byte // newest pending supplemental AOI frame
	closed   bool
	code     int
	reason   string
	scratch  [][]byte
}

func (c *LocalConn) id() string        { return c.clientID }
func (c *LocalConn) local() *LocalConn { return c }

func (c *LocalConn) sendReliable(frame []byte) {
	c.mu.Lock()
	if !c.closed {
		c.reliable = append(c.reliable, append([]byte(nil), frame...))
	}
	c.mu.Unlock()
}

// offerSnapshot follows Hub.BroadcastBinarySnapshot: a newer epoch replaces
// both pending frames, the same epoch replaces only the delta. Frames are
// shared, never mutated, so they are kept without copying.
func (c *LocalConn) offerSnapshot(epoch uint64, baseline, delta []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || epoch < c.epoch {
		return
	}
	if epoch > c.epoch {
		c.epoch, c.baseline, c.delta = epoch, baseline, delta
		return
	}
	if delta != nil {
		c.delta = delta
	}
}

func (c *LocalConn) offerSupplemental(frame []byte) {
	c.mu.Lock()
	if !c.closed {
		c.aoi = frame
	}
	c.mu.Unlock()
}

func (c *LocalConn) close(code int, reason string) {
	c.mu.Lock()
	if !c.closed {
		c.closed, c.code, c.reason = true, code, reason
		c.baseline, c.delta, c.aoi = nil, nil, nil
	}
	c.mu.Unlock()
}

// Send delivers one client frame to the room.
func (c *LocalConn) Send(frame []byte) error {
	c.mu.Lock()
	closed := c.closed
	c.mu.Unlock()
	if closed {
		return ErrConnClosed
	}
	c.room.onFrame(c.clientID, frame)
	return nil
}

// Poll calls fn for each frame the room sent since the last Poll: lifecycle
// frames first, in order, then the pending keyframe and delta. Frames stay
// valid after fn returns (they are never reused), but fn must not modify them.
// It returns ConnClosed once the room closed the connection and every frame
// sent before the close was delivered.
func (c *LocalConn) Poll(fn func(frame []byte)) wire.ConnState {
	c.mu.Lock()
	// Take the scratch slice so a concurrent Poll cannot share it.
	frames := append(c.scratch[:0], c.reliable...)
	c.scratch = nil
	clear(c.reliable)
	c.reliable = c.reliable[:0]
	if c.baseline != nil {
		frames = append(frames, c.baseline)
		c.baseline = nil
	}
	if c.delta != nil {
		frames = append(frames, c.delta)
		c.delta = nil
	}
	if c.aoi != nil {
		frames = append(frames, c.aoi)
		c.aoi = nil
	}
	closed := c.closed
	c.mu.Unlock()
	for _, f := range frames {
		fn(f)
	}
	clear(frames)
	c.mu.Lock()
	c.scratch = frames[:0]
	c.mu.Unlock()
	if closed {
		return wire.ConnClosed
	}
	return wire.ConnOpen
}

// Close leaves the room, as a client closing its socket does. The seat stays
// reserved for the reconnect grace.
func (c *LocalConn) Close(code int, reason string) {
	c.mu.Lock()
	already := c.closed
	if !already {
		c.closed, c.code, c.reason = true, code, reason
	}
	c.mu.Unlock()
	if !already {
		c.room.detach(c.clientID)
	}
}

// CloseStatus returns the close code and reason once the connection closed.
func (c *LocalConn) CloseStatus() (code int, reason string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.code, c.reason
}
