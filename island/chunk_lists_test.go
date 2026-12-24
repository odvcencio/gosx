package island

import (
	"strings"
	"testing"
)

// A command may need these on a page that did not list them, so the index
// every scene page names must hold them.
func TestSceneChunkIndexHoldsChunksACommandCanNeed(t *testing.T) {
	r := NewRenderer("chunks")
	data := sceneChunkIndexData(t, r)
	for _, key := range []string{"webgpu-post", "model-hydration", "controls", "input", "overlay-dom", "clustered-lights", "gpu-driven-host", "instanced-shaders"} {
		if !strings.Contains(string(data), `"`+key+`":[`) {
			t.Errorf("the chunk index lacks %q", key)
		}
	}
}
