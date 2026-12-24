package island

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/hydrate"
)

// A hub or an island can switch a setting on after the page is served. The
// page lists no address for it: the chunk index its scene names does.
func TestPagesThatChangeAfterLoadLeaveSettingChunksToTheIndex(t *testing.T) {
	for _, page := range []struct {
		name    string
		hubs    []hydrate.HubEntry
		islands []hydrate.IslandEntry
	}{
		{name: "static"},
		{name: "hub", hubs: []hydrate.HubEntry{{Path: "/ws"}}},
		{name: "island", islands: []hydrate.IslandEntry{{}}},
	} {
		r := NewRenderer("main")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{"scene":{}}`)}, gosx.Text(""))
		r.manifest.Hubs, r.manifest.Islands = page.hubs, page.islands
		flags := r.Scene3DLazyChunkFlags()
		data := sceneChunkIndexData(t, r)
		for _, key := range []string{"foliage", "water-wakes", "studio-ibl", "selena-effect", "gpu-driven"} {
			if flags[key] || !strings.Contains(string(data), `"`+key+`":[`) {
				t.Errorf("%s: %s listed = %v, index = %s", page.name, key, flags[key], data)
			}
		}
	}
}
