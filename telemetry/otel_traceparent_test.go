package telemetry

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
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
