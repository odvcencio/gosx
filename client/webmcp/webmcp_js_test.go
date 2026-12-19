//go:build js && wasm

package webmcp

import (
	"context"
	"strings"
	"syscall/js"
	"testing"
	"time"

	"m31labs.dev/gosx/client/browser"
	"m31labs.dev/gosx/client/jsutil"
	"m31labs.dev/gosx/internal/jsreentry"
	"m31labs.dev/gosx/webmcp/wire"
)

func TestSameOriginURL(t *testing.T) {
	const origin = "https://app.example"
	const page = origin + "/work/task"
	for _, tt := range []struct {
		input string
		want  string
	}{
		{"/mcp", origin + "/mcp"},
		{"./mcp", origin + "/work/mcp"},
		{"https://APP.example:443/mcp", origin + "/mcp"},
		{"https://other.example/mcp", ""},
		{"http://app.example/mcp", ""},
		{"https://app.example:8443/mcp", ""},
		{"https://user@app.example/mcp", ""},
		{"file:///mcp", ""},
		{"https://[", ""},
	} {
		t.Run(tt.input, func(t *testing.T) {
			u, ok := sameOriginURL(tt.input, page, origin)
			if ok != (tt.want != "") {
				t.Fatalf("accepted = %v, expected URL %q", ok, tt.want)
			}
			if ok && u.Get("href").String() != tt.want {
				t.Errorf("resolved to %q, want %q", u.Get("href").String(), tt.want)
			}
		})
	}
}

// TestRegisterToolsFailedRegistrationKeepsForeignTool verifies that a
// rejected duplicate registration is not recorded as owned, so disposing
// the bridge never unregisters the pre-existing owner's tool.
func TestRegisterToolsFailedRegistrationKeepsForeignTool(t *testing.T) {
	mc := js.Global().Call("eval", `({
		tools: {search: {name: "search", owner: "other"}},
		unregistered: [],
		registerTool(d) { if (this.tools[d.name]) throw new Error("duplicate tool"); this.tools[d.name] = d; },
		unregisterTool(n) { this.unregistered.push(n); delete this.tools[n]; },
	})`)
	b := &bridge{mc: mc, mode: "registerTool"}
	mkDef := func(name string) js.Value {
		def := js.Global().Get("Object").New()
		def.Set("name", name)
		return def
	}
	searchFn := js.FuncOf(func(this js.Value, args []js.Value) any { return nil })
	otherFn := js.FuncOf(func(this js.Value, args []js.Value) any { return nil })
	if b.registerTools([]toolRegistration{
		{name: "search", def: mkDef("search"), fn: searchFn},
		{name: "other", def: mkDef("other"), fn: otherFn},
	}) {
		t.Fatal("registerTools reported success despite duplicate rejection")
	}
	if len(b.registered) != 1 || b.registered[0] != "other" {
		t.Fatalf("registered = %v, want [other]", b.registered)
	}
	b.clearLocked()
	if mc.Get("tools").Get("search").IsUndefined() {
		t.Fatal("foreign search tool was unregistered by bridge dispose")
	}
	if mc.Get("tools").Get("other").IsUndefined() == false {
		t.Fatal("owned other tool was not unregistered")
	}
	if n := mc.Get("unregistered").Get("length").Int(); n != 1 {
		t.Fatalf("unregistered calls = %d, want 1 (other only)", n)
	}
}

func TestDisposeAbortsPendingToolAndRejectsPromise(t *testing.T) {
	probe := jsreentry.Install(t)
	// Leave the transport promise pending even on abort. The browser tool's
	// promise must still settle independently of the transport.
	fixture := js.Global().Get("Function").New(`
		let started;
		const fixture = {
			started: new Promise(resolve => { started = resolve; }),
			aborts: 0,
			registerTool(tool) { this.tool = tool; },
			unregisterTool(name) { if (this.tool.name === name) delete this.tool; },
			execute() {
				return Promise.resolve().then(() => this.tool.execute({}))
					.then(() => "resolved", error => error.message);
			},
			fetch(url, options) {
				options.signal.addEventListener("abort", () => { fixture.aborts++; });
				started();
				return new Promise(() => {});
			}
		};
		return fixture;
	`).Invoke()
	global := js.Global()
	defer global.Set("fetch", global.Get("fetch"))
	global.Set("fetch", fixture.Get("fetch"))
	if !global.Get("document").Truthy() {
		defer global.Delete("document")
		global.Set("document", global.Call("eval", "({querySelector() { return null; }})"))
	}
	ctx, cancel := context.WithCancel(t.Context())
	b := &bridge{ctx: ctx, cancel: cancel, mc: fixture, mode: "registerTool", doc: browser.CurrentDocument()}
	b.cfg.CSRFSelector = "input[name=csrf]"
	defer b.dispose()
	def, fn := b.buildToolDef(wire.ManifestTool{Name: "media"}, "/mcp", 0)
	if !b.registerTools([]toolRegistration{{name: "media", def: def, fn: fn}}) {
		t.Fatal("could not register media tool")
	}
	wait, stop := context.WithTimeout(t.Context(), 3*time.Second)
	defer stop()
	result := fixture.Call("execute")
	if _, err := jsutil.AwaitPromiseContext(wait, fixture.Get("started")); err != nil {
		t.Fatalf("waiting for fetch: %v", err)
	}
	b.dispose()
	value, err := jsutil.AwaitPromiseContext(wait, result)
	probe.AssertNone(t, "executing and disposing a pending WebMCP tool")
	if err != nil || !strings.Contains(value.String(), context.Canceled.Error()) {
		t.Fatalf("tool result = %v, err = %v, want cancellation rejection", value, err)
	}
	if fixture.Get("aborts").Int() != 1 || !fixture.Get("tool").IsUndefined() || len(b.execCallbacks) != 0 {
		t.Fatal("dispose must abort once, unregister the tool and release its callback")
	}
}
