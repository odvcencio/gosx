//go:build js && wasm

package webmcp

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"syscall/js"

	"m31labs.dev/gosx/client/browser"
	"m31labs.dev/gosx/webmcp/wire"
)

type bridge struct {
	ctx      context.Context
	cancel   context.CancelFunc
	cfg      Config
	doc      browser.Document
	mc       js.Value
	endpoint string

	mu            sync.Mutex
	disposed      bool
	mode          string // "registerTool" or "provideContext"
	registered    []string
	execCallbacks []js.Func
	listeners     []*browser.Listener
}

func mountPlatform(parent context.Context, cfg Config) *Handle {
	ctx, cancel := context.WithCancel(parent)
	b := &bridge{
		ctx:      ctx,
		cancel:   cancel,
		cfg:      cfg,
		doc:      browser.CurrentDocument(),
		endpoint: "/mcp",
	}
	nav := js.Global().Get("navigator")
	if !nav.Truthy() {
		return &Handle{refresh: func() {}, dispose: cancel}
	}
	mc := nav.Get("modelContext")
	if !mc.Truthy() || (mc.Type() != js.TypeObject && mc.Type() != js.TypeFunction) {
		return &Handle{refresh: func() {}, dispose: cancel}
	}
	b.mc = mc
	if mc.Get("registerTool").Type() == js.TypeFunction {
		b.mode = "registerTool"
	} else if mc.Get("provideContext").Type() == js.TypeFunction {
		b.mode = "provideContext"
	} else {
		return &Handle{refresh: func() {}, dispose: cancel}
	}

	b.listeners = append(b.listeners,
		b.doc.On("gosx:navigate", func(browser.Event) { go b.refresh() }),
		browser.Window().On("popstate", func(browser.Event) { go b.refresh() }),
	)
	go b.refresh()
	return &Handle{
		refresh: func() { go b.refresh() },
		dispose: b.dispose,
	}
}

func (b *bridge) dispose() {
	b.cancel()
	b.mu.Lock()
	if b.disposed {
		b.mu.Unlock()
		return
	}
	b.disposed = true
	b.clearLocked()
	listeners := b.listeners
	b.listeners = nil
	b.mu.Unlock()
	for _, l := range listeners {
		l.Dispose()
	}
}

func (b *bridge) clearLocked() {
	if b.mc.Truthy() {
		if b.mode == "registerTool" && b.mc.Get("unregisterTool").Type() == js.TypeFunction {
			for _, name := range b.registered {
				func(n string) {
					defer func() { _ = recover() }()
					b.mc.Call("unregisterTool", n)
				}(name)
			}
		} else if b.mode == "provideContext" && b.mc.Get("clearContext").Type() == js.TypeFunction {
			func() {
				defer func() { _ = recover() }()
				b.mc.Call("clearContext")
			}()
		}
	}
	b.registered = nil
	for _, fn := range b.execCallbacks {
		fn.Release()
	}
	b.execCallbacks = nil
}

func (b *bridge) refresh() {
	if b.ctx.Err() != nil {
		return
	}
	loc := browser.CurrentLocation()
	manifestURL := b.cfg.ManifestURL
	if loc.Search != "" {
		manifestURL += loc.Search
	}
	resp, err := browser.Fetch(b.ctx, browser.FetchRequest{
		Method:  "GET",
		URL:     manifestURL,
		Headers: map[string]string{"Accept": "application/json"},
	})
	if err != nil || b.ctx.Err() != nil || resp.Status < 200 || resp.Status >= 300 {
		return
	}
	var manifest wire.Manifest
	if err := json.Unmarshal(resp.Body, &manifest); err != nil {
		return
	}

	b.mu.Lock()
	defer b.mu.Unlock()
	if b.disposed || b.ctx.Err() != nil {
		return
	}
	if manifest.MCPEndpoint != "" {
		b.endpoint = manifest.MCPEndpoint
	}
	b.clearLocked()

	defs := make([]any, 0, len(manifest.Tools))
	for _, tool := range manifest.Tools {
		def, fn := b.buildToolDef(tool)
		b.execCallbacks = append(b.execCallbacks, fn)
		b.registered = append(b.registered, tool.Name)
		defs = append(defs, def)
	}
	if b.mode == "registerTool" {
		for _, def := range defs {
			func(d any) {
				defer func() { _ = recover() }()
				b.mc.Call("registerTool", d)
			}(def)
		}
	} else if b.mode == "provideContext" {
		func() {
			defer func() { _ = recover() }()
			opts := js.Global().Get("Object").New()
			arr := js.Global().Get("Array").New(len(defs))
			for i, d := range defs {
				arr.SetIndex(i, d)
			}
			opts.Set("tools", arr)
			b.mc.Call("provideContext", opts)
		}()
	}
	if b.cfg.BodyFlagAttr != "" {
		if body := b.doc.Body(); body.Valid() {
			body.SetAttr(b.cfg.BodyFlagAttr, "ready")
		}
	}
}

func (b *bridge) buildToolDef(tool wire.ManifestTool) (js.Value, js.Func) {
	obj := js.Global().Get("Object").New()
	obj.Set("name", tool.Name)
	obj.Set("description", tool.Description)

	schemaVal := parseJSJSON(string(tool.InputSchema))
	if !schemaVal.Truthy() {
		schemaVal = js.Global().Get("Object").New()
		schemaVal.Set("type", "object")
	}
	obj.Set("inputSchema", schemaVal)

	ann := js.Global().Get("Object").New()
	ann.Set("readOnlyHint", tool.Annotations.ReadOnlyHint)
	ann.Set("destructiveHint", tool.Annotations.DestructiveHint)
	ann.Set("idempotentHint", tool.Annotations.IdempotentHint)
	ann.Set("openWorldHint", tool.Annotations.OpenWorldHint)
	obj.Set("annotations", ann)

	toolName := tool.Name
	readOnly := tool.Annotations.ReadOnlyHint
	execFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		rawArgs := "{}"
		if len(args) > 0 && args[0].Truthy() {
			rawArgs = stringifyJSJSON(args[0])
		}
		return newJSPromise(func(resolve, reject js.Value) {
			go b.invokeTool(toolName, rawArgs, readOnly, resolve, reject)
		})
	})
	obj.Set("execute", execFn)
	return obj, execFn
}

func (b *bridge) invokeTool(toolName, rawArgs string, readOnly bool, resolve, reject js.Value) {
	if b.ctx.Err() != nil {
		rejectError(reject, "WebMCP bridge disposed")
		return
	}
	b.mu.Lock()
	endpoint := b.endpoint
	b.mu.Unlock()

	rpcPayload := wire.RPCRequest{
		JSONRPC: "2.0",
		ID:      json.RawMessage("1"),
		Method:  "tools/call",
		Params: mustMarshalRaw(wire.CallParams{
			Name:      toolName,
			Arguments: json.RawMessage(rawArgs),
		}),
	}
	bodyBytes, err := json.Marshal(rpcPayload)
	if err != nil {
		rejectError(reject, err.Error())
		return
	}

	headers := map[string]string{
		"Content-Type": "application/json",
		"Accept":       "application/json",
	}
	if csrf := b.doc.Query(b.cfg.CSRFSelector); csrf.Valid() {
		if token := csrf.Value(); token != "" {
			headers["X-CSRF-Token"] = token
		}
	}

	resp, err := browser.Fetch(b.ctx, browser.FetchRequest{
		Method:  "POST",
		URL:     endpoint,
		Headers: headers,
		Body:    bodyBytes,
	})
	if err != nil {
		rejectError(reject, err.Error())
		return
	}

	var rpcResp struct {
		Result struct {
			Content           []wire.ContentBlock `json:"content"`
			StructuredContent json.RawMessage     `json:"structuredContent"`
			IsError           bool                `json:"isError"`
		} `json:"result"`
		Error *wire.RPCError `json:"error"`
	}
	if err := json.Unmarshal(resp.Body, &rpcResp); err != nil {
		rejectError(reject, fmt.Sprintf("invalid MCP response (HTTP %d)", resp.Status))
		return
	}
	if rpcResp.Error != nil {
		rejectError(reject, rpcResp.Error.Message)
		return
	}
	if rpcResp.Result.IsError {
		msg := "tool execution failed"
		if len(rpcResp.Result.Content) > 0 && rpcResp.Result.Content[0].Text != "" {
			msg = rpcResp.Result.Content[0].Text
		}
		rejectError(reject, msg)
		return
	}

	if !readOnly && b.cfg.OnMutate != nil {
		b.cfg.OnMutate(toolName, rpcResp.Result.StructuredContent)
	}

	out := js.Global().Get("Object").New()
	contentArr := js.Global().Get("Array").New(len(rpcResp.Result.Content))
	for i, c := range rpcResp.Result.Content {
		item := js.Global().Get("Object").New()
		item.Set("type", c.Type)
		item.Set("text", c.Text)
		contentArr.SetIndex(i, item)
	}
	out.Set("content", contentArr)
	if len(rpcResp.Result.StructuredContent) > 0 {
		if parsed := parseJSJSON(string(rpcResp.Result.StructuredContent)); parsed.Truthy() {
			out.Set("structuredContent", parsed)
		}
	}
	resolve.Invoke(out)
}

func mustMarshalRaw(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return json.RawMessage(b)
}

func newJSPromise(executor func(resolve, reject js.Value)) js.Value {
	var fn js.Func
	fn = js.FuncOf(func(_ js.Value, args []js.Value) any {
		defer fn.Release()
		if len(args) >= 2 {
			executor(args[0], args[1])
		}
		return nil
	})
	return js.Global().Get("Promise").New(fn)
}

func rejectError(reject js.Value, msg string) {
	defer func() { _ = recover() }()
	errObj := js.Global().Get("Error").New(msg)
	reject.Invoke(errObj)
}

func parseJSJSON(raw string) (out js.Value) {
	defer func() {
		if recover() != nil {
			out = js.Undefined()
		}
	}()
	if raw == "" {
		return js.Undefined()
	}
	return js.Global().Get("JSON").Call("parse", raw)
}

func stringifyJSJSON(val js.Value) (out string) {
	defer func() {
		if recover() != nil {
			out = "{}"
		}
	}()
	s := js.Global().Get("JSON").Call("stringify", val)
	if s.Type() == js.TypeString && s.String() != "" {
		return s.String()
	}
	return "{}"
}
