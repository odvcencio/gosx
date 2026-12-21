package hub

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestHubSlimEncodeMessageMatchesPreviousWireFormat(t *testing.T) {
	type payload struct {
		Text string `json:"text"`
		HTML string `json:"html"`
	}
	var nilPointer *payload
	var nilMap map[string]string
	var nilSlice []int

	tests := []struct {
		name  string
		event string
		data  any
		want  string
	}{
		{name: "nil data omitted", event: "update", data: nil, want: `{"event":"update"}`},
		{name: "nil pointer omitted", event: "update", data: nilPointer, want: `{"event":"update"}`},
		{name: "nil map omitted", event: "update", data: nilMap, want: `{"event":"update"}`},
		{name: "nil slice omitted", event: "update", data: nilSlice, want: `{"event":"update"}`},
		{name: "raw null omitted", event: "update", data: json.RawMessage("null"), want: `{"event":"update"}`},
		{
			name:  "HTML and unicode escaping",
			event: `<>&`,
			data:  "<>&\u2028\u2029",
			want:  `{"event":"\u003c\u003e\u0026","data":"\u003c\u003e\u0026\u2028\u2029"}`,
		},
		{
			name:  "event quote slash control and invalid UTF-8 escaping",
			event: string([]byte{34, 92, 10, 60, 255}),
			data:  true,
		},
		{
			name:  "nested data and field ordering",
			event: "state",
			data: payload{
				Text: "quote: \\\" and slash: /",
				HTML: "<script>&</script>",
			},
		},
		{
			name:  "invalid UTF-8 replacement",
			event: string([]byte{'e', 0xff, 'v'}),
			data:  string([]byte{'d', 0xfe, 'a'}),
		},
		{
			name:  "raw JSON is compacted",
			event: "raw",
			data:  json.RawMessage(` { "b": 2, "a": "<" } `),
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			want := []byte(tt.want)
			if tt.want == "" {
				var err error
				want, err = legacySlimEncodeMessage(tt.event, tt.data)
				if err != nil {
					t.Fatalf("reference encode: %v", err)
				}
			}
			got, err := encodeMessage(tt.event, tt.data)
			if err != nil {
				t.Fatalf("encodeMessage: %v", err)
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("wire JSON mismatch:\n got: %s\nwant: %s", got, want)
			}
		})
	}

	if _, err := encodeMessage("unsupported", make(chan int)); err == nil {
		t.Fatal("encodeMessage accepted unsupported data")
	}
}

// legacySlimEncodeMessage is the prior multi-pass encoder, retained as a
// byte-for-byte oracle for cases where an explicit wire literal is not useful.
func legacySlimEncodeMessage(event string, data any) ([]byte, error) {
	payload, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	buf := make([]byte, 0, 16+len(event)+len(payload))
	buf = append(buf, `{"event":`...)
	eventJSON, err := json.Marshal(event)
	if err != nil {
		return nil, err
	}
	buf = append(buf, eventJSON...)
	if len(payload) > 0 && string(payload) != "null" {
		buf = append(buf, `,"data":`...)
		buf = append(buf, payload...)
	}
	buf = append(buf, '}')
	return buf, nil
}

func TestHubSlimFanoutConcurrentDisconnect(t *testing.T) {
	h := New("slim-fanout-disconnect")
	const clientCount = 48
	clients := make([]*Client, clientCount)
	h.mu.Lock()
	for i := range clients {
		client := newHubSlimTestClient(h, fmt.Sprintf("client-%d", i))
		clients[i] = client
		h.clients[client.ID] = client
	}
	h.mu.Unlock()

	start := make(chan struct{})
	var wg sync.WaitGroup
	for worker := 0; worker < 4; worker++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for i := 0; i < 200; i++ {
				h.fanout([]byte(`{"event":"race"}`), false, nil)
			}
		}()
	}
	for _, client := range clients {
		wg.Add(1)
		go func(client *Client) {
			defer wg.Done()
			<-start
			h.removeClient(client)
		}(client)
	}
	close(start)
	wg.Wait()

	if got := h.ClientCount(); got != 0 {
		t.Fatalf("clients remaining after concurrent disconnects: %d", got)
	}
}

func TestHubSlimFanoutPredicateCanReenterHub(t *testing.T) {
	h := New("slim-fanout-reentrant")
	client := newHubSlimTestClient(h, "reentrant-client")
	h.mu.Lock()
	h.clients[client.ID] = client
	h.mu.Unlock()

	done := make(chan struct{})
	go func() {
		h.BroadcastWhere("reentrant", map[string]bool{"ok": true}, func(c *Client) bool {
			h.removeClient(c)
			return true
		})
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("re-entrant predicate deadlocked while removing its client")
	}
	if got := h.ClientCount(); got != 0 {
		t.Fatalf("clients remaining after re-entrant disconnect: %d", got)
	}
}

func newHubSlimTestClient(h *Hub, id string) *Client {
	return &Client{
		ID:         id,
		Hub:        h,
		send:       make(chan []byte, 2),
		binarySend: make(chan []byte, 2),
	}
}

func BenchmarkHubSlimEncodeMessage(b *testing.B) {
	data := struct {
		Sequence int      `json:"sequence"`
		Topic    string   `json:"topic"`
		Items    []string `json:"items"`
	}{Sequence: 42, Topic: "updates", Items: []string{"one", "two", "three"}}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if _, err := encodeMessage("state:update", data); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkHubSlimBroadcastFanout(b *testing.B) {
	h := New("slim-fanout-benchmark")
	const clientCount = 64
	h.mu.Lock()
	for i := 0; i < clientCount; i++ {
		client := newHubSlimTestClient(h, fmt.Sprintf("client-%d", i))
		client.send = make(chan []byte)
		client.binarySend = make(chan []byte)
		h.clients[client.ID] = client
	}
	h.mu.Unlock()
	payload := []byte(`{"event":"state","data":{"sequence":42}}`)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		h.fanout(payload, false, nil)
	}
}
