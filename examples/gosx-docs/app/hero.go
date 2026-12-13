package docs

import (
	"math"

	"m31labs.dev/gosx/scene"
)

// HeroScene is the home-page hero: brass and blue enamel solids in a field of drifting
// motes. Its Scene3D work is held by a down-only budget (perf/budgets), so this
// scene gets its finish from material choices that add no draws or passes: a
// clearcoat on the gold ring and pyramid.
func HeroScene() scene.Props {
	return scene.Props{
		Width:      1920,
		Height:     1080,
		Background: "#090e16",
		Responsive: scene.Bool(true),
		FillHeight: scene.Bool(true),
		Controls:   "orbit",
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 1.8, 8.5),
			FOV:      55,
			Near:     0.1,
			Far:      1000,
		},
		Environment: scene.Environment{
			AmbientColor:     "#d0e7ff",
			AmbientIntensity: 0.34,
			Exposure:         1.2,
			ToneMapping:      "aces",
			FogColor:         "#090e16",
			FogDensity:       0.008,
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				Color:      "#fff1d6",
				Intensity:  1.8,
				Direction:  scene.Vec3(0.65, -1, -0.75),
				CastShadow: true,
			},
			scene.PointLight{
				Color:     "#72c5ff",
				Intensity: 4.5,
				Position:  scene.Vec3(4, 3, 1),
				Range:     20,
			},
			scene.Mesh{
				Geometry: scene.TorusGeometry{
					Radius:          2.5,
					Tube:            0.11,
					RadialSegments:  64,
					TubularSegments: 128,
				},
				Material: scene.StandardMaterial{
					Color:     "#ffb950",
					Roughness: 0.2,
					Metalness: 0.53,
					Clearcoat: 0.4,
				},
				Position:      scene.Vec3(2.4, 1.5, 0),
				Rotation:      scene.Rotate(math.Pi/6, 0, 0),
				Spin:          scene.Rotate(0, 0.003, 0),
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				Geometry: scene.SphereGeometry{Segments: 48},
				Material: scene.StandardMaterial{
					Color:     "#59baff",
					Roughness: 0.1,
					Metalness: 0.32,
				},
				Position:      scene.Vec3(2.4, 1.5, 0),
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				Geometry: scene.BoxGeometry{Width: 0.6, Height: 0.6, Depth: 0.6},
				Material: scene.StandardMaterial{
					Color:     "#b6d5f1",
					Roughness: 0.3,
					Metalness: 0.8,
				},
				Position:      scene.Vec3(5.0, 0.9, -1.5),
				Spin:          scene.Rotate(0.12, 0.24, 0),
				Drift:         scene.Vec3(0, 0.3, 0),
				DriftSpeed:    0.8,
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				Geometry: scene.PyramidGeometry{Width: 1.05, Height: 1.3, Depth: 1.05},
				Material: scene.StandardMaterial{
					Color:     "#f48147",
					Roughness: 0.34,
					Metalness: 0.42,
					Clearcoat: 0.3,
				},
				Position:      scene.Vec3(0.6, 1.32, 3.25),
				Spin:          scene.Rotate(0, -0.15, 0),
				Drift:         scene.Vec3(0, 0.2, 0),
				DriftSpeed:    1.2,
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				Geometry: scene.PlaneGeometry{},
				Material: scene.StandardMaterial{
					Color:     "#1a1a18",
					Roughness: 0.8,
					Metalness: 0.1,
				},
				Position:      scene.Vec3(0, -0.5, 0),
				Rotation:      scene.Rotate(-math.Pi/2, 0, 0),
				ReceiveShadow: true,
			},
			scene.ComputeParticles{
				Count: 2000,
				Emitter: scene.ParticleEmitter{
					Kind:     "sphere",
					Position: scene.Vec3(2.4, 1.8, 0),
					Radius:   5,
					Rate:     200,
					Lifetime: 4,
				},
				Forces: []scene.ParticleForce{
					{Kind: "gravity", Strength: 0.5, Direction: scene.Vec3(0, -1, 0)},
					{Kind: "turbulence", Strength: 0.3},
				},
				Material: scene.ParticleMaterial{
					Color:       "#D4AF37",
					ColorEnd:    "#ffffff",
					Size:        0.04,
					SizeEnd:     0.01,
					Opacity:     0.8,
					OpacityEnd:  0.0,
					BlendMode:   scene.BlendAdditive,
					Attenuation: true,
				},
				Bounds: 12,
			},
		),
	}
}
