//go:build js && wasm

package audio

import (
	"syscall/js"
	"testing"
)

func TestStreamTrackJSWasmRoutingAndLifecycle(t *testing.T) {
	obj := func() js.Value { return js.Global().Get("Object").New() }

	prevDoc := js.Global().Get("document")
	prevGosx := js.Global().Get("__gosx")
	var funcs []js.Func
	defer func() {
		js.Global().Set("document", prevDoc)
		js.Global().Set("__gosx", prevGosx)
		for _, fn := range funcs {
			fn.Release()
		}
	}()

	elem := obj()
	elem.Set("paused", true)
	elem.Set("ended", false)
	elem.Set("currentTime", 0.0)
	elem.Set("duration", 120.0)

	playFn := js.FuncOf(func(js.Value, []js.Value) any {
		elem.Set("paused", false)
		return js.Global().Get("Promise").Call("resolve", js.Undefined())
	})
	pauseFn := js.FuncOf(func(js.Value, []js.Value) any {
		elem.Set("paused", true)
		return nil
	})
	loadFn := js.FuncOf(func(js.Value, []js.Value) any { return nil })
	funcs = append(funcs, playFn, pauseFn, loadFn)
	elem.Set("play", playFn)
	elem.Set("pause", pauseFn)
	elem.Set("load", loadFn)

	var createdTag string
	createElemFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		createdTag = args[0].String()
		return elem
	})
	funcs = append(funcs, createElemFn)
	doc := obj()
	doc.Set("createElement", createElemFn)
	js.Global().Set("document", doc)

	ctx := obj()
	ctx.Set("state", "suspended")
	resumed := false
	resumeFn := js.FuncOf(func(js.Value, []js.Value) any {
		resumed = true
		ctx.Set("state", "running")
		return js.Global().Get("Promise").Call("resolve", js.Undefined())
	})
	funcs = append(funcs, resumeFn)
	ctx.Set("resume", resumeFn)

	var routedBus string
	var routedSameElem bool
	routeFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		routedSameElem = args[0].Equal(elem)
		routedBus = args[1].String()
		return true
	})
	contextFn := js.FuncOf(func(js.Value, []js.Value) any { return ctx })
	funcs = append(funcs, routeFn, contextFn)

	mixerObj := obj()
	mixerObj.Set("routeElement", routeFn)
	mixerObj.Set("context", contextFn)
	gosx := obj()
	gosx.Set("audioMixer", mixerObj)
	js.Global().Set("__gosx", gosx)

	tr, err := OpenStream(StreamOptions{URL: "/music/boss.ogg", Loop: true, Volume: 0.6})
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	if createdTag != "audio" || !routedSameElem || routedBus != MusicBus || !tr.Routed() {
		t.Fatalf("routing mismatch: tag=%q same=%v bus=%q routed=%v", createdTag, routedSameElem, routedBus, tr.Routed())
	}
	if elem.Get("preload").String() != "metadata" || !elem.Get("loop").Bool() || elem.Get("volume").Float() != 0.6 {
		t.Fatalf("unexpected element initial props")
	}
	if err := tr.Play(); err != nil {
		t.Fatalf("Play: %v", err)
	}
	if !resumed || !tr.Playing() {
		t.Fatalf("expected context resume and playing=true, got resumed=%v playing=%v", resumed, tr.Playing())
	}
	tr.Seek(42.5)
	if tr.Position() != 42.5 || tr.Duration() != 120.0 {
		t.Fatalf("pos/dur mismatch: pos=%v dur=%v", tr.Position(), tr.Duration())
	}
	tr.Stop()
	if tr.Playing() || tr.Position() != 0 {
		t.Fatalf("Stop mismatch: playing=%v pos=%v", tr.Playing(), tr.Position())
	}
	tr.Close()
	if tr.Routed() || elem.Get("src").String() != "" {
		t.Fatalf("Close did not clear src and route")
	}
}

func TestStreamTrackPlaySurfacesRejection(t *testing.T) {
	obj := func() js.Value { return js.Global().Get("Object").New() }
	prevDoc := js.Global().Get("document")
	prevGosx := js.Global().Get("__gosx")
	var funcs []js.Func
	defer func() {
		js.Global().Set("document", prevDoc)
		js.Global().Set("__gosx", prevGosx)
		for _, fn := range funcs {
			fn.Release()
		}
	}()
	elem := obj()
	elem.Set("paused", true)
	elem.Set("ended", false)
	playFn := js.FuncOf(func(js.Value, []js.Value) any {
		return js.Global().Get("Promise").Call("reject", js.Global().Get("Error").New("denied by policy"))
	})
	pauseFn := js.FuncOf(func(js.Value, []js.Value) any { elem.Set("paused", true); return nil })
	loadFn := js.FuncOf(func(js.Value, []js.Value) any { return nil })
	funcs = append(funcs, playFn, pauseFn, loadFn)
	elem.Set("play", playFn)
	elem.Set("pause", pauseFn)
	elem.Set("load", loadFn)
	createElemFn := js.FuncOf(func(_ js.Value, _ []js.Value) any { return elem })
	funcs = append(funcs, createElemFn)
	doc := obj()
	doc.Set("createElement", createElemFn)
	js.Global().Set("document", doc)
	js.Global().Set("__gosx", obj())

	tr, err := OpenStream(StreamOptions{URL: "/music/x.ogg"})
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	defer tr.Close()
	if err := tr.Play(); err == nil {
		t.Fatal("Play reported success for a rejected play() promise")
	}
	if tr.Playing() {
		t.Fatal("track reports playing after a rejected play()")
	}
}
