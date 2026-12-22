package scenechunks

import (
	"slices"
	"testing"
)

func TestFileListSharesTheStartOfTheAddresses(t *testing.T) {
	var list FileList
	for _, add := range []struct {
		key, url string
		want     bool
	}{
		{"controls", "/base/gosx/assets/runtime/bootstrap-feature-scene3d-controls.ab12.js", true},
		{"input", "/base/gosx/assets/runtime/bootstrap-feature-scene3d-input.js", true},
		{"walk", "/elsewhere/bootstrap-feature-scene3d-walk.js", false},
		{"timeline", "/base/gosx/assets/runtime/timeline.js", false},
		{"compute", "/base/gosx/assets/runtime/bootstrap-feature-scene3d-compute.js?v=1", false},
		{"gltf", "/base/gosx/assets/runtime/bootstrap-feature-scene3d-other.js", false},
		{"splat", "/base/gosx/assets/runtime/bootstrap-feature-scene3d-splat.a,b.js", false},
		{"ribbon", "/base/gosx/assets/runtime/my-bootstrap-feature-scene3d-ribbon.js", false},
	} {
		if got := list.Add(add.key, add.url); got != add.want {
			t.Errorf("Add(%q, %q) = %v, want %v", add.key, add.url, got, add.want)
		}
	}
	want := "/base/gosx/assets/runtime/bootstrap-feature-scene3d-,controls.ab12.js,input.js"
	if got := list.Value(); got != want {
		t.Fatalf("Value() = %q, want %q", got, want)
	}
	files := []string{
		"/base/gosx/assets/runtime/bootstrap-feature-scene3d-controls.ab12.js",
		"/base/gosx/assets/runtime/bootstrap-feature-scene3d-input.js",
	}
	if got := SplitFiles(want); !slices.Equal(got, files) {
		t.Errorf("SplitFiles = %q", got)
	}
	for _, other := range []string{"/a.js", "/a,b.js", ""} {
		if got := SplitFiles(other); !slices.Equal(got, []string{other}) {
			t.Errorf("SplitFiles(%q) = %q", other, got)
		}
	}
	if got := (&FileList{}).Value(); got != "" {
		t.Errorf("an empty list has the value %q", got)
	}
}
