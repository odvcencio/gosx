package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/scenechunks"
)

// A command or hub update can make a plain scene need one of these, so every
// Scene3D page must say where they are.
func TestEveryScene3DPageAdvertisesChunksACommandCanNeed(t *testing.T) {
	r := NewRenderer("chunks")
	var page strings.Builder
	r.writeScene3DChunkURLs(&page)
	for _, key := range []string{"webgpu-post", "model-hydration", "controls", "input", "overlay-dom", "clustered-lights"} {
		spec, ok := scenechunks.Lookup(key)
		if !ok || !strings.Contains(page.String(), spec.DataAttr+`="`) {
			t.Errorf("a plain Scene3D page does not advertise %q", key)
		}
	}
}
