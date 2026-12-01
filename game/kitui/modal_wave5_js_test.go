//go:build js && wasm

package kitui

import (
	"syscall/js"
	"testing"

	"m31labs.dev/gosx/client/browser"
)

func TestAnyOpenLegacyOverlayVisibility(t *testing.T) {
	previous := js.Global().Get("document")
	t.Cleanup(func() { js.Global().Set("document", previous) })

	doc := js.Global().Call("eval", `(() => {
	  const state = { overlayVisible: false, bootVisible: false };
	  const marker = { tagName: 'DIV' };
	  return {
	    state,
	    querySelector(sel) {
	      if (sel === 'dialog[open]') return null;
	      if (sel === '.kit-overlay:not([hidden]):not(.kit-overlay--boot)') {
	        return state.overlayVisible ? marker : null;
	      }
	      return null;
	    }
	  };
	})()`)
	js.Global().Set("document", doc)

	state := doc.Get("state")
	if AnyOpen(browser.CurrentDocument()) {
		t.Fatal("AnyOpen must be false when no dialog or visible overlay exists")
	}
	state.Set("bootVisible", true)
	if AnyOpen(browser.CurrentDocument()) {
		t.Fatal("AnyOpen must ignore boot overlays")
	}
	state.Set("overlayVisible", true)
	if !AnyOpen(browser.CurrentDocument()) {
		t.Fatal("AnyOpen must return true when a non-hidden non-boot overlay exists")
	}
}
