package island

import (
	"encoding/json"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

// A Go program can switch the Selena settings on after the page is served. A
// scene that does not use them at first finds their chunk in the index.
func TestProgramDrivenSceneLeavesTheSelenaChunkToTheIndex(t *testing.T) {
	for _, scene := range []struct {
		name    string
		runtime engine.Runtime
		program string
		want    bool
	}{
		{"program-driven", engine.RuntimeShared, "/gosx/programs/scene.bin", false},
		{"static", "", "", false},
	} {
		r := NewRenderer("main")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Runtime: scene.runtime, WASMPath: scene.program, Props: json.RawMessage(`{"scene":{}}`)}, gosx.Text(""))
		if got := r.Scene3DLazyChunkFlags()["selena-effect"]; got != scene.want {
			t.Errorf("%s: selena-effect listed = %v, want %v", scene.name, got, scene.want)
		}
	}
}
