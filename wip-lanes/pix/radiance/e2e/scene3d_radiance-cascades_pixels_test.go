//go:build e2e

package e2e

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"math"
	"testing"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// denseScene is a finely tessellated sphere and a glowing box above a floor, so
// both bounce light and triangles a few pixels wide are on screen.
func denseScene(t *testing.T, features map[string]any) map[string]any {
	t.Helper()
	yes, no := true, false
	props := scene.Props{
		Width: 320, Height: 240, Background: "#101418", AutoRotate: &no, PreferWebGPU: &yes,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 3, Z: 9}, Rotation: scene.Euler{X: -0.3}, FOV: 45, Near: 0.1, Far: 100},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.25},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.2, Direction: scene.Vector3{X: -0.5, Y: -1, Z: -0.4}},
			scene.Mesh{ID: "floor", Rotation: scene.Euler{X: -math.Pi / 2},
				Geometry: scene.PlaneGeometry{Width: 14, Height: 14}, Material: scene.StandardMaterial{Color: "#8890a0", Roughness: 0.9}},
			scene.Mesh{ID: "dense", Position: scene.Vector3{X: -1.6, Y: 1.5},
				Geometry: scene.SphereGeometry{Radius: 1.5, Segments: 128}, Material: scene.StandardMaterial{Color: "#d0a060", Roughness: 0.6}},
			scene.Mesh{ID: "glow", Position: scene.Vector3{X: 2, Y: 0.9},
				Geometry: scene.BoxGeometry{Width: 1.6, Height: 1.6, Depth: 1.6}, Material: scene.StandardMaterial{Color: "#40c0ff", Emissive: 2}},
		),
	}
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if len(features) > 0 {
		_, environment := lazySceneEnvironment(t, m)
		for key, value := range features {
			environment[key] = value
		}
	}
	return m
}

// Radiance cascades must change the image alone and with GI.
func TestScene3DRadianceCascadesPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	enabled := map[string]any{"enabled": true}
	const pass = "radiance-cascades-composite-pass"
	plain := shootWebGPUScene(t, root, "plain", denseScene(t, nil))
	alone := shootWebGPUScene(t, root, "radiance", denseScene(t, map[string]any{"radianceCascades": enabled}), pass)
	gi := shootWebGPUScene(t, root, "gi", denseScene(t, map[string]any{"gi": enabled}))
	both := shootWebGPUScene(t, root, "gi-radiance", denseScene(t, map[string]any{"gi": enabled, "radianceCascades": enabled}), pass)
	total := plain.Bounds().Dx() * plain.Bounds().Dy()
	if changed := differingPixels(plain, alone, 6); changed < total/100 {
		t.Errorf("radiance cascades alone changed %d of %d pixels", changed, total)
	}
	if changed := differingPixels(gi, both, 6); changed < total/100 {
		t.Errorf("radiance cascades with GI changed %d of %d pixels", changed, total)
	}
}

// lampScene is a grey wall with a small lamp in front of its middle, or with an
// unlit dark ball in the lamp's place.
func lampScene(t *testing.T, lampOn, radiance bool) map[string]any {
	t.Helper()
	yes, no := true, false
	lamp := scene.StandardMaterial{Color: "#ffc080", Roughness: 0.6}
	if lampOn {
		lamp.Emissive = 4
	} else {
		lamp.Color = "#202020"
	}
	props := scene.Props{
		Width: 320, Height: 240, Background: "#000000", AutoRotate: &no, PreferWebGPU: &yes,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 10}, FOV: 50, Near: 0.1, Far: 40},
		Environment: scene.Environment{AmbientColor: "#9a9a9a", AmbientIntensity: 0.6},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "wall", Position: scene.Vector3{Z: -1}, Geometry: scene.BoxGeometry{Width: 16, Height: 11, Depth: 0.2},
				Material: scene.StandardMaterial{Color: "#b0b0b0", Roughness: 0.9}},
			scene.Mesh{ID: "lamp", Geometry: scene.SphereGeometry{Radius: 0.47, Segments: 32}, Material: lamp},
		),
	}
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if radiance {
		_, environment := lazySceneEnvironment(t, m)
		environment["radianceCascades"] = map[string]any{"enabled": true}
	}
	return m
}

// Radiance cascades add the light of bright surfaces to what is near them, and
// nothing else: no tint, and nothing when the lamp is off.
func TestScene3DRadianceCascadesLampPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	const pass = "radiance-cascades-composite-pass"
	shots := map[string]image.Image{}
	for _, on := range []bool{true, false} {
		name := map[bool]string{true: "lamp-on", false: "lamp-off"}[on]
		shots[name] = shootWebGPUScene(t, root, name, lampScene(t, on, false))
		shots[name+"-radiance"] = shootWebGPUScene(t, root, name+"-radiance", lampScene(t, on, true), pass)
	}
	// added is the mean light the cascades add on a ring around the lamp.
	added := func(name string, radius float64) (out [3]float64) {
		const steps = 64
		for i := 0; i < steps; i++ {
			angle := 2 * math.Pi * float64(i) / steps
			x, y := 160+int(radius*math.Cos(angle)), 120+int(radius*math.Sin(angle))
			r0, g0, b0, _ := shots[name].At(x, y).RGBA()
			r1, g1, b1, _ := shots[name+"-radiance"].At(x, y).RGBA()
			out[0] += float64(int(r1>>8)-int(r0>>8)) / steps
			out[1] += float64(int(g1>>8)-int(g0>>8)) / steps
			out[2] += float64(int(b1>>8)-int(b0>>8)) / steps
		}
		return out
	}
	near, far, off := added("lamp-on", 24), added("lamp-on", 100), added("lamp-off", 24)
	t.Logf("added RGB: 24 px from a lit lamp %.1f, 100 px %.1f, 24 px from a dark one %.1f", near, far, off)
	if near[0] < 10 {
		t.Errorf("the lamp adds %.1f red 24 px away; want at least 10", near[0])
	}
	if far[0] > near[0]/3 {
		t.Errorf("the lamp adds %.1f red 100 px away and %.1f at 24 px; light must fall off", far[0], near[0])
	}
	if far[2] > far[0]+1 || near[2] > near[0] {
		t.Errorf("a warm lamp adds more blue than red: near %.1f far %.1f", near, far)
	}
	if math.Abs(off[0]) > 3 || math.Abs(off[1]) > 3 || math.Abs(off[2]) > 3 {
		t.Errorf("with the lamp off the cascades still add %.1f", off)
	}
}

// glowScene is a grey wall facing the camera with the given meshes before its
// middle. cascades is nil for the picture without the effect.
func glowScene(t *testing.T, cascades map[string]any, meshes ...scene.Mesh) map[string]any {
	t.Helper()
	yes, no := true, false
	nodes := []scene.Node{scene.Mesh{ID: "wall", Position: scene.Vector3{Z: -1}, Geometry: scene.BoxGeometry{Width: 16, Height: 11, Depth: 0.2},
		Material: scene.StandardMaterial{Color: "#b0b0b0", Roughness: 0.9}}}
	for _, mesh := range meshes {
		nodes = append(nodes, mesh)
	}
	props := scene.Props{
		Width: 320, Height: 240, Background: "#000000", AutoRotate: &no, PreferWebGPU: &yes,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 10}, FOV: 50, Near: 0.1, Far: 40},
		Environment: scene.Environment{AmbientColor: "#9a9a9a", AmbientIntensity: 0.6},
		Graph:       scene.NewGraph(nodes...),
	}
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if cascades != nil {
		_, environment := lazySceneEnvironment(t, m)
		environment["radianceCascades"] = cascades
	}
	return m
}

// addedRed shoots the scene with and without the cascades and returns the red
// they add at a point relative to the middle of the picture, in 8-bit levels.
func addedRed(t *testing.T, root, name string, cascades map[string]any, meshes ...scene.Mesh) func(dx, dy float64) float64 {
	t.Helper()
	return addedRedAt(t, root, name, 320, 240, cascades, meshes...)
}

// addedRedAt is addedRed on a canvas of the given size.
func addedRedAt(t *testing.T, root, name string, width, height int, cascades map[string]any, meshes ...scene.Mesh) func(dx, dy float64) float64 {
	t.Helper()
	shoot := func(name string, cascades map[string]any, passes ...string) image.Image {
		props := glowScene(t, cascades, meshes...)
		props["width"], props["height"] = width, height
		img, _ := openWebGPUSceneSized(t, root, name, width, height, props, passes...)
		return img
	}
	off := shoot(name, nil)
	on := shoot(name+"-radiance", cascades, "radiance-cascades-composite-pass")
	red := func(img image.Image, x, y int) float64 {
		r, _, _, _ := img.At(x, y).RGBA()
		return float64(r >> 8)
	}
	at := func(x, y int) float64 { return red(on, x, y) - red(off, x, y) }
	// Bilinear, so that a ring is not blurred by rounding to whole pixels.
	return func(dx, dy float64) float64 {
		x, y := float64(width)/2+dx-0.5, float64(height)/2+dy-0.5
		x0, y0 := int(math.Floor(x)), int(math.Floor(y))
		fx, fy := x-float64(x0), y-float64(y0)
		return (at(x0, y0)*(1-fx)+at(x0+1, y0)*fx)*(1-fy) + (at(x0, y0+1)*(1-fx)+at(x0+1, y0+1)*fx)*fy
	}
}

const ringSteps = 128

func ringValues(added func(dx, dy float64) float64, radius float64) (values [ringSteps]float64, mean float64) {
	for i := range values {
		angle := 2 * math.Pi * float64(i) / ringSteps
		values[i] = added(radius*math.Cos(angle), radius*math.Sin(angle))
		mean += values[i] / ringSteps
	}
	return values, mean
}

// The limits, in 8-bit levels of the difference between two pictures. Each
// picture is rounded to a whole level, so a smooth field already varies by 1;
// sampling between pixels on a slope and the probe grid add about as much.
const (
	// A ring around a round light is even. 3 levels is 1.2% of the range, which
	// is about where bands on a flat grey wall start to show.
	ringDeviationLimit = 3.0
	// Rings 2 px apart. Light from a small source falls off about as 1/r, which
	// is steepest next to it: there it loses under 7 levels a pixel.
	ringStepLimit = 14.0
	// Light never grows with distance; 1 level is rounding.
	ringRiseLimit = 1.0
)

func checkFalloff(t *testing.T, added func(dx, dy float64) float64, from, to float64, round bool) {
	t.Helper()
	previous, worstStep, worstRise, worstDeviation := math.NaN(), 0.0, 0.0, 0.0
	var riseAt, deviationAt float64
	var first, last float64
	for radius := from; radius <= to; radius += 2 {
		values, mean := ringValues(added, radius)
		if !math.IsNaN(previous) {
			worstStep = math.Max(worstStep, previous-mean)
			if mean-previous > worstRise {
				worstRise, riseAt = mean-previous, radius
			}
		} else {
			first = mean
		}
		previous, last = mean, mean
		if round {
			for _, value := range values {
				if d := math.Abs(value - mean); d > worstDeviation {
					worstDeviation, deviationAt = d, radius
				}
			}
		}
	}
	t.Logf("added red %.1f at %.0f px, %.1f at %.0f px; worst step %.1f, rise %.1f at %.0f px, ring deviation %.1f at %.0f px", first, from, last, to, worstStep, worstRise, riseAt, worstDeviation, deviationAt)
	if first < 10 {
		t.Errorf("the light adds %.1f red %.0f px away; want at least 10", first, from)
	}
	if last > first/3 {
		t.Errorf("light must fall off: %.1f at %.0f px and %.1f at %.0f px", first, from, last, to)
	}
	if worstStep > ringStepLimit {
		t.Errorf("light drops %.1f between rings 2 px apart; want at most %.1f", worstStep, ringStepLimit)
	}
	if worstRise > ringRiseLimit {
		t.Errorf("light rises %.1f with distance; want at most %.1f", worstRise, ringRiseLimit)
	}
	if worstDeviation > ringDeviationLimit {
		t.Errorf("a ring around the light differs from its mean by %.1f; want at most %.1f", worstDeviation, ringDeviationLimit)
	}
}

func glowMesh(id string, x float64, color string, emissive float64, geometry scene.Geometry) scene.Mesh {
	return scene.Mesh{ID: id, Position: scene.Vector3{X: x}, Geometry: geometry,
		Material: scene.StandardMaterial{Color: color, Roughness: 0.6, Emissive: emissive}}
}

// emissiveMesh shows exactly the given linear colour.
func emissiveMesh(id string, x, z float64, color [3]float64, geometry scene.Geometry) scene.Mesh {
	return scene.Mesh{ID: id, Position: scene.Vector3{X: x, Z: z}, Geometry: geometry,
		Material: scene.StandardMaterial{Color: "#000000", Roughness: 1, Emissive: 1, EmissiveColor: &color}}
}

// linearProbe copies the linear scene colour just before and just after the
// cascades are added, in the same frame.
const linearProbe = recordWGPUErrors + `
(() => {
	let api;
	Object.defineProperty(window, "__gosx_scene3d_radiance_cascades_api", { configurable: true, get() { return api; }, set(v) {
		api = { ...v, createRadianceCascadesController(device, options) {
			const controller = v.createRadianceCascadesController(device, options);
			const { width, height } = controller.getConfig(), composite = controller.composite, size = width * height * 16;
			const pipeline = device.createComputePipeline({ layout: "auto", compute: { entryPoint: "main", module: device.createShaderModule({ code:
				"@group(0) @binding(0) var t: texture_2d<f32>; @group(0) @binding(1) var<storage, read_write> o: array<vec4f>; @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) { let s = textureDimensions(t); if (any(g.xy >= s)) { return; } o[g.y * s.x + g.x] = textureLoad(t, vec2i(g.xy), 0); }" }) } });
			const buffers = [device.createBuffer({ size, usage: 0x80 | 4 }), device.createBuffer({ size, usage: 0x80 | 4 })];
			const grab = (encoder, view, buffer) => {
				const pass = encoder.beginComputePass({ label: "linear-probe" });
				pass.setPipeline(pipeline);
				pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: view }, { binding: 1, resource: { buffer } }] }));
				pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
				pass.end();
			};
			controller.composite = (encoder, view) => {
				grab(encoder, view, buffers[0]);
				const lit = composite(encoder, view);
				if (lit) grab(encoder, lit, buffers[1]);
				window.__linear = { device, size, buffers };
				return lit;
			};
			return controller;
		} };
	} });
	window.__linearRead = async (which) => {
		const { device, size, buffers } = window.__linear, copy = device.createBuffer({ size, usage: 1 | 8 }), encoder = device.createCommandEncoder();
		encoder.copyBufferToBuffer(buffers[which], 0, copy, 0, size);
		device.queue.submit([encoder.finish()]);
		await copy.mapAsync(1);
		const bytes = new Uint8Array(copy.getMappedRange());
		let text = "";
		for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
		copy.unmap();
		return btoa(text);
	};
})();
`

// linearLight renders a scene with the cascades and returns, for a point
// relative to the middle, the red they add per unit of red already there.
// Tone mapping hides such shares, so this reads the picture before it.
func linearLight(t *testing.T, root string, meshes ...scene.Mesh) func(dx, dy int) float64 {
	t.Helper()
	const width, height = 320, 240
	props := glowScene(t, map[string]any{"enabled": true, "cascadeCount": 6}, meshes...)
	// Only the glow of each mesh, the grey wall's included.
	_, environment := lazySceneEnvironment(t, props)
	environment["ambientIntensity"] = 0
	browser := renderUpgradeBrowser(t, "webgpu", width, height, linearProbe)
	if err := chromedp.Run(browser.ctx, chromedp.EmulateViewport(width+80, height+80)); err != nil {
		t.Fatal(err)
	}
	browser.navigate(t, renderUpgradeServer(t, root, renderUpgradePage(t, "feature-shot", width, height, props))+"/")
	requirePass(t, browser, "radiance-cascades-composite-pass")
	var frames [2][]float32
	for which := range frames {
		var text string
		browser.eval(t, fmt.Sprintf(`window.__linearRead(%d)`, which), &text)
		data, err := base64.StdEncoding.DecodeString(text)
		if err != nil {
			t.Fatal(err)
		}
		frames[which] = make([]float32, len(data)/4)
		if err := binary.Read(bytes.NewReader(data), binary.LittleEndian, frames[which]); err != nil || len(frames[which]) != width*height*4 {
			t.Fatalf("read %d values of the picture: %v", len(frames[which]), err)
		}
	}
	var errs []string
	browser.eval(t, `window.__wgpuErrors || []`, &errs)
	if len(errs) > 0 || len(browser.PageErrors()) > 0 {
		t.Fatalf("validation=%v pageErrors=%v", errs, browser.PageErrors())
	}
	return func(dx, dy int) float64 {
		i := ((height/2+dy)*width + width/2 + dx) * 4
		before := float64(frames[0][i])
		return (float64(frames[1][i]) - before) / math.Min(1, math.Max(1e-6, before))
	}
}

// A lit wall or a wide faint panel dims the light of a lamp once, by the same
// share at every distance: it does not pile up with the length of a ray.
func TestScene3DRadianceCascadesDimOncePixels(t *testing.T) {
	root := e2eRepoRoot(t)
	wall := func(level float64) scene.Mesh {
		return emissiveMesh("glow-wall", 0, -0.8, [3]float64{level, level, level}, scene.BoxGeometry{Width: 16, Height: 11, Depth: 0.1})
	}
	lamp := emissiveMesh("lamp", 0, 0, [3]float64{5, 4, 3}, scene.SphereGeometry{Radius: 0.47, Segments: 48})
	// 0.70 is 0.2 above the 0.5 where bright begins, so it covers 0.4 of a ray.
	const level, share = 0.7, 0.6
	panel := emissiveMesh("panel", 1.4, -0.4, [3]float64{level, level, level}, scene.BoxGeometry{Width: 1.2, Height: 8, Depth: 0.1})
	dim := wall(0.3)
	open, openAlone := linearLight(t, root, dim, lamp), linearLight(t, root, dim)
	for _, c := range []struct {
		name          string
		with, without func(dx, dy int) float64
		at            []int
	}{
		// The panel reaches from 21 to 52 px right of the middle of the lamp.
		{"wide faint panel", linearLight(t, root, dim, panel, lamp), linearLight(t, root, dim, panel), []int{58, 68, 80, 96, 112}},
		{"lit wall", linearLight(t, root, wall(level), lamp), linearLight(t, root, wall(level)), []int{16, 24, 32, 44, 58, 70, 96}},
	} {
		for _, x := range c.at {
			var want, got float64
			for y := -4; y <= 4; y++ {
				want += (open(x, y) - openAlone(x, y)) / 9
				got += (c.with(x, y) - c.without(x, y)) / 9
			}
			t.Logf("%s, %d px from the lamp: %.3f of the lamp's %.3f passes (share %.2f)", c.name, x, got, want, got/want)
			// Probes on either side of an edge are blended, hence the margin.
			if want < 0.01 || math.Abs(got/want-share) > 0.15 {
				t.Errorf("%s, %d px from the lamp: share %.2f of %.3f; want %.2f within 0.15", c.name, x, got/want, want, share)
			}
		}
	}
}

// The light around a bright object falls off smoothly, with no rings, tiles or
// rosettes, and stops at what stands in its way.
func TestScene3DRadianceCascadesFalloffPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	// Six cascades reach 160 px of this 320 px picture, past its top and bottom.
	far := map[string]any{"enabled": true, "cascadeCount": 6}
	sphere := glowMesh("lamp", 0, "#ffc080", 4, scene.SphereGeometry{Radius: 0.47, Segments: 48})

	t.Run("sphere", func(t *testing.T) {
		checkFalloff(t, addedRed(t, root, "sphere", far, sphere), 16, 110, true)
	})
	t.Run("sphere-default-reach", func(t *testing.T) {
		checkFalloff(t, addedRed(t, root, "sphere-default", map[string]any{"enabled": true}, sphere), 14, 44, true)
	})
	t.Run("sphere-longest-reach", func(t *testing.T) {
		// Eight cascades pass the longest ray, so the last interval is empty.
		checkFalloff(t, addedRed(t, root, "sphere-longest", map[string]any{"enabled": true, "cascadeCount": 8}, sphere), 16, 110, true)
	})
	t.Run("sphere-wide-canvas", func(t *testing.T) {
		// Past 752 px the probes are 2 px or more apart and the light between
		// them is interpolated. Everything is 2.5 times the size it is above.
		added := addedRedAt(t, root, "sphere-wide", 800, 600, far, sphere)
		checkFalloff(t, added, 40, 275, true)
		// The probes are 2 px apart. Read between them, the light falls as much
		// inside a probe's two pixels as from one probe to the next; read from
		// the nearest probe, all of it falls between probes.
		at := func(x, y int) float64 { return added(float64(x-400)+0.5, float64(y-300)+0.5) }
		inside, between := 0.0, 0.0
		for y := 270; y < 330; y++ {
			for x := 440; x < 560; x += 2 {
				inside += at(x, y) - at(x+1, y)
				between += at(x+1, y) - at(x+2, y)
			}
		}
		part := inside / (inside + between)
		t.Logf("%.2f of the fall in light is inside a probe's pixels (%.0f of %.0f levels)", part, inside, inside+between)
		if part < 0.35 || part > 0.65 {
			t.Errorf("%.2f of the fall in light is inside a probe's pixels; want about half", part)
		}
	})
	t.Run("sphere-two-cascades-wide-canvas", func(t *testing.T) {
		// Two cascades on a wide picture keep their probes 4 px apart. The
		// ball is 36 px wide here and its light reaches 40 px past it.
		checkFalloff(t, addedRedAt(t, root, "sphere-two", 1280, 720, map[string]any{"enabled": true, "cascadeCount": 2}, sphere), 40, 76, true)
	})
	t.Run("square", func(t *testing.T) {
		added := addedRed(t, root, "square", far, glowMesh("lamp", 0, "#ffc080", 4, scene.BoxGeometry{Width: 0.8, Height: 0.8, Depth: 0.8}))
		// A square looks wider from its corners than from its sides, so its
		// rings are not even. They repeat every quarter turn and have no spikes.
		checkFalloff(t, added, 20, 110, false)
		turn, spike := 0.0, 0.0
		for radius := 20.0; radius <= 110; radius += 2 {
			values, _ := ringValues(added, radius)
			for i, value := range values {
				turn = math.Max(turn, math.Abs(value-values[(i+ringSteps/4)%ringSteps]))
				spike = math.Max(spike, math.Abs(value-(values[(i+ringSteps-1)%ringSteps]+values[(i+1)%ringSteps])/2))
			}
		}
		t.Logf("quarter turn difference %.1f, angular spike %.1f", turn, spike)
		if turn > 2*ringDeviationLimit || spike > ringDeviationLimit {
			t.Errorf("light around a square: a quarter turn changes it by %.1f and it spikes by %.1f", turn, spike)
		}
	})
	t.Run("bright-blocker", func(t *testing.T) {
		// A glowing cyan bar right of the warm lamp hides it from what is behind.
		added := addedRed(t, root, "bar", far, sphere,
			glowMesh("bar", 1.2, "#40c0ff", 2, scene.BoxGeometry{Width: 0.15, Height: 3, Depth: 0.15}))
		// The bar is 31 px from the lamp; it must hide the lamp at every distance past it.
		for _, x := range []float64{40, 50, 70, 100} {
			behind, open := added(x, 0), added(-x, 0)
			t.Logf("added red %.0f px from the lamp: %.1f behind the bar, %.1f on the open side", x, behind, open)
			if open < 6 || behind > open/2 {
				t.Errorf("the bar must block the lamp %.0f px away: %.1f behind it, %.1f on the open side", x, behind, open)
			}
		}
	})
	for _, rim := range []struct {
		name  string
		color [3]float64
	}{{"full", [3]float64{1.4, 1.2, 0.9}}, {"partial", [3]float64{0.8, 0.7, 0.55}}} {
		// A bulb inside a shade: the lamp is brighter in its middle than at
		// its rim, and the light around it must still only fall off.
		t.Run("two-tone-"+rim.name+"-rim", func(t *testing.T) {
			shade := emissiveMesh("shade", 0, 0, rim.color, scene.SphereGeometry{Radius: 0.9, Segments: 64})
			bulb := emissiveMesh("bulb", 0, 1.2, [3]float64{9, 8, 6}, scene.SphereGeometry{Radius: 0.35, Segments: 48})
			// The shade is 23 px in radius here and the light reaches 40 px.
			checkFalloff(t, addedRed(t, root, "two-tone-"+rim.name, map[string]any{"enabled": true}, shade, bulb), 26, 80, true)
		})
	}
	t.Run("faint-strip", func(t *testing.T) {
		// A barely glowing strip between the lamp and what is past it covers
		// only a little, so it must dim the lamp's light, not end it.
		strip := glowMesh("strip", 1, "#ff4040", 0.4, scene.BoxGeometry{Width: 0.1, Height: 3, Depth: 0.1})
		open := addedRed(t, root, "no-strip", far, sphere)
		crossed := addedRed(t, root, "strip", far, sphere, strip)
		for _, x := range []float64{80, 92, 100, 108} {
			var want, got float64
			for y := -4.0; y <= 4; y++ {
				want += open(x, y) / 9
				got += crossed(x, y) / 9
			}
			t.Logf("added red %.0f px from the lamp: %.1f past the strip, %.1f without it", x, got, want)
			if want < 6 || got < 0.75*want {
				t.Errorf("%.0f px from the lamp: %.1f red past a faint strip, %.1f without it; want at least three quarters", x, got, want)
			}
		}
		// The strip is bright enough to count: it gives light of its own.
		if own := addedRed(t, root, "strip-alone", far, strip)(16, 0); own < 0.5 {
			t.Errorf("the faint strip adds %.1f red beside it; the test needs it to be faintly bright", own)
		}
	})
	t.Run("dark-blocker", func(t *testing.T) {
		added := addedRed(t, root, "hidden", far, sphere, scene.Mesh{ID: "blocker", Position: scene.Vector3{Z: 1.5},
			Geometry: scene.BoxGeometry{Width: 1.4, Height: 1.4, Depth: 0.1}, Material: scene.StandardMaterial{Color: "#202020", Roughness: 0.9}})
		for _, radius := range []float64{20, 40, 80} {
			if _, mean := ringValues(added, radius); math.Abs(mean) > 1 {
				t.Errorf("a hidden lamp adds %.1f red %.0f px away", mean, radius)
			}
		}
	})
	t.Run("nothing-bright", func(t *testing.T) {
		dull := glowMesh("lamp", 0, "#806040", 0, scene.SphereGeometry{Radius: 0.47, Segments: 48})
		plain := shootWebGPUScene(t, root, "dull", glowScene(t, nil, dull))
		lit := shootWebGPUScene(t, root, "dull-radiance", glowScene(t, far, dull), "radiance-cascades-composite-pass")
		// The effect draws the scene in linear HDR, which smooths the ball's
		// outline (radius 12 px) a little differently. Everywhere else must match.
		changed := 0
		for y := 0; y < 240; y++ {
			for x := 0; x < 320; x++ {
				if d := math.Hypot(float64(x)+0.5-160, float64(y)+0.5-120); d > 10 && d < 14 {
					continue
				}
				r0, g0, b0, _ := plain.At(x, y).RGBA()
				r1, g1, b1, _ := lit.At(x, y).RGBA()
				for _, d := range []int{int(r1>>8) - int(r0>>8), int(g1>>8) - int(g0>>8), int(b1>>8) - int(b0>>8)} {
					if d < -1 || d > 1 {
						changed++
						break
					}
				}
			}
		}
		if changed != 0 {
			t.Errorf("a scene with nothing bright changed in %d pixels", changed)
		}
	})
}
