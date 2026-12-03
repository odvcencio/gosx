package docs

import (
	"math"

	"m31labs.dev/gosx/scene"
)

const (
	showreelNodeBudget = 12
	showreelMaxPixels  = scene.PostFXMaxPixels720p
)

// DemoShowreelProgram is the bounded Scene3D proof in the demo studio. It is
// deterministic, asset-free, and intentionally has no autonomous motion so
// reduced-motion visitors receive the same composition without client logic.
//
// It teaches one thing: a still, orbitable composition stays clean because the
// renderer does the work. Temporal anti-aliasing (TAA) smooths the thin rings,
// auto exposure keeps the lit plinth readable, and a two-cascade directional
// shadow keeps the contact shadows crisp at this 8 m scale.
func DemoShowreelProgram() scene.Props {
	return scene.Props{
		Width:                 960,
		Height:                620,
		Label:                 "GoSX Scene3D showreel",
		AriaLabel:             "Interactive orbital sculpture rendered by GoSX Scene3D",
		Background:            "#0c1720",
		Controls:              "orbit",
		AutoRotate:            scene.Bool(false),
		Responsive:            scene.Bool(true),
		FillHeight:            scene.Bool(true),
		PreferWebGPU:          scene.Bool(true),
		CanvasAlpha:           scene.Bool(false),
		DeferPostFX:           scene.Bool(true),
		DeferPostFXDelayMS:    1800,
		UnsupportedMessage:    "Interactive 3D is unavailable in this browser. The demo links remain available below.",
		ControlTarget:         scene.Vec3(-0.9, 1.35, 0),
		ControlMinDistance:    4.8,
		ControlMaxDistance:    11,
		MaxFPS:                60,
		MaxDevicePixelRatio:   1.5,
		MaxPixels:             showreelMaxPixels,
		AdaptiveQuality:       scene.Bool(true),
		AdaptiveTargetFrameMS: 17,
		AdaptiveWarmupFrames:  12,
		AdaptivePostFX:        scene.Bool(true),
		Camera: scene.PerspectiveCamera{
			Position:    scene.Vec3(-0.85, 2.55, 7.6),
			FOV:         46,
			PortraitFOV: 68,
			Near:        0.1,
			Far:         40,
		},
		Environment: scene.Environment{
			AmbientColor:     "#d6e2de",
			AmbientIntensity: 0.2,
			AutoExposure:     &scene.AutoExposure{MinExposure: 0.7, MaxExposure: 1.6, Key: 0.2, SpeedUp: 2, SpeedDown: 1},
			Sky:              &scene.Sky{Mode: "gradient", TopColor: "#0c1720", HorizonColor: "#263d48", BottomColor: "#304750"},
		},
		PostFX: scene.PostFX{
			MaxPixels: showreelMaxPixels,
			Effects: []scene.PostEffect{
				scene.GTAO{
					Radius:           4.5,
					Intensity:        0.68,
					Bias:             0.01,
					Slices:           3,
					Steps:            6,
					Falloff:          1.1,
					IndirectStrength: 0.9,
					BilateralBlur:    1.0,
				},
				scene.Bloom{Mode: "mip", Threshold: 0.88, Strength: 0.24, Radius: 10, Scale: 0.5},
				scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.08},
				scene.Vignette{Intensity: 0.42},
				scene.TAA{HistoryWeight: 0.9, ClampGamma: 1.25},
			},
		},
		// Rung 0 runs the whole chain; the governor sheds TAA and GTAO first, then
		// every post effect, when a slower device misses the frame target.
		QualityLadder: []scene.QualityRung{
			{Name: "full", PostEffects: []string{"gtao", "bloom", "toneMapping", "vignette", "taa"}},
			{Name: "lite", PostEffects: []string{"bloom", "toneMapping", "vignette"}},
			{Name: "raw"},
		},
		Shadows: scene.Shadows{MaxPixels: scene.ShadowMaxPixels1024},
		Graph:   scene.NewGraph(showreelNodes()...),
	}
}

func showreelNodes() []scene.Node {
	nodes := []scene.Node{
		scene.DirectionalLight{
			ID:         "showreel-key",
			Color:      "#fff0d4",
			Intensity:  1.85,
			Direction:  scene.Vec3(0.55, -1, -0.65),
			CastShadow: true,
			ShadowBias: -0.001,
			ShadowSize: 1024,

			ShadowCascades: 2,
			ShadowDistance: 16,
			ShadowSoftness: 0.15,
		},
		scene.PointLight{
			ID:        "showreel-accent",
			Color:     "#f6ba77",
			Intensity: 2.0,
			Position:  scene.Vec3(-3.2, 2.6, 1.8),
			Range:     14,
			Decay:     2,
		},
		scene.HemisphereLight{
			ID:          "showreel-hemi",
			SkyColor:    "#b7d2d2",
			GroundColor: "#52636a",
			Intensity:   0.52,
		},
		scene.Mesh{
			ID:       "showreel-plinth",
			Geometry: scene.CylinderGeometry{RadiusTop: 2.65, RadiusBottom: 2.8, Height: 0.24, Segments: 64},
			Material: scene.StandardMaterial{
				Color:              "#19242d",
				Roughness:          0.22,
				Metalness:          0.14,
				Clearcoat:          0.78,
				ClearcoatRoughness: 0.08,
			},
			Position:      scene.Vec3(0, -0.26, 0),
			ReceiveShadow: true,
		},
		scene.Mesh{
			ID:       "showreel-plinth-top",
			Geometry: scene.CylinderGeometry{RadiusTop: 2.38, RadiusBottom: 2.5, Height: 0.08, Segments: 64},
			Material: scene.StandardMaterial{
				Color:              "#10171e",
				Roughness:          0.14,
				Metalness:          0.1,
				Clearcoat:          0.95,
				ClearcoatRoughness: 0.04,
			},
			Position:      scene.Vec3(0, -0.1, 0),
			ReceiveShadow: true,
		},
		scene.Mesh{
			ID:       "showreel-plinth-inlay",
			Geometry: scene.TorusGeometry{Radius: 2.27, Tube: 0.025, RadialSegments: 96, TubularSegments: 8},
			Material: scene.StandardMaterial{
				Color:              "#f6ba77",
				Roughness:          0.22,
				Metalness:          0.88,
				Anisotropy:         0.82,
				AnisotropyRotation: 0.2,
				Clearcoat:          0.4,
				ClearcoatRoughness: 0.08,
			},
			Position: scene.Vec3(0, -0.045, 0),
		},
		scene.Mesh{
			ID:       "showreel-core",
			Geometry: scene.SphereGeometry{Radius: 0.68, Segments: 48},
			Material: scene.StandardMaterial{
				Color:               "#6eb8da",
				Roughness:           0.03,
				Metalness:           0.0,
				Transmission:        0.95,
				Dispersion:          0.85,
				IOR:                 scene.Float(1.62),
				Thickness:           1.2,
				AttenuationDistance: 1.0,
				AttenuationColor:    &[3]float64{0.34, 0.72, 0.94},
				Clearcoat:           0.85,
				ClearcoatRoughness:  0.03,
			},
			Position: scene.Vec3(0, 1.52, 0),
		},
		scene.Mesh{
			ID:       "showreel-orbit-a",
			Geometry: scene.TorusGeometry{Radius: 1.33, Tube: 0.075, RadialSegments: 96, TubularSegments: 16},
			Material: scene.StandardMaterial{
				Color:              "#f6ba77",
				Roughness:          0.22,
				Metalness:          0.92,
				Anisotropy:         0.88,
				AnisotropyRotation: 0.45,
				Clearcoat:          0.35,
				ClearcoatRoughness: 0.08,
			},
			Position:   scene.Vec3(0, 1.52, 0),
			Rotation:   scene.Rotate(math.Pi/2.7, 0.2, 0),
			CastShadow: true,
		},
		scene.Mesh{
			ID:       "showreel-orbit-b",
			Geometry: scene.TorusGeometry{Radius: 1.69, Tube: 0.055, RadialSegments: 96, TubularSegments: 12},
			Material: scene.StandardMaterial{
				Color:                   "#d2e0de",
				Roughness:               0.2,
				Metalness:               0.88,
				Anisotropy:              0.85,
				AnisotropyRotation:      -0.35,
				Iridescence:             0.55,
				IridescenceIOR:          scene.Float(1.36),
				IridescenceThicknessMin: scene.Float(180),
				IridescenceThicknessMax: scene.Float(420),
			},
			Position: scene.Vec3(0, 1.72, 0),
			Rotation: scene.Rotate(-math.Pi/3.4, 0.42, math.Pi/4.8),
		},
		scene.Mesh{
			ID:       "showreel-satellite-one",
			Geometry: scene.SphereGeometry{Radius: 0.24, Segments: 32},
			Material: scene.StandardMaterial{
				Color:                   "#e8d9c5",
				Roughness:               0.14,
				Metalness:               0.42,
				Iridescence:             1.0,
				IridescenceIOR:          scene.Float(1.42),
				IridescenceThicknessMin: scene.Float(200),
				IridescenceThicknessMax: scene.Float(540),
				Clearcoat:               0.65,
				ClearcoatRoughness:      0.06,
			},
			Position:   scene.Vec3(-1.57, 2.28, 0.28),
			CastShadow: true,
		},
		scene.Mesh{
			ID:       "showreel-satellite-two",
			Geometry: scene.SphereGeometry{Radius: 0.18, Segments: 28},
			Material: scene.StandardMaterial{
				Color:                   "#48747c",
				Roughness:               0.18,
				Metalness:               0.52,
				Iridescence:             0.95,
				IridescenceIOR:          scene.Float(1.38),
				IridescenceThicknessMin: scene.Float(160),
				IridescenceThicknessMax: scene.Float(480),
				Clearcoat:               0.6,
				ClearcoatRoughness:      0.06,
			},
			Position:   scene.Vec3(1.58, 0.82, 0.54),
			CastShadow: true,
		},
		scene.Mesh{
			ID:       "showreel-satellite-three",
			Geometry: scene.SphereGeometry{Radius: 0.14, Segments: 28},
			Material: scene.StandardMaterial{
				Color:              "#f4c383",
				Roughness:          0.18,
				Metalness:          0.86,
				Anisotropy:         0.72,
				AnisotropyRotation: 0.3,
				Clearcoat:          0.6,
				ClearcoatRoughness: 0.06,
			},
			Position:   scene.Vec3(0.48, 3.12, -0.38),
			CastShadow: true,
		},
	}
	if len(nodes) > showreelNodeBudget {
		panic("demo showreel exceeds its scene node budget")
	}
	return nodes
}
