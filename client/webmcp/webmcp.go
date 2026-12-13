// Package webmcp bridges a GoSX server's W3C WebMCP manifest into the browser's
// navigator.modelContext API when present, becoming a zero-error no-op in
// browsers without WebMCP support.
package webmcp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"m31labs.dev/gosx/webmcp/wire"
)

// Config configures the browser navigator.modelContext bridge.
type Config struct {
	ManifestURL  string                            // same-origin URL, defaults to "/api/webmcp/tools"
	CSRFSelector string                            // defaults to `input[name="csrf"]`
	BodyFlagAttr string                            // optional body attribute name set to "ready"
	OnMutate     func(toolName string, raw []byte) // called after non-readOnly tool succeeds
}

func (c *Config) applyDefaults() {
	if c.ManifestURL == "" {
		c.ManifestURL = "/api/webmcp/tools"
	}
	if c.CSRFSelector == "" {
		c.CSRFSelector = `input[name="csrf"]`
	}
}

// Handle owns a mounted WebMCP browser bridge.
type Handle struct {
	refresh func()
	dispose func()
}

// Refresh re-fetches the tool manifest and reconciles registered tools.
func (h *Handle) Refresh() {
	if h != nil && h.refresh != nil {
		h.refresh()
	}
}

// Dispose unregisters all tools and releases event listeners.
func (h *Handle) Dispose() {
	if h != nil && h.dispose != nil {
		h.dispose()
	}
}

// Mount connects navigator.modelContext to the server's WebMCP manifest.
func Mount(ctx context.Context, cfg Config) *Handle {
	cfg.applyDefaults()
	return mountPlatform(ctx, cfg)
}

// toolCallResponse is the validated payload of a tools/call response.
type toolCallResponse struct {
	content    []wire.ContentBlock
	structured json.RawMessage
	isError    bool
	errText    string // first content text when isError is set
	valid      bool
	errMessage string
}

// parseToolCallResponse validates a JSON-RPC response envelope for the
// bridge's single outstanding request (id 1): a result must be present and
// the envelope id must match before the caller may signal success (and, for
// non-read-only tools, fire OnMutate). errMessage is empty only when the
// response is a usable success (or a tool isError result, which the caller
// rejects with errText).
func parseToolCallResponse(body []byte, status int) toolCallResponse {
	var rpcResp struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Result  *struct {
			Content           []wire.ContentBlock `json:"content"`
			StructuredContent json.RawMessage     `json:"structuredContent"`
			IsError           bool                `json:"isError"`
		} `json:"result"`
		Error *wire.RPCError `json:"error"`
	}
	if err := json.Unmarshal(body, &rpcResp); err != nil {
		return toolCallResponse{errMessage: fmt.Sprintf("invalid MCP response (HTTP %d)", status)}
	}
	if rpcResp.Error != nil {
		return toolCallResponse{errMessage: rpcResp.Error.Message}
	}
	if rpcResp.Result == nil || !validToolCallID(rpcResp.ID) {
		return toolCallResponse{errMessage: fmt.Sprintf("invalid MCP response (HTTP %d)", status)}
	}
	if status < 200 || status >= 300 {
		return toolCallResponse{errMessage: fmt.Sprintf("MCP request failed (HTTP %d)", status)}
	}
	out := toolCallResponse{
		content:    rpcResp.Result.Content,
		structured: rpcResp.Result.StructuredContent,
		isError:    rpcResp.Result.IsError,
		valid:      true,
	}
	if out.isError && len(out.content) > 0 && out.content[0].Text != "" {
		out.errText = out.content[0].Text
	}
	return out
}

// validToolCallID reports whether the response id matches the bridge's
// request id (numeric 1, as sent by invokeTool).
func validToolCallID(raw json.RawMessage) bool {
	id := strings.TrimSpace(string(raw))
	return id == "1" || id == `"1"`
}
