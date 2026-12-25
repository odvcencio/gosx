//go:build e2e

package e2e

import (
	"errors"
	"fmt"
	"image"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/scene"
)

// clearPNG is one white pixel with an alpha of 0.
const clearPNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4//8/AwAI/AL+eMSysAAAAABJRU5ErkJggg=="

// whiteQuad is a square of one unit with one white material of a glTF alpha
// mode. A texture, if any, is a data URI.
func whiteQuad(t *testing.T, alphaMode, texture string, roughness float64) []byte {
	t.Helper()
	doc := gltfedit.New("gosx model opacity test")
	accessor := func(values []float64) int {
		index, err := doc.AddAccessor(values, "VEC3", gltfedit.ComponentFloat, false, 0)
		if err != nil {
			t.Fatal(err)
		}
		return index
	}
	first := 0
	doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{{Material: &first, Attributes: map[string]int{
		"POSITION": accessor([]float64{-.5, -.5, 0, .5, -.5, 0, .5, .5, 0, -.5, -.5, 0, .5, .5, 0, -.5, .5, 0}),
		"NORMAL":   accessor([]float64{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1}),
	}}}}}
	look := map[string]any{"metallicFactor": 0, "roughnessFactor": roughness}
	if texture != "" {
		uvs, err := doc.AddAccessor([]float64{0, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0}, "VEC2", gltfedit.ComponentFloat, false, 0)
		if err != nil {
			t.Fatal(err)
		}
		doc.Meshes[0].Primitives[0].Attributes["TEXCOORD_0"] = uvs
		look["baseColorTexture"] = map[string]any{"index": 0}
		for name, section := range map[string]any{"images": []any{map[string]any{"uri": texture}}, "textures": []any{map[string]any{"source": 0}}} {
			if err := doc.SetSection(name, section); err != nil {
				t.Fatal(err)
			}
		}
	}
	doc.AddNode(gltfedit.Node{Mesh: &first})
	doc.Scenes = []gltfedit.Scene{{Nodes: []int{0}}}
	doc.MarkScenesChanged()
	if err := doc.SetSection("materials", []any{map[string]any{"alphaMode": alphaMode, "pbrMetallicRoughness": look}}); err != nil {
		t.Fatal(err)
	}
	glb, err := doc.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	return glb
}

// TestScene3DModelOpacity gives models the opacity and blend mode of an
// ordinary mesh. The model above must look like the mesh below it, on a
// file with alphaMode OPAQUE and on one with BLEND.
func TestScene3DModelOpacity(t *testing.T) {
	assets := map[string][]byte{"/opaque.glb": whiteQuad(t, "OPAQUE", "", 1), "/blend.glb": whiteQuad(t, "BLEND", "", 1), "/clear.glb": whiteQuad(t, "BLEND", clearPNG, 1),
		// These share the roughness of a glass, ghost or glow mesh.
		"/half.glb": whiteQuad(t, "OPAQUE", "", .5), "/cut.glb": whiteQuad(t, "MASK", "", .5)}
	red := func(opacity float64, blend scene.MaterialBlendMode) scene.StandardMaterial {
		return scene.StandardMaterial{Color: "#cc2200", Roughness: 1, Opacity: scene.Float(opacity), BlendMode: blend}
	}
	cases := []struct {
		name, src string
		instanced bool
		material  scene.Material
		solid     bool
	}{
		{name: "opacity", src: "/opaque.glb", material: red(.5, "")},
		{name: "opacity and blend mode", src: "/opaque.glb", material: red(.5, scene.BlendAlpha)},
		{name: "additive", src: "/opaque.glb", material: red(1, scene.BlendAdditive)},
		{name: "additive on a BLEND file", src: "/blend.glb", material: red(1, scene.BlendAdditive)},
		{name: "instances", src: "/opaque.glb", instanced: true, material: red(.5, "")},
		{name: "solid", src: "/opaque.glb", material: red(1, ""), solid: true},
		{name: "glass", src: "/half.glb", material: scene.GlassMaterial{Color: "#cc2200"}},
		{name: "ghost on a MASK file", src: "/cut.glb", material: scene.GhostMaterial{Color: "#cc2200"}},
		{name: "glow", src: "/half.glb", material: scene.GlowMaterial{Color: "#661100"}},
		{name: "ghost instances", src: "/half.glb", instanced: true, material: scene.GhostMaterial{Color: "#cc2200"}},
	}
	nodes := []scene.Node{
		scene.AmbientLight{ID: "sky", Intensity: 1},
		scene.DirectionalLight{ID: "sun", Intensity: 1, Direction: scene.Vector3{Z: -1}},
		// Nothing asks for another pass here, so the file's own texture hides these.
		scene.Model{ID: "clear", Src: "/clear.glb", Position: scene.Vector3{X: -3}, Scale: scene.Vector3{X: .5, Y: .3, Z: 1}},
		scene.InstancedGLBMesh{ID: "clears", Src: "/clear.glb", Instances: []scene.MeshInstance{{ID: "one", Scale: scene.Vector3{X: .5, Y: .3, Z: 1}}}},
		scene.InstancedGLBMesh{ID: "reds", Src: "/clear.glb", Material: scene.StandardMaterial{Color: "#cc2200"}, Instances: []scene.MeshInstance{{ID: "one", Position: scene.Vector3{X: 3}, Scale: scene.Vector3{X: .5, Y: .3, Z: 1}}}},
		scene.Mesh{ID: "back", Geometry: scene.BoxGeometry{Width: 7.4, Height: 4, Depth: .1}, Position: scene.Vector3{Z: -.5}, Material: scene.StandardMaterial{Color: "#0033cc", Roughness: 1}},
	}
	column := func(i int) float64 { return -3.15 + .7*float64(i) }
	for i, c := range cases {
		above, id := scene.Vector3{X: column(i), Y: .8}, fmt.Sprint("model", i)
		if c.instanced {
			nodes = append(nodes, scene.InstancedGLBMesh{ID: id, Src: c.src, Material: c.material, Instances: []scene.MeshInstance{{ID: "one", Position: above, Scale: scene.Vector3{X: .6, Y: 1, Z: 1}}}})
		} else {
			nodes = append(nodes, scene.Model{ID: id, Src: c.src, Position: above, Scale: scene.Vector3{X: .6, Y: 1, Z: 1}, Material: c.material})
		}
		nodes = append(nodes, scene.Mesh{ID: fmt.Sprint("mesh", i), Geometry: scene.BoxGeometry{Width: .6, Height: 1, Depth: .01}, Position: scene.Vector3{X: column(i), Y: -.8}, Material: c.material})
	}
	props := scene.Props{Background: "#000000", Camera: scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: .1, Far: 30}, Graph: scene.NewGraph(nodes...)}

	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			t.Parallel()
			studio := &settingStudio{backend: backend, pictures: map[string]image.Image{}, patience: 20 * time.Second}
			studio.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 5*time.Minute)
			page := renderUpgradePage(t, "setting", settingWidth, settingHeight, studio.props(t, props))
			studio.browser.navigate(t, renderUpgradeServerWithAssets(t, e2eRepoRoot(t), page, assets)+"/")
			studio.waitForFrame(t)
			studio.shows(t, "model-opacity", func(picture image.Image) error {
				const pixelsPerUnit = settingHeight / 2 / (6 * 0.4663)
				pixel := func(x, y float64) [3]int {
					return pixel8(picture, settingWidth/2+int(x*pixelsPerUnit), settingHeight/2-int(y*pixelsPerUnit))
				}
				at := func(i int, y float64) [3]int { return pixel(column(i), y) }
				near := func(a, b [3]int) bool {
					for channel := range a {
						if a[channel] < b[channel]-6 || a[channel] > b[channel]+6 {
							return false
						}
					}
					return true
				}
				var wrong []error
				for _, x := range []float64{-3, 0, 3} {
					if got, wall := pixel(x, 0), pixel(x+.45, 0); !near(got, wall) {
						wrong = append(wrong, fmt.Errorf("the clear quad at %v is %v, the wall next to it %v", x, got, wall))
					}
				}
				for i, c := range cases {
					model, mesh := at(i, .8), at(i, -.8)
					if !near(model, mesh) {
						wrong = append(wrong, fmt.Errorf("%s: the model is %v, the mesh %v", c.name, model, mesh))
					}
					if blue := mesh[2]; (blue < 40) != c.solid {
						wrong = append(wrong, fmt.Errorf("%s: the mesh is %v, so the blue wall behind it shows the wrong way", c.name, mesh))
					}
				}
				return errors.Join(wrong...)
			})
		})
	}
}
