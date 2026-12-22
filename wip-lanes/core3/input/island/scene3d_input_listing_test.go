package island

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

// The input chunk holds the controls, so a scene lists one address for them.
func TestScenePageListsOneChunkForPointerAndKeyboard(t *testing.T) {
	const (
		orbit  = `{"controls":"orbit"}`
		focus  = `{"controls":"orbit","scene":{"objects":[{"id":"a","interactive":true,"label":"Open"}]}}`
		button = `{"scene":{"objects":[{"id":"a","interactive":true,"label":"Open"}]}}`
	)
	for name, test := range map[string]struct {
		scenes          []string
		controls, input bool
	}{
		"orbit controls":            {[]string{orbit}, true, false},
		"focusable node":            {[]string{button}, false, true},
		"focusable node with orbit": {[]string{focus}, false, true},
		"one scene of each":         {[]string{orbit, button}, true, true},
	} {
		r := NewRenderer("main")
		r.SetBundle("main", "/gosx/runtime.wasm")
		for _, props := range test.scenes {
			r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(props)}, gosx.Text(""))
		}
		page := gosx.RenderHTML(r.BootstrapScript())
		for key, want := range map[string]bool{"controls": test.controls, "input": test.input} {
			if got := strings.Contains(page, "data-gosx-scene3d-"+key+"-url="); got != want {
				t.Errorf("%s: lists %s = %v, want %v", name, key, got, want)
			}
			if got := r.Scene3DChunkGates()[key]; got != want {
				t.Errorf("%s: gate %s = %v, want %v", name, key, got, want)
			}
		}
	}
}
