package scene

import (
	"os"
	"strings"
	"testing"
)

// The browser mount dispatches MountFirstCompleteFrameEvent on the first frame
// drawn with nothing pending. Both sides must spell the event the same way.
func TestFirstCompleteFrameEventMatchesBrowserMount(t *testing.T) {
	source, err := os.ReadFile("../client/runtime/scene3d/frame-owner.ts")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(source), `"`+MountFirstCompleteFrameEvent+`"`) {
		t.Errorf("frame-owner.ts does not dispatch %q", MountFirstCompleteFrameEvent)
	}
}

func TestFirstCompleteFrameRequiresBrowserSurface(t *testing.T) {
	cancel, err := NewSurface("scene").OnFirstCompleteFrame(func() {})
	if err == nil || cancel != nil {
		t.Fatalf("host build must report that the event needs js/wasm, got cancel=%v err=%v", cancel != nil, err)
	}
}
