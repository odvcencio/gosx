package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type writeGateConn struct {
	net.Conn
	blocked sync.Once
	release sync.Once
	active  chan struct{}
	entered chan struct{}
	unblock chan struct{}
}

func newWriteGateConn(conn net.Conn) *writeGateConn {
	return &writeGateConn{
		Conn:    conn,
		active:  make(chan struct{}),
		entered: make(chan struct{}),
		unblock: make(chan struct{}),
	}
}

func (c *writeGateConn) blockWrites()   { c.blocked.Do(func() { close(c.active) }) }
func (c *writeGateConn) releaseWrites() { c.release.Do(func() { close(c.unblock) }) }

func (c *writeGateConn) Write(payload []byte) (int, error) {
	select {
	case <-c.active:
		select {
		case <-c.entered:
		default:
			close(c.entered)
		}
		<-c.unblock
	default:
	}
	return c.Conn.Write(payload)
}

type writeGateListener struct {
	net.Listener
	accepted chan *writeGateConn
}

func (l *writeGateListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	gated := newWriteGateConn(conn)
	select {
	case l.accepted <- gated:
	default:
	}
	return gated, nil
}

func readUntilEvent(t *testing.T, conn *websocket.Conn, event string) Message {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatalf("set read deadline: %v", err)
	}
	for {
		var msg Message
		if err := conn.ReadJSON(&msg); err != nil {
			t.Fatalf("read %s: %v", event, err)
		}
		if msg.Event == event {
			return msg
		}
	}
}

func TestHubBasic(t *testing.T) {
	h := New("test")
	if h.Name() != "test" {
		t.Fatal("wrong name")
	}
	if h.ClientCount() != 0 {
		t.Fatal("expected 0 clients")
	}
}

func TestHubDisconnectRunsNormalLifecycle(t *testing.T) {
	h := New("disconnect")
	left := make(chan string, 1)
	h.On("leave", func(ctx *Context) { left <- ctx.Client.ID })
	server := httptest.NewServer(h)
	defer server.Close()

	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	welcome := readUntilEvent(t, conn, "__welcome")
	var identity struct {
		ClientID string `json:"clientId"`
	}
	if err := json.Unmarshal(welcome.Data, &identity); err != nil {
		t.Fatalf("decode welcome: %v", err)
	}
	if !h.Disconnect(identity.ClientID, "access revoked") {
		t.Fatal("expected connected client to be disconnected")
	}
	if _, _, err := conn.ReadMessage(); err == nil {
		t.Fatal("expected peer connection to close")
	}
	select {
	case clientID := <-left:
		if clientID != identity.ClientID {
			t.Fatalf("leave client = %q, want %q", clientID, identity.ClientID)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("leave callback did not run")
	}
	if h.ClientCount() != 0 || h.Presence().Count() != 0 {
		t.Fatalf("forced disconnect leaked client or presence: clients=%d presence=%d", h.ClientCount(), h.Presence().Count())
	}
	if h.Disconnect(identity.ClientID, "again") {
		t.Fatal("second disconnect should report missing client")
	}
}

func TestHubDisconnectConcurrentWithBroadcast(t *testing.T) {
	h := New("disconnect-broadcast")
	server := httptest.NewServer(h)
	defer server.Close()

	const peers = 8
	connections := make([]*websocket.Conn, peers)
	identities := make([]string, peers)
	for i := range connections {
		conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
		if err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
		connections[i] = conn
		defer conn.Close()
		welcome := readUntilEvent(t, conn, "__welcome")
		var identity struct {
			ClientID string `json:"clientId"`
		}
		if err := json.Unmarshal(welcome.Data, &identity); err != nil {
			t.Fatalf("decode welcome %d: %v", i, err)
		}
		identities[i] = identity.ClientID
	}

	// Prove every write pump is active before the concurrent stress begins.
	h.Broadcast("state", map[string]int{"sequence": -1})
	for _, conn := range connections {
		readUntilEvent(t, conn, "state")
	}

	started := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		close(started)
		for sequence := 0; sequence < 20_000; sequence++ {
			h.Broadcast("state", map[string]int{"sequence": sequence})
		}
	}()
	<-started
	var disconnects sync.WaitGroup
	for _, clientID := range identities {
		disconnects.Add(1)
		go func(clientID string) {
			defer disconnects.Done()
			if !h.Disconnect(clientID, "replaced") {
				t.Errorf("expected client %s to be disconnected", clientID)
			}
		}(clientID)
	}
	disconnects.Wait()
	<-done

	deadline := time.Now().Add(2 * time.Second)
	for h.ClientCount() != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if h.ClientCount() != 0 {
		t.Fatal("forced disconnect did not complete during broadcast")
	}
}

func TestHubSlowWriterDoesNotBlockBroadcastDuringDisconnect(t *testing.T) {
	h := New("slow-writer")
	listener := &writeGateListener{accepted: make(chan *writeGateConn, 1)}
	server := httptest.NewUnstartedServer(h)
	listener.Listener = server.Listener
	server.Listener = listener
	server.Start()
	defer server.Close()

	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	serverConn := <-listener.accepted
	defer serverConn.releaseWrites()
	welcome := readUntilEvent(t, conn, "__welcome")
	var identity struct {
		ClientID string `json:"clientId"`
	}
	if err := json.Unmarshal(welcome.Data, &identity); err != nil {
		t.Fatal(err)
	}

	serverConn.blockWrites()
	h.Send(identity.ClientID, "blocked", strings.Repeat("x", 1024))
	select {
	case <-serverConn.entered:
	case <-time.After(time.Second):
		t.Fatal("write pump did not enter the deterministic transport gate")
	}

	disconnected := make(chan bool, 1)
	go func() { disconnected <- h.Disconnect(identity.ClientID, "replaced") }()
	select {
	case <-disconnected:
		t.Fatal("Disconnect returned while its close control was gated behind the normal writer")
	case <-time.After(25 * time.Millisecond):
	}

	broadcast := make(chan struct{})
	go func() {
		h.Broadcast("state", map[string]int{"sequence": 1})
		close(broadcast)
	}()
	select {
	case <-broadcast:
	case <-time.After(250 * time.Millisecond):
		t.Fatal("slow writer or pending Disconnect blocked hub broadcast")
	}

	serverConn.releaseWrites()
	select {
	case ok := <-disconnected:
		if !ok {
			t.Fatal("connected client was not disconnected")
		}
	case <-time.After(time.Second):
		t.Fatal("Disconnect did not finish after releasing the transport")
	}
}

func TestHubState(t *testing.T) {
	h := New("test")
	h.SetState("count", 42)

	val, ok := h.GetState("count")
	if !ok {
		t.Fatal("expected state")
	}
	if val.(int) != 42 {
		t.Fatalf("expected 42, got %v", val)
	}
}

func TestHubPresence(t *testing.T) {
	h := New("test")
	h.presence.add("client-1")
	h.presence.add("client-2")

	if h.presence.Count() != 2 {
		t.Fatalf("expected 2 members, got %d", h.presence.Count())
	}

	h.presence.remove("client-1")
	if h.presence.Count() != 1 {
		t.Fatalf("expected 1 member after remove, got %d", h.presence.Count())
	}

	list := h.presence.List()
	if len(list) != 1 || list[0].ID != "client-2" {
		t.Fatalf("expected client-2 in list, got %+v", list)
	}
}

func TestHubWebSocket(t *testing.T) {
	h := New("chat")

	var mu sync.Mutex
	var received []string

	h.On("join", func(ctx *Context) {
		h.Broadcast("memberJoined", map[string]string{"id": ctx.Client.ID})
	})

	h.On("message", func(ctx *Context) {
		var text string
		json.Unmarshal(ctx.Data, &text)
		mu.Lock()
		received = append(received, text)
		mu.Unlock()
		h.Broadcast("newMessage", text)
	})

	// Start test server
	server := httptest.NewServer(h)
	defer server.Close()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")

	// Connect two clients
	c1, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	defer c1.Close()

	c2, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
	if err != nil {
		t.Fatalf("dial c2: %v", err)
	}
	defer c2.Close()

	// Wait for connections to register
	time.Sleep(100 * time.Millisecond)

	if h.ClientCount() != 2 {
		t.Fatalf("expected 2 clients, got %d", h.ClientCount())
	}

	// Read welcome message without assuming it beats every broadcast after both joins.
	msg := readUntilEvent(t, c1, "__welcome")
	if msg.Event != "__welcome" {
		t.Fatalf("expected __welcome, got %s", msg.Event)
	}
	t.Logf("Client 1 welcome: %s", msg.Data)

	// Client 1 sends a message
	c1.WriteJSON(Message{Event: "message", Data: mustMarshal("hello from c1")})
	time.Sleep(50 * time.Millisecond)

	mu.Lock()
	if len(received) != 1 || received[0] != "hello from c1" {
		t.Fatalf("expected [hello from c1], got %v", received)
	}
	mu.Unlock()

	t.Logf("Hub test passed: 2 clients, message sent and received")
}

func TestHubOriginCheck(t *testing.T) {
	h := New("secure")
	server := httptest.NewServer(h)
	defer server.Close()

	// Cross-origin request should be rejected (default check)
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	header := http.Header{"Origin": []string{"http://evil.com"}}
	_, _, err := websocket.DefaultDialer.Dial(wsURL, header)
	if err == nil {
		t.Fatal("expected cross-origin rejection")
	}
}

func TestHubRequireOriginRejectsMissingAndAcceptsSameOrigin(t *testing.T) {
	h := New("browser-only")
	h.RequireOrigin = true
	server := httptest.NewServer(h)
	defer server.Close()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	if conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil); err == nil {
		conn.Close()
		t.Fatal("expected browser-only hub to reject a missing Origin")
	}

	header := http.Header{"Origin": []string{server.URL}}
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, header)
	if err != nil {
		t.Fatalf("same-origin dial: %v", err)
	}
	conn.Close()
}

func TestHubInboundMessageRateClosesFloodingClient(t *testing.T) {
	h := New("rate-limited")
	h.MaxMessagesPerSecond = 1
	h.MaxMessageBurst = 1
	handled := make(chan struct{}, 2)
	h.On("message", func(ctx *Context) { handled <- struct{}{} })
	server := httptest.NewServer(h)
	defer server.Close()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	readUntilEvent(t, conn, "__welcome")

	if err := conn.WriteJSON(Message{Event: "message"}); err != nil {
		t.Fatalf("write first message: %v", err)
	}
	if err := conn.WriteJSON(Message{Event: "message"}); err != nil {
		t.Fatalf("write flooding message: %v", err)
	}
	select {
	case <-handled:
	case <-time.After(time.Second):
		t.Fatal("first message was not handled")
	}
	select {
	case <-handled:
		t.Fatal("message beyond configured burst reached the handler")
	case <-time.After(100 * time.Millisecond):
	}

	deadline := time.Now().Add(time.Second)
	for h.ClientCount() != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if got := h.ClientCount(); got != 0 {
		t.Fatalf("client count after inbound flood = %d, want 0", got)
	}
}

func TestHubMaxClients(t *testing.T) {
	h := New("limited")
	h.MaxClients = 2
	server := httptest.NewServer(h)
	defer server.Close()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	c1, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	defer c1.Close()
	c2, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial c2: %v", err)
	}
	defer c2.Close()

	time.Sleep(100 * time.Millisecond)

	// Third connection should fail
	_, _, err = websocket.DefaultDialer.Dial(wsURL, nil)
	if err == nil {
		t.Fatal("expected rejection when hub is full")
	}
}

func TestLatchReplaysLastBroadcastToLateJoiners(t *testing.T) {
	h := New("latch-test")
	srv := httptest.NewServer(h)
	defer srv.Close()

	h.Latch("theme")
	h.Broadcast("theme", map[string]any{"mode": "dark"})

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	c, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close()

	readUntilEvent(t, c, "__welcome")
	msg := readUntilEvent(t, c, "theme")

	var payload map[string]any
	if err := json.Unmarshal(msg.Data, &payload); err != nil {
		t.Fatalf("unmarshal theme payload: %v", err)
	}
	if payload["mode"] != "dark" {
		t.Fatalf("expected mode=dark, got %v", payload["mode"])
	}
}

func TestLatchOverwritesWithLatestBroadcast(t *testing.T) {
	h := New("latch-overwrite")
	srv := httptest.NewServer(h)
	defer srv.Close()

	h.Latch("theme")
	h.Broadcast("theme", map[string]any{"mode": "light"})
	h.Broadcast("theme", map[string]any{"mode": "dark"})

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	c, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close()

	readUntilEvent(t, c, "__welcome")
	msg := readUntilEvent(t, c, "theme")

	var payload map[string]any
	if err := json.Unmarshal(msg.Data, &payload); err != nil {
		t.Fatalf("unmarshal theme payload: %v", err)
	}
	if payload["mode"] != "dark" {
		t.Fatalf("expected mode=dark (latest broadcast), got %v", payload["mode"])
	}
}

func TestLatchPerTopicIsolation(t *testing.T) {
	h := New("latch-isolation")
	srv := httptest.NewServer(h)
	defer srv.Close()

	h.Latch("theme")
	h.Broadcast("chat", map[string]any{"msg": "hi"})
	h.Broadcast("theme", map[string]any{"mode": "dark"})

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	c, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close()

	readUntilEvent(t, c, "__welcome")

	if err := c.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatalf("set read deadline: %v", err)
	}
	var next Message
	if err := c.ReadJSON(&next); err != nil {
		t.Fatalf("read next: %v", err)
	}
	if next.Event != "theme" {
		t.Fatalf("expected next event after welcome to be theme (latched replay), got %q", next.Event)
	}

	var payload map[string]any
	if err := json.Unmarshal(next.Data, &payload); err != nil {
		t.Fatalf("unmarshal theme payload: %v", err)
	}
	if payload["mode"] != "dark" {
		t.Fatalf("expected mode=dark, got %v", payload["mode"])
	}
}

func TestLatchNoReplayWhenNotBroadcast(t *testing.T) {
	h := New("latch-empty")
	srv := httptest.NewServer(h)
	defer srv.Close()

	h.Latch("theme")

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	c, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close()

	readUntilEvent(t, c, "__welcome")

	if err := c.SetReadDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
		t.Fatalf("set deadline: %v", err)
	}
	var msg Message
	if err := c.ReadJSON(&msg); err == nil {
		t.Fatalf("expected no replay, got event %q", msg.Event)
	}
}

func TestHubBroadcast(t *testing.T) {
	h := New("broadcast")

	var broadcastCount int
	var mu sync.Mutex

	h.On("ping", func(ctx *Context) {
		mu.Lock()
		broadcastCount++
		mu.Unlock()
		h.Broadcast("pong", "ok")
	})

	server := httptest.NewServer(h)
	defer server.Close()
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")

	// Connect 3 clients
	clients := make([]*websocket.Conn, 3)
	for i := range clients {
		c, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
		if err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
		defer c.Close()
		clients[i] = c
	}

	time.Sleep(100 * time.Millisecond)

	if h.ClientCount() != 3 {
		t.Fatalf("expected 3 clients, got %d", h.ClientCount())
	}

	// Read welcome messages
	for _, c := range clients {
		readUntilEvent(t, c, "__welcome")
	}

	// Client 0 sends ping
	clients[0].WriteJSON(Message{Event: "ping"})
	time.Sleep(50 * time.Millisecond)

	mu.Lock()
	if broadcastCount != 1 {
		t.Fatalf("expected 1 ping handler call, got %d", broadcastCount)
	}
	mu.Unlock()

	t.Logf("Broadcast test passed: 3 clients, ping/pong")
}

// TestHubHandlerPanicRecovers proves the recover boundary in invokeHandler:
// a handler that panics must not crash the server — the panicking client's
// connection keeps working, a second unrelated client keeps working, and the
// panic reaches the log. Run this test against a build that reverts the
// invokeHandler wrapper and the whole `go test` process dies instead of
// failing the assertions below.
func TestHubHandlerPanicRecovers(t *testing.T) {
	h := New("panic-recovery")

	var pongs int32
	var mu sync.Mutex
	h.On("boom", func(ctx *Context) {
		panic("deliberate handler panic for TestHubHandlerPanicRecovers")
	})
	h.On("ping", func(ctx *Context) {
		mu.Lock()
		pongs++
		mu.Unlock()
		ctx.Client.trySend(mustMarshalMessage("pong", nil))
	})

	// log.SetOutput redirects the package-global logger, and a prior
	// subtest's server.Close() does not block until its clients'
	// readPump/writePump goroutines actually exit (net/http.Server.Close
	// closes the listener but explicitly does not wait for background
	// goroutines) — so a straggler from an earlier subtest, or this
	// test's own bystander client logging its own join/disconnect, can
	// still call log.Printf while this test reads the buffer below. A
	// bare bytes.Buffer has no locking, so that's a real, race-detector-
	// visible data race, not just a hypothetical one — this exact
	// scenario failed go-race-tests in CI before syncLogBuffer existed.
	// The mutex serializes every writer (mine and any straggler's), and
	// the strings.Contains assertions below only look for text unique to
	// this test's own panic, so stray unrelated log lines can't produce
	// a false pass.
	logBuf := &syncLogBuffer{}
	prevOutput := log.Writer()
	prevFlags := log.Flags()
	log.SetOutput(logBuf)
	log.SetFlags(0)
	t.Cleanup(func() {
		log.SetOutput(prevOutput)
		log.SetFlags(prevFlags)
	})

	server := httptest.NewServer(h)
	defer server.Close()
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")

	// The client that triggers the panic.
	panicker, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
	if err != nil {
		t.Fatalf("dial panicker: %v", err)
	}
	defer panicker.Close()
	readUntilEvent(t, panicker, "__welcome")

	// A second, unrelated client that must keep working after the panic.
	bystander, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{})
	if err != nil {
		t.Fatalf("dial bystander: %v", err)
	}
	defer bystander.Close()
	readUntilEvent(t, bystander, "__welcome")

	if h.ClientCount() != 2 {
		t.Fatalf("expected 2 clients before the panic, got %d", h.ClientCount())
	}

	panicker.WriteJSON(Message{Event: "boom"})
	time.Sleep(100 * time.Millisecond)

	// The panicking handler must not have taken its own connection down:
	// the same socket still answers a later, unrelated event.
	panicker.WriteJSON(Message{Event: "ping"})
	pong := readUntilEvent(t, panicker, "pong")
	if pong.Event != "pong" {
		t.Fatalf("expected pong on the panicker's own connection after recovery, got %+v", pong)
	}

	// The bystander's connection, and the hub as a whole, must still work.
	bystander.WriteJSON(Message{Event: "ping"})
	if pong := readUntilEvent(t, bystander, "pong"); pong.Event != "pong" {
		t.Fatalf("expected pong on the bystander connection, got %+v", pong)
	}

	mu.Lock()
	if pongs != 2 {
		t.Fatalf("expected 2 ping handler calls after the panic, got %d", pongs)
	}
	mu.Unlock()

	if h.ClientCount() != 2 {
		t.Fatalf("expected both clients still connected after the panic, got %d", h.ClientCount())
	}

	if !strings.Contains(logBuf.String(), "recovered panic") {
		t.Fatalf("expected the panic to be logged, got log output: %q", logBuf.String())
	}
	if !strings.Contains(logBuf.String(), "deliberate handler panic for TestHubHandlerPanicRecovers") {
		t.Fatalf("expected the panic message in the log, got: %q", logBuf.String())
	}
}

func mustMarshalMessage(event string, data any) []byte {
	msg, _ := json.Marshal(Message{Event: event, Data: mustMarshal(data)})
	return msg
}

// syncLogBuffer is a mutex-guarded io.Writer + String() sink for tests that
// redirect the package-global log output (log.SetOutput). The global
// logger has writers this package does not control — a straggler
// goroutine from an earlier subtest's not-yet-exited readPump/writePump
// (net/http.Server.Close does not wait for them), or a concurrent client
// in the same test — so a plain bytes.Buffer read from the test goroutine
// races with any of those writes. Every access here goes through the same
// mutex, so it stays race-free regardless of who else writes.
type syncLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type fillQueueOnConnectObserver struct {
	NoopObserver
}

func (fillQueueOnConnectObserver) ClientConnected(_ *Hub, c *Client, _ *http.Request) {
	// Fill the text queue to capacity with non-blocking sends.
	for i := 0; i < 512; i++ {
		c.trySend([]byte(`{"event":"fill"}`))
	}
}

func TestWelcomeQueuedBeforeConnectObserverFillsQueue(t *testing.T) {
	h := New("fillqueue")
	if _, err := h.UseObserver(fillQueueOnConnectObserver{}); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(h)
	defer server.Close()

	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	// The dial returning and the welcome arriving first prove the handshake
	// handler did not block on the observer-filled queue.
	if err := conn.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	var first Message
	if err := conn.ReadJSON(&first); err != nil {
		t.Fatalf("read first message: %v", err)
	}
	if first.Event != "__welcome" {
		t.Fatalf("first message = %q, want __welcome", first.Event)
	}

	closeDone := make(chan error, 1)
	go func() { closeDone <- h.Close(context.Background()) }()
	select {
	case err := <-closeDone:
		if err != nil {
			t.Fatalf("hub close: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("hub close did not complete")
	}
}

func TestClientCannotInvokeJoinOrLeaveHandlers(t *testing.T) {
	h := New("lifecycle")
	var joins, leaves atomic.Int32
	h.On("join", func(*Context) { joins.Add(1) })
	h.On("leave", func(*Context) { leaves.Add(1) })
	ponged := make(chan struct{}, 1)
	h.On("ping-custom", func(*Context) {
		select {
		case ponged <- struct{}{}:
		default:
		}
	})
	server := httptest.NewServer(h)
	defer server.Close()

	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	_ = readUntilEvent(t, conn, "__welcome")
	if got := joins.Load(); got != 1 {
		t.Fatalf("joins after connect = %d, want 1", got)
	}

	for _, event := range []string{"join", "leave", "ping-custom"} {
		payload, _ := json.Marshal(Message{Event: event})
		if err := conn.WriteMessage(websocket.TextMessage, payload); err != nil {
			t.Fatalf("write %s: %v", event, err)
		}
	}
	// The custom event proves the preceding lifecycle frames were dispatched
	// (in order) and ignored.
	select {
	case <-ponged:
	case <-time.After(2 * time.Second):
		t.Fatal("custom event was not dispatched")
	}
	if got := joins.Load(); got != 1 {
		t.Fatalf("client-sent join re-invoked the handler: joins = %d", got)
	}
	if got := leaves.Load(); got != 0 {
		t.Fatalf("client-sent leave invoked the handler while connected: leaves = %d", got)
	}

	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for leaves.Load() != 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := leaves.Load(); got != 1 {
		t.Fatalf("leaves after disconnect = %d, want exactly 1", got)
	}
	if got := joins.Load(); got != 1 {
		t.Fatalf("joins after disconnect = %d, want exactly 1", got)
	}
}
