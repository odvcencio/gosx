// Package hub provides long-lived server-side stateful coordinators
// for realtime features: chat, presence, multiplayer, subscriptions, fanout.
//
// A hub is a fifth primitive in the GoSX platform model:
//
//	server:  request/response, routes, SSR
//	action:  mutations
//	island:  constrained DOM interactivity
//	engine:  heavy browser compute/render
//	hub:     long-lived realtime server state
package hub

import (
	"bytes"
	"compress/flate"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
	"m31labs.dev/gosx/internal/clock"
)

const (
	maxMessageSize = 64 * 1024
	readWait       = 60 * time.Second
	writeWait      = 10 * time.Second
	pingPeriod     = (readWait * 9) / 10

	// defaultSyncMessageSize is the inbound frame allowance for a connection
	// that may push CRDT sync. A full document bootstrap can be large, so the
	// allowance is much larger than maxMessageSize.
	defaultSyncMessageSize = 16 * 1024 * 1024

	// defaultClientSendBytes bounds the combined queued text and binary
	// payload bytes retained for one client when no explicit limit is set. It
	// leaves room for one maximum-size 16 MiB sync frame and another frame.
	defaultClientSendBytes = 32 * 1024 * 1024

	// defaultCompressionLevel is the flate level a hub uses when
	// EnableCompression is true and CompressionLevel is left at zero. Level 6
	// trades a moderate CPU cost for good ratio on repetitive JSON, well above
	// gorilla/websocket's own default of 1 (fastest, weakest).
	defaultCompressionLevel = 6

	// minCompressionLevel and maxCompressionLevel bound CompressionLevel.
	// They match compress/flate's accepted range: HuffmanOnly (-2) through
	// BestCompression (9). gorilla/websocket validates the same range
	// internally; a hub checks it up front so a bad config fails at Serve
	// time with a clear log line instead of a silent per-connection error.
	minCompressionLevel = flate.HuffmanOnly
	maxCompressionLevel = flate.BestCompression
)

// Hub is a long-lived server-side coordinator for realtime state.
type Hub struct {
	name    string
	clients map[string]*Client
	mu      sync.RWMutex
	// pendingClients reserves capacity while WebSocket upgrades are in flight,
	// closing the check-then-register race around MaxClients.
	pendingClients     int
	served             bool
	closing            bool
	closingConnections bool
	pumps              int
	finalizing         bool
	closeDone          chan struct{}
	observers          atomic.Pointer[observerList]
	observerWarningMu  sync.Mutex
	observerWarningAt  time.Time
	policyWarningAt    time.Time     // protected by observerWarningMu
	telemetryObserver  *observerSlot // protected by mu
	queueSampleEvery   atomic.Uint32
	transportClock     clock.Clock // configured before serving; initialized under mu

	// Event handlers registered via On()
	handlers map[string]HandlerFunc

	// Shared state
	state   map[string]any
	stateMu sync.RWMutex

	// Presence tracking
	presence *Presence

	syncMu                 sync.RWMutex
	syncDocs               map[byte]*syncedDoc
	syncDocName            map[string]byte
	nextSyncDoc            byte
	binaryAuthorizer       BinaryAuthorizer
	binaryReadAuthorizer   BinaryReadAuthorizer
	binaryChangeAuthorizer BinaryChangeAuthorizer
	binaryMessageHandler   BinaryMessageHandler

	latched map[string][]byte
	// latchedMu protects latched. Never held while acquiring h.mu or any
	// other hub-level mutex — release it before taking other locks.
	latchedMu sync.RWMutex

	// Backplane state. cluster is nil for a single-process hub. latchVersions
	// is guarded by latchedMu, stateShared by stateMu, presenceHooks and
	// stateHooks by mu.
	cluster       atomic.Pointer[cluster]
	latchVersions map[string]Version
	stateShared   map[string]sharedValue
	presenceHooks []func()
	stateHooks    []func(key string)
	filterMu      sync.RWMutex
	filters       map[string]Filter

	// textDropped and binaryDropped total the messages every client, present
	// or departed, lost to a full send buffer. They only grow.
	textDropped      atomic.Uint64
	binaryDropped    atomic.Uint64
	snapshotReplaced atomic.Uint64

	// MaxClients limits the number of concurrent connections. 0 = unlimited.
	MaxClients int

	// MaxClientSendBytes limits the combined queued outbound payload bytes per
	// client across text and binary queues. Zero selects the safe 32 MiB
	// default; configure before accepting the first connection. A negative
	// value permits only zero-byte messages.
	MaxClientSendBytes int

	// RequireOrigin rejects WebSocket upgrades that omit Origin, in addition
	// to the default same-origin check. Browsers send Origin for WebSockets;
	// public browser-only hubs should enable this before serving.
	RequireOrigin bool

	// CheckOrigin replaces the same-origin rule for this hub's WebSocket
	// upgrades. Nil keeps the package default (same origin only, or the
	// function installed with SetCheckOrigin). RequireOrigin still refuses a
	// missing Origin before CheckOrigin runs. OriginAllowlist.Check is a ready
	// policy for clients served from other origins. Set it before serving.
	CheckOrigin func(*http.Request) bool

	// MaxMessagesPerSecond bounds inbound text and binary messages per client.
	// MaxMessageBurst is the per-client token-bucket capacity; when zero it
	// defaults to twice MaxMessagesPerSecond. Zero rate means unlimited.
	// Configure these fields before accepting the first connection.
	MaxMessagesPerSecond int
	MaxMessageBurst      int

	// SlowClient evicts connections based on recent queue drops. Zero disables
	// eviction; configure before the first upgrade. Invalid policies refuse it.
	SlowClient SlowClientPolicy

	// MaxSyncMessageSize is the inbound frame allowance, in bytes, for a
	// connection that may push CRDT sync. Zero selects
	// defaultSyncMessageSize, which is 16 MiB. Set it before the first
	// connection; a change does not reach an accepted connection.
	MaxSyncMessageSize int

	// EnableCompression opts a hub into negotiating permessage-deflate
	// (RFC 7692) on WebSocket upgrade. Off by default: compression buys back
	// bandwidth at a CPU cost on every send, so it is a per-hub choice, not a
	// package default. A client that does not offer the extension connects
	// uncompressed regardless of this setting.
	//
	// gorilla/websocket's server only implements the no-context-takeover mode
	// of permessage-deflate: every message resets the deflate window instead
	// of carrying a dictionary forward from the previous message. That still
	// compresses well for a single JSON message with repeated keys and
	// structure — the dominant shape for a broadcast snapshot — but it does
	// not get the cross-message reuse that context takeover would add.
	//
	// Configure before the first connection; a later change does not reach
	// already-accepted clients.
	EnableCompression bool

	// CompressionLevel selects the flate level used when EnableCompression is
	// true, from -2 (flate.HuffmanOnly, cheapest) to 9 (flate.BestCompression,
	// smallest output, most CPU). Zero selects defaultCompressionLevel (6),
	// tuned for repetitive JSON. Ignored when EnableCompression is false. A
	// value outside the valid range is rejected at Serve time and falls back
	// to the default, with a log line — it never panics or drops a
	// connection.
	CompressionLevel int
}

// ConnectionMetadata contains server-supplied values associated with one
// WebSocket connection. The hub clones the map during ServeHTTPWithMetadata;
// clients cannot change it after the connection has been accepted. Metadata is
// intentionally server-only and is never included in a wire message.
type ConnectionMetadata map[string]string

// Client represents a connected WebSocket client.
type Client struct {
	ID               string
	Hub              *Hub
	metadata         ConnectionMetadata
	conn             *websocket.Conn
	send             chan []byte
	binarySend       chan []byte
	snapshotWake     chan struct{}
	snapshot         *binarySnapshot
	snapshotReplaced atomic.Uint64
	syncStates       *peerSyncState
	mu               sync.Mutex
	// queuedSendBytes counts payload bytes retained in send and binarySend.
	// Queue changes are atomic because the writer drains concurrently with
	// broadcasters enqueueing messages.
	queuedSendBytes atomic.Int64
	// closed is set under mu by removeClient before it closes send/binarySend.
	// trySend/tryBinarySend check it under the same mu before writing, so a
	// send can never race with the close of the same channel — see trySend.
	closed     bool
	disconnect DisconnectEvent
	transport  *transportState

	// textDropped and binaryDropped count the messages this client lost
	// because its send buffer was full. They only grow. Read them with
	// atomic loads through DropStats.
	textDropped   atomic.Uint64
	binaryDropped atomic.Uint64
	// loggedDrop marks that the first drop for this client was logged.
	loggedDrop atomic.Bool

	// inbound token-bucket state belongs to readPump, the sole reader for a
	// connection, so it needs no additional mutex.
	messageTokens float64
	messageLast   time.Time
}

// DropStats counts the messages a hub or one client lost because a send queue
// was full or its configured byte budget would have been exceeded.
//
// The hub never blocks a broadcast on a slow consumer. A client can fill its
// 256-slot queue or reach its byte budget, in which case the next message is
// dropped. These counters make the loss visible.
//
// Text counts messages queued by Broadcast, BroadcastWhere, Send, and latch
// replay. Binary counts CRDT sync frames. A binary drop is not data loss for a
// CRDT document, because the next sync round recomputes what the peer still
// needs; a text drop is permanent loss for that client.
type DropStats struct {
	Text   uint64
	Binary uint64
}

// Total returns the sum of the text and binary drop counts.
func (d DropStats) Total() uint64 { return d.Text + d.Binary }

// DropStats returns the messages this client has lost to a full send buffer.
// A nil Client returns a zero value.
func (c *Client) DropStats() DropStats {
	if c == nil {
		return DropStats{}
	}
	return DropStats{
		Text:   c.textDropped.Load(),
		Binary: c.binaryDropped.Load(),
	}
}

// recordDrop counts one lost message and logs the first loss for this client.
// A Client built without a Hub still counts its own drops.
func (c *Client) recordDrop(binary bool) {
	if binary {
		c.binaryDropped.Add(1)
		if c.Hub != nil {
			c.Hub.binaryDropped.Add(1)
		}
	} else {
		c.textDropped.Add(1)
		if c.Hub != nil {
			c.Hub.textDropped.Add(1)
		}
	}
	if c.Hub == nil || !c.loggedDrop.CompareAndSwap(false, true) {
		return
	}
	kind := "text"
	if binary {
		kind = "binary"
	}
	log.Printf("[hub/%s] client %s send queue full or byte budget exceeded: dropped a %s message. "+
		"Further drops for this client are counted, not logged.",
		c.Hub.name, c.ID, kind)
}

// Metadata returns one server-supplied metadata value for this connection.
// Metadata is immutable for the lifetime of a Client and is not serialized to
// the WebSocket peer. A nil Client or missing key returns false.
func (c *Client) Metadata(key string) (string, bool) {
	if c == nil {
		return "", false
	}
	value, ok := c.metadata[key]
	return value, ok
}

// trySend enqueues msg on the client's text-message channel, returning false
// without blocking if the channel's buffer is full or the client has
// disconnected.
//
// This exists to close a data race: a naive `select { case c.send <- msg:
// default: }` looks up (or is handed) a *Client and later writes to c.send
// with no synchronization against removeClient, which closes that same
// channel from a different goroutine when the client disconnects. Two
// clients disconnecting at nearly the same time can trigger exactly this —
// one client's leave handler fanning a message out to the other (e.g. a
// presence/cursor update, or a queued CRDT sync message) while the other's
// own removeClient concurrently closes its channel — which the Go race
// detector flags (send concurrent with close of the same channel is
// documented as unsafe/racy) and which panics with "send on closed channel"
// whenever the close happens to complete first. Gating both the send and the
// close on c.mu makes them mutually exclusive: a send either completes
// strictly before the channel is marked closed (and so is never racing an
// in-flight close), or observes closed=true and is skipped.
// A false return means either "client gone" or "send queue full / byte budget
// exceeded". A departed client is not a drop, because removeClient already
// reports the disconnect.
func (c *Client) trySend(msg []byte) bool {
	sent, _ := c.trySendResult(msg)
	return sent
}

func (c *Client) trySendResult(msg []byte) (sent, dropped bool) {
	return c.enqueue(msg, false, nil)
}

func (c *Client) enqueue(msg []byte, binary bool, batch *enqueueBatch) (sent, dropped bool) {
	return c.enqueueMaybeCopy(msg, binary, batch, false)
}

func (c *Client) enqueueMaybeCopy(msg []byte, binary bool, batch *enqueueBatch, copyMessage bool) (sent, dropped bool) {
	sent, dropped, event, publish := c.offerMaybeCopy(msg, binary, copyMessage)
	c.reportOffer(binary, dropped, event, publish, batch)
	return sent, dropped
}

// reserveQueuedSendBytes reserves payload bytes against the client's combined
// outbound queue budget. The CAS loop accounts for concurrent writer drains.
func (c *Client) reserveQueuedSendBytes(bytes int) bool {
	size := int64(bytes)
	limit := int64(defaultClientSendBytes)
	if c.Hub != nil && c.Hub.MaxClientSendBytes != 0 {
		limit = int64(c.Hub.MaxClientSendBytes)
		if limit < 0 {
			limit = 0
		}
	}
	for {
		queued := c.queuedSendBytes.Load()
		if size > limit || queued > limit-size {
			return false
		}
		if c.queuedSendBytes.CompareAndSwap(queued, queued+size) {
			return true
		}
	}
}

// releaseQueuedSendBytes accounts for a dequeued or drained frame. Saturating
// at zero also keeps clients constructed directly by same-package tests safe.
func (c *Client) releaseQueuedSendBytes(msg []byte) {
	size := int64(len(msg))
	for {
		queued := c.queuedSendBytes.Load()
		decrement := size
		if decrement > queued {
			decrement = queued
		}
		if c.queuedSendBytes.CompareAndSwap(queued, queued-decrement) {
			return
		}
	}
}

func (c *Client) drainQueuedSendBytes(queue <-chan []byte) {
	for {
		select {
		case msg, ok := <-queue:
			if !ok {
				return
			}
			c.releaseQueuedSendBytes(msg)
		default:
			return
		}
	}
}

// offer touches only queue state. Call reportOffer after releasing any
// document locks so observer callbacks may reenter the hub.
func (c *Client) offer(msg []byte, binary bool) (sent, dropped bool, event TrafficEvent, publish bool) {
	return c.offerMaybeCopy(msg, binary, false)
}

func (c *Client) offerMaybeCopy(msg []byte, binary, copyMessage bool) (sent, dropped bool, event TrafficEvent, publish bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	queue := c.send
	if binary {
		queue = c.binarySend
	}
	if !c.reserveQueuedSendBytes(len(msg)) {
		dropped = true
	} else {
		if copyMessage {
			msg = append([]byte(nil), msg...)
		}
		select {
		case queue <- msg:
			sent = true
		default:
			dropped = true
			c.releaseQueuedSendBytes(msg)
		}
	}
	event, publish = c.queueEventLocked(binary, len(msg), dropped)
	return
}
func (c *Client) reportOffer(binary, dropped bool, event TrafficEvent, publish bool, batch *enqueueBatch) {
	if dropped {
		c.recordDrop(binary)
	}
	if publish {
		c.publishEnqueue(event, batch)
	}
}

// tryBinarySend is trySend for the binary (CRDT sync) channel.
func (c *Client) tryBinarySend(msg []byte) bool {
	sent, _ := c.tryBinarySendResult(msg)
	return sent
}

func (c *Client) tryBinarySendResult(msg []byte) (sent, dropped bool) {
	return c.enqueue(msg, true, nil)
}

func (c *Client) enqueueBinaryCopy(msg []byte) bool {
	sent, _ := c.enqueueMaybeCopy(msg, true, nil, true)
	return sent
}

// HandlerFunc handles an event from a client.
type HandlerFunc func(ctx *Context)

// Context is passed to hub event handlers.
type Context struct {
	Client *Client
	Hub    *Hub
	Event  string
	Data   json.RawMessage
}

// invokeHandler calls a registered HandlerFunc under a panic boundary.
//
// WHY: ServeHTTPWithMetadata starts readPump and writePump on their own
// goroutines (`go client.readPump()`), and every handler this package calls
// — join, leave, and per-event — runs from inside one of those. net/http
// recovers a panic inside the synchronous call to a request's own
// http.Handler, but that recovery never reaches a goroutine the handler
// spawned and returned from: an unrecovered panic on ANY goroutine
// terminates the whole process, not just the offending connection. Before
// this boundary, one client sending a message that panicked a handler could
// take down every other client's connection along with it.
//
// Recovering here, at the single call site every handler invocation shares,
// means one misbehaving handler drops only the message or lifecycle event
// that triggered it — the client's connection, and the rest of the hub,
// keep running.
func (h *Hub) invokeHandler(handler HandlerFunc, ctx *Context) {
	observed := h.observers.Load() != nil
	var start time.Time
	if observed {
		start = time.Now()
	}
	defer func() {
		r := recover()
		if r != nil {
			clientID := ""
			if ctx != nil && ctx.Client != nil {
				clientID = ctx.Client.ID
			}
			event := ""
			if ctx != nil {
				event = ctx.Event
			}
			log.Printf("[hub/%s] recovered panic in handler (client=%q event=%q): %v\n%s", h.name, clientID, event, r, debug.Stack())
		}
		if observed {
			event := HandlerEvent{Duration: time.Since(start), Panicked: r != nil}
			if ctx != nil {
				event.Event = ctx.Event
			}
			h.observe(func(o Observer) { o.Handler(h, event) })
		}
	}()
	handler(ctx)
}

// Presence tracks connected clients: this node's, and with a backplane the
// other nodes'.
type Presence struct {
	mu      sync.RWMutex
	members map[string]*ClientInfo
	remote  map[string]remotePresence
}

// ClientInfo describes a connected client.
type ClientInfo struct {
	ID       string            `json:"id"`
	JoinedAt time.Time         `json:"joinedAt"`
	Meta     map[string]string `json:"meta,omitempty"`
	Node     string            `json:"node,omitempty"` // set for clients of other nodes
}

// sharedValue is the encoded form of a state value that has a backplane.
type sharedValue struct {
	raw     []byte
	version Version
}

// Message is the WebSocket wire format.
type Message struct {
	Event string          `json:"event"`
	Data  json.RawMessage `json:"data,omitempty"`
}

var upgrader = websocket.Upgrader{
	// CheckOrigin: reject cross-origin requests by default.
	// Use SetCheckOrigin to override for development or trusted origins.
	CheckOrigin: func(r *http.Request) bool { return sameOrigin(r, false) },
}

func sameOrigin(r *http.Request, require bool) bool {
	if r == nil {
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return !require
	}
	if r.TLS != nil {
		return origin == "https://"+r.Host
	}
	return origin == "http://"+r.Host || origin == "https://"+r.Host
}

// SetCheckOrigin overrides the default origin check for WebSocket upgrades.
func SetCheckOrigin(fn func(*http.Request) bool) {
	upgrader.CheckOrigin = fn
}

// resolvedCompressionLevel returns the flate level a hub applies to a
// compressed connection: h.CompressionLevel when it is set and in range,
// otherwise defaultCompressionLevel. It never returns a level rejected by
// gorilla/websocket's own validation.
func (h *Hub) resolvedCompressionLevel() int {
	level := h.CompressionLevel
	if level == 0 {
		return defaultCompressionLevel
	}
	if level < minCompressionLevel || level > maxCompressionLevel {
		log.Printf("[hub/%s] CompressionLevel %d out of range [%d, %d]; using default %d", h.name, level, minCompressionLevel, maxCompressionLevel, defaultCompressionLevel)
		return defaultCompressionLevel
	}
	return level
}

// generateClientID produces a cryptographically random client ID.
func generateClientID(hubName string) string {
	b := make([]byte, 8)
	rand.Read(b)
	return hubName + "-" + hex.EncodeToString(b)
}

// New creates a new hub instance.
func New(name string) *Hub {
	return &Hub{
		name:        name,
		clients:     make(map[string]*Client),
		handlers:    make(map[string]HandlerFunc),
		state:       make(map[string]any),
		presence:    &Presence{members: make(map[string]*ClientInfo)},
		syncDocs:    make(map[byte]*syncedDoc),
		syncDocName: make(map[string]byte),
		latched:     make(map[string][]byte),

		latchVersions: make(map[string]Version),
		stateShared:   make(map[string]sharedValue),
	}
}

// Latch declares that this hub should remember the last payload
// broadcast on the given topic and replay it to any client that joins
// after the broadcast. Idempotent. Latch has no effect until the first
// Broadcast on the topic fires.
//
// Without a backplane, latched payloads are in-memory only and do not persist
// across server restart. With one, its store keeps them. Latching an unbounded set of topic names grows
// memory without bound — use Latch for fixed, known topics only.
func (h *Hub) Latch(topic string) {
	h.latchedMu.Lock()
	defer h.latchedMu.Unlock()
	if _, ok := h.latched[topic]; !ok {
		h.latched[topic] = nil // declared, not yet populated
	}
}

// On registers a handler for an event.
func (h *Hub) On(event string, handler HandlerFunc) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.handlers[event] = handler
}

// GetState gets a shared state value. A value set on another node arrives
// decoded from JSON, so numbers are float64 and structs are
// map[string]any; GetStateInto reads either form into a typed value.
func (h *Hub) GetState(key string) (any, bool) {
	h.stateMu.RLock()
	defer h.stateMu.RUnlock()
	v, ok := h.state[key]
	return v, ok
}

// GetStateInto decodes the state value of key into out through JSON.
func (h *Hub) GetStateInto(key string, out any) bool {
	value, ok := h.GetState(key)
	if !ok {
		return false
	}
	raw, err := json.Marshal(value)
	return err == nil && json.Unmarshal(raw, out) == nil
}

// SetState sets a shared state value. With a backplane the value must encode
// as JSON to reach other nodes, and the last write wins.
func (h *Hub) SetState(key string, value any) {
	c := h.cluster.Load()
	if c == nil {
		h.stateMu.Lock()
		defer h.stateMu.Unlock()
		h.state[key] = value
		return
	}
	raw, err := json.Marshal(value)
	h.stateMu.Lock()
	h.state[key] = value
	if err == nil {
		h.stateShared[key] = sharedValue{raw: raw, version: c.version()}
	}
	h.stateMu.Unlock()
	if err != nil {
		log.Printf("[hub/%s] state %q stays on this node: %v", h.name, key, err)
		return
	}
	c.markState(key)
}

// Broadcast sends a message to all connected clients, on every node when the
// hub has a backplane. It never waits for the network.
func (h *Hub) Broadcast(event string, data any) {
	h.latchedMu.RLock()
	_, latched := h.latched[event]
	h.latchedMu.RUnlock()

	h.mu.RLock()
	hasClients := len(h.clients) > 0
	h.mu.RUnlock()
	backplane := h.cluster.Load()
	if !hasClients && !latched && backplane == nil {
		return
	}

	msg, err := encodeMessage(event, data)
	if err != nil {
		return
	}

	// Snapshot the message for latched topics so late joiners can
	// replay it. Capture before fanout so zero-client broadcasts
	// still populate the latch.
	var entry *Entry
	h.latchedMu.Lock()
	if _, ok := h.latched[event]; ok {
		clone := make([]byte, len(msg))
		copy(clone, msg)
		h.latched[event] = clone
		if backplane != nil {
			version := backplane.version()
			h.latchVersions[event] = version
			entry = &Entry{Kind: EntryLatch, Key: event, Value: clone, Version: version}
		}
	}
	h.latchedMu.Unlock()

	sent, dropped := h.fanout(msg, false, nil)
	h.observeConcurrent(func(o Observer) { o.Broadcast(h, sent, dropped) })
	if backplane != nil {
		env := Envelope{Kind: EnvelopeBroadcast, Key: event, Data: msg}
		if entry != nil {
			env.Latched, env.Version = true, entry.Version
		}
		backplane.publish(env, entry)
	}
}

// BroadcastWhere sends an event only to connections accepted by predicate.
// The predicate sees immutable server-side connection metadata and must not
// block.
//
// BroadcastWhere reaches this node's clients only: a Go function cannot cross
// servers. Use RegisterFilter and BroadcastFilter to filter on every node.
//
// Filtered events are intentionally not latched: a latch is global and
// replaying one scoped payload to a later unauthorized client would cross the
// authorization boundary.
func (h *Hub) BroadcastWhere(event string, data any, predicate func(*Client) bool) {
	if predicate == nil {
		return
	}
	msg, err := encodeMessage(event, data)
	if err != nil {
		return
	}
	sent, dropped := h.fanout(msg, false, predicate)
	h.observeConcurrent(func(o Observer) { o.Broadcast(h, sent, dropped) })
}

// BroadcastBinary sends one binary WebSocket frame to every connected client,
// on every node when the hub has a backplane, and returns the number of this
// node's clients that accepted it. A client with a full
// buffer or byte budget loses the frame and raises the binary drop counters.
//
// The frame shares the binary channel with CRDT sync, which routes on the first
// byte. SyncDoc allocates prefixes 1 through 255, so an application frame must
// start with 0x00. Binary frames are never latched.
//
// The stock GoSX browser runtime reads one kind of binary frame: a GSXR v2
// signal frame (bridge.EncodeGSXRFrame, which starts with the bytes "GSXR").
// It writes the signals into the page's shared signal store and the Go
// runtime, so islands that read them re-render. The runtime drops any other
// binary frame, so a caller with its own frame format must supply a decoder.
func (h *Hub) BroadcastBinary(payload []byte) int {
	if len(payload) == 0 {
		return 0
	}
	sent, dropped := h.fanout(payload, true, nil)
	h.observeConcurrent(func(o Observer) { o.Broadcast(h, sent, dropped) })
	if c := h.cluster.Load(); c != nil {
		c.publish(Envelope{Kind: EnvelopeBinary, Data: payload}, nil)
	}
	return sent
}

// SendBinary sends one binary WebSocket frame to a single client and reports
// whether the client accepted it. It copies payload, so the caller may reuse
// the slice. A client with a full buffer loses the frame and raises the binary
// drop counters. The same framing rule as BroadcastBinary applies: an
// application frame starts with 0x00, because SyncDoc uses prefixes 1 to 255.
func (h *Hub) SendBinary(clientID string, payload []byte) bool {
	if len(payload) == 0 {
		return false
	}
	h.mu.RLock()
	client, ok := h.clients[clientID]
	h.mu.RUnlock()
	if !ok {
		return false
	}
	return client.enqueueBinaryCopy(payload)
}

// Send sends a message to a specific client, which may be on another node.
func (h *Hub) Send(clientID string, event string, data any) {
	h.mu.RLock()
	_, ok := h.clients[clientID]
	h.mu.RUnlock()
	backplane := h.cluster.Load()
	if !ok && backplane == nil {
		return
	}

	msg, err := encodeMessage(event, data)
	if err != nil {
		return
	}
	if !ok {
		backplane.publish(Envelope{Kind: EnvelopeSend, Key: clientID, Data: msg}, nil)
		return
	}
	h.sendLocal(clientID, msg)
}

func (h *Hub) sendLocal(clientID string, msg []byte) {
	h.mu.RLock()
	client, ok := h.clients[clientID]
	h.mu.RUnlock()
	if !ok {
		return
	}

	// client.trySend (not a bare `client.send <- msg`) is required here: this
	// call is not the whole loop in Broadcast, which stays under h.mu.RLock
	// for its entire duration (and so can never race removeClient's h.mu.Lock
	// map delete). Send releases h.mu right after the lookup above, so
	// without trySend's own c.mu-guarded closed check, a concurrent
	// removeClient for this same client could close client.send between the
	// lookup and the send below.
	client.trySend(msg)
}

// Disconnect closes one connected client from the server side. The client's
// read pump performs the normal removal, presence cleanup, and leave callback,
// so forced disconnects have the same lifecycle semantics as peer closes.
// It returns false when the client is no longer connected.
func (h *Hub) Disconnect(clientID, reason string) bool {
	return h.disconnect(clientID, websocket.ClosePolicyViolation, reason)
}

// DisconnectWithCode is Disconnect with a caller-chosen WebSocket close code,
// so a browser client can tell why the server closed it (CloseEvent.code).
// Applications use the private range 4000 to 4999; 3000 to 3999 is for
// registered libraries. A code outside 1000, 1001, 1008, 1011 and 3000 to 4999
// is replaced by 1008 (policy violation). The reason is cut to the 123 bytes a
// close frame can carry, at a UTF-8 boundary. It returns false when the client
// is no longer connected.
//
// The call writes the close frame itself and can wait for an in-flight write
// up to the hub's write timeout, so do not call it while holding a lock that
// handlers need.
func (h *Hub) DisconnectWithCode(clientID string, code int, reason string) bool {
	return h.disconnect(clientID, normalizeCloseCode(code), reason)
}

// maxCloseReason is the longest reason a close frame carries: a control frame
// payload is at most 125 bytes, and the code takes two.
const maxCloseReason = 123

func normalizeCloseCode(code int) int {
	switch {
	case code == websocket.CloseNormalClosure, code == websocket.CloseGoingAway,
		code == websocket.ClosePolicyViolation, code == websocket.CloseInternalServerErr:
		return code
	case code >= 3000 && code <= 4999:
		return code
	}
	return websocket.ClosePolicyViolation
}

func truncateCloseReason(reason string) string {
	if len(reason) <= maxCloseReason {
		return reason
	}
	cut := maxCloseReason
	for cut > 0 && reason[cut]&0xC0 == 0x80 { // do not split a UTF-8 sequence
		cut--
	}
	return reason[:cut]
}

func (h *Hub) disconnect(clientID string, code int, reason string) bool {
	h.mu.RLock()
	client, ok := h.clients[clientID]
	h.mu.RUnlock()
	if !ok {
		return false
	}
	if reason == "" {
		reason = "disconnected by server"
	}
	client.mu.Lock()
	if client.closed {
		client.mu.Unlock()
		return false
	}
	if client.disconnect.Reason == "" {
		client.disconnect = DisconnectEvent{Reason: "server", AppReason: reason}
	}
	client.mu.Unlock()

	// writePump is the sole normal writer and the sole owner of the
	// connection write deadline. Gorilla permits WriteControl and Close to
	// run concurrently with every other connection method. In particular,
	// do not hold client.mu here: WriteControl can wait for an in-flight
	// normal write until its deadline, while client.mu must remain available
	// to the non-blocking trySend and channel-close lifecycle.
	_ = client.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, truncateCloseReason(reason)), time.Now().Add(writeWait))
	_ = client.conn.Close()
	return true
}

// encodeMessage serializes a hub Message into a single JSON byte slice.
//
// The event and envelope are appended directly into one pre-sized buffer, and
// a single json.Encoder writes the data value into that same buffer. The event
// string escaping mirrors encoding/json's default HTML-safe escaping. A
// top-level null data value is omitted, as it was by the original wire encoder.
func encodeMessage(event string, data any) ([]byte, error) {
	capacity := 32 + len(event)*6
	switch value := data.(type) {
	case nil:
	case string:
		capacity += 2 + len(value)*6
	case []byte:
		capacity += 2 + (len(value)+2)/3*4
	case json.RawMessage:
		capacity += len(value)
	default:
		capacity += 64
	}

	encoded := make([]byte, 0, capacity)
	encoded = append(encoded, `{"event":`...)
	encoded = appendJSONString(encoded, event)
	buf := bytes.NewBuffer(encoded)
	dataFieldStart := buf.Len()
	buf.WriteString(`,"data":`)
	dataStart := buf.Len()
	encoder := json.NewEncoder(buf)
	if err := encoder.Encode(data); err != nil {
		return nil, err
	}
	dataEnd := buf.Len() - 1 // Encode appends a newline.
	if dataEnd-dataStart == len("null") && bytes.Equal(buf.Bytes()[dataStart:dataEnd], []byte("null")) {
		buf.Truncate(dataFieldStart)
	} else {
		buf.Truncate(dataEnd)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// jsonReplacement is what encoding/json writes for a byte that is not UTF-8:
// an escape before Go 1.27, and the replacement character itself since then.
var jsonReplacement = func() string {
	quoted, _ := json.Marshal("\xff")
	return string(bytes.Trim(quoted, `"`))
}()

// appendJSONString appends a string using encoding/json's default escaping.
func appendJSONString(dst []byte, value string) []byte {
	const hexDigits = "0123456789abcdef"

	dst = append(dst, '"')
	for i := 0; i < len(value); {
		c := value[i]
		if c < utf8.RuneSelf {
			switch c {
			case '"', '\\':
				dst = append(dst, '\\', c)
			case '\b':
				dst = append(dst, '\\', 'b')
			case '\f':
				dst = append(dst, '\\', 'f')
			case '\n':
				dst = append(dst, '\\', 'n')
			case '\r':
				dst = append(dst, '\\', 'r')
			case '\t':
				dst = append(dst, '\\', 't')
			case '<':
				dst = append(dst, '\\', 'u', '0', '0', '3', 'c')
			case '>':
				dst = append(dst, '\\', 'u', '0', '0', '3', 'e')
			case '&':
				dst = append(dst, '\\', 'u', '0', '0', '2', '6')
			default:
				if c < 0x20 {
					dst = append(dst, '\\', 'u', '0', '0', hexDigits[c>>4], hexDigits[c&0x0f])
				} else {
					dst = append(dst, c)
				}
			}
			i++
			continue
		}

		r, size := utf8.DecodeRuneInString(value[i:])
		switch {
		case r == utf8.RuneError && size == 1:
			dst = append(dst, jsonReplacement...)
			i++
		case r == 0x2028:
			dst = append(dst, '\\', 'u', '2', '0', '2', '8')
			i += size
		case r == 0x2029:
			dst = append(dst, '\\', 'u', '2', '0', '2', '9')
			i += size
		default:
			dst = append(dst, value[i:i+size]...)
			i += size
		}
	}
	return append(dst, '"')
}

// Presence returns the hub's presence tracker.
func (h *Hub) Presence() *Presence {
	return h.presence
}

// ClientCount returns the number of connected clients.
func (h *Hub) ClientCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

// DropStats returns the total messages this hub has lost to full client send
// buffers, over the whole life of the hub. Departed clients stay counted.
//
// Scrape this value to alarm on silent message loss. A rising Text count means
// at least one consumer cannot keep up with the broadcast rate.
func (h *Hub) DropStats() DropStats {
	return DropStats{
		Text:   h.textDropped.Load(),
		Binary: h.binaryDropped.Load(),
	}
}

// ClientDropStats returns the drop counts for every connected client, keyed by
// client ID. The totals from DropStats are usually larger, because they also
// carry the drops of clients that have since disconnected.
func (h *Hub) ClientDropStats() map[string]DropStats {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make(map[string]DropStats, len(h.clients))
	for id, client := range h.clients {
		out[id] = client.DropStats()
	}
	return out
}

// Name returns the hub name.
func (h *Hub) Name() string {
	return h.name
}

func cloneConnectionMetadata(metadata ConnectionMetadata) ConnectionMetadata {
	if len(metadata) == 0 {
		return nil
	}
	clone := make(ConnectionMetadata, len(metadata))
	for key, value := range metadata {
		clone[key] = value
	}
	return clone
}

// ServeHTTP handles WebSocket upgrade requests.
// Mount at: mux.Handle("/gosx/hub/{name}", hub)
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.ServeHTTPWithMetadata(w, r, nil)
}

// ServeHTTPWithMetadata handles a WebSocket upgrade and associates the
// server-supplied metadata with the accepted connection. The metadata is
// cloned before the client is registered, so callers may safely reuse or
// discard their input map after this method returns. The metadata is
// installed before welcome, sync bootstrap, latch replay, and join handlers
// run. It is never serialized to the connected peer.
//
//	Mount at: mux.Handle("/gosx/hub/{name}", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
//		hub.ServeHTTPWithMetadata(w, r, metadata)
//	}))
func (h *Hub) ServeHTTPWithMetadata(w http.ResponseWriter, r *http.Request, metadata ConnectionMetadata) {
	policy, err := h.SlowClient.normalized()
	if err != nil {
		h.warnInvalidSlowClient(time.Now())
		h.observeConcurrent(func(o Observer) { o.Rejected(h, RejectedOther) })
		http.Error(w, "invalid hub policy", http.StatusServiceUnavailable)
		return
	}
	if !h.reserveClientSlot() {
		h.mu.RLock()
		reason := RejectedCapacity
		body := "hub full"
		if h.closing {
			reason = RejectedClosed
			body = "hub closing"
		}
		h.mu.RUnlock()
		h.observeConcurrent(func(o Observer) { o.Rejected(h, reason) })
		http.Error(w, body, http.StatusServiceUnavailable)
		return
	}
	reserved := true
	defer func() {
		if reserved {
			h.releaseClientSlot()
		}
	}()

	connectionUpgrader := upgrader
	if check := h.CheckOrigin; check != nil {
		require := h.RequireOrigin
		connectionUpgrader.CheckOrigin = func(r *http.Request) bool {
			if require && r.Header.Get("Origin") == "" {
				return false
			}
			return check(r)
		}
	} else if h.RequireOrigin {
		connectionUpgrader.CheckOrigin = func(r *http.Request) bool { return sameOrigin(r, true) }
	}
	connectionUpgrader.EnableCompression = h.EnableCompression
	originRejected := false
	checkOrigin := connectionUpgrader.CheckOrigin
	if checkOrigin != nil && h.observers.Load() != nil {
		connectionUpgrader.CheckOrigin = func(r *http.Request) bool {
			accepted := checkOrigin(r)
			originRejected = !accepted
			return accepted
		}
	}
	conn, err := connectionUpgrader.Upgrade(w, r, nil)
	if err != nil {
		reason := RejectedUpgrade
		if originRejected {
			reason = RejectedOrigin
		}
		h.observe(func(o Observer) { o.Rejected(h, reason) })
		log.Printf("[hub/%s] upgrade error: %v", h.name, err)
		return
	}
	if h.EnableCompression {
		if err := conn.SetCompressionLevel(h.resolvedCompressionLevel()); err != nil {
			// SetCompressionLevel only rejects an out-of-range level, which
			// resolvedCompressionLevel already guards against. Treat a
			// rejection as non-fatal: the connection still works, just
			// uncompressed or at gorilla's own default.
			log.Printf("[hub/%s] compression level error: %v", h.name, err)
		}
	}
	if err := conn.SetReadDeadline(time.Now().Add(readWait)); err != nil {
		h.observe(func(o Observer) { o.Rejected(h, RejectedUpgrade) })
		log.Printf("[hub/%s] set read deadline error: %v", h.name, err)
		conn.Close()
		return
	}
	clientID := generateClientID(h.name)
	transport, err := h.transport(policy)
	if err != nil {
		h.observe(func(o Observer) { o.Rejected(h, RejectedOther) })
		log.Print("[gosx hub] connection refused; class=entropy_unavailable")
		_ = conn.Close()
		return
	}
	client := &Client{
		ID:           clientID,
		Hub:          h,
		metadata:     cloneConnectionMetadata(metadata),
		conn:         conn,
		send:         make(chan []byte, 256),
		binarySend:   make(chan []byte, 256),
		snapshotWake: make(chan struct{}, 1),
		syncStates:   newPeerSyncState(),
		transport:    transport,
	}
	conn.SetPongHandler(func(payload string) error {
		client.observePong(payload)
		// Any valid pong retains the existing connection liveness behavior.
		return conn.SetReadDeadline(time.Now().Add(readWait))
	})

	// The read limit is per connection, so a client that may not push CRDT
	// sync keeps the small frame allowance. See readLimitFor.
	conn.SetReadLimit(h.readLimitFor(client))

	// Queue the welcome before publishing the client or invoking observers:
	// observers may fill the send queue, and the writer pump that drains it
	// only starts at the end of this function.
	welcome, _ := json.Marshal(Message{
		Event: "__welcome",
		Data:  mustMarshal(map[string]string{"clientId": clientID}),
	})
	client.queuedSendBytes.Add(int64(len(welcome)))
	client.send <- welcome

	// Register the client and convert its in-flight capacity reservation into
	// a live slot under the same lock.
	h.mu.Lock()
	h.pendingClients--
	if h.closing {
		finish := h.finishCloseLocked()
		h.mu.Unlock()
		reserved = false
		_ = conn.Close()
		h.observeConcurrent(func(o Observer) { o.Rejected(h, RejectedClosed) })
		if finish {
			h.finishClose()
		}
		return
	}
	h.clients[clientID] = client
	h.pumps += 2
	h.mu.Unlock()
	reserved = false

	// Track presence
	h.presence.add(clientID)
	if c := h.cluster.Load(); c != nil {
		c.markPresence()
	}
	h.observe(func(o Observer) { o.ClientConnected(h, client, r) })

	h.initClientSync(client)

	// Replay latched payloads to this client so it sees current state
	// for any topic declared via Latch. Topic ordering doesn't matter —
	// latched topics are independent of each other.
	//
	// Snapshot latched payload pointers under the read lock; send them
	// after unlocking. Matches Broadcast's non-blocking-send pattern so
	// a slow consumer can't deadlock the join path while holding
	// latchedMu.
	h.latchedMu.RLock()
	payloads := make([][]byte, 0, len(h.latched))
	for _, payload := range h.latched {
		if payload == nil {
			continue // declared but never broadcast
		}
		payloads = append(payloads, payload)
	}
	h.latchedMu.RUnlock()

	for _, payload := range payloads {
		// trySend counts a full buffer as a drop. Latch replay follows the
		// same rule as Broadcast: never block the join path.
		client.trySend(payload)
	}

	// Fire join handler (may broadcast to all clients including this one)
	h.mu.RLock()
	handler, ok := h.handlers["join"]
	h.mu.RUnlock()
	if ok {
		h.invokeHandler(handler, &Context{
			Client: client,
			Hub:    h,
			Event:  "join",
		})
	}

	log.Printf("[hub/%s] client %s connected (%d total)", h.name, clientID, h.ClientCount())

	// Start read/write pumps
	go client.writePump()
	go client.readPump()
}

func (h *Hub) reserveClientSlot() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closing {
		return false
	}
	if h.MaxClients > 0 && len(h.clients)+h.pendingClients >= h.MaxClients {
		return false
	}
	h.pendingClients++
	h.served = true
	return true
}

func (h *Hub) releaseClientSlot() {
	h.mu.Lock()
	h.pendingClients--
	finish := h.finishCloseLocked()
	h.mu.Unlock()
	if finish {
		h.finishClose()
	}
}

func (c *Client) allowInboundMessage(now time.Time) bool {
	rate := c.Hub.MaxMessagesPerSecond
	if rate <= 0 {
		return true
	}
	burst := c.Hub.MaxMessageBurst
	if burst <= 0 {
		burst = rate * 2
	}
	if c.messageLast.IsZero() {
		c.messageTokens = float64(burst)
		c.messageLast = now
	} else {
		elapsed := now.Sub(c.messageLast).Seconds()
		if elapsed > 0 {
			c.messageTokens += elapsed * float64(rate)
			if c.messageTokens > float64(burst) {
				c.messageTokens = float64(burst)
			}
			c.messageLast = now
		}
	}
	if c.messageTokens < 1 {
		return false
	}
	c.messageTokens--
	return true
}

func (c *Client) readPump() {
	defer c.Hub.pumpFinished()
	defer func() {
		c.Hub.removeClient(c)
		c.conn.Close()
	}()
	// Defense in depth: invokeHandler already recovers every handler call
	// below, but this outer recover keeps a panic anywhere else in the loop
	// (a future change, a third-party dependency) from crashing the process
	// too — readPump runs on its own goroutine, so an unrecovered panic here
	// is not a per-connection failure, it is a whole-server outage.
	defer func() {
		if r := recover(); r != nil {
			c.setDisconnectReason("panic", "")
			log.Printf("[hub/%s] recovered panic in readPump (client=%q): %v\n%s", c.Hub.name, c.ID, r, debug.Stack())
		}
	}()

	for {
		if err := c.conn.SetReadDeadline(time.Now().Add(readWait)); err != nil {
			c.setDisconnectReason("read_error", "")
			break
		}
		msgType, data, err := c.conn.ReadMessage()
		if err != nil {
			reason := readDisconnectReason(err)
			c.setDisconnectReason(reason, "")
			if reason != "peer_closed" {
				// A CloseError includes peer-controlled close text. Diagnostics
				// keep only the fixed transport class, never the raw error.
				log.Printf("[gosx hub] read failed (%s)", reason)
			}
			break
		}
		c.Hub.observeMessage(c, TrafficEvent{Direction: Inbound, Binary: msgType == websocket.BinaryMessage, Bytes: len(data), QueueDepth: -1})
		if !c.allowInboundMessage(time.Now()) {
			c.setDisconnectReason("rate_limited", "")
			c.Hub.observe(func(o Observer) { o.MessageRejected(c.Hub, c, MessageRateLimited) })
			log.Printf("[hub/%s] client %s exceeded inbound message rate", c.Hub.name, c.ID)
			break
		}

		if msgType == websocket.BinaryMessage {
			c.Hub.handleBinaryMessage(c, data)
			continue
		}

		var msg Message
		if err := json.Unmarshal(data, &msg); err != nil {
			c.Hub.observe(func(o Observer) { o.MessageRejected(c.Hub, c, MessageMalformed) })
			continue
		}

		// "join" and "leave" are server lifecycle callbacks, fired only by
		// connection setup and teardown. A client sending them must not be
		// able to re-invoke those handlers for its live connection.
		if msg.Event == "join" || msg.Event == "leave" {
			continue
		}

		c.Hub.mu.RLock()
		handler, ok := c.Hub.handlers[msg.Event]
		c.Hub.mu.RUnlock()

		if ok {
			c.Hub.invokeHandler(handler, &Context{
				Client: c,
				Hub:    c.Hub,
				Event:  msg.Event,
				Data:   msg.Data,
			})
		}
	}
}

func (c *Client) writePump() {
	defer c.Hub.pumpFinished()
	// writePump runs on its own goroutine and calls no hub-registered
	// handler, but the same whole-process-crash risk applies to any panic
	// here (see readPump's matching recover), so it gets the same boundary.
	defer func() {
		if r := recover(); r != nil {
			c.setDisconnectReason("panic", "")
			log.Printf("[hub/%s] recovered panic in writePump (client=%q): %v\n%s", c.Hub.name, c.ID, r, debug.Stack())
		}
	}()
	var ticks <-chan time.Time
	var stop func()
	if c.transport == nil {
		ticker := time.NewTicker(pingPeriod)
		ticks, stop = ticker.C, ticker.Stop
	} else {
		s := c.transport
		now := s.clock.Now().Monotonic
		s.nextPing, s.lastCheck = after(now, pingPeriod), now
		ticker := s.clock.NewTicker(s.interval())
		ticks, stop = ticker.C(), ticker.Stop
	}
	defer func() {
		stop()
		c.conn.Close()
	}()

	preferSnapshot := false
	for {
		frame := c.nextOutbound(ticks, preferSnapshot)
		if frame.kind != 0 && !frame.snapshot {
			c.releaseQueuedSendBytes(frame.payload)
		}
		if frame.kind != 0 {
			c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if frame.closed {
				_ = c.conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))
				return
			}
			if err := c.conn.WriteMessage(frame.kind, frame.payload); err != nil {
				c.setDisconnectReason("write_error", "")
				return
			}
			c.Hub.observeMessage(c, TrafficEvent{Direction: Outbound, Binary: frame.kind == websocket.BinaryMessage, Snapshot: frame.snapshot, Bytes: len(frame.payload), QueueDepth: -1, Written: true})
			preferSnapshot = !frame.snapshot
			continue
		}
		var payload []byte
		if c.transport != nil {
			now := c.transport.clock.Now().Monotonic
			if c.slowClient(now) {
				c.setDisconnectReason("slow_client", "")
				return
			}
			if !c.transport.pingDue(now) {
				continue
			}
			if c.Hub.observers.Load() != nil {
				ping := c.startPing(now)
				payload = ping[:]
			} else {
				c.abandonPing(false)
			}
		}
		c.conn.SetWriteDeadline(time.Now().Add(writeWait))
		err := c.conn.WriteMessage(websocket.PingMessage, payload)
		if err != nil {
			c.abandonPing(false)
			c.setDisconnectReason("write_error", "")
			return
		}
	}
}

func (h *Hub) removeClient(c *Client) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	// Senders use c.mu too, so no send can race these channel closes.
	c.closed = true
	c.snapshot = nil
	disconnect := c.disconnect
	if disconnect.Reason == "" {
		disconnect.Reason = "other"
	}
	close(c.send)
	close(c.binarySend)
	c.drainQueuedSendBytes(c.send)
	c.drainQueuedSendBytes(c.binarySend)
	c.mu.Unlock()
	c.abandonPing(disconnect.Reason == "read_timeout")
	h.mu.Lock()
	delete(h.clients, c.ID)
	handler, ok := h.handlers["leave"]
	h.mu.Unlock()

	h.presence.remove(c.ID)
	if backplane := h.cluster.Load(); backplane != nil {
		backplane.markPresence()
	}

	// Fire leave handler
	if ok {
		h.invokeHandler(handler, &Context{
			Client: c,
			Hub:    h,
			Event:  "leave",
		})
	}
	h.observe(func(o Observer) { o.ClientDisconnected(h, c, disconnect) })

	log.Printf("[hub/%s] client %s disconnected (%d remaining)", h.name, c.ID, h.ClientCount())
}

// Presence methods

func (p *Presence) add(clientID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.members[clientID] = &ClientInfo{
		ID:       clientID,
		JoinedAt: time.Now(),
	}
}

func (p *Presence) remove(clientID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.members, clientID)
}

// Count returns the number of present members on all nodes.
func (p *Presence) Count() int {
	p.mu.RLock()
	defer p.mu.RUnlock()
	count := len(p.members)
	now := time.Now()
	for _, r := range p.remote {
		if now.Before(r.expires) {
			count += len(r.members)
		}
	}
	return count
}

// List returns all present members.
func (p *Presence) List() []*ClientInfo {
	p.mu.RLock()
	defer p.mu.RUnlock()
	result := make([]*ClientInfo, 0, len(p.members))
	for _, m := range p.members {
		result = append(result, m)
	}
	now := time.Now()
	for _, r := range p.remote {
		if now.Before(r.expires) {
			for _, m := range r.members {
				result = append(result, &m)
			}
		}
	}
	return result
}

func mustMarshal(v any) json.RawMessage {
	data, _ := json.Marshal(v)
	return data
}
