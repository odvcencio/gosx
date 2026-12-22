//go:build e2e

package e2e

import (
	"bytes"
	"fmt"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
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
	boxes := strings.HasPrefix(name, "boxes-")
	if name == "particles-only" {
		delete(sceneIR, "objects")
	}
	if boxes {
		// Only the test's own boxes, so that everything around them is one flat colour.
		sceneIR["objects"] = slices.DeleteFunc(sceneIR["objects"].([]any), func(object any) bool {
			id := object.(map[string]any)["id"]
			return id == "opaque-hero" || id == "glass-panel"
		})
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
	// A few boxes on a flat background have too few colours for this check.
	if !boxes {
		assertCanvasPixelsRendered(t, browser, "webgpu", name)
	}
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

// selenaBoxes renders only the given white boxes, square on to the camera, with
// one post pass in which nothing but the given settings changes the picture.
func selenaBoxes(t *testing.T, name string, params map[string]float64, boxes ...scene.Mesh) image.Image {
	t.Helper()
	all := map[string]float64{"bloomStrength": 0, "chromaticAberration": 0, "vignetteStrength": 0, "grainStrength": 0, "exposure": 1}
	for key, value := range params {
		all[key] = value
	}
	nodes := make([]scene.Node, len(boxes))
	for i, box := range boxes {
		if box.Material == nil {
			box.Material = scene.StandardMaterial{Color: "#ffffff", Emissive: 6}
		}
		nodes[i] = box
	}
	_, img := selenaShot(t, "boxes-"+name, map[string]any{"selenaPostChain": scene.SelenaPostChainConfig{Enabled: true,
		Passes: []scene.SelenaPostPass{{Label: "selena-cinematic-post-pass-0", Params: all}}}}, nodes...)
	return img
}

// The light a highlight adds around itself must fall off smoothly in every
// direction, with no second copy of the box, and reach further sideways.
func TestScene3DSelenaPostChainGlowPixels(t *testing.T) {
	// From a few pixels to a quarter of the 320 pixel wide picture.
	for name, side := range map[string]float64{"dot": 0.07, "square": 0.45, "quarter": 2.4} {
		t.Run(name, func(t *testing.T) {
			box := scene.Mesh{ID: "glow-box", Geometry: scene.BoxGeometry{Width: side, Height: side, Depth: 0.02},
				Position: scene.Vector3{Y: 0.7}}
			plain := selenaBoxes(t, name+"-plain", nil, box)
			bloom := selenaBoxes(t, name+"-bloom", map[string]float64{"bloomStrength": 0.8}, box)
			size := plain.Bounds().Size()
			cx, cy := size.X/2, size.Y/2
			added := map[string]float64{}
			for direction, step := range map[string]image.Point{
				"left": {-1, 0}, "right": {1, 0}, "up": {0, -1}, "down": {0, 1},
				"up-left": {-1, -1}, "up-right": {1, -1}, "down-left": {-1, 1}, "down-right": {1, 1},
			} {
				at := image.Pt(cx, cy)
				for at.In(plain.Bounds()) && lumaAt(plain, at.X, at.Y) > 100 {
					at = at.Add(step)
				}
				var profile []float64
				for at = at.Add(step); at.In(plain.Bounds()); at = at.Add(step) {
					profile = append(profile, lumaAt(bloom, at.X, at.Y)-lumaAt(plain, at.X, at.Y))
				}
				if len(profile) < 40 {
					t.Fatalf("%s: only %d pixels beside the box", direction, len(profile))
				}
				first := profile[0]
				added[direction] = profile[size.X/16]
				t.Logf("%s: added luma at 1, 5, 10, 20, 40 pixels: %.0f %.0f %.0f %.0f %.0f",
					direction, first, profile[4], profile[9], profile[19], profile[39])
				if profile[4] < 4 {
					t.Errorf("%s: no glow 5 pixels from the box: %.1f", direction, profile[4])
				}
				for i := 1; i < len(profile); i++ {
					if rise := profile[i] - profile[i-1]; rise > 1.5 {
						t.Errorf("%s: the glow rises again by %.1f at %d pixels from the box", direction, rise, i+1)
						break
					}
					if profile[i-1] > 10 && profile[i] < profile[i-1]/2 {
						t.Errorf("%s: the glow ends in an edge: %.1f falls to %.1f in one pixel, %d pixels from the box", direction, profile[i-1], profile[i], i+1)
						break
					}
				}
			}
			for _, side := range []string{"left", "right"} {
				if added[side] <= added["up"] {
					t.Errorf("no streak: %.1f added %d pixels to the %s, %.1f above", added[side], size.X/16, side, added["up"])
				}
			}
		})
	}
}

// A lens splits colours most at the edges of a picture and not at its centre.
// chromaticAberration is the shift in pixels at the left and right edges.
func TestScene3DSelenaPostChainFringePixels(t *testing.T) {
	const shift = 12.0
	// One box starts at the centre of the picture; the other ends near its right
	// edge. The centre box is dim: beside an HDR one, even the few hundredths of a
	// pixel of shift half a pixel from the centre would show.
	boxes := []scene.Mesh{
		{ID: "fringe-centre", Geometry: scene.BoxGeometry{Width: 0.8, Height: 0.8, Depth: 0.02}, Position: scene.Vector3{X: 0.4, Y: 0.7},
			Material: scene.StandardMaterial{Color: "#ffffff", Emissive: 1}},
		{ID: "fringe-edge", Geometry: scene.BoxGeometry{Width: 0.9, Height: 0.3, Depth: 0.02}, Position: scene.Vector3{X: 3.95, Y: 0.7}},
	}
	plain := selenaBoxes(t, "fringe-plain", nil, boxes...)
	split := selenaBoxes(t, "fringe-split", map[string]float64{"chromaticAberration": shift}, boxes...)
	size := plain.Bounds().Size()
	cy := size.Y / 2
	// How far a pixel's red has moved against its blue.
	fringed := func(x int) bool {
		r, _, b, _ := split.At(x, cy).RGBA()
		pr, _, pb, _ := plain.At(x, cy).RGBA()
		return math.Abs(float64(int(r>>8)-int(b>>8))-float64(int(pr>>8)-int(pb>>8))) > 30
	}
	for x := size.X/2 - 1; x <= size.X/2; x++ {
		if fringed(x) {
			t.Errorf("colour fringe at the centre of the picture, pixel %d: %v, without the setting %v", x, split.At(x, cy), plain.At(x, cy))
		}
	}
	// The edge box's right side is the last bright pixel of the row.
	end := size.X - 1
	for end > size.X/2 && lumaAt(plain, end, cy) <= 100 {
		end--
	}
	// Red is read from further out and blue from further in, so the edge is split by twice the shift.
	want := 2 * shift * (float64(end) + 1 - float64(size.X)/2) / (float64(size.X) / 2)
	width := 0
	for x := end - 16; x < min(end+16, size.X); x++ {
		if fringed(x) {
			width++
		}
	}
	t.Logf("edge at pixel %d of %d: %d pixels fringed, want %.1f", end, size.X, width, want)
	if end > size.X-int(shift)-2 || end < size.X*3/4 {
		t.Fatalf("the edge box ends at pixel %d of %d", end, size.X)
	}
	if math.Abs(float64(width)-want) > 1.5 {
		t.Errorf("the fringe near the edge is %d pixels wide, want %.1f", width, want)
	}
}

// largeBox is a bright box about a third of the picture high, in its middle.
var largeBox = scene.Mesh{ID: "large-box", Geometry: scene.BoxGeometry{Width: 1.8, Height: 1.8, Depth: 0.02},
	Position: scene.Vector3{Y: 0.7}}

// boxBounds finds the box that stands in the middle of the picture.
func boxBounds(img image.Image) image.Rectangle {
	size := img.Bounds().Size()
	at := image.Rect(size.X/2, size.Y/2, size.X/2+1, size.Y/2+1)
	for at.Min.X > 0 && lumaAt(img, at.Min.X-1, size.Y/2) > 100 {
		at.Min.X--
	}
	for at.Max.X < size.X && lumaAt(img, at.Max.X, size.Y/2) > 100 {
		at.Max.X++
	}
	for at.Min.Y > 0 && lumaAt(img, size.X/2, at.Min.Y-1) > 100 {
		at.Min.Y--
	}
	for at.Max.Y < size.Y && lumaAt(img, size.X/2, at.Max.Y) > 100 {
		at.Max.Y++
	}
	return at
}

// Beside a large highlight the streak must be light and not a bar: brightest at
// the height of the box's middle, fading up and down with no step at its edge.
func TestScene3DSelenaPostChainStreakPixels(t *testing.T) {
	plain := selenaBoxes(t, "streak-plain", nil, largeBox)
	bloom := selenaBoxes(t, "streak-bloom", map[string]float64{"bloomStrength": 0.8}, largeBox)
	box := boxBounds(plain)
	size := plain.Bounds().Size()
	if box.Dy() < size.Y/4 || box.Dy() > size.Y/2 {
		t.Fatalf("the box is %v in a picture of %v", box, size)
	}
	middle := (box.Min.Y + box.Max.Y) / 2
	// Far enough out that the streak, not the round glow, sets the shape.
	for _, x := range []int{box.Min.X - 1 - size.X/16, box.Max.X + size.X/16} {
		added := make([]float64, size.Y)
		for y := range added {
			added[y] = lumaAt(bloom, x, y) - lumaAt(plain, x, y)
		}
		largest, where := 0.0, 0
		for y := 1; y < size.Y; y++ {
			if step := math.Abs(added[y] - added[y-1]); step > largest {
				largest, where = step, y
			}
		}
		t.Logf("column %d: added luma at the middle %.0f, edge rows %.0f and %.0f, 16 rows outside %.0f and %.0f; largest step %.1f at row %d (box rows %d to %d)",
			x, added[middle], added[box.Min.Y], added[box.Max.Y-1], added[box.Min.Y-16], added[box.Max.Y+15], largest, where, box.Min.Y, box.Max.Y)
		// A fade from the middle's brightness to nothing that takes half the box's
		// height changes by this much a row on average. An edge is several times it.
		if limit := 2 * added[middle] / float64(box.Dy()/2); largest > limit {
			t.Errorf("column %d: the light steps by %.1f between two rows, want at most %.1f", x, largest, limit)
		}
		for _, direction := range []int{-1, 1} {
			for y := middle + direction; y >= 0 && y < size.Y; y += direction {
				if rise := added[y] - added[y-direction]; rise > 1.5 {
					t.Errorf("column %d: the light rises again by %.1f at row %d, away from the middle", x, rise, y)
					break
				}
			}
		}
	}
}

// PassCount repeats the default pass. The passes share the glow between them, so
// that four do not light the surroundings much more than one.
func TestScene3DSelenaPostChainPassCountGlowPixels(t *testing.T) {
	added := func(count int) float64 {
		name := fmt.Sprintf("boxes-count-%d", count)
		box := largeBox
		box.Material = scene.StandardMaterial{Color: "#ffffff", Emissive: 6}
		shot := func(name string, config scene.SelenaPostChainConfig) image.Image {
			_, img := selenaShot(t, name, map[string]any{"selenaPostChain": config}, box)
			return img
		}
		// The same passes without bloom, so that only the added light differs.
		dark := make([]scene.SelenaPostPass, count)
		for i := range dark {
			dark[i] = scene.SelenaPostPass{Params: map[string]float64{"bloomStrength": 0}}
		}
		dark[0].Label = "selena-cinematic-post-pass-0"
		plain := shot(name+"-plain", scene.SelenaPostChainConfig{Enabled: true, Passes: dark})
		bloom := shot(name, scene.SelenaPostChainConfig{Enabled: true, PassCount: count})
		// A band around the box, clear of its edges and their colour fringe.
		at := boxBounds(plain)
		inner, outer := at.Inset(-4), at.Inset(-40).Intersect(plain.Bounds())
		sum, pixels := 0.0, 0
		for y := outer.Min.Y; y < outer.Max.Y; y++ {
			for x := outer.Min.X; x < outer.Max.X; x++ {
				if !image.Pt(x, y).In(inner) {
					sum += lumaAt(bloom, x, y) - lumaAt(plain, x, y)
					pixels++
				}
			}
		}
		return sum / float64(pixels)
	}
	one, four := added(1), added(4)
	t.Logf("added luma around the box: %.1f with one pass, %.1f with four", one, four)
	if one < 5 || math.Abs(four-one) > one/4 {
		t.Errorf("four passes add %.1f around the box and one adds %.1f", four, one)
	}
}
