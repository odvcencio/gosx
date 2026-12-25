//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"image"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// TestScene3DInstanceColors gives the instances of a model colors of their own,
// for each kind of model that isn't an animated crowd, and changes them live.
func TestScene3DInstanceColors(t *testing.T) {
	white := rgba{1, 1, 1, 1}
	faint := func() map[string]any {
		return map[string]any{"alphaMode": "BLEND", "pbrMetallicRoughness": map[string]any{"baseColorFactor": []float64{1, 1, 1, 0.5}}}
	}
	assets := map[string][]byte{
		"/plain.glb":  colouredQuad(t, white, white, nil, false),
		"/factor.glb": colouredQuad(t, white, white, map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorFactor": []float64{0.5, 1, 0, 1}}}, false),
		"/morph.glb":  colouredQuad(t, white, white, nil, true),
		"/blend.glb":  colouredQuad(t, white, white, faint(), false),
		"/fan.glb":    colouredFan(t, white, nil),
		"/ghost.glb":  colouredFan(t, white, faint()),
	}
	row := func(id, src string, y float64, colours map[float64]string) scene.InstancedGLBMesh {
		batch := scene.InstancedGLBMesh{ID: id, Src: src}
		for _, x := range []float64{-3.3, -2.2, -1.1, 0, 1.1, 2.2, 3.3} {
			if colour, ok := colours[x]; ok {
				batch.Instances = append(batch.Instances, scene.MeshInstance{ID: fmt.Sprint(x), Position: scene.Vector3{X: x, Y: y}, Scale: scene.Vector3{X: 1, Y: 1, Z: 1}, Color: colour})
			}
		}
		return batch
	}
	// One of the plain instances is green at first and blue later.
	props := func(changing string) scene.Props {
		plain := row("plain", "/plain.glb", 1.2, map[float64]string{-3.3: "#ff0000", -2.2: changing, -1.1: ""})
		shared := row("shared", "/plain.glb", 1.2, map[float64]string{0: "#ff0000", 1.1: changing, 2.2: "", 3.3: "#ff0000"})
		shared.SharedAppearance = true
		ghosts := row("ghosts", "/ghost.glb", -1.6, map[float64]string{2.2: "#ff0000", 3.3: changing})
		for i := range ghosts.Instances {
			ghosts.Instances[i].Animation = "Sway"
		}
		return scene.Props{
			Background: "#000000",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 30},
			Graph: scene.NewGraph(plain, shared,
				row("factor", "/factor.glb", 0.15, map[float64]string{-3.3: "rgb(188, 188, 188)", -2.2: ""}),
				row("morph", "/morph.glb", 0.15, map[float64]string{-1.1: "#ff0000", 0: changing}),
				row("blend", "/blend.glb", 0.15, map[float64]string{1.1: "#ff0000", 2.2: changing}),
				row("still", "/fan.glb", -1.6, map[float64]string{-3.3: "#ff0000", -2.2: changing, -1.1: ""}), ghosts),
		}
	}
	samples := func(changed [3]int) []colourSample {
		red, plain := [3]int{255, 0, 0}, [3]int{255, 255, 255}
		half := func(c [3]int) [3]int { return [3]int{c[0] / 2, c[1] / 2, c[2] / 2} }
		return []colourSample{
			{"plain red", -3.3, 1.2, red}, {"plain changing", -2.2, 1.2, changed}, {"plain", -1.1, 1.2, plain},
			{"shared red", 0, 1.2, red}, {"shared changing", 1.1, 1.2, changed}, {"shared", 2.2, 1.2, plain}, {"shared red again", 3.3, 1.2, red},
			{"factor times color", -3.3, 0.4, [3]int{137, 188, 0}}, {"factor", -2.2, 0.4, [3]int{188, 255, 0}},
			{"morphing red", -1.1, 0.4, red}, {"morphing changing", 0, 0.4, changed},
			{"translucent red", 1.1, 0.4, half(red)}, {"translucent changing", 2.2, 0.4, half(changed)},
			{"skinned red", -3.3, -1.2, red}, {"skinned changing", -2.2, -1.2, changed}, {"skinned", -1.1, -1.2, plain},
			{"translucent crowd red", 2.2, -1.2, half(red)}, {"translucent crowd changing", 3.3, -1.2, half(changed)},
		}
	}
	green, blue := [3]int{0, 255, 0}, [3]int{0, 0, 255}
	commands, err := json.Marshal(scene.DiffPropsCommands(props("#00ff00"), props("#0000ff")))
	if err != nil {
		t.Fatal(err)
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			t.Parallel()
			studio := &settingStudio{backend: backend, pictures: map[string]image.Image{}, patience: 30 * time.Second}
			studio.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 5*time.Minute)
			page := renderUpgradePage(t, "setting", settingWidth, settingHeight, studio.props(t, props("#00ff00")))
			studio.browser.navigate(t, renderUpgradeServerWithAssets(t, e2eRepoRoot(t), page, assets)+"/")
			studio.waitForFrame(t)
			studio.shows(t, "instance-colors-first", func(picture image.Image) error { return matchesSamples(picture, samples(green)) })
			studio.live(t, "await handle.applyCommands("+string(commands)+")")
			studio.shows(t, "instance-colors-changed", func(picture image.Image) error { return matchesSamples(picture, samples(blue)) })
		})
	}
}
