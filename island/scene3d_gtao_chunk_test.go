package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/scene"
)

// The GTAO chunk is content-gated: a page advertises it only for a scene whose
// post chain lists GTAO, never for FXAA, TAA or a scene with no chain, and
// nothing fetches it eagerly.
func TestScene3DGTAOURLIsContentGated(t *testing.T) {
	box := scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}})
	chain := func(effects ...scene.PostEffect) scene.Props {
		return scene.Props{Graph: box, PostFX: scene.PostFX{Effects: effects}}
	}
	const attr = `data-gosx-scene3d-gtao-url="/gosx/bootstrap-feature-scene3d-gtao.js"`
	for _, tc := range []struct {
		name  string
		props scene.Props
		want  bool
	}{
		{"gtao", chain(scene.Tonemap{Mode: scene.TonemapACES}, scene.GTAO{}), true},
		{"smaa", chain(scene.Tonemap{Mode: scene.TonemapACES}, scene.SMAA{}), false},
		{"ssao", chain(scene.Tonemap{Mode: scene.TonemapACES}, scene.SSAO{}), false},
		{"fxaa", chain(scene.Tonemap{Mode: scene.TonemapACES}, scene.FXAA{}), false},
		{"taa", chain(scene.Tonemap{Mode: scene.TonemapACES}, scene.TAA{}), false},
		{"no chain", scene.Props{Graph: box}, false},
	} {
		markup := terrainCrowdScenePage(t, nil, marshalSceneProps(t, tc.props))
		if got := strings.Contains(markup, attr); got != tc.want {
			t.Errorf("%s: GTAO URL advertised = %v, want %v", tc.name, got, tc.want)
		}
		for _, eager := range []string{`src="/gosx/bootstrap-feature-scene3d-gtao.js"`, `href="/gosx/bootstrap-feature-scene3d-gtao.js"`} {
			if strings.Contains(markup, eager) {
				t.Errorf("%s: the GTAO chunk must not load eagerly: %s", tc.name, eager)
			}
		}
	}

	// A production build advertises the hashed file under the asset base path.
	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.base1.js", Hash: "base1"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{
		"scene3d-gtao": {File: "bootstrap-feature-scene3d-gtao.s1.js", Hash: "s1", Integrity: "sha384-gtao"},
	}
	markup := terrainCrowdScenePage(t, manifest, marshalSceneProps(t, chain(scene.GTAO{})))
	for _, want := range []string{`data-gosx-scene3d-gtao-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-gtao.s1.js"`, `data-gosx-scene3d-gtao-integrity="sha384-gtao"`} {
		if !strings.Contains(markup, want) {
			t.Errorf("production page lacks %s", want)
		}
	}
}
