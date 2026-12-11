package telemetry

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestParseAndFormatW3CTraceparentAndTracestate(t *testing.T) {
	validTP := "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	tc, err := ParseTraceparent(validTP)
	if err != nil {
		t.Fatalf("ParseTraceparent valid failed: %v", err)
	}
	if tc.Version != 0 || tc.TraceID.String() != "4bf92f3577b34da6a3ce929d0e0e4736" ||
		tc.ParentID.String() != "00f067aa0ba902b7" || !tc.TraceFlags.IsSampled() || !tc.Remote {
		t.Fatalf("unexpected parsed TraceContext: %+v", tc)
	}
	if got := FormatTraceparent(tc); got != validTP {
		t.Fatalf("FormatTraceparent round-trip = %q, want %q", got, validTP)
	}

	// Invalid traceparent cases per W3C Trace Context spec.
	for _, bad := range []string{
		"",
		"ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
		"00-00000000000000000000000000000000-00f067aa0ba902b7-01",
		"00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
		"00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01",
		"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra",
	} {
		if _, err := ParseTraceparent(bad); err == nil {
			t.Fatalf("ParseTraceparent(%q) should fail", bad)
		}
	}

	// Tracestate parse, precedence update, delete, and multi-tenant key.
	ts, err := ParseTracestate("congo=t61rcWkgMzE, rojo=00f067aa0ba902b7, tenant@vendor=abc123")
	if err != nil {
		t.Fatalf("ParseTracestate failed: %v", err)
	}
	if v, ok := ts.Get("rojo"); !ok || v != "00f067aa0ba902b7" {
		t.Fatalf("tracestate Get(rojo) = %q, %v", v, ok)
	}
	ts, err = ts.Set("rojo", "updated")
	if err != nil {
		t.Fatalf("tracestate Set failed: %v", err)
	}
	if entries := ts.Entries(); len(entries) != 3 || entries[0].Key != "rojo" || entries[0].Value != "updated" {
		t.Fatalf("expected updated key moved to front per W3C spec, got %+v", entries)
	}
	ts = ts.Delete("congo")
	if _, ok := ts.Get("congo"); ok {
		t.Fatalf("expected congo deleted")
	}

	if _, err := ParseTracestate("BADKEY=val"); err == nil {
		t.Fatalf("expected uppercase tracestate key to be rejected")
	}
	if _, err := ParseTracestate("vendor=bad=val"); err == nil {
		t.Fatalf("expected '=' inside tracestate value to be rejected")
	}
}

func TestEndToEndSSRToWASMBridgeToScene3DGPUFramePassSpans(t *testing.T) {
	recorder := &InMemorySpanRecorder{}
	upstreamTP := "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	upstreamTS := "gosx=ssr-edge,congo=t61rcWkgMzE"

	var capturedBridgeJSON []byte
	var capturedHTMLMeta string
	var ssrTraceparent string

	mux := http.NewServeMux()
	mux.HandleFunc("GET /scene", func(w http.ResponseWriter, r *http.Request) {
		tc, ok := TraceFromContext(r.Context())
		if !ok {
			t.Fatal("expected TraceContext in SSR handler context")
		}
		ssrTraceparent = tc.Traceparent()
		capturedHTMLMeta = HTMLTraceMetaTags(tc)
		var err error
		capturedBridgeJSON, err = EncodeWASMBridgeMetadata(r.Context(), "scene-main", "/scene")
		if err != nil {
			t.Fatalf("EncodeWASMBridgeMetadata: %v", err)
		}
		w.WriteHeader(http.StatusCreated)
	})

	handler := TraceMiddleware("gosx-ssr", recorder)(mux)
	req := httptest.NewRequest(http.MethodGet, "/scene", nil)
	req.Header.Set(HeaderTraceparent, upstreamTP)
	req.Header.Set(HeaderTracestate, upstreamTS)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201", rec.Code)
	}
	if gotRespTP := rec.Header().Get(HeaderTraceparent); gotRespTP != ssrTraceparent || !strings.HasPrefix(gotRespTP, "00-4bf92f3577b34da6a3ce929d0e0e4736-") {
		t.Fatalf("response traceparent = %q, want trace ID 4bf92f3577b34da6a3ce929d0e0e4736", gotRespTP)
	}
	if !strings.Contains(capturedHTMLMeta, `<meta name="traceparent"`) || !strings.Contains(capturedHTMLMeta, `gosx=ssr-edge`) {
		t.Fatalf("unexpected HTML meta tags: %q", capturedHTMLMeta)
	}

	// Hop 2: WASM bridge decodes metadata and restores TraceContext.
	wasmCtx, bridgeMeta, err := ContextFromWASMBridgeMetadata(context.Background(), capturedBridgeJSON)
	if err != nil {
		t.Fatalf("ContextFromWASMBridgeMetadata: %v", err)
	}
	if bridgeMeta.SurfaceID != "scene-main" || bridgeMeta.Route != "/scene" || !bridgeMeta.Sampled {
		t.Fatalf("unexpected bridge metadata: %+v", bridgeMeta)
	}
	wasmTC, ok := TraceFromContext(wasmCtx)
	if !ok {
		t.Fatal("expected TraceContext restored from WASM bridge metadata")
	}

	// Hop 3: Scene3D GPU frame & pass spans linked to the WASM bridge context.
	frameStart := time.Unix(1700000000, 0).UTC()
	gpuSpans, frameTC, err := RecordScene3DGPUFrame(wasmCtx, GPUFrameTrace{
		SurfaceID:   "scene-main",
		Renderer:    "webgpu",
		FrameSeq:    42,
		FrameStart:  frameStart,
		TotalGPUMS:  3.75,
		CPUSubmitMS: 0.42,
		Passes: []GPUFramePassTiming{
			{Name: "skin", Kind: "compute", OffsetMS: 0.0, DurationMS: 0.50, DrawCalls: 1, Source: "gpu-timestamp"},
			{Name: "shadow", Kind: "shadow", OffsetMS: 0.50, DurationMS: 1.25, DrawCalls: 4, Source: "gpu-timestamp"},
			{Name: "main", Kind: "render", OffsetMS: 1.75, DurationMS: 1.50, DrawCalls: 18, Source: "gpu-timestamp"},
			{Name: "post", Kind: "post", OffsetMS: 3.25, DurationMS: 0.50, DrawCalls: 2, Source: "gpu-timestamp"},
		},
	}, recorder)
	if err != nil {
		t.Fatalf("RecordScene3DGPUFrame: %v", err)
	}
	if len(gpuSpans) != 5 {
		t.Fatalf("expected 1 frame span + 4 pass spans, got %d", len(gpuSpans))
	}

	// Verify parent-child hierarchy across SSR -> WASM -> Frame -> GPU Passes.
	allSpans := recorder.Spans()
	if len(allSpans) != 6 {
		t.Fatalf("expected 6 total exported spans (1 SSR + 1 frame + 4 GPU passes), got %d", len(allSpans))
	}
	ssrSpan := allSpans[0]
	frameSpan := allSpans[1]
	if ssrSpan.ParentSpanID != "00f067aa0ba902b7" {
		t.Fatalf("SSR span parent = %q, want upstream 00f067aa0ba902b7", ssrSpan.ParentSpanID)
	}
	if frameSpan.ParentSpanID != wasmTC.ParentID.String() {
		t.Fatalf("GPU frame parent = %q, want WASM bridge span %q", frameSpan.ParentSpanID, wasmTC.ParentID.String())
	}
	for _, passSpan := range allSpans[2:] {
		if passSpan.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" {
			t.Fatalf("pass span lost TraceID: %s", passSpan.TraceID)
		}
		if passSpan.ParentSpanID != frameTC.ParentID.String() {
			t.Fatalf("pass span %s parent = %q, want frame span %q", passSpan.Name, passSpan.ParentSpanID, frameTC.ParentID.String())
		}
		if !strings.Contains(passSpan.TraceState, "gosx=ssr-edge") {
			t.Fatalf("pass span %s lost tracestate: %q", passSpan.Name, passSpan.TraceState)
		}
		if passSpan.EndTimeUnixNano <= passSpan.StartTimeUnixNano {
			t.Fatalf("pass span %s invalid timestamps: %d -> %d", passSpan.Name, passSpan.StartTimeUnixNano, passSpan.EndTimeUnixNano)
		}
	}

	// Verify OTLP JSON export & round-trip decoding.
	otlpBytes, err := recorder.OTLPJSON("gosx-scene3d-app")
	if err != nil {
		t.Fatalf("OTLPJSON: %v", err)
	}
	decoded, err := ParseOTLPSpansJSON(otlpBytes)
	if err != nil {
		t.Fatalf("ParseOTLPSpansJSON: %v", err)
	}
	if len(decoded.ResourceSpans) != 1 || len(decoded.ResourceSpans[0].ScopeSpans) != 1 {
		t.Fatalf("unexpected OTLP envelope: %+v", decoded)
	}
	roundTripSpans := decoded.ResourceSpans[0].ScopeSpans[0].Spans
	if len(roundTripSpans) != 6 {
		t.Fatalf("round-trip OTLP span count = %d, want 6", len(roundTripSpans))
	}
	if roundTripSpans[2].Name != "scene3d.gpu.pass.skin" {
		t.Fatalf("expected first GPU pass span name scene3d.gpu.pass.skin, got %q", roundTripSpans[2].Name)
	}
}

func spanStatusCode(t *testing.T, spans []OTelSpan) int64 {
	t.Helper()
	if len(spans) != 1 {
		t.Fatalf("spans = %d, want 1", len(spans))
	}
	for _, attr := range spans[0].Attributes {
		if attr.Key == "http.response.status_code" && attr.Value.IntValue != nil {
			code, err := strconv.ParseInt(*attr.Value.IntValue, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			return code
		}
	}
	t.Fatal("status_code attribute missing")
	return 0
}

func TestTraceMiddlewareRecordsActualStatus(t *testing.T) {
	cases := []struct {
		name    string
		handler http.HandlerFunc
		want    int
	}{
		{"body first", func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte("ok"))
			w.WriteHeader(http.StatusInternalServerError)
		}, http.StatusOK},
		{"repeated final", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusCreated)
			w.WriteHeader(http.StatusInternalServerError)
		}, http.StatusCreated},
		{"informational then final", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusEarlyHints)
			w.WriteHeader(http.StatusAccepted)
		}, http.StatusAccepted},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := &InMemorySpanRecorder{}
			handler := TraceMiddleware("svc", recorder)(tc.handler)
			if tc.name == "informational then final" {
				// httptest.Recorder does not model informational responses;
				// use a real server for this case.
				server := httptest.NewServer(handler)
				defer server.Close()
				resp, err := http.Get(server.URL)
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
				if resp.StatusCode != tc.want {
					t.Fatalf("response code = %d, want %d", resp.StatusCode, tc.want)
				}
			} else {
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
				if rec.Code != tc.want {
					t.Fatalf("response code = %d, want %d", rec.Code, tc.want)
				}
			}
			spans := recorder.Spans()
			if got := spanStatusCode(t, spans); got != int64(tc.want) {
				t.Fatalf("span status_code = %d, want %d", got, tc.want)
			}
			if tc.want >= 500 && spans[0].Status.Code != OTelStatusError {
				t.Fatalf("span status = %v, want error", spans[0].Status.Code)
			}
			if tc.want < 500 && spans[0].Status.Code == OTelStatusError {
				t.Fatalf("span marked error for status %d", tc.want)
			}
		})
	}
}

func TestTraceMiddlewarePreservesWebSocketHijack(t *testing.T) {
	recorder := &InMemorySpanRecorder{}
	upgrader := websocket.Upgrader{}
	handler := TraceMiddleware("svc", recorder)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.WriteMessage(websocket.TextMessage, []byte("hello"))
	}))
	server := httptest.NewServer(handler)
	defer server.Close()

	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatalf("websocket dial through TraceMiddleware: %v", err)
	}
	defer conn.Close()
	if err := conn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	_, payload, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read upgraded message: %v", err)
	}
	if string(payload) != "hello" {
		t.Fatalf("payload = %q, want hello", payload)
	}
}

func TestInMemorySpanRecorderDeepCopiesAttributes(t *testing.T) {
	recorder := &InMemorySpanRecorder{}
	span := OTelSpan{
		Name: "test",
		Attributes: []OTelKeyValue{
			StringAttr("k", "orig"),
			IntAttr("n", 7),
		},
	}
	if err := recorder.ExportSpans(context.Background(), []OTelSpan{span}); err != nil {
		t.Fatal(err)
	}
	// Mutate the exported span's storage.
	span.Attributes[0].Key = "changed"
	*span.Attributes[0].Value.StringValue = "mutated"
	*span.Attributes[1].Value.IntValue = "999"

	snap := recorder.Spans()
	if snap[0].Attributes[0].Key != "k" || *snap[0].Attributes[0].Value.StringValue != "orig" {
		t.Fatalf("snapshot aliases exported span: %+v", snap[0].Attributes[0])
	}
	if *snap[0].Attributes[1].Value.IntValue != "7" {
		t.Fatalf("snapshot int attr = %q, want 7", *snap[0].Attributes[1].Value.IntValue)
	}

	// Mutate the snapshot; a fresh snapshot and OTLP export must be unaffected.
	snap[0].Attributes[0].Key = "changed-again"
	*snap[0].Attributes[0].Value.StringValue = "mutated-again"
	again := recorder.Spans()
	if again[0].Attributes[0].Key != "k" || *again[0].Attributes[0].Value.StringValue != "orig" {
		t.Fatalf("second snapshot aliases first: %+v", again[0].Attributes[0])
	}
	out, err := recorder.OTLPJSON("svc")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), "orig") || strings.Contains(string(out), "mutated") {
		t.Fatalf("OTLP export leaked mutations: %s", out)
	}
}
