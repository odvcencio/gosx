package bridge

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"m31labs.dev/gosx/client/runtime/wasm"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/hub"
)

// A GSXR frame that a server hub broadcasts as a binary WebSocket frame, once
// the browser host hands it to ApplyGSXRFrame (the __gosx_apply_gsxr_frame
// export), updates the shared signal an island reads and re-renders that
// island. This is the Go half of the hub-to-island path.
func TestGSXRHubBinaryFrameReachesIslandHandler(t *testing.T) {
	h := hub.New("gsxr-route")
	server := httptest.NewServer(h)
	t.Cleanup(server.Close)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	// The hub sends a JSON welcome first; it also proves the client is registered.
	if typ, _, err := conn.ReadMessage(); err != nil || typ != websocket.TextMessage {
		t.Fatalf("welcome frame: type=%d err=%v", typ, err)
	}

	b := New()
	reader := batchReaderProgram(1, false)
	if err := b.HydrateIsland("reader", reader.Name, `{}`, encodeDispatchProgram(t, reader), "json"); err != nil {
		t.Fatal(err)
	}
	var texts []string
	b.SetPatchMailboxCallback(func(id string, data []byte) {
		_, _, patches, err := wasm.DecodePatchMailbox(data)
		if err != nil || id != "reader" {
			t.Fatalf("mailbox: id=%s err=%v", id, err)
		}
		for _, p := range patches {
			if p.Kind == vm.PatchSetText {
				texts = append(texts, p.Text)
			}
		}
	})

	frame, err := EncodeGSXRFrame(1, 0, []GSXREntry{{Name: "$batch.0", Targets: GSXRTargetDOM, Value: vm.IntVal(42)}})
	if err != nil {
		t.Fatal(err)
	}
	if got := h.BroadcastBinary(frame); got != 1 {
		t.Fatalf("BroadcastBinary reached %d clients, want 1", got)
	}

	typ, payload, err := conn.ReadMessage()
	if err != nil || typ != websocket.BinaryMessage {
		t.Fatalf("binary frame: type=%d err=%v", typ, err)
	}
	if err := b.ApplyGSXRFrame(payload, NewSignalTable()); err != nil {
		t.Fatalf("ApplyGSXRFrame: %v", err)
	}
	if len(texts) != 1 || texts[0] != "42" {
		t.Fatalf("island handler saw texts %q, want [42]", texts)
	}
}
