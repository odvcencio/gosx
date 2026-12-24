//go:build js && wasm

package main

import (
	"syscall/js"
	"testing"

	"m31labs.dev/gosx/client/bridge"
)

func TestGSXRFrameScratchIsReentrantAndReusable(t *testing.T) {
	var scratch gsxrFrameScratchState
	outer, ownsScratch := scratch.acquire(4)
	if !ownsScratch {
		t.Fatal("first frame did not acquire the reusable scratch")
	}
	copy(outer, []byte{1, 2, 3, 4})

	inner, innerOwnsScratch := scratch.acquire(4)
	if innerOwnsScratch || &outer[0] == &inner[0] {
		t.Fatal("re-entrant frame shared the outer frame buffer")
	}
	copy(inner, []byte{5, 6, 7, 8})
	scratch.release(innerOwnsScratch)
	if outer[0] != 1 || outer[3] != 4 || !scratch.inUse {
		t.Fatal("nested release changed or released the outer frame buffer")
	}

	scratch.release(ownsScratch)
	reused, ownsScratch := scratch.acquire(4)
	if !ownsScratch || &reused[0] != &outer[0] {
		t.Fatal("frame scratch was not reused after release")
	}
	scratch.release(ownsScratch)

	allocs := testing.AllocsPerRun(100, func() {
		frame, owns := scratch.acquire(4)
		frame[0] = 0
		scratch.release(owns)
	})
	if allocs != 0 {
		t.Fatalf("reusing warmed GSXR scratch allocated %v times per frame", allocs)
	}
}

func TestSharedSignalBatchArgsUseStackAndStayReentrant(t *testing.T) {
	updates := []bridge.SignalUpdate{
		{Name: "a", JSON: "1"},
		{Name: "b", JSON: "2"},
		{Name: "c", JSON: "3"},
		{Name: "d", JSON: "4"},
		{Name: "e", JSON: "5"},
		{Name: "f", JSON: "6"},
		{Name: "g", JSON: "7"},
		{Name: "h", JSON: "8"},
	}
	var outerStorage [16]string
	outer := sharedSignalBatchArgs(updates, outerStorage[:0])
	if len(outer) != 16 || &outer[0] != &outerStorage[0] || outer[0] != "a" || outer[15] != "8" {
		t.Fatalf("small batch arguments = %#v, want ordered values in stack storage", outer)
	}

	var innerStorage [16]string
	inner := sharedSignalBatchArgs(updates[:1], innerStorage[:0])
	if &inner[0] == &outer[0] || outer[0] != "a" || outer[15] != "8" {
		t.Fatal("nested batch reused or changed the outer invocation's arguments")
	}

	allocs := testing.AllocsPerRun(100, func() {
		var storage [16]string
		args := sharedSignalBatchArgs(updates, storage[:0])
		if len(args) != 16 {
			panic("wrong batch argument count")
		}
	})
	if allocs != 0 {
		t.Fatalf("small shared-signal batch allocated %v times", allocs)
	}

	var storage [16]string
	large := sharedSignalBatchArgs(append(updates, bridge.SignalUpdate{Name: "i", JSON: "9"}), storage[:0])
	if len(large) != 18 || cap(large) < 18 || &large[0] == &storage[0] {
		t.Fatal("large batch did not fall back to independent heap storage")
	}
}

func TestFirstVisibleElementSkipsNestedAndRemainingMatches(t *testing.T) {
	root := js.Global().Get("Object").New()
	root.Set("matches", browserTestFunc(t, func(js.Value, []js.Value) any { return false }))
	root.Set("hasAttribute", browserTestFunc(t, func(js.Value, []js.Value) any { return false }))
	newCandidate := func(parent js.Value, visible bool) js.Value {
		element := js.Global().Get("Object").New()
		element.Set("parentNode", parent)
		element.Set("hasAttribute", browserTestFunc(t, func(js.Value, []js.Value) any { return false }))
		element.Set("click", browserTestFunc(t, func(js.Value, []js.Value) any { return nil }))
		element.Set("getClientRects", browserTestFunc(t, func(js.Value, []js.Value) any {
			rects := js.Global().Get("Object").New()
			if visible {
				rects.Set("length", 1)
			} else {
				rects.Set("length", 0)
			}
			return rects
		}))
		return element
	}
	nestedRoot := js.Global().Get("Object").New()
	nestedRoot.Set("parentNode", root)
	nestedRoot.Set("hasAttribute", browserTestFunc(t, func(_ js.Value, args []js.Value) any {
		return args[0].String() == "data-gosx-island"
	}))
	nested := newCandidate(nestedRoot, true)
	hidden := newCandidate(root, false)
	visible := newCandidate(root, true)
	later := newCandidate(root, true)
	list := js.Global().Get("Array").New(3)
	list.SetIndex(0, nested)
	list.SetIndex(1, hidden)
	list.SetIndex(2, visible)
	laterReads := 0
	descriptor := js.Global().Get("Object").New()
	descriptor.Set("get", browserTestFunc(t, func(js.Value, []js.Value) any {
		laterReads++
		return later
	}))
	js.Global().Get("Object").Call("defineProperty", list, "3", descriptor)
	queries := 0
	root.Set("querySelectorAll", browserTestFunc(t, func(js.Value, []js.Value) any {
		queries++
		return list
	}))
	document := js.Global().Get("Object").New()
	document.Set("getElementById", browserTestFunc(t, func(js.Value, []js.Value) any { return root }))
	browserTestGlobal(t, "document", document)

	got, ok := newBrowserHostReceiver("outer").firstVisibleElement("[data-action]", "click")
	if !ok || !got.Equal(visible) {
		t.Fatalf("first visible element = %v/%v, want owned visible candidate", got, ok)
	}
	if queries != 1 || laterReads != 0 {
		t.Fatalf("selector queries/later candidate reads = %d/%d, want 1/0", queries, laterReads)
	}
}
