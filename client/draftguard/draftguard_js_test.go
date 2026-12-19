//go:build js && wasm

package draftguard

import (
	"context"
	"syscall/js"
	"testing"
	"time"

	"m31labs.dev/gosx/client/jsutil"
)

func TestDirtyDraftCancelsBeforeHostNavigation(t *testing.T) {
	global := js.Global()
	if global.Get("document").Truthy() {
		t.Skip("this fixture supplies its own document and location")
	}
	// Node's EventTarget has no DOM tree. Deliver capture first, then the
	// document bubble listeners in registration order, as the browser does.
	page := global.Get("Function").New(`
		const capture = new EventTarget(), bubble = new EventTarget(), win = new EventTarget();
		const form = {}, link = {
			closest: selector => selector === "a[href]" ? link : null,
			getAttribute: name => name === "href" ? link.href : null,
			hasAttribute: name => name === "data-reload" && link.reload
		};
		const document = {
			activeElement: link,
			querySelectorAll: () => [form],
			addEventListener(type, fn, useCapture) {
				(useCapture ? capture : bubble).addEventListener(type, fn);
			},
			removeEventListener(type, fn, useCapture) {
				(useCapture ? capture : bubble).removeEventListener(type, fn);
			}
		};
		const page = {
			document, location: new URL("https://app.example/edit"), prompts: 0, navigations: 0,
			addEventListener: win.addEventListener.bind(win),
			removeEventListener: win.removeEventListener.bind(win),
			confirm() { page.prompts++; return page.accept; },
			async click(href, detail, reload) {
				await Promise.resolve();
				Object.assign(link, {href, reload});
				const e = new Event("click", {cancelable: true});
				Object.defineProperty(e, "target", {value: link});
				Object.assign(e, {detail, button: 0});
				capture.dispatchEvent(e);
				bubble.dispatchEvent(e);
				return {canceled: e.defaultPrevented, focused: document.activeElement === link};
			},
			async unload() {
				await Promise.resolve();
				return !win.dispatchEvent(new Event("beforeunload", {cancelable: true}));
			}
		};
		document.addEventListener("click", event => {
			if (!event.defaultPrevented && !link.href.startsWith("#")) page.navigations++;
		});
		return page;
	`).Invoke()
	for _, name := range []string{"document", "location", "confirm", "addEventListener", "removeEventListener"} {
		old := global.Get(name)
		if old.IsUndefined() {
			defer global.Delete(name)
		} else {
			defer global.Set(name, old)
		}
		global.Set(name, page.Get(name))
	}
	guard := Mount(t.Context(), Config{})
	defer guard.Dispose()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	await := func(promise js.Value) js.Value {
		t.Helper()
		result, err := jsutil.AwaitPromiseContext(ctx, promise)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	page.Set("accept", false)
	for _, detail := range []int{1, 0} { // Pointer and keyboard-generated clicks.
		result := await(page.Call("click", "/other", detail, false))
		if !result.Get("canceled").Bool() || !result.Get("focused").Bool() || guard.DirtyCount() != 1 {
			t.Fatalf("click detail %d lost the draft or focus, or proceeded", detail)
		}
	}
	if page.Get("navigations").Int() != 0 || page.Get("prompts").Int() != 2 {
		t.Fatal("the host started navigation before the draft prompt could cancel it")
	}
	if await(page.Call("click", "#notes", 0, false)).Get("canceled").Bool() || page.Get("prompts").Int() != 2 {
		t.Fatal("a local fragment should keep the draft without prompting")
	}
	if !await(page.Call("click", "#notes", 0, true)).Get("canceled").Bool() || !await(page.Call("unload")).Bool() {
		t.Fatal("explicit reload and document exit must protect the dirty draft")
	}
	page.Set("accept", true)
	await(page.Call("click", "/other", 1, false))
	if guard.DirtyCount() != 0 || page.Get("navigations").Int() != 1 || await(page.Call("unload")).Bool() {
		t.Fatal("confirmed navigation must clear the draft and allow a single exit")
	}
}
