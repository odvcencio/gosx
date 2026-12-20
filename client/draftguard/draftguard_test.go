//go:build !js || !wasm

package draftguard_test

import (
	"context"
	"testing"

	"m31labs.dev/gosx/client/browser"
	"m31labs.dev/gosx/client/draftguard"
)

func TestDraftGuardStubLifecycle(t *testing.T) {
	g := draftguard.Mount(context.Background(), draftguard.Config{StatusID: "save-status"})
	g.MarkDirty(browser.Element{})
	if g.DirtyCount() != 0 || g.Protects(browser.Element{}) {
		t.Fatal("expected no-op on non-wasm stub")
	}
	g.Clear()
	g.Dispose()
}
