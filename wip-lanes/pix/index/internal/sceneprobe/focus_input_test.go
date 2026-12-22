package sceneprobe

import "testing"

// The mount loads the input chunk for a node the keyboard can focus: an
// interactive node with a name.
func TestFocusableNodeNeedsSceneInput(t *testing.T) {
	for props, want := range map[string]bool{
		`{"scene":{"objects":[{"id":"a","interactive":true,"label":"Open"}]}}`: true,
		`{"scene":{"models":[{"id":"a","interactive":true,"label":"Open"}]}}`:  true,
		`{"scene":{"objects":[{"id":"a","interactive":true}]}}`:                false,
		`{"scene":{"objects":[{"id":"a","label":"Open"}]}}`:                    false,
	} {
		if got := Decode([]byte(props)).NeedsSceneInput(); got != want {
			t.Errorf("%s: input = %v, want %v", props, got, want)
		}
	}
}
