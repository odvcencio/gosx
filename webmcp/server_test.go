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
