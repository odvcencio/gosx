package docs

import (
	"fmt"

	"m31labs.dev/gosx/scene"
)

// GeometryZooProgram presents GoSX v0.61.0's physical PBR lobe suite in one
// orbitable composition, plus a five-sphere ladder at the plinth's edge that
// steps one gold metal from mirror-smooth to matte. Alongside the roughness
// ladder, specimens demonstrate dispersive crystal refraction, thin-film
// iridescence, brushed anisotropic metal, soft velvet sheen, and clearcoat
// obsidian under GTAO and ACES post-processing.
func GeometryZooProgram() scene.Props {
	return scene.Props{
		Width:                 1200,
		Height:                760,
		Background:            "#0d161e",
		Responsive:            scene.Bool(true),
		FillHeight:            scene.Bool(true),
		MaxFPS:                60,
		MaxDevicePixelRatio:   1.5,
		MaxPixels:             scene.PostFXMaxPixels720p,
		PreferWebGPU:          scene.Bool(true),
		AdaptiveQuality:       scene.Bool(true),
		AdaptiveTargetFrameMS: 17,
		AdaptiveWarmupFrames:  12,
		AdaptivePostFX:        scene.Bool(true),
		DeferPostFX:           scene.Bool(true),
		Controls:              "orbit",
		AutoRotate:            scene.Bool(true), // gentle turntable keeps the scene alive
		Camera:                cinematicCamera(),
		ControlTarget:         scene.Vec3(-0.75, 1.35, 0),
		Environment: scene.Environment{
			AmbientColor:     "#dce8f2",
			AmbientIntensity: 0.2,
			Sky:              &scene.Sky{Mode: "gradient", TopColor: "#091119", HorizonColor: "#233c4c", BottomColor: "#101b24"},
		},
		Shadows: scene.Shadows{MaxPixels: scene.ShadowMaxPixels2048},
		PostFX:  postFX(),
		Graph:   scene.NewGraph(sceneNodes()...),
	}
}

// cinematicCamera frames the whole material study.
func cinematicCamera() scene.PerspectiveCamera {
	return scene.PerspectiveCamera{
		Position: scene.Vec3(0, 2.95, 9.8),
		FOV:      48,
		Near:     0.1,
		Far:      200,
	}
}

// postFX keeps highlight treatment and contact occlusion within the shared scene pipeline.
func postFX() scene.PostFX {
	return scene.PostFX{
		MaxPixels: scene.PostFXMaxPixels720p,
		Effects: []scene.PostEffect{
			scene.GTAO{
				Radius:           5,
				Intensity:        0.72,
				Bias:             0.01,
				Slices:           3,
				Steps:            6,
				Falloff:          1.2,
				IndirectStrength: 0.9,
				BilateralBlur:    1.0,
			},
			scene.Bloom{Mode: "mip", Threshold: 0.84, Strength: 0.42, Radius: 12, Scale: 0.5},
			scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.15},
			scene.Vignette{Intensity: 0.48},
			scene.ColorGrade{Exposure: 1.02, Contrast: 1.06, Saturation: 1.1},
		},
	}
}

// sceneNodes returns every light and mesh in the scene.
func sceneNodes() []scene.Node {
	nodes := []scene.Node{}
	nodes = append(nodes, lights()...)
	nodes = append(nodes, floor())
	nodes = append(nodes, heroMeshes()...)
	nodes = append(nodes, roughnessLadder()...)
	return nodes
}

// lights adds key, fill, rim, and ambient light.
func lights() []scene.Node {
	return []scene.Node{
		// Key light — warm white directional, primary shadow caster.
		scene.DirectionalLight{
			ID:             "key",
			Color:          "#fff2e0", // warm white, slight amber tint
			Intensity:      1.65,
			Direction:      scene.Vec3(0.5, -1.0, -0.7),
			CastShadow:     true,
			ShadowBias:     -0.001,
			ShadowSize:     2048,
			ShadowCascades: 2,
			ShadowDistance: 18,
			ShadowSoftness: 0.14,
		},
		scene.PointLight{
			ID:        "fill",
			Color:     "#9cc6d4",
			Intensity: 0.75,
			Position:  scene.Vec3(-4.2, 3.2, 2.4),
			Range:     22,
			Decay:     2,
		},
		// Rim light — hot warm point behind the scene, creates silhouette pop and crystal refraction highlights.
		scene.PointLight{
			ID:        "rim",
			Color:     "#ffe3b0", // warm amber-white
			Intensity: 2.4,
			Position:  scene.Vec3(1.2, 4.1, -7.8),
			Range:     28,
			Decay:     2,
		},
		// Hemisphere ambient — cool studio sky, deep slate ground.
		scene.HemisphereLight{
			ID:          "hemi",
			SkyColor:    "#4a6584",
			GroundColor: "#14181e",
			Intensity:   0.45,
		},
	}
}

// floor is a low clearcoat obsidian plinth that anchors the specimens.
func floor() scene.Node {
	return scene.Mesh{
		ID:       "floor",
		Geometry: scene.CylinderGeometry{RadiusTop: 3.8, RadiusBottom: 4, Height: 0.24, Segments: 64},
		Material: scene.StandardMaterial{
			Color:              "#141a21",
			Roughness:          0.33,
			Metalness:          0.08,
			Clearcoat:          0.92,
			ClearcoatRoughness: 0.28,
		},
		Position:      scene.Vec3(0, -0.18, 0),
		ReceiveShadow: true,
	}
}

// heroMeshes showcases GoSX v0.61.0's full physical PBR lobe suite around the
// central refractive crystal and iridescent interference ring.
func heroMeshes() []scene.Node {
	return []scene.Node{
		// Dispersive crystal sphere — Beer-Lambert sapphire absorption + chromatic RGB dispersion.
		scene.Mesh{
			ID:       "crystal-sphere",
			Geometry: scene.SphereGeometry{Radius: 0.9, Segments: 48},
			Material: scene.StandardMaterial{
				Color:               "#6ab4d8",
				Roughness:           0.03,
				Metalness:           0.0,
				Transmission:        0.96,
				Dispersion:          0.9,
				IOR:                 scene.Float(1.62),
				Thickness:           1.25,
				AttenuationDistance: 1.0,
				AttenuationColor:    &[3]float64{0.3, 0.68, 0.92},
				Clearcoat:           0.85,
				ClearcoatRoughness:  0.03,
				SpecularIntensity:   scene.Float(1.0),
			},
			Position: scene.Vec3(0, 1.65, 0.35),
		},
		// Gold & obsidian accent ring offset behind the crystal so refraction bends crisp edges.
		scene.Mesh{
			ID:       "crystal-backdrop-pillar",
			Geometry: scene.CylinderGeometry{RadiusTop: 0.22, RadiusBottom: 0.3, Height: 1.9, Segments: 36},
			Material: scene.StandardMaterial{
				Color:              "#e2b46f",
				Roughness:          0.18,
				Metalness:          0.95,
				Clearcoat:          0.4,
				ClearcoatRoughness: 0.08,
			},
			Position:   scene.Vec3(0.55, 1.25, -1.65),
			CastShadow: true,
		},
		// Iridescent thin-film interference torus orbiting the crystal center.
		scene.Mesh{
			ID:       "iridescent-torus",
			Geometry: scene.TorusGeometry{Radius: 1.84, Tube: 0.12, RadialSegments: 28, TubularSegments: 96},
			Material: scene.StandardMaterial{
				Color:                   "#dce6f0",
				Roughness:               0.14,
				Metalness:               0.76,
				Iridescence:             1.0,
				IridescenceIOR:          scene.Float(1.42),
				IridescenceThicknessMin: scene.Float(180),
				IridescenceThicknessMax: scene.Float(520),
				Clearcoat:               0.5,
				ClearcoatRoughness:      0.06,
			},
			Position:   scene.Vec3(0, 1.72, 0),
			Rotation:   scene.Rotate(0.35, 0.2, 0.48),
			Spin:       scene.Rotate(0.0018, 0.0011, 0),
			CastShadow: true,
		},
		// Clearcoat sapphire lacquer cube — deep base under a crisp glossy coat.
		scene.Mesh{
			ID:       "clearcoat-box",
			Geometry: scene.BoxGeometry{Width: 0.95, Height: 0.95, Depth: 0.95},
			Material: scene.StandardMaterial{
				Color:                "#1d4154",
				Roughness:            0.34,
				Metalness:            0.32,
				Clearcoat:            1.0,
				ClearcoatRoughness:   0.04,
				ClearcoatNormalScale: scene.Float(0.6),
			},
			Position:      scene.Vec3(-1.82, 0.95, -0.68),
			Rotation:      scene.Rotate(0.22, 0.5, 0.12),
			Spin:          scene.Rotate(0.0018, 0.0032, 0),
			CastShadow:    true,
			ReceiveShadow: true,
		},
		// Brushed anisotropic titanium-bronze drum — stretched GGX highlights along tangent frame.
		scene.Mesh{
			ID:       "anisotropic-drum",
			Geometry: scene.CylinderGeometry{RadiusTop: 0.52, RadiusBottom: 0.52, Height: 1.25, Segments: 48},
			Material: scene.StandardMaterial{
				Color:              "#cfd9e4",
				Roughness:          0.22,
				Metalness:          0.96,
				Anisotropy:         0.92,
				AnisotropyRotation: 0.35,
				Clearcoat:          0.18,
				ClearcoatRoughness: 0.12,
			},
			Position:      scene.Vec3(1.85, 0.72, 0.35),
			Rotation:      scene.Rotate(0.14, 0.35, -0.12),
			Spin:          scene.Rotate(0, 0.0024, 0),
			CastShadow:    true,
			ReceiveShadow: true,
		},
		// Brushed anisotropic copper pyramid.
		scene.Mesh{
			ID:       "copper-pyramid",
			Geometry: scene.PyramidGeometry{Width: 1.0, Height: 1.4, Depth: 1.0},
			Material: scene.StandardMaterial{
				Color:              "#c98058",
				Roughness:          0.28,
				Metalness:          0.9,
				Anisotropy:         0.72,
				AnisotropyRotation: 1.1,
			},
			Position:   scene.Vec3(1.45, 0.78, -1.38),
			Rotation:   scene.Rotate(0, 0.4, 0),
			Spin:       scene.Rotate(0, 0.0026, 0),
			CastShadow: true,
		},
		// Iridescent pearl sphere floating upper-left.
		scene.Mesh{
			ID:       "pearl-sphere",
			Geometry: scene.SphereGeometry{Radius: 0.5, Segments: 36},
			Material: scene.StandardMaterial{
				Color:                   "#263340",
				Roughness:               0.16,
				Metalness:               0.35,
				Iridescence:             0.95,
				IridescenceIOR:          scene.Float(1.38),
				IridescenceThicknessMin: scene.Float(220),
				IridescenceThicknessMax: scene.Float(580),
				Clearcoat:               0.6,
				ClearcoatRoughness:      0.08,
			},
			Position:   scene.Vec3(-1.12, 2.75, -1.4),
			CastShadow: true,
		},
		// Soft velvet sheen sphere — Charlie/Estevez-Kulla grazing fabric lobe.
		scene.Mesh{
			ID:       "velvet-sphere",
			Geometry: scene.SphereGeometry{Radius: 0.62, Segments: 40},
			Material: scene.StandardMaterial{
				Color:          "#5c2747",
				Roughness:      0.88,
				Metalness:      0.0,
				Sheen:          1.0,
				SheenColor:     &[3]float64{0.96, 0.68, 0.84},
				SheenRoughness: scene.Float(0.36),
			},
			Position:   scene.Vec3(2.28, 2.28, -0.95),
			CastShadow: true,
		},
		// Matte stone reference sphere.
		scene.Mesh{
			ID:         "stone-sphere",
			Geometry:   scene.SphereGeometry{Radius: 0.52, Segments: 32},
			Material:   scene.StandardMaterial{Color: "#8f8c84", Roughness: 0.86, Metalness: 0.02},
			Position:   scene.Vec3(-2.35, 0.56, 0.65),
			CastShadow: true,
		},
	}
}

// roughnessLadder is five spheres of one gold metal whose roughness steps from
// 0.06 to 0.9, laid along the plinth's front edge. Only roughness changes, so
// the highlight is the whole lesson.
func roughnessLadder() []scene.Node {
	roughness := []float64{0.06, 0.2, 0.38, 0.62, 0.9}
	nodes := make([]scene.Node, 0, len(roughness))
	for i, r := range roughness {
		nodes = append(nodes, scene.Mesh{
			ID:         fmt.Sprintf("ladder-%d", i),
			Geometry:   scene.SphereGeometry{Radius: 0.2, Segments: 32},
			Material:   scene.StandardMaterial{Color: "#e2b46f", Roughness: r, Metalness: 1},
			Position:   scene.Vec3(-1.2+0.6*float64(i), 0.16, 2.55),
			CastShadow: true,
		})
	}
	return nodes
}
