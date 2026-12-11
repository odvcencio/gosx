package main

import (
	"crypto/sha256"
	"fmt"

	"m31labs.dev/gosx/scene"
)

const (
	viewportWidth  = 640
	viewportHeight = 360
	background     = "#182436"
)

func sceneFixture(name string, shadows bool) (scene.Props, error) {
	props := scene.Props{
		Width: viewportWidth, Height: viewportHeight, Background: background,
		MaxDevicePixelRatio: 1, Responsive: scene.Bool(false), Controls: "none",
		PreferWebGPU: scene.Bool(true), RequiredCapabilities: scene.RequireWebGPU(),
		AdaptiveQuality: scene.Bool(false), MSAASamples: 1, WebGPUColorSpace: "srgb",
		Camera: scene.PerspectiveCamera{Position: scene.Vector3{Z: 7}, FOV: 45, Near: 0.1, Far: 40},
		Environment: scene.Environment{
			AmbientColor: "#ffffff", AmbientIntensity: 0.12,
			SkyColor: "#b7ccff", SkyIntensity: 0.2, GroundColor: "#bd9e87", GroundIntensity: 0.12,
		},
		PostFX: scene.PostFX{Effects: []scene.PostEffect{
			scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1},
			scene.FXAA{},
		}},
	}
	switch name {
	case "basic":
		props.Graph = scene.NewGraph(
			scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1.45, Height: 1.45, Depth: 1.45},
				Material: scene.StandardMaterial{Color: "#e18a39", Roughness: 0.7},
				Position: scene.Vector3{X: -1.5, Y: 0.35}, Rotation: scene.Euler{X: 0.33, Y: 0.45}},
			scene.Mesh{ID: "sphere", Geometry: scene.SphereGeometry{Radius: 1, Segments: 32},
				Material: scene.StandardMaterial{Color: "#33bba6", Roughness: 0.65},
				Position: scene.Vector3{X: 0.1, Y: -0.35, Z: 0.15}},
			scene.Mesh{ID: "back-box", Geometry: scene.BoxGeometry{Width: 1.55, Height: 1.25, Depth: 1.1},
				Material: scene.StandardMaterial{Color: "#a174e3", Roughness: 0.75},
				Position: scene.Vector3{X: 1.55, Y: 0.5, Z: -0.6}, Rotation: scene.Euler{X: -0.28, Y: -0.45}},
			scene.AmbientLight{Color: "#ffffff", Intensity: 0.5},
			scene.DirectionalLight{Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 3, Y: -4, Z: -5}},
		)
	case "textured":
		props.Shadows.MaxPixels = scene.ShadowMaxPixels2048
		props.Camera = scene.PerspectiveCamera{
			Position: scene.Vec3(0, 3.8, 8.4), Rotation: scene.Euler{X: -0.34},
			FOV: 43, Near: 0.1, Far: 22,
		}
		graph, err := texturedFixture(shadows)
		if err != nil {
			return scene.Props{}, err
		}
		props.Graph = graph
	default:
		return scene.Props{}, fmt.Errorf("unknown fixture %q", name)
	}
	return props, nil
}

func fixtureDigest(props scene.Props) string {
	return fmt.Sprintf("%x", sha256.Sum256(props.RawPropsJSON()))
}
