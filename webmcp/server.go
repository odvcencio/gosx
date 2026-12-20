// Package webmcp implements a Streamable HTTP Model Context Protocol (MCP)
// JSON-RPC 2.0 server, a W3C WebMCP browser manifest endpoint, and progressive
// HTML form tool attributes for GoSX applications.
package webmcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"

	"m31labs.dev/gosx/markup"
	"m31labs.dev/gosx/ratelimit"
	"m31labs.dev/gosx/webmcp/wire"
)

const defaultMaxBodyBytes = 1 << 20
const defaultMaxResultBytes = 4 << 20

// Tool defines one typed MCP / WebMCP tool parameterized over caller context C.
type Tool[C any] struct {
	Name        string
	Description string
	InputSchema any // map[string]any, struct, or json.RawMessage
	Annotations wire.Annotations
	Allow       func(C) bool
	Execute     func(ctx context.Context, caller C, rawArgs json.RawMessage) (any, error)
}

// Config configures a typed WebMCP / MCP Server.
type Config[C any] struct {
	ServerName       string
	ServerVersion    string
	Instructions     string
	ManifestProtocol string // defaults to "webmcp-v1"
	EndpointPath     string // defaults to "/mcp"
	MaxBodyBytes     int64  // defaults to 1 MiB
	MaxResultBytes   int    // defaults to 4 MiB
	Limiter          *ratelimit.Keyed
	RateLimit        int           // defaults to 60 when Limiter != nil
	RateWindow       time.Duration // defaults to time.Minute when Limiter != nil
	LimiterKey       func(*http.Request, C) string
	// AllowedOrigins lists the public HTTP(S) origins permitted to call
	// ServeRPC. Use the external HTTPS origin when terminating TLS at a proxy.
	// The default allows same-origin requests on loopback hosts. Non-browser
	// requests may omit Origin.
	AllowedOrigins []string
	Tools          []Tool[C]
}

type compiledTool[C any] struct {
	def      Tool[C]
	manifest wire.ManifestTool
}

// Server serves JSON-RPC 2.0 MCP requests and W3C WebMCP tool manifests.
type Server[C any] struct {
	cfg     Config[C]
	tools   []compiledTool[C]
	byID    map[string]int
	origins map[rpcOrigin]struct{}
}

// NewServer compiles tool schemas and returns a ready Server.
func NewServer[C any](cfg Config[C]) *Server[C] {
	if cfg.ServerName == "" {
		cfg.ServerName = "gosx-webmcp"
	}
	if cfg.ServerVersion == "" {
		cfg.ServerVersion = "1.0.0"
	}
	if cfg.EndpointPath == "" {
		cfg.EndpointPath = "/mcp"
	}
	if cfg.ManifestProtocol == "" {
		cfg.ManifestProtocol = "webmcp-v1"
	}
	if cfg.MaxBodyBytes <= 0 {
		cfg.MaxBodyBytes = defaultMaxBodyBytes
	}
	if cfg.MaxResultBytes <= 0 {
		cfg.MaxResultBytes = defaultMaxResultBytes
	}
	if cfg.Limiter != nil {
		if cfg.RateLimit <= 0 {
			cfg.RateLimit = 60
		}
		if cfg.RateWindow <= 0 {
			cfg.RateWindow = time.Minute
		}
	}
	s := &Server[C]{
		cfg:   cfg,
		tools: make([]compiledTool[C], 0, len(cfg.Tools)),
		byID:  make(map[string]int, len(cfg.Tools)),
	}
	if len(cfg.AllowedOrigins) > 0 {
		s.origins = make(map[rpcOrigin]struct{}, len(cfg.AllowedOrigins))
		for _, allowed := range cfg.AllowedOrigins {
			if origin, ok := parseRPCOrigin(allowed); ok {
				s.origins[origin] = struct{}{}
			}
		}
	}
	for _, t := range cfg.Tools {
		rawSchema := marshalSchema(t.InputSchema)
		compiled := compiledTool[C]{
			def: t,
			manifest: wire.ManifestTool{
				Name:        t.Name,
				Description: t.Description,
				InputSchema: rawSchema,
				Annotations: t.Annotations,
			},
		}
		if existing, dup := s.byID[t.Name]; dup {
			s.tools[existing] = compiled
			continue
		}
		s.byID[t.Name] = len(s.tools)
		s.tools = append(s.tools, compiled)
	}
	return s
}

func marshalSchema(schema any) json.RawMessage {
	switch v := schema.(type) {
	case nil:
		return json.RawMessage(`{"type":"object","additionalProperties":false}`)
	case json.RawMessage:
		if len(v) > 0 && json.Valid(v) {
			return v
		}
		return json.RawMessage(`{"type":"object","additionalProperties":false}`)
	default:
		b, err := json.Marshal(v)
		if err != nil || len(b) == 0 {
			return json.RawMessage(`{"type":"object","additionalProperties":false}`)
		}
		return json.RawMessage(b)
	}
}

// ToolsFor returns the manifest descriptors permitted for caller.
func (s *Server[C]) ToolsFor(caller C) []wire.ManifestTool {
	out := make([]wire.ManifestTool, 0, len(s.tools))
	for _, entry := range s.tools {
		if entry.def.Allow == nil || entry.def.Allow(caller) {
			out = append(out, entry.manifest)
		}
	}
	return out
}

// DevInspectionRequest bounds a development inspection query. Limit is clamped
// to maxDevInspectionItems, and Categories may contain scene, performance, or
// quality. An empty Categories list requests all three.
type DevInspectionRequest struct {
	Scene      string   `json:"scene,omitempty"`
	Categories []string `json:"categories,omitempty"`
	Limit      int      `json:"limit,omitempty"`
}

// DevInspectionResult contains the requested scene, performance, and quality
// data. Implementations should honor the request limit before building it.
type DevInspectionResult struct {
	Scenes      any `json:"scenes,omitempty"`
	Performance any `json:"performance,omitempty"`
	Quality     any `json:"quality,omitempty"`
}

const (
	devInspectionToolName = "gosx.dev.inspect"
	maxDevInspectionItems = 100
	maxDevInspectionBytes = 64 << 10
)

// DevInspectionTool constructs an opt-in development-only inspection tool.
// Register the returned tool explicitly in Config.Tools; it is not installed
// by NewServer. The caller predicate must identify development callers. Query
// limits are clamped and serialized results above 64 KiB are rejected.
func DevInspectionTool[C any](isDevelopment func(C) bool, inspect func(context.Context, C, DevInspectionRequest) (DevInspectionResult, error)) Tool[C] {
	return Tool[C]{
		Name:        devInspectionToolName,
		Description: "Inspect bounded development scene, performance, and quality data.",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"scene": map[string]any{"type": "string", "maxLength": 128},
				"categories": map[string]any{
					"type":     "array",
					"items":    map[string]any{"type": "string", "enum": []string{"scene", "performance", "quality"}},
					"maxItems": 3,
				},
				"limit": map[string]any{"type": "integer", "minimum": 1, "maximum": maxDevInspectionItems},
			},
			"additionalProperties": false,
		},
		Allow: func(caller C) bool {
			return isDevelopment != nil && isDevelopment(caller)
		},
		Execute: func(ctx context.Context, caller C, rawArgs json.RawMessage) (any, error) {
			if inspect == nil || isDevelopment == nil || !isDevelopment(caller) {
				return nil, errors.New("development inspection is unavailable")
			}
			var request DevInspectionRequest
			if err := json.Unmarshal(rawArgs, &request); err != nil {
				return nil, err
			}
			if len(request.Scene) > 128 {
				return nil, errors.New("scene selector exceeds 128 bytes")
			}
			if request.Limit <= 0 {
				request.Limit = 20
			} else if request.Limit > maxDevInspectionItems {
				request.Limit = maxDevInspectionItems
			}
			if len(request.Categories) > 3 {
				return nil, errors.New("at most three inspection categories are allowed")
			}
			for _, category := range request.Categories {
				switch category {
				case "scene", "performance", "quality":
				default:
					return nil, errors.New("unsupported inspection category: " + category)
				}
			}
			result, err := inspect(ctx, caller, request)
			if err != nil {
				return nil, err
			}
			encoded, err := json.Marshal(result)
			if err != nil {
				return nil, err
			}
			if len(encoded) > maxDevInspectionBytes {
				return nil, errors.New("development inspection result exceeds 64 KiB")
			}
			return json.RawMessage(encoded), nil
		},
	}
}

// ServeManifest writes the W3C WebMCP discovery JSON for browser bridges.
func (s *Server[C]) ServeManifest(w http.ResponseWriter, r *http.Request, caller C, role string, manifestCtx ...map[string]any) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var ctxMap map[string]any
	if len(manifestCtx) > 0 {
		ctxMap = manifestCtx[0]
	}
	payload := wire.Manifest{
		Protocol:    s.cfg.ManifestProtocol,
		MCPEndpoint: s.cfg.EndpointPath,
		Role:        role,
		Context:     ctxMap,
		Tools:       s.ToolsFor(caller),
	}
	body, err := json.Marshal(payload)
	if err != nil {
		http.Error(w, "Failed to encode manifest", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(body)
}

// ServeRPC handles one Streamable HTTP JSON-RPC 2.0 MCP request or notification.
func (s *Server[C]) ServeRPC(w http.ResponseWriter, r *http.Request, caller C) {
	if !s.allowsOrigin(r) {
		writeRPCError(w, http.StatusForbidden, json.RawMessage("null"), wire.CodeInvalidRequest, "Origin is not allowed")
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.cfg.Limiter != nil {
		key := "mcp"
		if s.cfg.LimiterKey != nil {
			if custom := strings.TrimSpace(s.cfg.LimiterKey(r, caller)); custom != "" {
				key = custom
			}
		}
		if !s.cfg.Limiter.Allow(key, s.cfg.RateLimit, s.cfg.RateWindow) {
			w.Header().Set("Retry-After", "1")
			writeRPCError(w, http.StatusTooManyRequests, json.RawMessage("null"), wire.CodeRateLimited, "Rate limit exceeded")
			return
		}
	}
	ct, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || ct != "application/json" {
		writeRPCError(w, http.StatusUnsupportedMediaType, json.RawMessage("null"), wire.CodeInvalidRequest, "Content-Type must be application/json")
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, s.cfg.MaxBodyBytes+1))
	if err != nil {
		writeRPCError(w, http.StatusBadRequest, json.RawMessage("null"), wire.CodeParseError, "Failed to read request body")
		return
	}
	if int64(len(body)) > s.cfg.MaxBodyBytes {
		writeRPCError(w, http.StatusRequestEntityTooLarge, json.RawMessage("null"), wire.CodeInvalidRequest, "Request body exceeds limit")
		return
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		writeRPCError(w, http.StatusBadRequest, json.RawMessage("null"), wire.CodeParseError, "Expected a JSON-RPC 2.0 object")
		return
	}

	var req wire.RPCRequest
	if err := json.Unmarshal(trimmed, &req); err != nil {
		writeRPCError(w, http.StatusBadRequest, json.RawMessage("null"), wire.CodeParseError, "Malformed JSON-RPC payload")
		return
	}
	if req.JSONRPC != "2.0" || strings.TrimSpace(req.Method) == "" {
		id := req.ID
		if len(id) == 0 {
			id = json.RawMessage("null")
		}
		writeRPCError(w, http.StatusBadRequest, id, wire.CodeInvalidRequest, "Invalid JSON-RPC 2.0 envelope")
		return
	}

	// JSON-RPC notifications omit ID and finish with 202 Accepted.
	if len(bytes.TrimSpace(req.ID)) == 0 {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusAccepted)
		return
	}

	switch req.Method {
	case "initialize":
		result := map[string]any{
			"protocolVersion": wire.ProtocolVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{"listChanged": false},
			},
			"serverInfo": map[string]any{
				"name":    s.cfg.ServerName,
				"version": s.cfg.ServerVersion,
			},
		}
		if s.cfg.Instructions != "" {
			result["instructions"] = s.cfg.Instructions
		}
		writeRPCResult(w, req.ID, result)
	case "ping":
		writeRPCResult(w, req.ID, map[string]any{})
	case "tools/list":
		writeRPCResult(w, req.ID, map[string]any{
			"tools": s.ToolsFor(caller),
		})
	case "tools/call":
		s.handleCall(w, r, caller, req)
	default:
		writeRPCError(w, http.StatusOK, req.ID, wire.CodeMethodNotFound, "Unsupported MCP method: "+req.Method)
	}
}

func (s *Server[C]) handleCall(w http.ResponseWriter, r *http.Request, caller C, req wire.RPCRequest) {
	var params wire.CallParams
	if len(bytes.TrimSpace(req.Params)) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.Name) == "" {
		writeRPCError(w, http.StatusOK, req.ID, wire.CodeInvalidParams, "tools/call requires a tool name")
		return
	}
	idx, ok := s.byID[params.Name]
	if !ok {
		writeRPCError(w, http.StatusOK, req.ID, wire.CodeMethodNotFound, "Unknown tool: "+params.Name)
		return
	}
	entry := s.tools[idx]
	if entry.def.Allow != nil && !entry.def.Allow(caller) {
		writeRPCError(w, http.StatusOK, req.ID, wire.CodeForbidden, "Insufficient role permissions for "+params.Name)
		return
	}
	args := bytes.TrimSpace(params.Arguments)
	if len(args) == 0 || bytes.Equal(args, []byte("null")) {
		args = []byte("{}")
	}
	if args[0] != '{' {
		writeRPCError(w, http.StatusOK, req.ID, wire.CodeInvalidParams, "Tool arguments must be a JSON object")
		return
	}
	value, err := entry.def.Execute(r.Context(), caller, json.RawMessage(args))
	if err != nil {
		var rpcErr *wire.Error
		if errors.As(err, &rpcErr) && rpcErr != nil {
			writeRPCError(w, http.StatusOK, req.ID, rpcErr.Code, rpcErr.Message)
			return
		}
		writeRPCResult(w, req.ID, wire.CallResult{
			Content: []wire.ContentBlock{{Type: "text", Text: err.Error()}},
			IsError: true,
		})
		return
	}
	formatted, mErr := json.Marshal(value)
	if mErr != nil {
		writeRPCError(w, http.StatusOK, req.ID, wire.CodeInternalError, "Failed to serialize tool result")
		return
	}
	if len(formatted) > s.cfg.MaxResultBytes {
		writeRPCError(w, http.StatusOK, req.ID, wire.CodeInternalError, "Tool result exceeds maximum allowed size")
		return
	}
	callResult := wire.CallResult{
		Content: []wire.ContentBlock{{Type: "text", Text: string(formatted)}},
	}
	if value != nil {
		callResult.StructuredContent = json.RawMessage(formatted)
	}
	writeRPCResult(w, req.ID, callResult)
}

func writeRPCResult(w http.ResponseWriter, id json.RawMessage, result any) {
	body, err := json.Marshal(wire.RPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	})
	if err != nil {
		writeRPCError(w, http.StatusOK, id, wire.CodeInternalError, "Failed to serialize result")
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

func writeRPCError(w http.ResponseWriter, status int, id json.RawMessage, code int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(wire.RPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error:   &wire.RPCError{Code: code, Message: message},
	})
}

// FormAttrs returns progressive-enhancement W3C WebMCP attributes for HTML forms.
func FormAttrs(toolName, description string) markup.AttrList {
	name := strings.TrimSpace(toolName)
	if name == "" {
		return nil
	}
	return markup.Attrs(
		markup.Attr("toolname", name),
		markup.Attr("tooldescription", strings.TrimSpace(description)),
		markup.Attr("data-webmcp-tool", name),
	)
}
