package island

import (
	"encoding/json"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/hydrate"
)

// A hub or an island can switch a setting on after the page is served, so such
// a page lists every setting's chunk address. A static page lists none.
func TestPagesThatChangeAfterLoadListSettingChunks(t *testing.T) {
	for _, page := range []struct {
		name    string
		hubs    []hydrate.HubEntry
		islands []hydrate.IslandEntry
		want    bool
	}{
		{name: "static"},
		{name: "hub", hubs: []hydrate.HubEntry{{Path: "/ws"}}, want: true},
		{name: "island", islands: []hydrate.IslandEntry{{}}, want: true},
	} {
		r := NewRenderer("main")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{"scene":{}}`)}, gosx.Text(""))
		r.manifest.Hubs, r.manifest.Islands = page.hubs, page.islands
		flags := r.Scene3DLazyChunkFlags()
		for _, key := range []string{"foliage", "water-wakes", "studio-ibl", "selena-effect", "gpu-driven"} {
			if flags[key] != page.want {
				t.Errorf("%s: %s listed = %v, want %v", page.name, key, flags[key], page.want)
			}
		}
	}
}
