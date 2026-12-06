//go:build js && wasm && !gosx_tiny_islands_only && !gosx_runtime_core && !gosx_runtime_collab

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"strings"
	"syscall/js"
	"testing"

	"github.com/rivo/uniseg"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/client/bridge"
	runtimewasm "m31labs.dev/gosx/client/runtime/wasm"
	"m31labs.dev/gosx/client/vm"
	rootengine "m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

func compileIslandProgram(t *testing.T, source string) *program.Program {
	t.Helper()

	irProg, err := gosx.Compile([]byte(source))
	if err != nil {
		t.Fatalf("compile: %v", err)
	}

	for i, comp := range irProg.Components {
		if !comp.IsIsland {
			continue
		}
		prog, err := ir.LowerIsland(irProg, i)
		if err != nil {
			t.Fatalf("lower island: %v", err)
		}
		return prog
	}

	t.Fatal("no island component found")
	return nil
}

func setGlobalFunc(t *testing.T, name string, fn func(this js.Value, args []js.Value) any) {
	t.Helper()

	prev := js.Global().Get(name)
	wrapped := js.FuncOf(fn)
	js.Global().Set(name, wrapped)
	t.Cleanup(func() {
		wrapped.Release()
		js.Global().Set(name, prev)
	})
}

func setGlobalValue(t *testing.T, name string, value any) {
	t.Helper()

	prev := js.Global().Get(name)
	js.Global().Set(name, value)
	t.Cleanup(func() {
		js.Global().Set(name, prev)
	})
}

func uint8ArrayFromBytes(b []byte) js.Value {
	arr := js.Global().Get("Uint8Array").New(len(b))
	js.CopyBytesToJS(arr, b)
	return arr
}

func TestRuntimeHydrateAndDispatchCompiledGSX(t *testing.T) {
	prog := compileIslandProgram(t, `package main

//gosx:island
func Counter() Node {
	count := signal.New(0)
	increment := func() { count.Set(count.Get() + 1) }
	return <div class="counter">
		<span>{count.Get()}</span>
		<button onClick={increment}>+</button>
	</div>
}`)

	data, err := program.EncodeJSON(prog)
	if err != nil {
		t.Fatalf("encode json: %v", err)
	}

	var patchIslandID string
	var patches []vm.PatchOp
	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any {
		patchIslandID = args[0].String()
		if err := json.Unmarshal([]byte(args[1].String()), &patches); err != nil {
			t.Fatalf("unmarshal patches: %v", err)
		}
		return nil
	})
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	registerRuntime(bridge.New())

	hydrateRet := js.Global().Get("__gosx_hydrate").Invoke("counter-0", prog.Name, `{}`, string(data), "json")
	if !hydrateRet.IsNull() {
		t.Fatalf("expected null hydrate result, got %q", hydrateRet.String())
	}

	actionRet := js.Global().Get("__gosx_action").Invoke("counter-0", "increment", `{}`)
	if got := actionRet.Int(); got <= 0 {
		t.Fatalf("expected positive patch count, got %d", got)
	}

	if patchIslandID != "counter-0" {
		t.Fatalf("expected patches for counter-0, got %q", patchIslandID)
	}
	if len(patches) == 0 {
		t.Fatal("expected patches from wasm dispatch")
	}

	foundTextPatch := false
	for _, patch := range patches {
		if patch.Kind == vm.PatchSetText && patch.Text == "1" {
			foundTextPatch = true
		}
	}
	if !foundTextPatch {
		t.Fatalf("expected text patch setting counter to 1, got %#v", patches)
	}
}

func TestRuntimeBinaryHydrateDisposeAndErrors(t *testing.T) {
	prog := compileIslandProgram(t, `package main

//gosx:island
func Toggle() Node {
	visible := signal.New(false)
	toggle := func() { visible.Set(!visible.Get()) }
	return <div>
		<p>{visible.Get()}</p>
		<button onClick={toggle}>Toggle</button>
	</div>
}`)

	data, err := program.EncodeBinary(prog)
	if err != nil {
		t.Fatalf("encode binary: %v", err)
	}

	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	registerRuntime(bridge.New())

	hydrateRet := js.Global().Get("__gosx_hydrate").Invoke("toggle-0", prog.Name, `{}`, uint8ArrayFromBytes(data), "bin")
	if !hydrateRet.IsNull() {
		t.Fatalf("expected null hydrate result, got %q", hydrateRet.String())
	}

	js.Global().Get("__gosx_dispose").Invoke("toggle-0")

	actionRet := js.Global().Get("__gosx_action").Invoke("toggle-0", "toggle", `{}`)
	if !strings.Contains(actionRet.String(), `error: island "toggle-0" not found`) {
		t.Fatalf("expected disposed island error, got %q", actionRet.String())
	}
}

func TestRuntimeSetSharedSignalExport(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	ret := js.Global().Get("__gosx_set_shared_signal").Invoke("$presence", `{"count":3}`)
	if !ret.IsNull() {
		t.Fatalf("expected null result, got %q", ret.String())
	}

	val, ok := b.GetStore().Get("$presence")
	if !ok {
		t.Fatal("expected shared signal to be set")
	}
	if val.Map()["count"].Number() != 3 {
		t.Fatalf("expected count 3, got %v", val.Map()["count"].Number())
	}
}

func TestRuntimeChangedSignalBatchExport(t *testing.T) {
	b := bridge.New()
	callback := inputBatchRuntimeFunc(b)
	defer callback.Release()
	notifications := 0
	b.SetSharedSignalCallback(func(string, string) { notifications++ })
	for range 2 {
		if ret := callback.Invoke(`{"$view":{"turn":"west"},"$selected":""}`, true); !ret.IsNull() {
			t.Fatal(ret)
		}
	}
	if notifications != 2 {
		t.Fatalf("unchanged batch notified: %d", notifications)
	}
	if ret := callback.Invoke(`{"$selected":""}`); !ret.IsNull() || notifications != 3 {
		t.Fatal("legacy pulse batch lost")
	}
}

func TestRuntimeGetSharedSignalExport(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	if err := b.SetSharedSignalJSON("$presence", `{"count":5}`); err != nil {
		t.Fatalf("set shared signal json: %v", err)
	}

	ret := js.Global().Get("__gosx_get_shared_signal").Invoke("$presence")
	if ret.Type() != js.TypeString {
		t.Fatalf("expected string result, got %v", ret.Type())
	}
	if got := ret.String(); !strings.Contains(got, `"count":5`) {
		t.Fatalf("unexpected shared signal json: %q", got)
	}
}

func TestRuntimeNotifiesSharedSignalChanges(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	var notifications []string
	setGlobalFunc(t, "__gosx_notify_shared_signal", func(this js.Value, args []js.Value) any {
		notifications = append(notifications, args[0].String()+"="+args[1].String())
		return nil
	})

	b := bridge.New()
	registerRuntime(b)

	ret := js.Global().Get("__gosx_set_shared_signal").Invoke("$video.playing", `true`)
	if !ret.IsNull() {
		t.Fatalf("expected null result, got %q", ret.String())
	}
	if len(notifications) != 1 {
		t.Fatalf("expected 1 notification, got %d", len(notifications))
	}
	if notifications[0] != "$video.playing=true" {
		t.Fatalf("unexpected notification payload: %q", notifications[0])
	}
}

// withNotifyFunction installs the page's notify function for a test. When
// batch is not nil it becomes the function's batch method, as the bootstrap
// installs it.
func withNotifyFunction(t *testing.T, one, batch func(args []js.Value) any) {
	t.Helper()

	notify := js.FuncOf(func(this js.Value, args []js.Value) any { return one(args) })
	t.Cleanup(notify.Release)
	if batch != nil {
		method := js.FuncOf(func(this js.Value, args []js.Value) any { return batch(args) })
		t.Cleanup(method.Release)
		notify.Set("batch", method)
	}
	prev := js.Global().Get("__gosx_notify_shared_signal")
	js.Global().Set("__gosx_notify_shared_signal", notify)
	t.Cleanup(func() { js.Global().Set("__gosx_notify_shared_signal", prev) })
}

func pairsOf(args []js.Value) map[string]string {
	pairs := map[string]string{}
	for i := 0; i+1 < len(args); i += 2 {
		pairs[args[i].String()] = args[i+1].String()
	}
	return pairs
}

func TestRuntimeInputBatchAnnouncesBatchDelivery(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())
	registerRuntime(bridge.New())

	// The page skips its own decoding of a batch only for a runtime that says it
	// validates the batch and returns every change itself.
	if !js.Global().Get("__gosx_set_input_batch").Get("batchDelivery").Truthy() {
		t.Fatal("__gosx_set_input_batch does not announce batch delivery")
	}
}

func TestRuntimeBatchChangesReachThePageInOneCall(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	var singles int
	var batches []map[string]string
	var callArgs []int
	withNotifyFunction(t,
		func([]js.Value) any { singles++; return nil },
		func(args []js.Value) any {
			callArgs = append(callArgs, len(args))
			batches = append(batches, pairsOf(args))
			return nil
		})
	registerRuntime(bridge.New())

	// The page is told what the runtime stored, in the form it has always had.
	batch := ` { "$view" : { "turn" : "west" , "n": 7.0 } , "$selected" : "tile-2" , "$count":3 } `
	if ret := js.Global().Get("__gosx_set_input_batch").Invoke(batch); !ret.IsNull() {
		t.Fatalf("batch result = %q", ret.String())
	}
	if singles != 0 || len(batches) != 1 || callArgs[0] != 6 {
		t.Fatalf("single calls = %d, batch calls = %d with %v arguments, want one call with three name and text pairs", singles, len(batches), callArgs)
	}
	want := map[string]string{"$view": `{"n":7,"turn":"west"}`, "$selected": `"tile-2"`, "$count": `3`}
	for name, text := range want {
		if batches[0][name] != text {
			t.Errorf("%s: page was told %q, want %q", name, batches[0][name], text)
		}
	}

	// A changed-only batch tells the page about the changes alone, and a snapshot
	// that changes nothing does not call it.
	batches = nil
	if ret := js.Global().Get("__gosx_set_input_batch").Invoke(`{"$view":{"turn":"west","n":7},"$selected":"tile-9","$count":3}`, true); !ret.IsNull() {
		t.Fatalf("changed-only result = %q", ret.String())
	}
	if len(batches) != 1 || len(batches[0]) != 1 || batches[0]["$selected"] != `"tile-9"` {
		t.Fatalf("changed-only batch told the page %v", batches)
	}
	batches = nil
	js.Global().Get("__gosx_set_input_batch").Invoke(`{"$selected":"tile-9"}`, true)
	if len(batches) != 0 || singles != 0 {
		t.Fatalf("an unchanged snapshot called the page: %v, %d", batches, singles)
	}
}

func TestRuntimeBatchChangesReachAPageWithoutBatchMethodOneByOne(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	singles := map[string]string{}
	withNotifyFunction(t, func(args []js.Value) any { singles[args[0].String()] = args[1].String(); return nil }, nil)
	registerRuntime(bridge.New())

	if ret := js.Global().Get("__gosx_set_input_batch").Invoke(`{"$a": 1, "$b" : [1, 2]}`); !ret.IsNull() {
		t.Fatalf("batch result = %q", ret.String())
	}
	if len(singles) != 2 || singles["$a"] != "1" || singles["$b"] != "[1,2]" {
		t.Fatalf("page was told %v", singles)
	}
}

func TestRuntimeSingleWriteStillReachesThePageOnItsOwn(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	var singles []string
	var batches int
	withNotifyFunction(t,
		func(args []js.Value) any {
			singles = append(singles, args[0].String()+"="+args[1].String())
			return nil
		},
		func([]js.Value) any { batches++; return nil })
	registerRuntime(bridge.New())

	if ret := js.Global().Get("__gosx_set_shared_signal").Invoke("$video.playing", `true`); !ret.IsNull() {
		t.Fatalf("result = %q", ret.String())
	}
	if batches != 0 || len(singles) != 1 || singles[0] != "$video.playing=true" {
		t.Fatalf("single calls = %v, batch calls = %d", singles, batches)
	}
}

func TestRuntimeBatchRefusalsLeaveThePageUntold(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	var told int
	withNotifyFunction(t,
		func([]js.Value) any { told++; return nil },
		func([]js.Value) any { told++; return nil })
	registerRuntime(bridge.New())

	for _, bad := range []string{`{`, `[1]`, `"x"`, `{"": 1}`, `{"  ": 1}`, `{"$a": 1, "$b": }`} {
		if ret := js.Global().Get("__gosx_set_input_batch").Invoke(bad); ret.IsNull() {
			t.Errorf("%q was accepted", bad)
		}
	}
	if told != 0 {
		t.Fatalf("a refused batch told the page %d times", told)
	}
}

func TestRuntimeTextLayoutExport(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())
	setGlobalFunc(t, "__gosx_measure_text_batch", func(this js.Value, args []js.Value) any {
		if len(args) < 2 {
			t.Fatalf("expected 2 args, got %d", len(args))
		}

		var texts []string
		if err := json.Unmarshal([]byte(args[1].String()), &texts); err != nil {
			t.Fatalf("unmarshal texts: %v", err)
		}

		widths := make([]float64, len(texts))
		for i, text := range texts {
			graphemes := uniseg.NewGraphemes(text)
			for graphemes.Next() {
				widths[i]++
			}
		}

		data, err := json.Marshal(widths)
		if err != nil {
			t.Fatalf("marshal widths: %v", err)
		}
		return js.ValueOf(string(data))
	})
	setGlobalValue(t, "__gosx_segment_words", js.Global().Get("Function").New("text", `
		return JSON.stringify(Array.from(new Intl.Segmenter(undefined, { granularity: "word" }).segment(text), function(entry) {
			return entry.segment;
		}));
	`))

	registerRuntime(bridge.New())

	ret := js.Global().Get("__gosx_text_layout").Invoke("hello world from gosx", "16px serif", 11, "normal", 2)
	if ret.Type() != js.TypeObject {
		t.Fatalf("expected object result, got %v", ret.Type())
	}
	if ret.Get("lineCount").Int() != 2 {
		t.Fatalf("expected 2 lines, got %d", ret.Get("lineCount").Int())
	}
	if ret.Get("height").Float() != 4 {
		t.Fatalf("expected height 4, got %v", ret.Get("height").Float())
	}
	if ret.Get("byteLen").Int() != len("hello world from gosx") {
		t.Fatalf("expected byteLen %d, got %d", len("hello world from gosx"), ret.Get("byteLen").Int())
	}
	if ret.Get("runeCount").Int() != len([]rune("hello world from gosx")) {
		t.Fatalf("expected runeCount %d, got %d", len([]rune("hello world from gosx")), ret.Get("runeCount").Int())
	}

	lines := ret.Get("lines")
	if lines.Length() != 2 {
		t.Fatalf("expected 2 line entries, got %d", lines.Length())
	}
	if got := lines.Index(0).Get("text").String(); got != "hello world" {
		t.Fatalf("line 0 text: got %q", got)
	}
	if got := lines.Index(1).Get("text").String(); got != "from gosx" {
		t.Fatalf("line 1 text: got %q", got)
	}
	if got := lines.Index(0).Get("runeStart").Int(); got != 0 {
		t.Fatalf("line 0 runeStart: got %d", got)
	}
	if got := lines.Index(0).Get("runeEnd").Int(); got != 12 {
		t.Fatalf("line 0 runeEnd: got %d", got)
	}
	if got := lines.Index(1).Get("runeStart").Int(); got != 12 {
		t.Fatalf("line 1 runeStart: got %d", got)
	}
	if got := lines.Index(1).Get("runeEnd").Int(); got != 21 {
		t.Fatalf("line 1 runeEnd: got %d", got)
	}

	clampedRet := js.Global().Get("__gosx_text_layout").Invoke(
		"hello world from gosx",
		"16px serif",
		11,
		"normal",
		2,
		js.ValueOf(map[string]any{"maxLines": 1, "overflow": "ellipsis"}),
	)
	if clampedRet.Get("lineCount").Int() != 1 {
		t.Fatalf("expected clamped lineCount 1, got %d", clampedRet.Get("lineCount").Int())
	}
	if !clampedRet.Get("truncated").Bool() {
		t.Fatal("expected clamped layout to be truncated")
	}
	if got := clampedRet.Get("lines").Index(0).Get("text").String(); got != "hello worl…" {
		t.Fatalf("expected ellipsis clamp text, got %q", got)
	}

	emojiRet := js.Global().Get("__gosx_text_layout").Invoke("👨‍👩‍👧‍👦a", "16px serif", 1, "normal", 1)
	emojiLines := emojiRet.Get("lines")
	if emojiLines.Length() != 2 {
		t.Fatalf("expected 2 emoji line entries, got %d", emojiLines.Length())
	}
	if got := emojiLines.Index(0).Get("text").String(); got != "👨‍👩‍👧‍👦" {
		t.Fatalf("expected intact emoji grapheme, got %q", got)
	}

	softRet := js.Global().Get("__gosx_text_layout").Invoke("ab\u00adcd", "16px serif", 3, "normal", 1)
	softLines := softRet.Get("lines")
	if softLines.Length() != 2 {
		t.Fatalf("expected 2 soft-hyphen line entries, got %d", softLines.Length())
	}
	if got := softLines.Index(0).Get("text").String(); got != "ab-" {
		t.Fatalf("expected discretionary hyphen line, got %q", got)
	}

	wordRet := js.Global().Get("__gosx_text_layout").Invoke("hello,world", "16px serif", 7, "normal", 1)
	wordLines := wordRet.Get("lines")
	if wordLines.Length() != 2 {
		t.Fatalf("expected 2 punctuation-boundary line entries, got %d", wordLines.Length())
	}
	if got := wordLines.Index(0).Get("text").String(); got != "hello," {
		t.Fatalf("expected semantic run break at word boundary, got %q", got)
	}

	thaiRet := js.Global().Get("__gosx_text_layout").Invoke("สวัสดีครับโลก", "16px serif", 5, "normal", 1)
	thaiLines := thaiRet.Get("lines")
	if thaiLines.Length() != 3 {
		t.Fatalf("expected 3 Thai line entries, got %d", thaiLines.Length())
	}
	if got := thaiLines.Index(0).Get("text").String(); got != "สวัสดี" {
		t.Fatalf("expected Thai word boundary on line 0, got %q", got)
	}

	tabRet := js.Global().Get("__gosx_text_layout").Invoke("a\tb", "16px serif", 99, "pre-wrap", 1)
	if got := tabRet.Get("maxLineWidth").Float(); got != 9 {
		t.Fatalf("expected tab-stop width 9, got %v", got)
	}

	openRet := js.Global().Get("__gosx_text_layout").Invoke("(a", "16px serif", 1, "normal", 1)
	openLines := openRet.Get("lines")
	if openLines.Length() != 1 {
		t.Fatalf("expected 1 opening-punctuation line entry, got %d", openLines.Length())
	}
	if got := openLines.Index(0).Get("text").String(); got != "(a" {
		t.Fatalf("expected opening punctuation to stay with following glyph, got %q", got)
	}

	metricsRet := js.Global().Get("__gosx_text_layout_metrics").Invoke("hello world from gosx", "16px serif", 11, "normal", 2)
	if metricsRet.Type() != js.TypeObject {
		t.Fatalf("expected metrics object result, got %v", metricsRet.Type())
	}
	if got := metricsRet.Get("lineCount").Int(); got != 2 {
		t.Fatalf("metrics lineCount: got %d", got)
	}
	if got := metricsRet.Get("height").Float(); got != 4 {
		t.Fatalf("metrics height: got %v", got)
	}
	if got := metricsRet.Get("maxLineWidth").Float(); got != 11 {
		t.Fatalf("metrics maxLineWidth: got %v", got)
	}

	rangesRet := js.Global().Get("__gosx_text_layout_ranges").Invoke("ab\u00adcd", "16px serif", 3, "normal", 1)
	if rangesRet.Type() != js.TypeObject {
		t.Fatalf("expected ranges object result, got %v", rangesRet.Type())
	}
	rangeLines := rangesRet.Get("lines")
	if rangeLines.Length() != 2 {
		t.Fatalf("expected 2 range line entries, got %d", rangeLines.Length())
	}
	if got := rangeLines.Index(0).Get("softBreak").Bool(); !got {
		t.Fatalf("expected first range line to mark softBreak")
	}
}

func TestRuntimeSharedSignalsPatchOtherHydratedIslands(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	type patchCall struct {
		islandID string
		patches  []vm.PatchOp
	}

	var calls []patchCall
	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any {
		var patches []vm.PatchOp
		if err := json.Unmarshal([]byte(args[1].String()), &patches); err != nil {
			t.Fatalf("unmarshal patches: %v", err)
		}
		calls = append(calls, patchCall{
			islandID: args[0].String(),
			patches:  patches,
		})
		return nil
	})

	registerRuntime(bridge.New())

	writer := &program.Program{
		Name: "ThemeWriter",
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1}},
			{Kind: program.NodeElement, Tag: "button", Attrs: []program.Attr{{Kind: program.AttrEvent, Name: "click", Event: "switchTheme"}}, Children: []program.NodeID{2}},
			{Kind: program.NodeText, Text: "Switch"},
		},
		Root: 0,
		Exprs: []program.Expr{
			{Op: program.OpLitInt, Value: "0", Type: program.TypeInt},
			{Op: program.OpLitInt, Value: "1", Type: program.TypeInt},
			{Op: program.OpSignalSet, Operands: []program.ExprID{1}, Value: "$theme", Type: program.TypeInt},
		},
		Signals: []program.SignalDef{
			{Name: "$theme", Type: program.TypeInt, Init: 0},
		},
		Handlers: []program.Handler{
			{Name: "switchTheme", Body: []program.ExprID{2}},
		},
		StaticMask: []bool{false, false, true},
	}

	reader := &program.Program{
		Name: "ThemeReader",
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1}},
			{Kind: program.NodeExpr, Expr: 5},
		},
		Root: 0,
		Exprs: []program.Expr{
			{Op: program.OpLitInt, Value: "0", Type: program.TypeInt},
			{Op: program.OpSignalGet, Value: "$theme", Type: program.TypeInt},
			{Op: program.OpEq, Operands: []program.ExprID{1, 0}, Type: program.TypeBool},
			{Op: program.OpLitString, Value: "LiveJournal", Type: program.TypeString},
			{Op: program.OpLitString, Value: "Xanga", Type: program.TypeString},
			{Op: program.OpCond, Operands: []program.ExprID{2, 3, 4}, Type: program.TypeString},
		},
		Signals: []program.SignalDef{
			{Name: "$theme", Type: program.TypeInt, Init: 0},
		},
		StaticMask: []bool{false, false},
	}

	writerJSON, err := program.EncodeJSON(writer)
	if err != nil {
		t.Fatalf("encode writer: %v", err)
	}
	readerJSON, err := program.EncodeJSON(reader)
	if err != nil {
		t.Fatalf("encode reader: %v", err)
	}

	if ret := js.Global().Get("__gosx_hydrate").Invoke("writer-0", writer.Name, `{}`, string(writerJSON), "json"); !ret.IsNull() {
		t.Fatalf("hydrate writer: %q", ret.String())
	}
	if ret := js.Global().Get("__gosx_hydrate").Invoke("reader-0", reader.Name, `{}`, string(readerJSON), "json"); !ret.IsNull() {
		t.Fatalf("hydrate reader: %q", ret.String())
	}

	calls = nil
	ret := js.Global().Get("__gosx_action").Invoke("writer-0", "switchTheme", `{}`)
	if got := ret.String(); strings.HasPrefix(got, "error:") {
		t.Fatalf("dispatch returned error: %q", got)
	}

	var foundReader bool
	for _, call := range calls {
		if call.islandID != "reader-0" {
			continue
		}
		for _, patch := range call.patches {
			if patch.Kind == vm.PatchSetText && patch.Text == "Xanga" {
				foundReader = true
				break
			}
		}
	}
	if !foundReader {
		t.Fatalf("expected cross-island patch for reader-0, got %#v", calls)
	}
}

func TestRuntimeSetInputBatchExport(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	payload := js.Global().Get("JSON").Call("parse", `{
		"$input.pointer": {"x": 18, "y": -4.5},
		"$input.key": {"space": true}
	}`)
	ret := js.Global().Get("__gosx_set_input_batch").Invoke(payload)
	if !ret.IsNull() {
		t.Fatalf("expected null result, got %q", ret.String())
	}

	pointer, ok := b.GetStore().Get("$input.pointer")
	if !ok {
		t.Fatal("expected pointer signal to be set")
	}
	if got := pointer.Map()["x"].Number(); got != 18 {
		t.Fatalf("expected x 18, got %v", got)
	}
	if got := pointer.Map()["y"].Number(); got != -4.5 {
		t.Fatalf("expected y -4.5, got %v", got)
	}

	keyboard, ok := b.GetStore().Get("$input.key")
	if !ok {
		t.Fatal("expected key signal to be set")
	}
	if !keyboard.Map()["space"].Truth() {
		t.Fatalf("expected space=true, got %#v", keyboard.Map()["space"])
	}
}

func TestRuntimeHydrateTickAndDisposeEngine(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	prog := &rootengine.Program{
		Name: "GeometryZoo",
		EngineNodes: []rootengine.Node{
			{
				Kind:     "mesh",
				Geometry: "box",
				Material: "flat",
				Props: map[string]program.ExprID{
					"x":     0,
					"color": 1,
				},
			},
		},
		Exprs: []program.Expr{
			{Op: program.OpSignalGet, Value: "$scene.x", Type: program.TypeFloat},
			{Op: program.OpSignalGet, Value: "$scene.color", Type: program.TypeString},
			{Op: program.OpLitFloat, Value: "0", Type: program.TypeFloat},
			{Op: program.OpLitString, Value: "#8de1ff", Type: program.TypeString},
		},
		Signals: []program.SignalDef{
			{Name: "$scene.x", Type: program.TypeFloat, Init: 2},
			{Name: "$scene.color", Type: program.TypeString, Init: 3},
		},
	}

	data, err := rootengine.EncodeProgramJSON(prog)
	if err != nil {
		t.Fatalf("encode engine program: %v", err)
	}

	hydrateRet := js.Global().Get("__gosx_hydrate_engine").Invoke("engine-0", prog.Name, `{}`, string(data), "json")
	if got := hydrateRet.String(); !strings.Contains(got, `"kind":0`) {
		t.Fatalf("expected create-object command result, got %q", got)
	}
	if b.EngineCount() != 1 {
		t.Fatalf("expected 1 engine after hydrate, got %d", b.EngineCount())
	}

	batchRet := js.Global().Get("__gosx_set_input_batch").Invoke(`{"$scene.x":4.5,"$scene.color":"#ff8f6b"}`)
	if !batchRet.IsNull() {
		t.Fatalf("expected null input batch result, got %q", batchRet.String())
	}

	tickRet := js.Global().Get("__gosx_tick_engine").Invoke("engine-0")
	got := tickRet.String()
	if !strings.Contains(got, `"kind":2`) || !strings.Contains(got, `"kind":3`) {
		t.Fatalf("expected transform and material commands, got %q", got)
	}

	disposeRet := js.Global().Get("__gosx_engine_dispose").Invoke("engine-0")
	if !disposeRet.IsNull() {
		t.Fatalf("expected null dispose result, got %q", disposeRet.String())
	}
	if b.EngineCount() != 0 {
		t.Fatalf("expected 0 engines after dispose, got %d", b.EngineCount())
	}
}

func TestRuntimeSceneEventSignalsDriveHydratedEngine(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	prog := &rootengine.Program{
		Name: "KilnPickInteraction",
		EngineNodes: []rootengine.Node{
			{
				Kind:     "mesh",
				Geometry: "box",
				Material: "flat",
				Props: map[string]program.ExprID{
					"x":        0,
					"id":       1,
					"pickable": 2,
				},
			},
		},
		Exprs: []program.Expr{
			{Op: program.OpSignalGet, Value: "$scene.event.clickCount", Type: program.TypeInt},
			{Op: program.OpSignalGet, Value: "$scene.event.selectedID", Type: program.TypeString},
			{Op: program.OpSignalGet, Value: "$scene.event.selected", Type: program.TypeBool},
			{Op: program.OpLitInt, Value: "0", Type: program.TypeInt},
			{Op: program.OpLitString, Value: "", Type: program.TypeString},
			{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},
		},
		Signals: []program.SignalDef{
			{Name: "$scene.event.clickCount", Type: program.TypeInt, Init: 3},
			{Name: "$scene.event.selectedID", Type: program.TypeString, Init: 4},
			{Name: "$scene.event.selected", Type: program.TypeBool, Init: 5},
		},
	}

	data, err := rootengine.EncodeProgramJSON(prog)
	if err != nil {
		t.Fatalf("encode engine program: %v", err)
	}

	hydrateRet := js.Global().Get("__gosx_hydrate_engine").Invoke("engine-kiln", prog.Name, `{}`, string(data), "json")
	if got := hydrateRet.String(); !strings.Contains(got, `"kind":0`) {
		t.Fatalf("expected create-object command result, got %q", got)
	}

	batchRet := js.Global().Get("__gosx_set_input_batch").Invoke(`{
		"$scene.event.clickCount": 3,
		"$scene.event.selectedID": "kiln-door",
		"$scene.event.selected": true
	}`)
	if !batchRet.IsNull() {
		t.Fatalf("expected null input batch result, got %q", batchRet.String())
	}

	tickRet := js.Global().Get("__gosx_tick_engine").Invoke("engine-kiln")
	var commands []rootengine.Command
	if err := json.Unmarshal([]byte(tickRet.String()), &commands); err != nil {
		t.Fatalf("decode tick commands %q: %v", tickRet.String(), err)
	}

	var sawClickCount, sawSelectedID bool
	for _, cmd := range commands {
		switch cmd.Kind {
		case rootengine.CommandSetTransform:
			var data map[string]any
			if err := json.Unmarshal(cmd.Data, &data); err != nil {
				t.Fatalf("decode transform command: %v", err)
			}
			if data["x"] == float64(3) {
				sawClickCount = true
			}
		case rootengine.CommandCreateObject:
			var data struct {
				Props map[string]any `json:"props"`
			}
			if err := json.Unmarshal(cmd.Data, &data); err != nil {
				t.Fatalf("decode create command: %v", err)
			}
			if data.Props["id"] == "kiln-door" && data.Props["pickable"] == true {
				sawSelectedID = true
			}
		}
	}
	if !sawClickCount {
		t.Fatalf("expected clickCount to drive transform x=3, got commands %q", tickRet.String())
	}
	if !sawSelectedID {
		t.Fatalf("expected selected scene event data to drive object props, got commands %q", tickRet.String())
	}
}

// TestRuntimeUnifiedHydrateDispatcherRoutesDOM covers Phase 1d Task A3.1: the
// __gosx_hydrate entry point, called with the 6-arg shape
// (surfaceKind, id, name, propsJSON, programData, format), routes "dom" to
// the islands path.
func TestRuntimeUnifiedHydrateDispatcherRoutesDOM(t *testing.T) {
	prog := compileIslandProgram(t, `package main

//gosx:island
func Counter() Node {
	count := signal.New(0)
	increment := func() { count.Set(count.Get() + 1) }
	return <div class="counter">
		<span>{count.Get()}</span>
		<button onClick={increment}>+</button>
	</div>
}`)

	data, err := program.EncodeJSON(prog)
	if err != nil {
		t.Fatalf("encode json: %v", err)
	}

	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	hydrateRet := js.Global().Get("__gosx_hydrate").Invoke(
		"dom", "counter-u", prog.Name, `{}`, string(data), "json",
	)
	if !hydrateRet.IsNull() {
		t.Fatalf("expected null hydrate result, got %q", hydrateRet.String())
	}
	if b.IslandCount() != 1 {
		t.Fatalf("expected 1 island, got %d", b.IslandCount())
	}
}

// TestRuntimeUnifiedHydrateDispatcherRoutesScene3D proves the output-bearing
// generic hydrate boundary returns a real JavaScript envelope.
func TestRuntimeUnifiedHydrateDispatcherRoutesScene3D(t *testing.T) {
	prog := &rootengine.Program{
		Name: "GeometryZooU",
		EngineNodes: []rootengine.Node{
			{
				Kind:     "mesh",
				Geometry: "box",
				Material: "flat",
				Props: map[string]program.ExprID{
					"x": 0,
				},
			},
		},
		Exprs: []program.Expr{
			{Op: program.OpLitFloat, Value: "0", Type: program.TypeFloat},
		},
	}
	data, err := rootengine.EncodeProgramJSON(prog)
	if err != nil {
		t.Fatalf("encode engine program: %v", err)
	}

	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	hydrateRet := js.Global().Get("__gosx_hydrate").Invoke(
		"scene3d", "engine-u", prog.Name, `{}`, string(data), "json",
	)
	if hydrateRet.Type() != js.TypeObject || hydrateRet.IsNull() {
		t.Fatalf("expected object hydrate result, got %v", hydrateRet.Type())
	}
	if got := hydrateRet.Get("version").Int(); got != 1 {
		t.Fatalf("version = %d, want 1", got)
	}
	if got := hydrateRet.Get("surfaceKind").String(); got != "scene3d" {
		t.Fatalf("surfaceKind = %q", got)
	}
	if got := hydrateRet.Get("outputKind").String(); got != "scene3d.commands" {
		t.Fatalf("outputKind = %q", got)
	}
	if got := hydrateRet.Get("targetId").String(); got != "engine-u" {
		t.Fatalf("targetId = %q", got)
	}
	if got := hydrateRet.Get("mode").String(); got != "initial" {
		t.Fatalf("mode = %q", got)
	}
	commands := hydrateRet.Get("commands")
	if !commands.InstanceOf(js.Global().Get("Array")) || commands.Length() != 1 {
		t.Fatalf("commands must be an array with one command, got %v length=%d", commands.Type(), commands.Length())
	}
	if got := commands.Index(0).Get("data").Get("kind").String(); got != "mesh" {
		t.Fatalf("nested command data kind = %q", got)
	}
	if b.EngineCount() != 1 {
		t.Fatalf("expected 1 engine, got %d", b.EngineCount())
	}
}

func TestRuntimeUnifiedHydrateScene3DConversionFailureDisposesAdapter(t *testing.T) {
	prog := &rootengine.Program{Name: "ConversionFailure"}
	data, err := rootengine.EncodeProgramJSON(prog)
	if err != nil {
		t.Fatal(err)
	}
	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	t.Run("marshal", func(t *testing.T) {
		b := bridge.New()
		registerRuntime(b)
		previous := marshalHydrateEnvelope
		marshalHydrateEnvelope = func(any) ([]byte, error) { return nil, errors.New("forced marshal failure") }
		t.Cleanup(func() { marshalHydrateEnvelope = previous })

		ret := js.Global().Get("__gosx_hydrate").Invoke("scene3d", "marshal-fail", prog.Name, `{}`, string(data), "json")
		if ret.Type() != js.TypeString || !strings.Contains(ret.String(), "forced marshal failure") {
			t.Fatalf("expected marshal error string, got %v %q", ret.Type(), ret.String())
		}
		if b.EngineCount() != 0 || b.ReconcilerCount() != 0 {
			t.Fatalf("marshal failure leaked adapter: engines=%d reconcilers=%d", b.EngineCount(), b.ReconcilerCount())
		}
	})

	t.Run("parse", func(t *testing.T) {
		b := bridge.New()
		registerRuntime(b)
		jsonObject := js.Global().Get("JSON")
		previousParse := jsonObject.Get("parse")
		throwingParse := js.Global().Get("Function").New("throw new Error('forced parse failure')")
		jsonObject.Set("parse", throwingParse)
		t.Cleanup(func() { jsonObject.Set("parse", previousParse) })

		ret := js.Global().Get("__gosx_hydrate").Invoke("scene3d", "parse-fail", prog.Name, `{}`, string(data), "json")
		if ret.Type() != js.TypeString || !strings.Contains(ret.String(), "forced parse failure") {
			t.Fatalf("expected parse error string, got %v %q", ret.Type(), ret.String())
		}
		if b.EngineCount() != 0 || b.ReconcilerCount() != 0 {
			t.Fatalf("parse failure leaked adapter: engines=%d reconcilers=%d", b.EngineCount(), b.ReconcilerCount())
		}
	})

	t.Run("non-object parse result", func(t *testing.T) {
		b := bridge.New()
		registerRuntime(b)
		jsonObject := js.Global().Get("JSON")
		previousParse := jsonObject.Get("parse")
		arrayParse := js.Global().Get("Function").New("return []")
		jsonObject.Set("parse", arrayParse)
		t.Cleanup(func() { jsonObject.Set("parse", previousParse) })

		ret := js.Global().Get("__gosx_hydrate").Invoke("scene3d", "array-fail", prog.Name, `{}`, string(data), "json")
		if ret.Type() != js.TypeString || !strings.Contains(ret.String(), "did not return an object") {
			t.Fatalf("expected conversion error string, got %v %q", ret.Type(), ret.String())
		}
		if b.EngineCount() != 0 || b.ReconcilerCount() != 0 {
			t.Fatalf("conversion failure leaked adapter: engines=%d reconcilers=%d", b.EngineCount(), b.ReconcilerCount())
		}
	})
}

// TestRuntimeUnifiedHydrateDispatcherCanvas2D covers the canvas2d branch of the
// unified dispatcher in the full build. Phase 2 implemented canvas2d
// (bridge_canvasboard_full.go), so a valid program hydrates a CanvasBoardAdapter
// and __gosx_hydrate returns null on success — matching the scene3d path above.
// (The islands-only build stubs canvas2d with an error via its own dispatcher;
// this test file only builds for the full runtime.)
func TestRuntimeUnifiedHydrateDispatcherCanvas2D(t *testing.T) {
	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	registerRuntime(bridge.New())

	hydrateRet := js.Global().Get("__gosx_hydrate").Invoke(
		"canvas2d", "board-u", "Board", `{}`, "{}", "json",
	)
	if !hydrateRet.IsNull() {
		t.Fatalf("expected null hydrate result for canvas2d, got %v", hydrateRet.Type())
	}
}

// TestRuntimeRenderCanvasReturnsBundleJSON covers the canvas2d paint-loop
// WASM globals: after hydrating a CanvasBoard, __gosx_render_canvas must
// return a parseable RenderBundle JSON whose camera is in OrthoCamera2D mode
// and whose rect node carries world-space bounds plus a material color the JS
// painter can read. __gosx_tick_canvas reconciles the board, and
// __gosx_dispose_canvas tears it down.
func TestRuntimeRenderCanvasReturnsBundleJSON(t *testing.T) {
	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	prog := &rootengine.Program{
		Name: "PaintBoard",
		EngineNodes: []rootengine.Node{
			{
				Kind: "rect",
				Props: map[string]program.ExprID{
					"id":     0,
					"x":      1,
					"y":      2,
					"width":  3,
					"height": 4,
					"color":  5,
				},
			},
		},
		Exprs: []program.Expr{
			{Op: program.OpLitString, Value: "rect-a", Type: program.TypeString},
			{Op: program.OpLitFloat, Value: "10", Type: program.TypeFloat},
			{Op: program.OpLitFloat, Value: "20", Type: program.TypeFloat},
			{Op: program.OpLitFloat, Value: "44", Type: program.TypeFloat},
			{Op: program.OpLitFloat, Value: "32", Type: program.TypeFloat},
			{Op: program.OpLitString, Value: "#ff8866", Type: program.TypeString},
		},
	}
	data, err := rootengine.EncodeProgramJSON(prog)
	if err != nil {
		t.Fatalf("encode engine program: %v", err)
	}

	// Hydrate via the unified dispatcher's canvas2d branch.
	if ret := js.Global().Get("__gosx_hydrate").Invoke(
		"canvas2d", "paint-0", prog.Name, `{"background":"#0f1720","zoom":1}`, string(data), "json",
	); !ret.IsNull() {
		t.Fatalf("hydrate canvas2d: %q", ret.String())
	}

	// __gosx_tick_canvas reconciles; it must not error.
	if ret := js.Global().Get("__gosx_tick_canvas").Invoke("paint-0"); ret.Type() == js.TypeString && strings.HasPrefix(ret.String(), "error") {
		t.Fatalf("tick canvas returned error: %q", ret.String())
	}

	// __gosx_render_canvas(id, width, height, timeSeconds) returns JSON.
	renderRet := js.Global().Get("__gosx_render_canvas").Invoke("paint-0", 800, 600, 0.0)
	if renderRet.Type() != js.TypeString {
		t.Fatalf("expected JSON string from __gosx_render_canvas, got %v", renderRet.Type())
	}
	var bundle rootengine.RenderBundle
	if err := json.Unmarshal([]byte(renderRet.String()), &bundle); err != nil {
		t.Fatalf("unmarshal render bundle %q: %v", renderRet.String(), err)
	}

	if bundle.Camera.Mode != "ortho2d" {
		t.Errorf("camera mode = %q, want ortho2d", bundle.Camera.Mode)
	}
	if bundle.Camera.Z != 1 {
		t.Errorf("camera zoom (z) = %v, want 1", bundle.Camera.Z)
	}
	if bundle.Background != "#0f1720" {
		t.Errorf("background = %q, want #0f1720", bundle.Background)
	}
	if len(bundle.Objects) != 1 {
		t.Fatalf("expected one rect object, got %d (%#v)", len(bundle.Objects), bundle.Objects)
	}
	obj := bundle.Objects[0]
	if obj.Kind != "rect" {
		t.Errorf("object kind = %q, want rect", obj.Kind)
	}
	if obj.Bounds.MinX != 10 || obj.Bounds.MaxX != 54 {
		t.Errorf("bounds X = (%v, %v), want (10, 54)", obj.Bounds.MinX, obj.Bounds.MaxX)
	}
	if obj.Bounds.MinY != 20 || obj.Bounds.MaxY != 52 {
		t.Errorf("bounds Y = (%v, %v), want (20, 52)", obj.Bounds.MinY, obj.Bounds.MaxY)
	}
	// The painter reads color from bundle.Materials[obj.MaterialIndex].Color.
	if obj.MaterialIndex < 0 || obj.MaterialIndex >= len(bundle.Materials) {
		t.Fatalf("MaterialIndex %d out of range for %d materials", obj.MaterialIndex, len(bundle.Materials))
	}
	if got := bundle.Materials[obj.MaterialIndex].Color; got != "#ff8866" {
		t.Errorf("rect material color = %q, want #ff8866", got)
	}

	// Dispose tears the board down; a subsequent render must error (unknown id).
	js.Global().Get("__gosx_dispose_canvas").Invoke("paint-0")
	afterDispose := js.Global().Get("__gosx_render_canvas").Invoke("paint-0", 800, 600, 0.0)
	if got := afterDispose.String(); !strings.Contains(got, "error") {
		t.Fatalf("expected error rendering disposed board, got %q", got)
	}
}

// TestRuntimeRenderCanvasRendersStaticPropsNodes is the static-CanvasBoard
// end-to-end paint regression. A Go-constructed gosx.CanvasBoard(props) (what
// gosx-studio.RenderSiteMapCanvasEngine emits) ships no compiled program: the
// browser bootstrap hydrates it with an EMPTY {} program and carries the board
// content in the runtime props JSON under props.nodes. Before the fix,
// __gosx_render_canvas returned only {background,camera} with zero objects, so
// the board painted nothing but the background. This test hydrates exactly that
// path — empty {} program + the real props.nodes wire shape — and asserts the
// marshaled bundle now contains the rect Object (with a color material), the
// Line, and the Label the JS painter draws.
func TestRuntimeRenderCanvasRendersStaticPropsNodes(t *testing.T) {
	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	// Derive the exact props JSON gosx.CanvasBoard marshals into
	// data-gosx-engine-props, so the test exercises the real static-board wire
	// shape rather than a hand-rolled approximation.
	node := gosx.CanvasBoard(gosx.CanvasBoardProps{
		ID:         "static-0",
		Width:      800,
		Height:     600,
		Background: "#0f1720",
		Nodes: []gosx.CanvasBoardNode{
			{ID: "r1", Kind: "rect", X: 10, Y: 20, Width: 120, Height: 80, Color: "#8de1ff"},
			{Kind: "line", X1: 0, Y1: 0, X2: 50, Y2: 60, Color: "#ff5599"},
			{Kind: "label", X: 5, Y: 7, Text: "hello", Color: "#ffffff"},
		},
	})
	propsJSON := canvasBoardEngineProps(t, node)

	// Hydrate via the unified dispatcher's canvas2d branch with an EMPTY {}
	// program — exactly what the bootstrap passes for a static no-code board.
	if ret := js.Global().Get("__gosx_hydrate").Invoke(
		"canvas2d", "static-0", "CanvasBoard", propsJSON, "{}", "json",
	); !ret.IsNull() {
		t.Fatalf("hydrate static canvas2d: %q", ret.String())
	}

	renderRet := js.Global().Get("__gosx_render_canvas").Invoke("static-0", 800, 600, 0.0)
	if renderRet.Type() != js.TypeString {
		t.Fatalf("expected JSON string from __gosx_render_canvas, got %v", renderRet.Type())
	}
	var bundle rootengine.RenderBundle
	if err := json.Unmarshal([]byte(renderRet.String()), &bundle); err != nil {
		t.Fatalf("unmarshal render bundle %q: %v", renderRet.String(), err)
	}

	if bundle.Camera.Mode != "ortho2d" {
		t.Errorf("camera mode = %q, want ortho2d", bundle.Camera.Mode)
	}
	if bundle.Background != "#0f1720" {
		t.Errorf("background = %q, want #0f1720", bundle.Background)
	}
	// The whole point of the fix: a static board now paints its props.nodes.
	if len(bundle.Objects) != 1 {
		t.Fatalf("expected one rect object from props.nodes, got %d (%#v)", len(bundle.Objects), bundle.Objects)
	}
	obj := bundle.Objects[0]
	if obj.Kind != "rect" || obj.ID != "r1" {
		t.Errorf("object = {kind:%q id:%q}, want {rect r1}", obj.Kind, obj.ID)
	}
	if obj.Bounds.MinX != 10 || obj.Bounds.MaxX != 130 || obj.Bounds.MinY != 20 || obj.Bounds.MaxY != 100 {
		t.Errorf("bounds = (%v,%v)-(%v,%v), want (10,20)-(130,100)",
			obj.Bounds.MinX, obj.Bounds.MinY, obj.Bounds.MaxX, obj.Bounds.MaxY)
	}
	if obj.MaterialIndex < 0 || obj.MaterialIndex >= len(bundle.Materials) {
		t.Fatalf("MaterialIndex %d out of range for %d materials", obj.MaterialIndex, len(bundle.Materials))
	}
	if got := bundle.Materials[obj.MaterialIndex].Color; got != "#8de1ff" {
		t.Errorf("rect material color = %q, want #8de1ff", got)
	}
	if len(bundle.Lines) != 1 || bundle.Lines[0].Color != "#ff5599" {
		t.Fatalf("expected one #ff5599 line from props.nodes, got %#v", bundle.Lines)
	}
	if len(bundle.Labels) != 1 || bundle.Labels[0].Text != "hello" {
		t.Fatalf("expected one 'hello' label from props.nodes, got %#v", bundle.Labels)
	}
}

// canvasBoardEngineProps extracts the data-gosx-engine-props JSON payload from
// a node returned by gosx.CanvasBoard, so tests can feed the runtime the exact
// props wire shape the SSR pipeline emits. node.go escapes the attribute value
// with html.EscapeString, so html.UnescapeString recovers the raw JSON.
func canvasBoardEngineProps(t *testing.T, node gosx.Node) string {
	t.Helper()
	markup := gosx.RenderHTML(node)
	const marker = `data-gosx-engine-props="`
	i := strings.Index(markup, marker)
	if i < 0 {
		t.Fatalf("data-gosx-engine-props not found in %q", markup)
	}
	rest := markup[i+len(marker):]
	j := strings.IndexByte(rest, '"')
	if j < 0 {
		t.Fatalf("unterminated data-gosx-engine-props in %q", markup)
	}
	return html.UnescapeString(rest[:j])
}

// reloadCounterProgram builds a Counter-shaped island whose increment handler
// adds step to the shared "$count" signal. The shared signal lets the test
// read the live value back through the bridge store after a reload.
func reloadCounterProgram(step string) *program.Program {
	return &program.Program{
		Name: "ReloadCounter",
		Exprs: []program.Expr{
			{Op: program.OpSignalGet, Value: "$count", Type: program.TypeInt},
			{Op: program.OpLitInt, Value: "0", Type: program.TypeInt},
			{Op: program.OpLitInt, Value: step, Type: program.TypeInt},
			{Op: program.OpAdd, Operands: []program.ExprID{0, 2}, Type: program.TypeInt},
			{Op: program.OpSignalSet, Operands: []program.ExprID{3}, Value: "$count", Type: program.TypeInt},
		},
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1}},
			{Kind: program.NodeExpr, Expr: program.ExprID(0)},
		},
		Root: 0,
		Signals: []program.SignalDef{
			{Name: "$count", Type: program.TypeInt, Init: program.ExprID(1)},
		},
		Handlers: []program.Handler{
			{Name: "increment", Body: []program.ExprID{4}},
		},
		StaticMask: []bool{false, false},
	}
}

// TestRuntimeReloadProgramExport covers the __gosx_reload_program WASM export:
// hydrate program A (+1), drive the count, reload program B (+10) under the
// same id (both JSON string and Uint8Array binary forms), and confirm the
// live state survives the swap while the new handler is the active one. An
// unknown island id must come back as a string error.
func TestRuntimeReloadProgramExport(t *testing.T) {
	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	b := bridge.New()
	registerRuntime(b)

	dataA, err := program.EncodeJSON(reloadCounterProgram("1"))
	if err != nil {
		t.Fatalf("encode A: %v", err)
	}
	if ret := js.Global().Get("__gosx_hydrate").Invoke("rc-0", "ReloadCounter", `{}`, string(dataA), "json"); !ret.IsNull() {
		t.Fatalf("hydrate: %q", ret.String())
	}
	// count 0 -> 1 -> 2 under A.
	js.Global().Get("__gosx_action").Invoke("rc-0", "increment", `{}`)
	js.Global().Get("__gosx_action").Invoke("rc-0", "increment", `{}`)

	// Reload program B (+10) as a JSON string payload.
	dataB, err := program.EncodeJSON(reloadCounterProgram("10"))
	if err != nil {
		t.Fatalf("encode B: %v", err)
	}
	if ret := js.Global().Get("__gosx_reload_program").Invoke("rc-0", string(dataB), "json"); !ret.IsNull() {
		t.Fatalf("reload (json) returned %q, want null", ret.String())
	}
	if b.IslandCount() != 1 {
		t.Fatalf("island count after reload = %d, want 1 (in-place)", b.IslandCount())
	}
	// State preserved (2), new +10 handler active: 2 -> 12.
	js.Global().Get("__gosx_action").Invoke("rc-0", "increment", `{}`)
	if got, _ := b.GetStore().Get("$count"); got.Number() != 12 {
		t.Fatalf("$count after json reload+bump = %v, want 12", got.Number())
	}

	// Reload again via a Uint8Array binary payload (+5 this time): 12 -> 17.
	dataC, err := program.EncodeBinary(reloadCounterProgram("5"))
	if err != nil {
		t.Fatalf("encode C: %v", err)
	}
	if ret := js.Global().Get("__gosx_reload_program").Invoke("rc-0", uint8ArrayFromBytes(dataC), "bin"); !ret.IsNull() {
		t.Fatalf("reload (bin) returned %q, want null", ret.String())
	}
	js.Global().Get("__gosx_action").Invoke("rc-0", "increment", `{}`)
	if got, _ := b.GetStore().Get("$count"); got.Number() != 17 {
		t.Fatalf("$count after binary reload+bump = %v, want 17", got.Number())
	}

	// Unknown island id surfaces a string error.
	ret := js.Global().Get("__gosx_reload_program").Invoke("ghost", string(dataB), "json")
	if got := ret.String(); !strings.Contains(got, "not found") {
		t.Fatalf("expected not-found error for unknown id, got %q", got)
	}
}

// TestRuntimeUnifiedHydrateDispatcherUnknownSurfaceKind covers an unknown
// surfaceKind returning a stable error.
func TestRuntimeUnifiedHydrateDispatcherUnknownSurfaceKind(t *testing.T) {
	setGlobalFunc(t, "__gosx_apply_patches", func(this js.Value, args []js.Value) any { return nil })
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	registerRuntime(bridge.New())

	hydrateRet := js.Global().Get("__gosx_hydrate").Invoke(
		"not-a-surface", "x", "X", `{}`, "{}", "json",
	)
	if hydrateRet.Type() != js.TypeString {
		t.Fatalf("expected string error result, got %v", hydrateRet.Type())
	}
	if got := hydrateRet.String(); !strings.Contains(got, "unknown surfaceKind") {
		t.Fatalf("expected unknown surfaceKind error, got %q", got)
	}
}

func TestPatchMailboxFallsBackForStalePatchChunk(t *testing.T) {
	for _, binary := range []bool{false, true} {
		t.Run(fmt.Sprint(binary), func(t *testing.T) {
			var got []vm.PatchOp
			capture := js.FuncOf(func(this js.Value, args []js.Value) any {
				if binary {
					data := make([]byte, args[1].Get("byteLength").Int())
					js.CopyBytesToGo(data, args[1])
					_, _, got, _ = runtimewasm.DecodePatchMailbox(data)
				} else if err := json.Unmarshal([]byte(args[1].String()), &got); err != nil {
					t.Fatal(err)
				}
				return nil
			})
			defer capture.Release()
			patch := map[string]any{}
			if binary {
				patch["applyMailbox"] = capture
			}
			setGlobalValue(t, "__gosx", map[string]any{"host": map[string]any{"patch": patch}})
			setGlobalValue(t, "__gosx_apply_patches", capture)
			ops := []vm.PatchOp{
				{Kind: vm.PatchSetDispatch, AttrName: "data-gosx-on-click", Text: "save"},
				{Kind: vm.PatchRemoveDispatch, AttrName: "data-gosx-handler"},
			}
			mailbox, err := runtimewasm.EncodePatchMailbox("island", 1, ops)
			if err != nil {
				t.Fatal(err)
			}
			applyPatchMailbox("island", mailbox)
			if len(got) != 2 || got[0].Kind != vm.PatchSetAttr || got[1].Kind != vm.PatchRemoveAttr || got[0].Text != "save" {
				t.Fatalf("stale chunk received unsupported ops: %+v", got)
			}
			// The current patch chunk must retain the protected dispatch opcodes.
			facade := js.Global().Get("__gosx")
			for _, capability := range []int{1, 2} {
				facade.Get("host").Get("patch").Set("dispatchOps", capability)
				applyPatchMailbox("island", mailbox)
				if len(got) != 2 || got[0].Kind != vm.PatchSetDispatch || got[1].Kind != vm.PatchRemoveDispatch {
					t.Fatalf("chunk with dispatchOps=%d received legacy ops: %+v", capability, got)
				}
			}
		})
	}
}

// A GSXR v2 frame handed to __gosx_apply_gsxr_frame, as the page does with a
// binary hub frame, lands in the shared signal store and is announced to the
// page like any other shared signal change.
func TestRuntimeApplyGSXRFrameExport(t *testing.T) {
	setGlobalValue(t, "__gosx_runtime_ready", js.Undefined())

	var notifications []string
	setGlobalFunc(t, "__gosx_notify_shared_signal", func(this js.Value, args []js.Value) any {
		notifications = append(notifications, args[0].String()+"="+args[1].String())
		return nil
	})

	b := bridge.New()
	registerRuntime(b)

	frame, err := bridge.EncodeGSXRFrame(1, 0, []bridge.GSXREntry{{Name: "$hud.score", Targets: bridge.GSXRTargetDOM, Value: vm.Int64Val(9001)}})
	if err != nil {
		t.Fatal(err)
	}
	bytes := js.Global().Get("Uint8Array").New(len(frame))
	js.CopyBytesToJS(bytes, frame)
	apply := js.Global().Get("__gosx_apply_gsxr_frame")
	if ret := apply.Invoke(bytes); !ret.IsNull() {
		t.Fatalf("apply frame: %v", ret)
	}
	if got, err := b.GetSharedSignalJSON("$hud.score"); err != nil || got != "9001" {
		t.Fatalf("shared signal = %q, err=%v", got, err)
	}
	if len(notifications) != 1 || notifications[0] != "$hud.score=9001" {
		t.Fatalf("page notifications = %q", notifications)
	}
	// An ArrayBuffer works too, and garbage is an error string, not a panic.
	if ret := apply.Invoke(bytes.Get("buffer")); !ret.IsNull() {
		t.Fatalf("apply ArrayBuffer: %v", ret)
	}
	junk := js.Global().Get("Uint8Array").New(4)
	if ret := apply.Invoke(junk); ret.Type() != js.TypeString {
		t.Fatalf("junk frame result = %v, want error string", ret)
	}
}
