//go:build e2e

package e2e

import (
	"encoding/json"
	"image"
	"math"
	"testing"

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
