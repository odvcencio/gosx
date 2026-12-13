package webmcp

import "testing"

// TestParseToolCallResponseEnvelope verifies that missing-result and
// mismatched-id responses are rejected, while a valid empty-content result
// is accepted as a success.
func TestParseToolCallResponseEnvelope(t *testing.T) {
	if got := parseToolCallResponse([]byte(`{}`), 200); got.valid || got.errMessage == "" {
		t.Fatalf("empty envelope accepted: %+v", got)
	}
	if got := parseToolCallResponse([]byte(`{"jsonrpc":"2.0","id":2,"result":{"content":[]}}`), 200); got.valid || got.errMessage == "" {
		t.Fatalf("mismatched id accepted: %+v", got)
	}
	got := parseToolCallResponse([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[]}}`), 200)
	if !got.valid || got.errMessage != "" || got.isError {
		t.Fatalf("valid empty-content result rejected: %+v", got)
	}
}
