//go:build e2e

package e2e

import (
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

// The clouds of a physical sky must look the same on both backends, by day, with a
// low sun and at night. WebGPU once drew a second layer over them, which whitened
// the sky and ended in a hard line at the horizon.
func TestScene3DCloudsLookTheSameOnBothBackends(t *testing.T) {
	still := func(image.Image) error { return nil }
	studios := []*settingStudio{openSettingStudio(t, "webgl"), openSettingStudio(t, "webgpu")}
	for _, sky := range []struct {
		name      string
		sun       scene.Vector3
		intensity float64
		night     *scene.SkyNight
	}{
		{name: "day", sun: scene.Vector3{X: 0.4, Y: 0.8, Z: 0.45}, intensity: 0.12},
		{name: "low-sun", sun: scene.Vector3{X: 0.8, Y: 0.15, Z: -0.6}, intensity: 0.12},
		{name: "night", sun: scene.Vector3{X: 0.3, Y: -0.5, Z: -0.8}, night: &scene.SkyNight{MoonDirection: scene.Vector3{Y: 0.4, Z: -0.9}, MoonPhase: 0.5}},
	} {
		t.Run(sky.name, func(t *testing.T) {
			var pictures [2]image.Image
			for i, studio := range studios {
				studio.mount(t, scene.Props{
					CapabilityTier: "full", // a software GPU gets no clouds by default
					Camera:         scene.PerspectiveCamera{Position: scene.Vector3{Y: 2, Z: 5}, Rotation: scene.Euler{X: 0.25}, FOV: 70, Near: 0.1, Far: 5000},
					Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.3, Sky: &scene.Sky{
						Mode: "physical", SunDirection: sky.sun, Intensity: sky.intensity, Night: sky.night, Clouds: &scene.SkyClouds{Coverage: 0.5, Speed: 0.001},
					}},
					Graph: scene.NewGraph(scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.7, Segments: 32}, Position: scene.Vector3{Y: 1.5}, Material: scene.StandardMaterial{Color: "#c0a060", Roughness: 0.6}}),
				})
				picture, err := studio.settled(t, true, still)
				studio.keep(t, "clouds-"+sky.name, picture)
				if err != nil {
					t.Fatal(err)
				}
				pictures[i] = picture
			}
			if n := differingPixels(pictures[0], pictures[1], 12); n > settingWidth*settingHeight/50 {
				t.Errorf("WebGL2 and WebGPU differ by more than 12 of 255 in %d of %d pixels", n, settingWidth*settingHeight)
			}
		})
	}
}
