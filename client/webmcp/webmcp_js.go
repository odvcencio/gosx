//go:build js && wasm

package webmcp

import (
	"context"
	"encoding/json"
	"sync"
	"syscall/js"

	"m31labs.dev/gosx/client/browser"
	"m31labs.dev/gosx/webmcp/wire"
)

type bridge struct {
	ctx    context.Context
	cancel context.CancelFunc
	cfg    Config
	doc    browser.Document
	mc     js.Value

	mu            sync.Mutex
	disposed      bool
	refreshID     uint64
	mode          string // "registerTool" or "provideContext"
	registered    []string
	execCallbacks []js.Func
	listeners     []*browser.Listener
}

func mountPlatform(parent context.Context, cfg Config) *Handle {
	ctx, cancel := context.WithCancel(parent)
	b := &bridge{
		ctx:    ctx,
		cancel: cancel,
		cfg:    cfg,
		doc:    browser.CurrentDocument(),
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
		b.doc.On("gosx:navigate", func(browser.Event) { b.refresh() }),
		browser.Window().On("popstate", func(browser.Event) { b.refresh() }),
	)
	b.refresh()
	return &Handle{
		refresh: b.refresh,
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

// Resolve using the browser's URL parser so the check and fetch agree on
// how to interpret the destination.
func sameOriginURL(raw, href, origin string) (resolved js.Value, ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	resolved = js.Global().Get("URL").New(raw, href)
	protocol := resolved.Get("protocol").String()
	return resolved, (protocol == "http:" || protocol == "https:") &&
		resolved.Get("origin").String() == origin &&
		resolved.Get("username").String() == "" && resolved.Get("password").String() == ""
}

func (b *bridge) refresh() {
	b.mu.Lock()
	if b.disposed || b.ctx.Err() != nil {
		b.mu.Unlock()
		return
	}
	b.refreshID++
	id := b.refreshID
	b.mu.Unlock()
	go b.loadManifest(id, browser.CurrentLocation())
}

func (b *bridge) loadManifest(id uint64, loc browser.Location) {
	manifestURL, ok := sameOriginURL(b.cfg.ManifestURL, loc.Href, loc.Origin)
	if !ok {
		return
	}
	query := manifestURL.Get("search").String()
	if loc.Search != "" {
		if query == "" {
			manifestURL.Set("search", loc.Search)
		} else {
			manifestURL.Set("search", query+"&"+loc.Search[1:])
		}
	}
	resp, err := browser.Fetch(b.ctx, browser.FetchRequest{
		Method:     "GET",
		URL:        manifestURL.Get("href").String(),
		Headers:    map[string]string{"Accept": "application/json"},
		SameOrigin: true,
	})
	if err != nil || b.ctx.Err() != nil || resp.Status < 200 || resp.Status >= 300 {
		return
	}
	var manifest wire.Manifest
	if err := json.Unmarshal(resp.Body, &manifest); err != nil {
		return
	}

	rawEndpoint := manifest.MCPEndpoint
	if rawEndpoint == "" {
		rawEndpoint = "/mcp"
	}
	endpoint, ok := sameOriginURL(rawEndpoint, loc.Href, loc.Origin)
	if !ok {
		return
	}

	b.mu.Lock()
	defer b.mu.Unlock()
	if b.disposed || b.ctx.Err() != nil || b.refreshID != id {
		return
	}
	b.clearLocked()

	allRegistered := true
	if b.mode == "registerTool" {
		regs := make([]toolRegistration, 0, len(manifest.Tools))
		for _, tool := range manifest.Tools {
			def, fn := b.buildToolDef(tool, endpoint.Get("href").String(), id)
			regs = append(regs, toolRegistration{name: tool.Name, def: def, fn: fn})
		}
		// Ownership is recorded only for tools the host accepted, so a
		// later clearLocked can never unregister another owner's tool.
		allRegistered = b.registerTools(regs)
	}
	if b.mode == "provideContext" {
		defs := make([]any, 0, len(manifest.Tools))
		for _, tool := range manifest.Tools {
			def, fn := b.buildToolDef(tool, endpoint.Get("href").String(), id)
			b.execCallbacks = append(b.execCallbacks, fn)
			b.registered = append(b.registered, tool.Name)
			defs = append(defs, def)
		}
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
	if allRegistered && b.cfg.BodyFlagAttr != "" {
		if body := b.doc.Body(); body.Valid() {
			body.SetAttr(b.cfg.BodyFlagAttr, "ready")
		}
	}
}

type toolRegistration struct {
	name string
	def  js.Value
	fn   js.Func
}

// registerTools registers each definition, recording ownership only on
// success and releasing the execute callback on failure. It reports
// whether every registration succeeded.
func (b *bridge) registerTools(regs []toolRegistration) bool {
	allOK := true
	for _, reg := range regs {
		if b.callRegisterTool(reg.def) {
			b.execCallbacks = append(b.execCallbacks, reg.fn)
			b.registered = append(b.registered, reg.name)
		} else {
			reg.fn.Release()
			allOK = false
		}
	}
	return allOK
}

func (b *bridge) callRegisterTool(def js.Value) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	b.mc.Call("registerTool", def)
	return true
}

func (b *bridge) buildToolDef(tool wire.ManifestTool, endpoint string, refreshID uint64) (js.Value, js.Func) {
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
			go b.invokeTool(endpoint, toolName, rawArgs, readOnly, refreshID, resolve, reject)
		})
	})
	obj.Set("execute", execFn)
	return obj, execFn
}

func (b *bridge) invokeTool(endpoint, toolName, rawArgs string, readOnly bool, refreshID uint64, resolve, reject js.Value) {
	if b.ctx.Err() != nil {
		rejectError(reject, "WebMCP bridge disposed")
		return
	}
	b.mu.Lock()
	stale := b.refreshID != refreshID
	b.mu.Unlock()
	if stale {
		rejectError(reject, "WebMCP tool registration has changed")
		return
	}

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
		Method:     "POST",
		URL:        endpoint,
		Headers:    headers,
		Body:       bodyBytes,
		SameOrigin: true,
	})
	if err != nil {
		rejectError(reject, err.Error())
		return
	}

	parsed := parseToolCallResponse(resp.Body, resp.Status)
	if parsed.errMessage != "" {
		rejectError(reject, parsed.errMessage)
		return
	}
	if parsed.isError {
		msg := "tool execution failed"
		if parsed.errText != "" {
			msg = parsed.errText
		}
		rejectError(reject, msg)
		return
	}

	if !readOnly && b.cfg.OnMutate != nil {
		b.cfg.OnMutate(toolName, parsed.structured)
	}

	out := js.Global().Get("Object").New()
	contentArr := js.Global().Get("Array").New(len(parsed.content))
	for i, c := range parsed.content {
		item := js.Global().Get("Object").New()
		item.Set("type", c.Type)
		item.Set("text", c.Text)
		contentArr.SetIndex(i, item)
	}
	out.Set("content", contentArr)
	if len(parsed.structured) > 0 {
		if parsed := parseJSJSON(string(parsed.structured)); parsed.Truthy() {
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
