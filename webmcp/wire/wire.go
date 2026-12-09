// Package wire defines the transport-neutral JSON-RPC 2.0 Model Context
// Protocol (MCP) and W3C WebMCP manifest types shared by server and js/wasm
// browser bridges.
package wire

import (
	"encoding/json"
	"fmt"
)

const (
	// ProtocolVersion is the Streamable HTTP MCP protocol revision spoken by GoSX.
	ProtocolVersion = "2025-03-26"

	CodeParseError       = -32700
	CodeInvalidRequest   = -32600
	CodeMethodNotFound   = -32601
	CodeInvalidParams    = -32602
	CodeInternalError    = -32603
	CodeForbidden        = -32003
	CodeNotFound         = -32004
	CodeRevisionConflict = -32009
	CodeRateLimited      = -32029
)

// Error carries an explicit JSON-RPC 2.0 error code and human-readable message.
type Error struct {
	Code    int
	Message string
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

// NewError returns an Error with the given JSON-RPC code and message.
func NewError(code int, message string) *Error {
	return &Error{Code: code, Message: message}
}

// Errorf formats an Error with the given JSON-RPC code.
func Errorf(code int, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Annotations describes MCP / W3C WebMCP safety hints for a tool.
type Annotations struct {
	ReadOnlyHint    bool `json:"readOnlyHint"`
	DestructiveHint bool `json:"destructiveHint"`
	IdempotentHint  bool `json:"idempotentHint"`
	OpenWorldHint   bool `json:"openWorldHint"`
}

// ManifestTool is a single tool entry in both MCP tools/list and the W3C WebMCP
// browser manifest.
type ManifestTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
	Annotations Annotations     `json:"annotations"`
}

// Manifest is the browser discovery payload served to navigator.modelContext
// bridges.
type Manifest struct {
	Protocol    string         `json:"protocol"`
	MCPEndpoint string         `json:"mcpEndpoint"`
	Role        string         `json:"role,omitempty"`
	Context     map[string]any `json:"context,omitempty"`
	Tools       []ManifestTool `json:"tools"`
}

// RPCRequest is a JSON-RPC 2.0 request or notification envelope.
type RPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// RPCError is a JSON-RPC 2.0 error object.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// RPCResponse is a JSON-RPC 2.0 response envelope.
type RPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// CallParams is the params payload for MCP tools/call.
type CallParams struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments,omitempty"`
}

// ContentBlock is a single content item inside an MCP tool result.
type ContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// CallResult is the result payload returned by MCP tools/call.
type CallResult struct {
	Content           []ContentBlock `json:"content"`
	StructuredContent any            `json:"structuredContent,omitempty"`
	IsError           bool           `json:"isError,omitempty"`
}
