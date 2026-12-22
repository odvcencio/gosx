package hub

// Single-process hub paths, with no backplane installed. Only functions that
// predate the backplane are used, so the file also runs against older code.

import (
	"io"
	"log"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func benchHubClients(h *Hub, n int) []*Client {
	clients := make([]*Client, n)
	for i := range clients {
		c := &Client{ID: strconv.Itoa(i), Hub: h, send: make(chan []byte, 4), binarySend: make(chan []byte, 4)}
		clients[i] = c
		h.clients[c.ID] = c
		h.presence.add(c.ID)
	}
	return clients
}

func benchLocalBroadcast(b *testing.B, latched bool) {
	h := New("bench")
	if latched {
		h.Latch("tick")
	}
	clients := benchHubClients(h, 64)
	var data any = 1
	b.ReportAllocs()
	for b.Loop() {
		h.Broadcast("tick", data)
		for _, c := range clients {
			c.releaseQueuedSendBytes(<-c.send)
		}
	}
}

func BenchmarkHubLocalBroadcast(b *testing.B)        { benchLocalBroadcast(b, false) }
func BenchmarkHubLocalBroadcastLatched(b *testing.B) { benchLocalBroadcast(b, true) }

// One iteration connects a client and reads the welcome and every latched
// message.
func BenchmarkHubLateJoinLatched(b *testing.B) {
	previous := log.Writer()
	log.SetOutput(io.Discard)
	defer log.SetOutput(previous)
	const topics = 16
	h := New("bench")
	for i := range topics {
		topic := "topic" + strconv.Itoa(i)
		h.Latch(topic)
		h.Broadcast(topic, strings.Repeat("x", 128))
	}
	server := httptest.NewServer(h)
	defer server.Close()
	url := "ws" + strings.TrimPrefix(server.URL, "http")
	b.ReportAllocs()
	for b.Loop() {
		conn, _, err := websocket.DefaultDialer.Dial(url, nil)
		if err != nil {
			b.Fatal(err)
		}
		for range topics + 1 {
			if _, _, err := conn.ReadMessage(); err != nil {
				b.Fatal(err)
			}
		}
		_ = conn.Close()
	}
}

func BenchmarkHubSharedState(b *testing.B) {
	h := New("bench")
	var value any = "value"
	b.ReportAllocs()
	for b.Loop() {
		h.SetState("key", value)
		if _, ok := h.GetState("key"); !ok {
			b.Fatal("missing state")
		}
	}
}

func BenchmarkHubPresence(b *testing.B) {
	h := New("bench")
	benchHubClients(h, 256)
	p := h.Presence()
	b.ReportAllocs()
	for b.Loop() {
		p.add("joining")
		if p.Count() != 257 || len(p.List()) != 257 {
			b.Fatal("wrong presence")
		}
		p.remove("joining")
	}
}
