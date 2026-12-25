//go:build e2e

package e2e

import (
	"errors"
	"fmt"
	"image"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/scene"
)

// fadeQuad is a square of one unit with one material of a glTF alpha mode and a
// base color alpha. A skinned one hangs on a single joint that stands still.
func fadeQuad(t *testing.T, alphaMode string, alpha float64, skinned bool) []byte {
	t.Helper()
	doc := gltfedit.New("gosx model fade test")
	first := 0
	attributes := map[string]int{}
	add := func(name string, values []float64, accessorType string, component int) {
		index, err := doc.AddAccessor(values, accessorType, component, false, 0)
		if err != nil {
			t.Fatal(err)
		}
		attributes[name] = index
	}
	add("POSITION", []float64{-.5, -.5, 0, .5, -.5, 0, .5, .5, 0, -.5, -.5, 0, .5, .5, 0, -.5, .5, 0}, "VEC3", gltfedit.ComponentFloat)
	add("NORMAL", []float64{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1}, "VEC3", gltfedit.ComponentFloat)
	node := gltfedit.Node{Mesh: &first}
	doc.Scenes = []gltfedit.Scene{{Nodes: []int{0}}}
	if skinned {
		joints, weights := make([]float64, 24), make([]float64, 24)
		for vertex := range 6 {
			weights[vertex*4] = 1
		}
		add("JOINTS_0", joints, "VEC4", gltfedit.ComponentUnsignedByte)
		add("WEIGHTS_0", weights, "VEC4", gltfedit.ComponentFloat)
		node.Skin = &first
		doc.Scenes[0].Nodes = []int{0, 1}
	}
	doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{{Material: &first, Attributes: attributes}}}}
	doc.AddNode(node)
	if skinned {
		doc.AddNode(gltfedit.Node{Name: "joint"})
		doc.Skins = []gltfedit.Skin{{Joints: []int{1}}}
		doc.MarkSkinsChanged()
	}
	doc.MarkScenesChanged()
	if err := doc.SetSection("materials", []any{map[string]any{"alphaMode": alphaMode, "pbrMetallicRoughness": map[string]any{
		"baseColorFactor": []float64{.6, .02, 0, alpha}, "metallicFactor": 0, "roughnessFactor": 1}}}); err != nil {
		t.Fatal(err)
	}
	glb, err := doc.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	return glb
}

// fadeCase puts a model above another one that looks as it should.
type fadeCase struct {
	name        string
	model, want scene.Model
	solid       bool
}

func fadeAssets(t *testing.T) map[string][]byte {
	return map[string][]byte{"/opaque.glb": fadeQuad(t, "OPAQUE", 1, false), "/blend.glb": fadeQuad(t, "BLEND", .4, false), "/skin.glb": fadeQuad(t, "OPAQUE", 1, true)}
}

func fadeRed(opacity float64) scene.Material {
	return scene.StandardMaterial{Color: "#cc2200", Roughness: 1, Opacity: scene.Float(opacity)}
}

func fadeColumn(i int) float64 { return -2.5 + float64(i) }

func fadeScene(cases []fadeCase) scene.Props {
	nodes := []scene.Node{
		scene.AmbientLight{ID: "sky", Intensity: 1},
		scene.DirectionalLight{ID: "sun", Intensity: 1, Direction: scene.Vector3{Z: -1}},
		scene.Mesh{ID: "back", Geometry: scene.BoxGeometry{Width: 7.4, Height: 4, Depth: .1}, Position: scene.Vector3{Z: -.5}, Material: scene.StandardMaterial{Color: "#0033cc", Roughness: 1}},
	}
	for i, c := range cases {
		for row, model := range []scene.Model{c.model, c.want} {
			model.ID, model.Position, model.Scale = fmt.Sprint("model", i, row), scene.Vector3{X: fadeColumn(i), Y: .8 - 1.6*float64(row)}, scene.Vector3{X: .8, Y: 1, Z: 1}
			nodes = append(nodes, model)
		}
	}
	return scene.Props{Background: "#000000", Camera: scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: .1, Far: 30}, Graph: scene.NewGraph(nodes...)}
}

// checkFades waits until every model looks like the one below it.
func checkFades(t *testing.T, studio *settingStudio, name string, cases []fadeCase) {
	t.Helper()
	studio.shows(t, name, func(picture image.Image) error {
		const pixelsPerUnit = settingHeight / 2 / (6 * 0.4663)
		at := func(i int, y float64) [3]int {
			return pixel8(picture, settingWidth/2+int(fadeColumn(i)*pixelsPerUnit), settingHeight/2-int(y*pixelsPerUnit))
		}
		var wrong []error
		for i, c := range cases {
			got, want := at(i, .8), at(i, -.8)
			for channel := range got {
				if got[channel] < want[channel]-6 || got[channel] > want[channel]+6 {
					wrong = append(wrong, fmt.Errorf("%s: the model is %v, want %v", c.name, got, want))
					break
				}
			}
			if (want[2] < 40) != c.solid || want[0] < 60 {
				wrong = append(wrong, fmt.Errorf("%s: the model to compare with is %v, want red, with the blue wall behind it only if it's see-through", c.name, want))
			}
		}
		return errors.Join(wrong...)
	})
}

// TestScene3DModelFade fades models in. Each must end like the one below it,
// which has no transition, or be halfway there.
func TestScene3DModelFade(t *testing.T) {
	quick := scene.Transition{In: scene.TransitionTiming{Duration: 400 * time.Millisecond, Easing: scene.Linear}}
	held := scene.Transition{In: scene.TransitionTiming{Duration: time.Hour, Easing: scene.Linear}}
	half := &scene.ModelProps{Opacity: scene.Float(.5)}
	cases := []fadeCase{
		{"solid", scene.Model{Src: "/opaque.glb", Transition: quick}, scene.Model{Src: "/opaque.glb"}, true},
		{"own opacity", scene.Model{Src: "/opaque.glb", Material: fadeRed(.5), Transition: quick}, scene.Model{Src: "/opaque.glb", Material: fadeRed(.5)}, false},
		{"the file's opacity", scene.Model{Src: "/blend.glb", Transition: quick}, scene.Model{Src: "/blend.glb"}, false},
		{"skinned", scene.Model{Src: "/skin.glb", Transition: quick}, scene.Model{Src: "/skin.glb"}, true},
		{"halfway", scene.Model{Src: "/opaque.glb", Material: fadeRed(1), Transition: held, InState: half}, scene.Model{Src: "/opaque.glb", Material: fadeRed(.5)}, false},
		{"skinned halfway", scene.Model{Src: "/skin.glb", Material: fadeRed(1), Transition: held, InState: half}, scene.Model{Src: "/skin.glb", Material: fadeRed(.5)}, false},
	}
	assets := fadeAssets(t)
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			t.Parallel()
			studio := &settingStudio{backend: backend, pictures: map[string]image.Image{}, patience: 20 * time.Second}
			studio.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 5*time.Minute)
			page := renderUpgradePage(t, "setting", settingWidth, settingHeight, studio.props(t, fadeScene(cases)))
			studio.browser.navigate(t, renderUpgradeServerWithAssets(t, e2eRepoRoot(t), page, assets)+"/")
			studio.waitForFrame(t)
			checkFades(t, studio, "model-fade", cases)
		})
	}
}

// TestScene3DAnimatedModelOpacity animates the opacity of a model's material. A
// solid part must become see-through, and one from a see-through file solid. The
// WebGL page loads the runtime in pieces, the WebGPU page in one file.
func TestScene3DAnimatedModelOpacity(t *testing.T) {
	held := func(opacity float64) []scene.MaterialUniformAnim {
		return []scene.MaterialUniformAnim{{Uniform: "opacity", Arity: 1, Times: []float64{0, 100}, Values: []float64{opacity, opacity}}}
	}
	rest := scene.Transition{In: scene.TransitionTiming{Duration: time.Hour, Easing: scene.Linear}}
	half := &scene.ModelProps{Opacity: scene.Float(.5)}
	cases := []fadeCase{
		{"solid", scene.Model{Src: "/opaque.glb", Material: fadeRed(1), MaterialAnims: held(.5)}, scene.Model{Src: "/opaque.glb", Material: fadeRed(.5)}, false},
		{"clearer than its material", scene.Model{Src: "/opaque.glb", Material: fadeRed(.8), MaterialAnims: held(.3)}, scene.Model{Src: "/opaque.glb", Material: fadeRed(.3)}, false},
		{"a see-through file", scene.Model{Src: "/blend.glb", MaterialAnims: held(1)}, scene.Model{Src: "/opaque.glb"}, true},
		{"skinned", scene.Model{Src: "/skin.glb", Material: fadeRed(1), MaterialAnims: held(.5)}, scene.Model{Src: "/skin.glb", Material: fadeRed(.5)}, false},
		{"during a fade", scene.Model{Src: "/opaque.glb", Material: fadeRed(1), MaterialAnims: held(.6), Transition: rest, InState: half}, scene.Model{Src: "/opaque.glb", Material: fadeRed(.3)}, false},
	}
	assets := fadeAssets(t)
	maps.Copy(assets, motionKernel(t))
	runtime, err := os.ReadFile(filepath.Join(renderUpgradeBundles(t), "bootstrap-runtime.js"))
	if err != nil {
		t.Fatal(err)
	}
	assets["/gosx/bootstrap-runtime.js"] = runtime
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := &settingStudio{backend: backend, pictures: map[string]image.Image{}, patience: 20 * time.Second}
			studio.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 5*time.Minute)
			props := studio.props(t, fadeScene(cases))
			page := renderUpgradePage(t, "setting", settingWidth, settingHeight, props)
			if backend == "webgl" {
				split := splitScenePage(t, settingWidth, settingHeight, props)
				page = []byte(strings.NewReplacer(`id="scene"`, `id="setting"`, `'scene'`, `'setting'`).Replace(split))
			}
			studio.browser.navigate(t, renderUpgradeServerWithAssets(t, e2eRepoRoot(t), page, assets)+"/")
			studio.browser.eval(t, countLoadingScripts, nil)
			studio.waitForFrame(t)
			studio.browser.eval(t, startMotionKernel, nil)
			checkFades(t, studio, "animated-model-opacity", cases)
		})
	}
}
