package webmcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/markup"
	"m31labs.dev/gosx/ratelimit"
	"m31labs.dev/gosx/webmcp"
	"m31labs.dev/gosx/webmcp/wire"
)

type testCaller struct {
	Role string
}

func TestServeRPCClientAbortCancelsRunningTool(t *testing.T) {
	started := make(chan struct{})
	released := make(chan error, 1)
	watchdog, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	srv := webmcp.NewServer(webmcp.Config[testCaller]{
		Tools: []webmcp.Tool[testCaller]{{
			Name: "media",
			Execute: func(ctx context.Context, _ testCaller, _ json.RawMessage) (any, error) {
				// Applications own their jobs and release them when Execute exits.
				defer func() { released <- ctx.Err() }()
				close(started)
				select {
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-watchdog.Done():
					return nil, watchdog.Err()
				}
			},
		}},
	})
	// Use an actual connection so only the transport can propagate the abort
	// from the client context to the server request.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.ServeRPC(w, r, testCaller{})
	}))
	defer server.Close()
	ctx, abort := context.WithCancel(watchdog)
	defer abort()
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"media","arguments":{}}}`
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/mcp", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", server.URL)
	go func() {
		select {
		case <-started:
			abort()
		case <-ctx.Done():
		}
	}()
	resp, err := server.Client().Do(req)
	if resp != nil {
		resp.Body.Close()
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("client request returned %v, want cancellation", err)
	}
	select {
	case err := <-released:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("tool exited with context error %v, want cancellation", err)
		}
	case <-watchdog.Done():
		t.Fatal("aborting the request left the tool running")
	}
}

func TestServerJSONRPCManifestAndRBAC(t *testing.T) {
	srv := webmcp.NewServer(webmcp.Config[testCaller]{
		ServerName:    "test-studio",
		ServerVersion: "1.2.3",
		Instructions:  "Safe studio tools only.",
		EndpointPath:  "/mcp",
		Limiter:       ratelimit.NewKeyed(64, time.Now),
		RateLimit:     5,
		RateWindow:    time.Minute,
		LimiterKey:    func(_ *http.Request, c testCaller) string { return c.Role },
		Tools: []webmcp.Tool[testCaller]{
			{
				Name:        "read_board",
				Description: "Read shots",
				InputSchema: map[string]any{"type": "object", "additionalProperties": false},
				Annotations: wire.Annotations{ReadOnlyHint: true, IdempotentHint: true},
				Allow:       func(c testCaller) bool { return c.Role != "" },
				Execute: func(_ context.Context, c testCaller, _ json.RawMessage) (any, error) {
					return map[string]any{"role": c.Role, "shots": 3}, nil
				},
			},
			{
				Name:        "edit_shot",
				Description: "Edit a shot",
				Annotations: wire.Annotations{IdempotentHint: true},
				Allow:       func(c testCaller) bool { return c.Role == "editor" || c.Role == "owner" },
				Execute: func(_ context.Context, _ testCaller, raw json.RawMessage) (any, error) {
					var in struct {
						ID       string `json:"id"`
						Conflict bool   `json:"conflict"`
					}
					if err := json.Unmarshal(raw, &in); err != nil || in.ID == "" {
						return nil, wire.NewError(wire.CodeInvalidParams, "id required")
					}
					if in.Conflict {
						return nil, wire.NewError(wire.CodeRevisionConflict, "stale revision")
					}
					if in.ID == "boom" {
						return nil, errors.New("domain validation failed")
					}
					return map[string]any{"updated": in.ID}, nil
				},
			},
		},
	})

	// Manifest filters by caller role.
	rec := httptest.NewRecorder()
	srv.ServeManifest(rec, httptest.NewRequest(http.MethodGet, "/api/webmcp/tools", nil), testCaller{Role: "viewer"}, "viewer")
	if rec.Code != http.StatusOK {
		t.Fatalf("manifest status = %d", rec.Code)
	}
	var manifest wire.Manifest
	if err := json.Unmarshal(rec.Body.Bytes(), &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.Tools) != 1 || manifest.Tools[0].Name != "read_board" || manifest.MCPEndpoint != "/mcp" {
		t.Fatalf("unexpected viewer manifest: %+v", manifest)
	}

	callRPC := func(caller testCaller, body string) (*httptest.ResponseRecorder, wire.RPCResponse) {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewBufferString(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		srv.ServeRPC(w, r, caller)
		var out wire.RPCResponse
		if w.Body.Len() > 0 {
			_ = json.Unmarshal(w.Body.Bytes(), &out)
		}
		return w, out
	}

	// initialize
	w, resp := callRPC(testCaller{Role: "viewer"}, `{"jsonrpc":"2.0","id":1,"method":"initialize"}`)
	if w.Code != http.StatusOK || resp.Error != nil {
		t.Fatalf("initialize failed: %d %+v", w.Code, resp)
	}

	// notification (no id -> 202 Accepted)
	w, _ = callRPC(testCaller{Role: "viewer"}, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	if w.Code != http.StatusAccepted {
		t.Fatalf("notification status = %d, want 202", w.Code)
	}

	// viewer forbidden on edit_shot
	_, resp = callRPC(testCaller{Role: "viewer"}, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"edit_shot","arguments":{"id":"s1"}}}`)
	if resp.Error == nil || resp.Error.Code != wire.CodeForbidden {
		t.Fatalf("expected forbidden error, got %+v", resp)
	}

	// editor succeeds on edit_shot
	_, resp = callRPC(testCaller{Role: "editor"}, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"edit_shot","arguments":{"id":"s1"}}}`)
	if resp.Error != nil || !strings.Contains(mustJSON(resp.Result), `"updated"`) {
		t.Fatalf("expected structured edit result, got %+v", resp)
	}

	// explicit wire.Error code preserved
	_, resp = callRPC(testCaller{Role: "editor"}, `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"edit_shot","arguments":{"id":"s1","conflict":true}}}`)
	if resp.Error == nil || resp.Error.Code != wire.CodeRevisionConflict {
		t.Fatalf("expected revision conflict code, got %+v", resp)
	}

	// domain error becomes CallResult{IsError: true}
	_, resp = callRPC(testCaller{Role: "editor"}, `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"edit_shot","arguments":{"id":"boom"}}}`)
	if resp.Error != nil || !strings.Contains(mustJSON(resp.Result), `"isError":true`) {
		t.Fatalf("expected domain IsError result, got %+v", resp)
	}

	// FormAttrs emits standard attributes.
	html := markup.RenderHTML(markup.El("form", webmcp.FormAttrs("edit_shot", "Edit shot fields")))
	for _, want := range []string{`toolname="edit_shot"`, `tooldescription="Edit shot fields"`, `data-webmcp-tool="edit_shot"`} {
		if !strings.Contains(html, want) {
			t.Fatalf("FormAttrs HTML %q missing %q", html, want)
		}
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestServeRPCOriginPolicy(t *testing.T) {
	for _, tt := range []struct {
		name    string
		target  string
		origins []string
		allowed []string
		want    int
	}{
		{name: "non-browser client", target: "https://app.example/mcp", want: http.StatusOK},
		{name: "same origin on loopback", target: "http://localhost:8080/mcp", origins: []string{"http://LOCALHOST:8080"}, want: http.StatusOK},
		{name: "same origin on IPv6 loopback", target: "http://[::1]:80/mcp", origins: []string{"http://[::1]"}, want: http.StatusOK},
		{name: "public host requires an allowlist", target: "https://app.example/mcp", origins: []string{"https://app.example"}, want: http.StatusForbidden},
		{name: "different host", target: "https://app.example/mcp", origins: []string{"https://other.example"}, want: http.StatusForbidden},
		{name: "different scheme", target: "https://localhost/mcp", origins: []string{"http://localhost"}, want: http.StatusForbidden},
		{name: "different port", target: "https://localhost:8443/mcp", origins: []string{"https://localhost"}, want: http.StatusForbidden},
		{name: "opaque origin", target: "https://app.example/mcp", origins: []string{"null"}, want: http.StatusForbidden},
		{name: "empty origin", target: "https://app.example/mcp", origins: []string{""}, want: http.StatusForbidden},
		{name: "multiple origins", target: "https://app.example/mcp", origins: []string{"https://app.example", "https://other.example"}, want: http.StatusForbidden},
		{name: "public origin at proxy", target: "http://backend.example:8080/mcp", origins: []string{"https://app.example"}, allowed: []string{"https://app.example"}, want: http.StatusOK},
		{name: "allowlist overrides host", target: "http://backend.example:8080/mcp", origins: []string{"http://backend.example:8080"}, allowed: []string{"https://app.example"}, want: http.StatusForbidden},
	} {
		t.Run(tt.name, func(t *testing.T) {
			srv := webmcp.NewServer(webmcp.Config[testCaller]{AllowedOrigins: tt.allowed})
			r := httptest.NewRequest(http.MethodPost, tt.target, bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
			r.Header.Set("Content-Type", "application/json; charset=utf-8")
			for _, origin := range tt.origins {
				r.Header.Add("Origin", origin)
			}
			w := httptest.NewRecorder()
			srv.ServeRPC(w, r, testCaller{})
			if w.Code != tt.want {
				t.Fatalf("status = %d, want %d, body = %s", w.Code, tt.want, w.Body.String())
			}
		})
	}
}

func TestServeRPCRequiresJSON(t *testing.T) {
	srv := webmcp.NewServer(webmcp.Config[testCaller]{})
	for _, mediaType := range []string{"", "text/plain", "application/json-extra"} {
		r := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		r.Header.Set("Content-Type", mediaType)
		w := httptest.NewRecorder()
		srv.ServeRPC(w, r, testCaller{})
		if w.Code != http.StatusUnsupportedMediaType {
			t.Errorf("Content-Type %q: status = %d, want %d", mediaType, w.Code, http.StatusUnsupportedMediaType)
		}
	}
}

func TestInvalidRawSchemaFallsBackInManifestAndToolsList(t *testing.T) {
	srv := webmcp.NewServer(webmcp.Config[testCaller]{
		EndpointPath: "/mcp",
		Tools: []webmcp.Tool[testCaller]{{
			Name:        "broken",
			Description: "broken schema",
			InputSchema: json.RawMessage("{"),
			Execute: func(_ context.Context, _ testCaller, _ json.RawMessage) (any, error) {
				return map[string]any{}, nil
			},
		}},
	})
	rec := httptest.NewRecorder()
	srv.ServeManifest(rec, httptest.NewRequest(http.MethodGet, "/tools", nil), testCaller{}, "caller")
	if rec.Code != http.StatusOK {
		t.Fatalf("manifest status = %d body %q", rec.Code, rec.Body.String())
	}
	var manifest wire.Manifest
	if err := json.Unmarshal(rec.Body.Bytes(), &manifest); err != nil {
		t.Fatalf("manifest not decodable: %v body %q", err, rec.Body.String())
	}
	if len(manifest.Tools) != 1 {
		t.Fatalf("manifest tools = %+v", manifest.Tools)
	}
	if !json.Valid(manifest.Tools[0].InputSchema) || !strings.Contains(string(manifest.Tools[0].InputSchema), "additionalProperties") {
		t.Fatalf("manifest schema = %q, want valid fallback", manifest.Tools[0].InputSchema)
	}

	r := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"tools/list"}`))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.ServeRPC(w, r, testCaller{})
	if w.Code != http.StatusOK {
		t.Fatalf("tools/list status = %d body %q", w.Code, w.Body.String())
	}
	var resp wire.RPCResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("tools/list not decodable: %v body %q", err, w.Body.String())
	}
	if resp.Error != nil {
		t.Fatalf("tools/list error = %+v", resp.Error)
	}
	raw, _ := json.Marshal(resp.Result)
	if !strings.Contains(string(raw), "additionalProperties") || strings.Contains(string(raw), `"{"`) {
		t.Fatalf("tools/list result schema not fallback: %s", raw)
	}
}
