package sceneprobe

import "testing"

func TestProbeNeedsSceneOverlays(t *testing.T) {
	for props, want := range map[string]bool{`{}`: false, `{"stats":false}`: false, `{"stats":true}`: true, `{"inspector":true}`: true} {
		if got := Decode([]byte(props)).NeedsSceneOverlays(); got != want {
			t.Errorf("NeedsSceneOverlays(%s) = %v, want %v", props, got, want)
		}
	}
}
