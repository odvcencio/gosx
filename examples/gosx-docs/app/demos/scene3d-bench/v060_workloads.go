package docs

import (
	"math"

	"m31labs.dev/gosx/scene"
)

// The three workloads below measure the v0.60.0 renderer features that the
// older workloads predate. Each is sized for an M1- or Iris Xe-class laptop and
// stays well under the known crowd limit (GPU-driven culling of 10,000 or more
// agents loses the Metal device until GoSX #829 merges).

// benchCrowdSeatCeiling bounds the stadium crowd. It is half the 10,000 mark
// where GPU-driven culling is known to lose the Metal device.
const benchCrowdSeatCeiling = 5000

// BenchCrowdScene is a small stadium: one seating bowl of animated fans around
// a pitch, lit by a two-cascade directional shadow. It measures the crowd pass
// (culling, level of detail, instanced draws) against a field with almost no
// other geometry.
func BenchCrowdScene() scene.Props {
	home := []scene.CrowdColor{{Color: "#c8102e", Weight: 3}, {Color: "#ffffff", Weight: 1}}
	away := []scene.CrowdColor{{Color: "#003087", Weight: 3}, {Color: "#ffc72c", Weight: 1}}
	sections := make([]scene.CrowdSection, 12)
	for i := range sections {
		sections[i].Colors = home
		if i >= 9 {
			sections[i].Colors = away
		}
		sections[i].Action = scene.CrowdCheer
		sections[i].Excitement = 0.6
	}
	return scene.Props{
		Width:               1024,
		Height:              600,
		Background:          "#0b141c",
		Responsive:          scene.Bool(true),
		Controls:            "orbit",
		PreferWebGPU:        scene.Bool(true),
		MaxDevicePixelRatio: 1.5,
		MaxPixels:           scene.PostFXMaxPixels720p,
		ControlTarget:       scene.Vec3(0, 4, 0),
		Camera:              scene.PerspectiveCamera{Position: scene.Vec3(0, 34, 52), FOV: 50, Near: 0.5, Far: 260},
		Environment: scene.Environment{
			AmbientColor:     "#ffffff",
			AmbientIntensity: 0.3,
			Sky:              &scene.Sky{Mode: "gradient", TopColor: "#0b141c", HorizonColor: "#2b4553", BottomColor: "#16232c"},
			Crowds: []scene.Crowd{{
				ID:   "bench-bowl",
				Seed: 7,
				Stands: []scene.CrowdStand{{
					Shape: scene.CrowdShapeBowl, HalfWidth: 30, HalfDepth: 20, CornerRadius: 12,
					Rows: 9, Sections: sections,
				}},
			}},
		},
		PostFX: scene.PostFX{MaxPixels: scene.PostFXMaxPixels720p, Effects: []scene.PostEffect{
			scene.Bloom{Mode: "mip", Threshold: 0.9, Strength: 0.2, Radius: 8, Scale: 0.5},
			scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.1},
		}},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				ID: "bench-crowd-sun", Color: "#fff4e0", Intensity: 1.6, Direction: scene.Vec3(-0.4, -1, -0.5),
				CastShadow: true, ShadowSize: 2048, ShadowCascades: 2, ShadowDistance: 90, ShadowSoftness: 0.1, ShadowBias: 0.003,
			},
			scene.HemisphereLight{ID: "bench-crowd-hemi", SkyColor: "#8fb3c8", GroundColor: "#2a3a30", Intensity: 0.5},
			scene.Mesh{
				ID:       "bench-crowd-pitch",
				Geometry: scene.PlaneGeometry{Width: 56, Height: 36},
				Material: scene.StandardMaterial{Color: "#2f6b3a", Roughness: 0.9},
				Rotation: scene.Rotate(-math.Pi/2, 0, 0), ReceiveShadow: true,
			},
		),
	}
}

// BenchTerrainScene is a 256 m heightmap island with wind-swept grass and
// trees. It measures terrain level of detail and scatter batches (GPU-culled on
// WebGPU, distance bands on WebGL2). Terrain casts no shadow yet, so only the
// trees do.
func BenchTerrainScene() scene.Props {
	terrain := &scene.Terrain{
		Heightmap:   scene.GenerateHeightmap(scene.TerrainNoise{Seed: 7, Columns: 129, Rows: 129, Ridged: 0.3, Island: 0.5, Exponent: 1.3}),
		Position:    scene.Vec3(0, -4, 0),
		Width:       256,
		HeightScale: 34,
		Layers: []scene.TerrainLayer{
			{Color: "#5f7f3a"},
			{Color: "#c9b78a", MaxHeight: scene.Float(-1), HeightBlend: 3},
			{Color: "#7d7466", MinSlope: 32},
			{Color: "#eef1f4", MinHeight: scene.Float(22), MaxSlope: 38},
		},
	}
	sea := 0.0
	vegetation := scene.Scatter{
		ID: "bench-veg", Terrain: terrain, Seed: 42, WaterLevel: &sea, WaterMargin: 0.5,
		Species: []scene.ScatterSpecies{
			{
				Name: "grass", Density: 0.12, MaxSlope: 28, MinScale: 0.7, MaxScale: 1.3, Align: 1,
				Wind: 0.8, WindHeight: 0.6,
				LODs: []scene.ScatterLOD{{
					Distance: 60, Geometry: scene.CylinderGeometry{RadiusBottom: 0.15, RadiusTop: 0.01, Height: 0.6, Segments: 5}, OffsetY: 0.3,
					Material: scene.StandardMaterial{Color: "#4f7a2a", Roughness: 0.9},
				}},
			},
			{
				Name: "tree", Density: 0.004, MinHeight: scene.Float(1), MaxSlope: 32, MinScale: 0.8, MaxScale: 1.4,
				Sink: 0.3, CastShadow: true, ReceiveShadow: true, Wind: 0.15, WindHeight: 6,
				LODs: []scene.ScatterLOD{{
					Distance: 140, Geometry: scene.CylinderGeometry{RadiusBottom: 1.4, RadiusTop: 0.05, Height: 6, Segments: 8}, OffsetY: 3,
					Material: scene.StandardMaterial{Color: "#2f5a2a", Roughness: 0.85},
				}},
				Billboard: &scene.ScatterBillboard{Distance: 300, Width: 3, Height: 6, Material: scene.StandardMaterial{Color: "#2f5a2a"}},
			},
		},
	}
	return scene.Props{
		Width:               1024,
		Height:              600,
		Background:          "#9fb8d0",
		Responsive:          scene.Bool(true),
		Controls:            "orbit",
		PreferWebGPU:        scene.Bool(true),
		MaxDevicePixelRatio: 1.5,
		MaxPixels:           scene.PostFXMaxPixels720p,
		GPUDriven:           &scene.GPUDriven{},
		ControlTarget:       scene.Vec3(0, 8, 0),
		Camera:              scene.PerspectiveCamera{Position: scene.Vec3(-95, 42, 120), FOV: 55, Near: 0.5, Far: 1200},
		Environment: scene.Environment{
			AmbientColor:     "#ffffff",
			AmbientIntensity: 0.25,
			Sky:              &scene.Sky{Mode: "physical", SunDirection: scene.Vec3(-0.6, 0.5, -0.4)},
			FogColor:         "#c4d6ea",
			FogDensity:       0.0015,
			Terrain:          terrain,
			Wind:             &scene.Wind{Direction: 60, Speed: 6, Gust: 0.4},
		},
		PostFX: scene.PostFX{MaxPixels: scene.PostFXMaxPixels720p, Effects: []scene.PostEffect{
			scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.0},
		}},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "bench-terrain-sun", Intensity: 2.4, Direction: scene.Vec3(-0.6, -0.55, -0.4), CastShadow: true, ShadowSize: 2048, ShadowCascades: 3, ShadowDistance: 220, ShadowBias: 0.003},
			scene.HemisphereLight{ID: "bench-terrain-hemi", SkyColor: "#bcd3ff", GroundColor: "#4a4034", Intensity: 0.5},
			vegetation,
		),
	}
}

// BenchImageQualityScene spins a ring of metal spheres under the full v0.60.0
// image-quality chain: temporal anti-aliasing, depth of field, motion blur and
// auto exposure. Compare it with the pbr-heavy workload to see what that chain
// costs on this machine.
func BenchImageQualityScene() scene.Props {
	const count = 16
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "bench-iq-key", Color: "#fff1d6", Intensity: 2.2, Direction: scene.Vec3(0.3, -1, -0.5), CastShadow: true, ShadowSize: 2048, ShadowSoftness: 0.1, ShadowBias: 0.002},
		scene.PointLight{ID: "bench-iq-fill", Color: "#5fa3ff", Intensity: 1.2, Position: scene.Vec3(0, 4, 0), Range: 16},
		scene.Mesh{
			ID: "bench-iq-floor", Geometry: scene.PlaneGeometry{Width: 30, Height: 30},
			Material: scene.StandardMaterial{Color: "#4a5563", Roughness: 0.6, Metalness: 0.05},
			Rotation: scene.Rotate(-math.Pi/2, 0, 0), ReceiveShadow: true,
		},
	}
	for i := 0; i < count; i++ {
		angle := float64(i) / count * 2 * math.Pi
		nodes = append(nodes, scene.Mesh{
			ID:       "bench-iq-sphere-" + string(rune('a'+i)),
			Geometry: scene.SphereGeometry{Radius: 0.45, Segments: 32},
			Material: scene.StandardMaterial{
				Color: "#d4af37", Roughness: 0.12 + 0.05*float64(i%6), Metalness: 0.9,
			},
			Position:   scene.Vec3(math.Cos(angle)*4, 0.6, math.Sin(angle)*4),
			Spin:       scene.Rotate(0, 0.02, 0),
			Drift:      scene.Vec3(0, 0.6, 0),
			DriftSpeed: 0.9 + 0.1*float64(i%4),
			CastShadow: true, ReceiveShadow: true,
		})
	}
	return scene.Props{
		Width:               1024,
		Height:              600,
		Background:          "#05080f",
		Responsive:          scene.Bool(true),
		Controls:            "orbit",
		PreferWebGPU:        scene.Bool(true),
		MaxDevicePixelRatio: 1.5,
		MaxPixels:           scene.PostFXMaxPixels720p,
		ControlTarget:       scene.Vec3(0, 0.8, 0),
		Camera:              scene.PerspectiveCamera{Position: scene.Vec3(0, 5, 10), FOV: 50, Near: 0.1, Far: 80},
		Environment: scene.Environment{
			AmbientColor:     "#ffffff",
			AmbientIntensity: 0.2,
			AutoExposure:     &scene.AutoExposure{MinExposure: 0.6, MaxExposure: 2, Key: 0.2},
		},
		PostFX: scene.PostFX{MaxPixels: scene.PostFXMaxPixels720p, Effects: []scene.PostEffect{
			scene.DOF{FocusDistance: 9, Aperture: 0.03, MaxBlur: 8},
			scene.MotionBlur{Strength: 0.4},
			scene.Bloom{Mode: "mip", Threshold: 0.9, Strength: 0.25, Radius: 8, Scale: 0.5},
			scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.1},
			scene.TAA{HistoryWeight: 0.9, ClampGamma: 1.25},
		}},
		// Rung 0 runs the whole chain; the governor sheds motion blur, depth of
		// field and TAA first, then every post effect.
		QualityLadder: []scene.QualityRung{
			{Name: "full", PostEffects: []string{"dof", "motionBlur", "bloom", "toneMapping", "taa"}},
			{Name: "lite", PostEffects: []string{"bloom", "toneMapping"}},
			{Name: "raw"},
		},
		Graph: scene.NewGraph(nodes...),
	}
}

// BenchPBRLobesScene measures GoSX v0.61.0's full physical PBR lobe suite on a
// ring of 24 specimens around a dispersive crystal core: chromatic dispersion +
// volume transmission, thin-film iridescence, tangent-frame anisotropy, Charlie
// velvet sheen, and clearcoat under GTAO and two-cascade shadows.
func BenchPBRLobesScene() scene.Props {
	const ringCount = 24
	nodes := []scene.Node{
		scene.DirectionalLight{
			ID:             "bench-lobes-key",
			Color:          "#fff2dc",
			Intensity:      1.8,
			Direction:      scene.Vec3(0.45, -1.0, -0.55),
			CastShadow:     true,
			ShadowSize:     2048,
			ShadowCascades: 2,
			ShadowDistance: 24,
			ShadowSoftness: 0.14,
			ShadowBias:     -0.001,
		},
		scene.PointLight{
			ID:        "bench-lobes-fill",
			Color:     "#82b8ff",
			Intensity: 1.4,
			Position:  scene.Vec3(-4.5, 3.6, 3.0),
			Range:     18,
			Decay:     2,
		},
		scene.PointLight{
			ID:        "bench-lobes-rim",
			Color:     "#ffd29a",
			Intensity: 2.2,
			Position:  scene.Vec3(2.0, 4.2, -6.5),
			Range:     22,
			Decay:     2,
		},
		scene.HemisphereLight{
			ID:          "bench-lobes-hemi",
			SkyColor:    "#7da3c4",
			GroundColor: "#192028",
			Intensity:   0.45,
		},
		scene.Mesh{
			ID:       "bench-lobes-floor",
			Geometry: scene.CylinderGeometry{RadiusTop: 6.5, RadiusBottom: 6.8, Height: 0.3, Segments: 64},
			Material: scene.StandardMaterial{
				Color:              "#141b23",
				Roughness:          0.16,
				Metalness:          0.08,
				Clearcoat:          0.9,
				ClearcoatRoughness: 0.06,
			},
			Position:      scene.Vec3(0, -0.2, 0),
			ReceiveShadow: true,
		},
		scene.Mesh{
			ID:       "bench-lobes-crystal-core",
			Geometry: scene.SphereGeometry{Radius: 1.05, Segments: 48},
			Material: scene.StandardMaterial{
				Color:               "#6ab4d8",
				Roughness:           0.03,
				Metalness:           0.0,
				Transmission:        0.96,
				Dispersion:          0.88,
				IOR:                 scene.Float(1.62),
				Thickness:           1.3,
				AttenuationDistance: 1.05,
				AttenuationColor:    &[3]float64{0.3, 0.68, 0.94},
				Clearcoat:           0.85,
				ClearcoatRoughness:  0.03,
				SpecularIntensity:   scene.Float(1.0),
			},
			Position: scene.Vec3(0, 1.25, 0),
		},
		scene.Mesh{
			ID:       "bench-lobes-core-pillar",
			Geometry: scene.TorusGeometry{Radius: 1.65, Tube: 0.1, RadialSegments: 24, TubularSegments: 80},
			Material: scene.StandardMaterial{
				Color:                   "#dce8f4",
				Roughness:               0.14,
				Metalness:               0.78,
				Iridescence:             1.0,
				IridescenceIOR:          scene.Float(1.42),
				IridescenceThicknessMin: scene.Float(180),
				IridescenceThicknessMax: scene.Float(520),
				Clearcoat:               0.5,
				ClearcoatRoughness:      0.06,
			},
			Position:   scene.Vec3(0, 1.25, 0),
			Rotation:   scene.Rotate(0.45, 0.25, 0.2),
			Spin:       scene.Rotate(0.004, 0.006, 0),
			CastShadow: true,
		},
	}

	for i := 0; i < ringCount; i++ {
		angle := float64(i) / float64(ringCount) * 2 * math.Pi
		radius := 4.1
		if i%2 == 1 {
			radius = 3.1
		}
		x := math.Cos(angle) * radius
		z := math.Sin(angle) * radius
		var geom scene.Geometry
		var mat scene.StandardMaterial
		switch i % 5 {
		case 0: // Dispersive transmissive crystal prism
			geom = scene.SphereGeometry{Radius: 0.42, Segments: 32}
			mat = scene.StandardMaterial{
				Color:               "#eff8ff",
				Roughness:           0.05,
				Transmission:        0.94,
				Dispersion:          0.55,
				IOR:                 scene.Float(1.54),
				Thickness:           1.1,
				AttenuationDistance: 2.0,
				AttenuationColor:    &[3]float64{0.82, 0.92, 1.0},
			}
		case 1: // Thin-film iridescent pearl torus
			geom = scene.TorusGeometry{Radius: 0.34, Tube: 0.11, RadialSegments: 20, TubularSegments: 48}
			mat = scene.StandardMaterial{
				Color:                   "#c8d6e6",
				Roughness:               0.16,
				Metalness:               0.68,
				Iridescence:             1.0,
				IridescenceIOR:          scene.Float(1.4),
				IridescenceThicknessMin: scene.Float(200),
				IridescenceThicknessMax: scene.Float(540),
				Clearcoat:               0.45,
				ClearcoatRoughness:      0.08,
			}
		case 2: // Brushed anisotropic titanium/gold cylinder
			geom = scene.CylinderGeometry{RadiusTop: 0.32, RadiusBottom: 0.36, Height: 0.85, Segments: 32}
			mat = scene.StandardMaterial{
				Color:              "#d4b475",
				Roughness:          0.22,
				Metalness:          0.95,
				Anisotropy:         0.9,
				AnisotropyRotation: float64(i) * 0.3,
			}
		case 3: // Soft velvet sheen sphere
			geom = scene.SphereGeometry{Radius: 0.4, Segments: 28}
			mat = scene.StandardMaterial{
				Color:          "#4f2440",
				Roughness:      0.88,
				Metalness:      0.0,
				Sheen:          1.0,
				SheenColor:     &[3]float64{0.96, 0.68, 0.84},
				SheenRoughness: scene.Float(0.35),
			}
		default: // Clearcoat automotive lacquer cube
			geom = scene.BoxGeometry{Width: 0.64, Height: 0.64, Depth: 0.64}
			mat = scene.StandardMaterial{
				Color:              "#19425c",
				Roughness:          0.32,
				Metalness:          0.28,
				Clearcoat:          1.0,
				ClearcoatRoughness: 0.04,
			}
		}
		nodes = append(nodes, scene.Mesh{
			ID:            "bench-lobes-item-" + string(rune('a'+i)),
			Geometry:      geom,
			Material:      mat,
			Position:      scene.Vec3(x, 0.65, z),
			Spin:          scene.Rotate(0.002, 0.008, 0.001),
			CastShadow:    true,
			ReceiveShadow: true,
		})
	}

	return scene.Props{
		Width:               1024,
		Height:              600,
		Background:          "#091119",
		Responsive:          scene.Bool(true),
		PreferWebGPU:        scene.Bool(true),
		MaxDevicePixelRatio: 1.5,
		MaxPixels:           scene.PostFXMaxPixels720p,
		Controls:            "orbit",
		ControlTarget:       scene.Vec3(0, 0.9, 0),
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 4.2, 9.4),
			FOV:      50,
			Near:     0.1,
			Far:      80,
		},
		Environment: scene.Environment{
			AmbientColor:     "#dce8f4",
			AmbientIntensity: 0.24,
			Sky:              &scene.Sky{Mode: "gradient", TopColor: "#091119", HorizonColor: "#233b4a", BottomColor: "#111c24"},
		},
		Shadows: scene.Shadows{MaxPixels: scene.ShadowMaxPixels2048},
		PostFX: scene.PostFX{
			MaxPixels: scene.PostFXMaxPixels720p,
			Effects: []scene.PostEffect{
				scene.GTAO{Radius: 4.5, Intensity: 0.72, Bias: 0.01, Slices: 3, Steps: 6, Falloff: 1.2, IndirectStrength: 0.9, BilateralBlur: 1.0},
				scene.Bloom{Mode: "mip", Threshold: 0.85, Strength: 0.36, Radius: 10, Scale: 0.5},
				scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.12},
				scene.ColorGrade{Exposure: 1.02, Contrast: 1.05, Saturation: 1.08},
			},
		},
		Graph: scene.NewGraph(nodes...),
	}
}

// BenchVolumetricFogConfig returns the normalized 3D froxel fog configuration
// paired with BenchVolumetricsScene for RenderGraph validation and runtime sweeps.
func BenchVolumetricFogConfig() scene.VolumetricFogConfig {
	cfg := scene.DefaultVolumetricFogConfig()
	cfg.BaseDensity = 0.022
	cfg.HeightFalloff = 0.14
	cfg.Anisotropy = 0.68
	cfg.GodRaysIntensity = 1.25
	cfg.Lights = []scene.VolumetricLight{
		{
			Kind:       scene.VolumetricLightDirectional,
			Direction:  [3]float64{0.45, -0.55, -0.7},
			Color:      [3]float64{1.0, 0.86, 0.68},
			Intensity:  2.8,
			CastShadow: true,
		},
		{
			Kind:       scene.VolumetricLightSpot,
			Position:   [3]float64{-4.2, 5.2, 2.5},
			Direction:  [3]float64{0.48, -0.78, -0.4},
			Color:      [3]float64{1.0, 0.74, 0.44},
			Intensity:  6.0,
			Range:      18.0,
			SpotAngle:  0.65,
			CastShadow: true,
		},
		{
			Kind:       scene.VolumetricLightSpot,
			Position:   [3]float64{4.2, 5.2, -2.5},
			Direction:  [3]float64{-0.48, -0.78, 0.4},
			Color:      [3]float64{0.48, 0.76, 1.0},
			Intensity:  5.5,
			Range:      18.0,
			SpotAngle:  0.65,
			CastShadow: true,
		},
	}
	return cfg.Normalized()
}

// BenchVolumetricsScene exercises GoSX v0.61.0's atmospheric and lighting
// stack: physical sky + height haze, multi-light shadow atlas (directional
// cascades + multiple shadow-casting spotlights), horizon-based GTAO, radial
// god-rays, and mip bloom around an architectural colonnade.
func BenchVolumetricsScene() scene.Props {
	sunDir := scene.SunDirectionFromAngles(22, 148)
	nodes := []scene.Node{
		scene.DirectionalLight{
			ID:             "bench-vol-sun",
			Color:          "#ffdfb8",
			Intensity:      2.4,
			Direction:      scene.Vec3(-sunDir.X, -sunDir.Y, -sunDir.Z),
			CastShadow:     true,
			ShadowSize:     1024,
			ShadowCascades: 2,
			ShadowDistance: 36,
			ShadowSoftness: 0.12,
			ShadowBias:     0.0015,
		},
		scene.SpotLight{
			ID:         "bench-vol-spot-warm",
			Position:   scene.Vec3(-4.2, 5.2, 2.5),
			Direction:  scene.Vec3(0.48, -0.78, -0.4),
			Color:      "#ffc078",
			Intensity:  14,
			Range:      18,
			Angle:      0.62,
			Penumbra:   0.65,
			CastShadow: true,
			ShadowSize: 512,
			ShadowBias: 0.002,
		},
		scene.SpotLight{
			ID:         "bench-vol-spot-cool",
			Position:   scene.Vec3(4.2, 5.2, -2.5),
			Direction:  scene.Vec3(-0.48, -0.78, 0.4),
			Color:      "#7eb8ff",
			Intensity:  13,
			Range:      18,
			Angle:      0.62,
			Penumbra:   0.65,
			CastShadow: true,
			ShadowSize: 512,
			ShadowBias: 0.002,
		},
		scene.SpotLight{
			ID:         "bench-vol-spot-crown",
			Position:   scene.Vec3(0, 6.2, -4.8),
			Direction:  scene.Vec3(0, -0.82, 0.57),
			Color:      "#ffe6c4",
			Intensity:  12,
			Range:      20,
			Angle:      0.58,
			Penumbra:   0.7,
			CastShadow: true,
			ShadowSize: 512,
			ShadowBias: 0.002,
		},
		scene.HemisphereLight{
			ID:          "bench-vol-hemi",
			SkyColor:    "#8cb0d4",
			GroundColor: "#1b2229",
			Intensity:   0.42,
		},
		scene.Mesh{
			ID:       "bench-vol-floor",
			Geometry: scene.PlaneGeometry{Width: 32, Height: 32},
			Material: scene.StandardMaterial{
				Color:              "#141c24",
				Roughness:          0.36,
				Metalness:          0.1,
				Clearcoat:          0.55,
				ClearcoatRoughness: 0.12,
			},
			Rotation:      scene.Rotate(-math.Pi/2, 0, 0),
			ReceiveShadow: true,
		},
		scene.Mesh{
			ID:       "bench-vol-altar-core",
			Geometry: scene.SphereGeometry{Radius: 0.85, Segments: 40},
			Material: scene.StandardMaterial{
				Color:               "#6ab4d8",
				Roughness:           0.04,
				Transmission:        0.94,
				Dispersion:          0.75,
				IOR:                 scene.Float(1.58),
				Thickness:           1.2,
				AttenuationDistance: 1.0,
				AttenuationColor:    &[3]float64{0.32, 0.7, 0.94},
				Clearcoat:           0.8,
				ClearcoatRoughness:  0.04,
			},
			Position: scene.Vec3(0, 1.4, 0),
		},
		scene.Mesh{
			ID:       "bench-vol-altar-ring",
			Geometry: scene.TorusGeometry{Radius: 1.35, Tube: 0.08, RadialSegments: 20, TubularSegments: 64},
			Material: scene.StandardMaterial{
				Color:              "#e2b46f",
				Roughness:          0.22,
				Metalness:          0.92,
				Anisotropy:         0.85,
				Clearcoat:          0.4,
				ClearcoatRoughness: 0.08,
			},
			Position:   scene.Vec3(0, 1.4, 0),
			Rotation:   scene.Rotate(0.45, 0.2, 0.25),
			Spin:       scene.Rotate(0.004, 0.008, 0),
			CastShadow: true,
		},
		scene.Mesh{
			ID:       "bench-vol-altar-base",
			Geometry: scene.CylinderGeometry{RadiusTop: 1.1, RadiusBottom: 1.35, Height: 0.45, Segments: 48},
			Material: scene.StandardMaterial{
				Color:              "#27333f",
				Roughness:          0.26,
				Metalness:          0.22,
				Clearcoat:          0.72,
				ClearcoatRoughness: 0.08,
			},
			Position:      scene.Vec3(0, 0.225, 0),
			CastShadow:    true,
			ReceiveShadow: true,
		},
	}

	// 12 colonnade pillars offset by half a bay so the front archway stays open.
	for i := 0; i < 12; i++ {
		angle := (float64(i) + 0.5) / 12.0 * 2 * math.Pi
		px := math.Cos(angle) * 4.8
		pz := math.Sin(angle) * 4.8
		nodes = append(nodes, scene.Mesh{
			ID:       "bench-vol-pillar-" + string(rune('a'+i)),
			Geometry: scene.CylinderGeometry{RadiusTop: 0.34, RadiusBottom: 0.4, Height: 4.8, Segments: 20},
			Material: scene.StandardMaterial{
				Color:     "#46515d",
				Roughness: 0.64,
				Metalness: 0.12,
			},
			Position:      scene.Vec3(px, 2.4, pz),
			CastShadow:    true,
			ReceiveShadow: true,
		})
	}
	nodes = append(nodes, scene.Mesh{
		ID:       "bench-vol-oculus-ring",
		Geometry: scene.TorusGeometry{Radius: 4.8, Tube: 0.3, RadialSegments: 16, TubularSegments: 64},
		Material: scene.StandardMaterial{
			Color:              "#525d69",
			Roughness:          0.42,
			Metalness:          0.35,
			Anisotropy:         0.55,
			Clearcoat:          0.25,
			ClearcoatRoughness: 0.14,
		},
		Position:      scene.Vec3(0, 4.9, 0),
		CastShadow:    true,
		ReceiveShadow: true,
	})

	return scene.Props{
		Width:               1024,
		Height:              600,
		Background:          "#0e1924",
		Responsive:          scene.Bool(true),
		PreferWebGPU:        scene.Bool(true),
		MaxDevicePixelRatio: 1.5,
		MaxPixels:           scene.PostFXMaxPixels720p,
		Controls:            "orbit",
		ControlTarget:       scene.Vec3(0, 2.1, 0),
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 3.8, 12.6),
			FOV:      50,
			Near:     0.1,
			Far:      140,
		},
		Environment: scene.Environment{
			AmbientColor:     "#b8cee4",
			AmbientIntensity: 0.22,
			FogColor:         "#7e96ae",
			FogDensity:       0.014,
			Haze:             &scene.Haze{Density: 0.016, HeightFalloff: 0.14, SunScatter: 0.7},
			Sky:              &scene.Sky{Mode: "physical", SunDirection: sunDir, Turbidity: 7.2, MieCoefficient: 0.014, MieDirectionalG: 0.82},
			AutoExposure:     &scene.AutoExposure{MinExposure: 0.65, MaxExposure: 2.4, Key: 0.22},
		},
		Shadows: scene.Shadows{MaxPixels: scene.ShadowMaxPixels2048},
		PostFX: scene.PostFX{
			MaxPixels: scene.PostFXMaxPixels720p,
			Effects: []scene.PostEffect{
				scene.GTAO{Radius: 5.5, Intensity: 0.78, Bias: 0.01, Slices: 3, Steps: 6, Falloff: 1.4, IndirectStrength: 0.9, BilateralBlur: 1.0},
				scene.GodRays{Intensity: 0.26, Decay: 0.95, Density: 0.85, Samples: 32},
				scene.Bloom{Mode: "mip", Threshold: 0.82, Strength: 0.35, Radius: 10, Scale: 0.5},
				scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.08},
				scene.Vignette{Intensity: 0.4},
			},
		},
		Graph: scene.NewGraph(nodes...),
	}
}
