package native

import (
	"testing"
	"time"

	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

// The race detector watches this test: the renderer draws while the device builds
// the shaders for a clear coat.
func TestDrawsWhileShadersAreBuilt(t *testing.T) {
	const size = 32
	device := softwareDevice(t, size, size)
	renderer, err := bundle.New(bundle.Config{Device: device, Surface: device.Surface()})
	if err != nil {
		t.Fatal(err)
	}
	defer renderer.Destroy()
	draw := func(coat float64) {
		t.Helper()
		frame := preview.Bundle(scene.Props{
			Width: size, Height: size, Camera: scene.PerspectiveCamera{Position: scene.Vector3{Z: 3}, FOV: 45, Near: 0.1, Far: 20},
			Graph: scene.NewGraph(
				scene.DirectionalLight{Intensity: 2, Direction: scene.Vector3{Z: -1}},
				scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.StandardMaterial{Color: "#ff2000", Clearcoat: coat}},
			),
		}, preview.Options{})
		if err := renderer.Frame(frame, size, size, 0); err != nil {
			t.Fatal(err)
		}
	}
	draw(0)
	if renderer.Stats().ShadersPending {
		t.Error("the first frame did not wait for its shaders")
	}
	draw(1)
	if !renderer.Stats().ShadersPending {
		t.Error("the frame waited for the shaders of the coat")
	}
	for start := time.Now(); renderer.Stats().ShadersPending; {
		if time.Since(start) > time.Minute {
			t.Fatal("the shaders of the coat are not ready after a minute")
		}
		draw(1)
	}
	if err := device.Err(); err != nil {
		t.Fatal(err)
	}
}
