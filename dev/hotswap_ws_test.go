package dev

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestWebSocketDeltaPushCompileLatencyAndInfo(t *testing.T) {
	dir := t.TempDir()
	call := 0
	s := &Server{
		Dir: dir,
		SelenaChange: func([]string) ([]SelenaUpdate, error) {
			call++
			fragB := "void main() { gl_FragColor = vec4(1.0); }"
			if call >= 2 {
				fragB = "void main() { gl_FragColor = vec4(0.2, 0.8, 0.4, 1.0); }"
			}
			return []SelenaUpdate{{
				Source: "materials/pack.sel",
				Materials: []map[string]any{
					{
						"material":       "MatA",
						"customFragment": "void main() { gl_FragColor = vec4(0.5); }",
						"shaderLayout":   map[string]any{"material": "MatA"},
					},
					{
						"material":       "MatB",
						"customFragment": fragB,
						"shaderLayout":   map[string]any{"material": "MatB"},
					},
				},
			}}, nil
		},
	}

	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/gosx/dev/ws"
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("WebSocket dial failed: %v", err)
	}
	if resp != nil {
		_ = resp.Body.Close()
	}
	defer conn.Close()

	readFrame := func() map[string]any {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		_, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("ReadMessage: %v", err)
		}
		var out map[string]any
		if err := json.Unmarshal(data, &out); err != nil {
			t.Fatalf("unmarshal WS frame: %v (%s)", err, string(data))
		}
		return out
	}

	hello := readFrame()
	if hello["event"] != "connected" {
		t.Fatalf("expected connected frame, got %+v", hello)
	}

	// First hot-swap sends both materials (initial baseline).
	s.emitChange([]string{filepath.Join(dir, "materials", "pack.sel")})
	f1 := readFrame()
	if f1["event"] != "selena" {
		t.Fatalf("expected selena frame, got %+v", f1)
	}
	d1 := f1["data"].(map[string]any)
	if len(d1["materials"].([]any)) != 2 {
		t.Fatalf("first swap expected 2 materials, got %v", d1["materials"])
	}
	if _, ok := d1["compileMs"].(float64); !ok {
		t.Fatalf("expected compileMs measurement in payload, got %+v", d1)
	}

	// Second hot-swap only modifies MatB -> delta push sends only MatB.
	s.emitChange([]string{filepath.Join(dir, "materials", "pack.sel")})
	f2 := readFrame()
	if f2["event"] != "selena" {
		t.Fatalf("expected second selena frame, got %+v", f2)
	}
	d2 := f2["data"].(map[string]any)
	if d2["delta"] != true {
		t.Fatalf("expected delta=true on partial material change, got %+v", d2)
	}
	mats2 := d2["materials"].([]any)
	if len(mats2) != 1 || mats2[0].(map[string]any)["material"] != "MatB" {
		t.Fatalf("expected delta push for MatB only, got %v", mats2)
	}

	// Check /gosx/dev/info exposes hotSwaps & lastCompileMs.
	infoRec := httptest.NewRecorder()
	s.Handler().ServeHTTP(infoRec, httptest.NewRequest(http.MethodGet, "/gosx/dev/info", nil))
	var info map[string]any
	if err := json.Unmarshal(infoRec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info["hotSwaps"].(float64) < 2 {
		t.Fatalf("expected hotSwaps >= 2, got %+v", info)
	}
}

func TestAtomicValidationRejectsPartialBatchAndEmitsStructuredDiagnostics(t *testing.T) {
	dir := t.TempDir()
	s := &Server{
		Dir: dir,
		SelenaChange: func([]string) ([]SelenaUpdate, error) {
			return []SelenaUpdate{
				{
					Source: "good.sel",
					Materials: []map[string]any{{
						"material":       "GoodMat",
						"customFragment": "void main() { }",
					}},
				},
				{
					Source: "bad.sel",
					Materials: []map[string]any{{
						"material":       "BrokenMat",
						"customFragment": "void main() { unclosed(",
					}},
				},
			}, nil
		},
		ElioChange: func([]string) ([]ElioUpdate, error) {
			return []ElioUpdate{{
				Source:      "sim.elio",
				ComputeWGSL: "@compute fn step() { unclosed_brace ",
			}}, nil
		},
	}

	events := captureEvents(t, s)
	s.emitChange([]string{filepath.Join(dir, "good.sel"), filepath.Join(dir, "bad.sel")})
	gotSel := drainEvents(events)
	if _, ok := gotSel["selena"]; ok {
		t.Fatal("atomic validation failed: emitted partial selena swap despite invalid material in batch")
	}
	errEv, ok := gotSel["build-error"]
	if !ok {
		t.Fatalf("expected build-error event, got %v", keys(gotSel))
	}
	var errPayload map[string]any
	if err := json.Unmarshal([]byte(errEv.Data), &errPayload); err != nil {
		t.Fatal(err)
	}
	if errPayload["rolledBack"] != true || errPayload["preserveLiveScene"] != true || errPayload["subsystem"] != "selena" {
		t.Fatalf("unexpected structured error payload: %+v", errPayload)
	}

	s.emitChange([]string{filepath.Join(dir, "sim.elio")})
	gotElio := drainEvents(events)
	if _, ok := gotElio["elio"]; ok {
		t.Fatal("atomic validation failed: emitted elio swap despite unbalanced WGSL braces")
	}
	if _, ok := gotElio["build-error"]; !ok {
		t.Fatalf("expected elio build-error event, got %v", keys(gotElio))
	}

	diags := ParseHotSwapDiagnostics("selena", &batchValidationError{
		subsystem: "selena",
		msg:       "selena lava.sel: SEL2001 at 3:16: unknown name",
	})
	if len(diags) != 1 || diags[0].Code != "SEL2001" || diags[0].File != "lava.sel" || diags[0].Line != 3 || diags[0].Column != 16 {
		t.Fatalf("unexpected parsed diagnostic: %+v", diags)
	}
}

func TestDevScriptsIncludeWSAndRollbackHooks(t *testing.T) {
	page := "<html><head></head><body></body></html>"
	s := &Server{
		SelenaChange: func([]string) ([]SelenaUpdate, error) { return nil, nil },
		ElioChange:   func([]string) ([]ElioUpdate, error) { return nil, nil },
	}
	out := s.injectDevScripts(page)
	for _, want := range []string{
		"/gosx/dev/ws",
		"__gosxDevShowError",
		"preserveLiveScene",
		"rolling back",
		"prevData",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("injected dev scripts missing %q", want)
		}
	}
}

func TestBroadcastWSClosesClientConcurrentlyDoesNotPanic(t *testing.T) {
	// Regression: broadcastWS snapshots clients under the mutex, then
	// sends after unlocking; a client closing in between must not panic.
	for range 200 {
		c := &wsClient{send: make(chan []byte, 32), done: make(chan struct{})}
		s := &Server{wsClients: map[*wsClient]struct{}{c: {}}}
		go c.close()
		s.broadcastWS("selena", 1, map[string]any{"v": 1})
		// Also race shutdown-style close after broadcast starts.
		c.close()
	}
	time.Sleep(50 * time.Millisecond)
}

func TestWebSocketRejectsForeignOriginAndAllowsSameOrigin(t *testing.T) {
	s := &Server{Dir: t.TempDir()}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/gosx/dev/ws"
	host := strings.TrimPrefix(ts.URL, "http://")

	foreign := http.Header{}
	foreign.Set("Origin", "https://evil.example")
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, foreign)
	if err == nil {
		_ = conn.Close()
		t.Fatal("foreign-origin WebSocket upgrade succeeded")
	}
	if resp != nil {
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("foreign origin status = %d, want 403", resp.StatusCode)
		}
	}

	same := http.Header{}
	same.Set("Origin", "http://"+host)
	conn2, resp2, err := websocket.DefaultDialer.Dial(wsURL, same)
	if err != nil {
		t.Fatalf("same-origin WebSocket dial failed: %v", err)
	}
	if resp2 != nil {
		_ = resp2.Body.Close()
	}
	defer conn2.Close()
	_ = conn2.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, data, err := conn2.ReadMessage()
	if err != nil {
		t.Fatalf("same-origin read: %v", err)
	}
	var frame map[string]any
	if err := json.Unmarshal(data, &frame); err != nil || frame["event"] != "connected" {
		t.Fatalf("same-origin hello = %s (%v)", data, err)
	}
}

func TestWebSocketReadLimitClosesOnlyOversizeClient(t *testing.T) {
	old := devWSMaxMessageBytes
	devWSMaxMessageBytes = 8
	defer func() { devWSMaxMessageBytes = old }()

	s := &Server{Dir: t.TempDir()}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	chatty := dialDevTestWS(t, ts)
	_ = readWSFrameWithEvent(t, chatty, "connected")
	quiet := dialDevTestWS(t, ts)
	_ = readWSFrameWithEvent(t, quiet, "connected")

	if err := chatty.WriteMessage(websocket.TextMessage, []byte("0123456789abcdef")); err != nil {
		t.Fatalf("write oversize: %v", err)
	}
	_ = chatty.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, _, err := chatty.ReadMessage(); err == nil {
		t.Fatal("oversize client connection stayed open")
	}

	// The other subscriber still receives events.
	s.broadcastWS("selena", 9, map[string]any{"ok": true})
	_ = readWSFrameWithEvent(t, quiet, "selena")
}
