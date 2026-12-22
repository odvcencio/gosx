//go:build e2e

package e2e

import (
	"bytes"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/scene"
)

// countSelenaResources records every GPU object the Selena features create;
// all of them carry a "selena-" label.
const countSelenaResources = `
	window.__selena = [];
	if (typeof GPUDevice !== "undefined") for (const name of ["createBuffer", "createTexture", "createBindGroup", "createRenderPipeline", "createComputePipeline"]) {
		const create = GPUDevice.prototype[name];
		GPUDevice.prototype[name] = function(desc) {
			if (desc && String(desc.label).startsWith("selena-")) window.__selena.push(name + " " + desc.label);
			return create.apply(this, arguments);
		};
	}
`

// selenaShot renders the lazy-feature scene with the given environment settings.
// GOSX_SHOTS names a folder that keeps the images.
func selenaShot(t *testing.T, name string, settings map[string]any, nodes ...scene.Node) (*browserPage, image.Image) {
	t.Helper()
	root := e2eRepoRoot(t)
	props := baseLazySceneProps(t, "webgpu", nodes...)
	sceneIR, environment := lazySceneEnvironment(t, props)
	if name == "particles-only" {
		delete(sceneIR, "objects")
	}
	for _, other := range []string{"volumetricFog", "elioVFX", "hairSSS", "areaLights"} {
		delete(environment, other)
	}
	for key, value := range settings {
		environment[key] = value
	}
	browser := renderUpgradeBrowser(t, "webgpu", 320, 240, recordPassLabels+countSelenaResources)
	browser.navigate(t, renderUpgradeServer(t, root, renderUpgradePage(t, "selena", 320, 240, props))+"/")
	if settings["selenaPostChain"] != nil && name != "chain-empty" {
		requirePass(t, browser, "selena-cinematic-post-pass-0")
	}
	assertCanvasPixelsRendered(t, browser, "webgpu", name)
	var frames bool
	browser.eval(t, `(async () => { for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(r)); return true; })()`, &frames)
	data := browser.screenshotElement(t, "canvas")
	if dir := os.Getenv("GOSX_SHOTS"); dir != "" {
		if err := os.WriteFile(filepath.Join(dir, name+".png"), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return browser, img
}

// channelChanges counts, for red, green and blue apart, the pixels that differ
// by more than tolerance.
func channelChanges(a, b image.Image, tolerance int) (changed [3]int) {
	eachPixelChange(a, b, func(delta [3]int) {
		for i, d := range delta {
			if d > tolerance || d < -tolerance {
				changed[i]++
			}
		}
	})
	return changed
}

// eachPixelChange calls f with b minus a for every pixel, in 8-bit values.
func eachPixelChange(a, b image.Image, f func([3]int)) {
	bounds := a.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			ar, ag, ab, _ := a.At(x, y).RGBA()
			br, bg, bb, _ := b.At(x, y).RGBA()
			f([3]int{int(br>>8) - int(ar>>8), int(bg>>8) - int(ag>>8), int(bb>>8) - int(ab>>8)})
		}
	}
}

// changedNear counts the pixels that differ, and those of them within radius
// pixels of (x, y).
func changedNear(a, b image.Image, x, y, radius float64) (all, near int) {
	bounds := a.Bounds()
	for py := bounds.Min.Y; py < bounds.Max.Y; py++ {
		for px := bounds.Min.X; px < bounds.Max.X; px++ {
			ar, ag, ab, _ := a.At(px, py).RGBA()
			br, bg, bb, _ := b.At(px, py).RGBA()
			if ar>>8 == br>>8 && ag>>8 == bg>>8 && ab>>8 == bb>>8 {
				continue
			}
			all++
			if math.Hypot(float64(px)-x, float64(py)-y) <= radius {
				near++
			}
		}
	}
	return all, near
}

func TestScene3DSelenaEffectPixels(t *testing.T) {
	still := 0.0
	effect := func(count int, center scene.Vector3) map[string]any {
		return map[string]any{"selenaEffect": scene.SelenaEffectConfig{Enabled: true, ParticleCount: count,
			Center: &center, Radius: 0.35, Color: "#40ff60", Speed: &still}}
	}
	_, plain := selenaShot(t, "particles-off", nil)
	_, disabled := selenaShot(t, "particles-disabled", map[string]any{"selenaEffect": map[string]any{"enabled": false}})
	if changed := differingPixels(plain, disabled, 0); changed != 0 {
		t.Errorf("a disabled effect changed %d pixels", changed)
	}

	// Open sky. The canvas is 320x187, so the centre projects to (101, 54).
	open := scene.Vector3{X: -1.8, Y: 1.9}
	_, many := selenaShot(t, "particles-open", effect(1500, open))
	all, near := changedNear(plain, many, 101, 54, 16)
	t.Logf("1500 particles: %d pixels changed, %d near the centre", all, near)
	if all < 100 || near*100 < all*95 {
		t.Errorf("particles are not where the settings put them: %d changed, %d near (101, 54)", all, near)
	}
	_, few := selenaShot(t, "particles-few", effect(20, open))
	fewer := differingPixels(plain, few, 0)
	t.Logf("20 particles: %d pixels changed", fewer)
	if fewer == 0 || fewer*2 >= all {
		t.Errorf("ParticleCount has no visible effect: 20 particles changed %d pixels, 1500 changed %d", fewer, all)
	}

	// On the view ray through the opaque sphere, behind it and then in front.
	_, hidden := selenaShot(t, "particles-behind", effect(1500, scene.Vector3{X: -0.975, Y: 0.115, Z: -1.65}))
	_, front := selenaShot(t, "particles-front", effect(1500, scene.Vector3{X: -0.45, Y: 0.43, Z: 2.2}))
	behindPixels, frontPixels := differingPixels(plain, hidden, 0), differingPixels(plain, front, 0)
	t.Logf("behind the sphere %d pixels, in front %d", behindPixels, frontPixels)
	if frontPixels < 100 || behindPixels*20 >= frontPixels {
		t.Errorf("the sphere does not hide particles behind it: behind %d, in front %d", behindPixels, frontPixels)
	}

	// Moving particles keep the frame loop running and create nothing new.
	moving, first := selenaShot(t, "particles-moving", map[string]any{"selenaEffect": scene.SelenaEffectConfig{Enabled: true, ParticleCount: 500, Center: &open, Radius: 0.35}})
	var created []string
	moving.eval(t, `(async () => { window.__selena.length = 0; await new Promise((r) => setTimeout(r, 1500)); return window.__selena; })()`, &created)
	if len(created) != 0 {
		t.Errorf("created after the first frames: %v", created)
	}
	later, err := png.Decode(bytes.NewReader(moving.screenshotElement(t, "canvas")))
	if err != nil {
		t.Fatal(err)
	}
	if differingPixels(first, later, 0) == 0 {
		t.Error("the particles did not move")
	}
}

// A white highlight's bloom is white with a warm halation: it must brighten all
// three channels and never turn the picture green.
func TestScene3DSelenaPostChainHighlightPixels(t *testing.T) {
	highlight := scene.Mesh{ID: "highlight", Geometry: scene.BoxGeometry{Width: 0.4, Height: 0.4, Depth: 0.1},
		Position: scene.Vector3{X: -1.8, Y: 1.9}, Material: scene.StandardMaterial{Color: "#ffffff", Emissive: 6}}
	shot := func(name string, bloom float64) image.Image {
		params := map[string]float64{"bloomStrength": bloom, "chromaticAberration": 0, "vignetteStrength": 0, "grainStrength": 0, "exposure": 1}
		_, img := selenaShot(t, name, map[string]any{"selenaPostChain": scene.SelenaPostChainConfig{Enabled: true,
			Passes: []scene.SelenaPostPass{{Label: "selena-cinematic-post-pass-0", Params: params}}}}, highlight)
		return img
	}
	var brighter [3]int
	green := 0
	eachPixelChange(shot("highlight-plain", 0), shot("highlight-bloom", 1), func(delta [3]int) {
		for i, d := range delta {
			if d > 2 {
				brighter[i]++
			}
		}
		if delta[1] > max(delta[0], delta[2])+6 {
			green++
		}
	})
	t.Logf("brighter pixels in red, green, blue: %v; greener pixels: %d", brighter, green)
	if min(brighter[0], brighter[1], brighter[2]) < 50 || green != 0 {
		t.Errorf("bloom is not white: brighter %v, greener %d", brighter, green)
	}
}

// Particles alone are enough to draw a frame.
func TestScene3DSelenaParticlesOnlyPixels(t *testing.T) {
	browser, img := selenaShot(t, "particles-only", map[string]any{"selenaEffect": scene.SelenaEffectConfig{Enabled: true, ParticleCount: 4000, Radius: 1.5, ParticleSize: 0.08}})
	var backend string
	browser.eval(t, `document.querySelector('[data-gosx-scene3d-mounted]').getAttribute('data-gosx-scene3d-renderer')`, &backend)
	if backend != "webgpu" {
		t.Errorf("renderer = %q, want webgpu", backend)
	}
	if colours := channelChanges(img, image.NewUniform(img.At(0, 0)), 8); colours[1] < 500 {
		t.Errorf("no particles in the picture: %v pixels differ from the corner", colours)
	}
}

func TestScene3DSelenaPostChainPixels(t *testing.T) {
	enabled := map[string]any{"enabled": true}
	pass := func(label string, params map[string]float64) scene.SelenaPostPass {
		all := map[string]float64{"bloomStrength": 0, "chromaticAberration": 0, "vignetteStrength": 0, "grainStrength": 0, "exposure": 1}
		for name, value := range params {
			all[name] = value
		}
		return scene.SelenaPostPass{Label: "selena-test-" + label, Params: all}
	}
	chain := func(passes ...scene.SelenaPostPass) map[string]any {
		return map[string]any{"selenaPostChain": scene.SelenaPostChainConfig{Enabled: true, Passes: passes}}
	}
	labelled := func(name string, passes ...scene.SelenaPostPass) image.Image {
		passes[0].Label = "selena-cinematic-post-pass-0"
		_, img := selenaShot(t, name, chain(passes...))
		return img
	}

	// No passes and one pass that changes nothing: both are tone mapped once.
	_, empty := selenaShot(t, "chain-empty", map[string]any{"selenaPostChain": map[string]any{"enabled": true, "passCount": 0}})
	neutral := labelled("chain-neutral", pass("a", nil))
	if changed := differingPixels(empty, neutral, 1); changed != 0 {
		t.Errorf("a neutral pass changed %d pixels, so the image is not passed through once", changed)
	}
	dim := pass("dim", map[string]float64{"exposure": 0.4})
	edge := pass("edge", map[string]float64{"vignetteStrength": 0.9})
	dimmed := labelled("chain-dim", dim)
	edged := labelled("chain-edge", edge)
	both := labelled("chain-dim-edge", dim, edge)
	for name, pair := range map[string][2]image.Image{
		"the first pass reaches the screen": {neutral, dimmed},
		"the second pass contributes":       {dimmed, both},
		"the first pass of two contributes": {edged, both},
	} {
		changed := channelChanges(pair[0], pair[1], 2)
		t.Logf("%s: %v pixels in red, green, blue", name, changed)
		if min(changed[0], changed[1], changed[2]) < 1000 {
			t.Errorf("%s: too few pixels differ in red, green, blue: %v", name, changed)
		}
	}

	_, one := selenaShot(t, "chain-count-1", map[string]any{"selenaPostChain": scene.SelenaPostChainConfig{Enabled: true}})
	four := map[string]any{"selenaPostChain": scene.SelenaPostChainConfig{Enabled: true, PassCount: 4}}
	plainPage, plain := selenaShot(t, "chain-count-4", four)
	if changed := differingPixels(one, plain, 2); changed < 1000 {
		t.Errorf("PassCount has no visible effect: %d pixels differ between 1 and 4 passes", changed)
	}

	// The frame graph gives the same picture from one texture instead of two.
	four["frameGraph"] = enabled
	graphPage, graph := selenaShot(t, "chain-count-4-graph", four)
	if changed := differingPixels(plain, graph, 0); changed != 0 {
		t.Errorf("the frame graph changed %d pixels", changed)
	}
	const textures = `window.__selena.filter((entry) => entry.startsWith("createTexture") && entry.includes("-ping-")).length`
	var without, with int
	plainPage.eval(t, textures, &without)
	graphPage.eval(t, textures, &with)
	t.Logf("chain textures: %d without the frame graph, %d with it", without, with)
	if without != 2 || with != 1 {
		t.Errorf("chain textures: %d without the frame graph and %d with it; want 2 and 1", without, with)
	}
	if errs := graphPage.PageErrors(); len(errs) != 0 {
		t.Errorf("page errors: %v", errs)
	}
}
