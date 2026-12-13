// Package docs provides the Lodestar Meridian showcase at /demos/orrery.
//
// The Lodestar Meridian is a clockwork star-system engine: a levitating
// lodestone heart, three armillary armatures, three planets riding keyframed
// circular orbits, and a dark transit moon whose mid-transit alignment fires
// the heart flare. Every moving part is declared with shipped Scene3D
// animation primitives (graph AnimationClip channels and Mesh.MaterialAnims),
// so the choreography is data on the wire rather than bespoke JavaScript.
package docs

import (
	"math"

	"m31labs.dev/gosx/scene"
)

const (
	orreryNodeBudget = 18
	// orreryExpandedVertexBudget bounds the renderer-facing expanded geometry,
	// measured the same way as the Blackglass Coast budget (instanced meshes
	// count their geometry once).
	orreryExpandedVertexBudget = 45000
	orreryStarCount            = 220
	orreryMaxPixels            = scene.PostFXMaxPixels720p

	// The demonstration cycle. Planet orbital periods (6 s, 8 s, 12 s) divide
	// the cycle, and every keyframe track starts and ends on the same pose, so
	// the choreography loops without a pop whether the runtime loops the clip
	// or holds its final frame.
	orreryCycleSeconds = 24.0

	// Every armature sweeps a spherical shell around the heart. Leave room
	// between shells for the full planet diameter and the inward deviation
	// of each linearly interpolated chord.
	orreryHeartY          = 4.32
	orreryCinderRadius    = 2.05
	orreryPorcelainRadius = 2.73
	orreryVerdigrisRadius = 3.49
	orreryMoonRadius      = 1.33
	orreryTransitMid      = 13.2
	orreryCameraY         = 6.65
	orreryCameraZ         = 12.8
)

// LodestarMeridianProgram builds the bounded, deterministic, asset-free
// Scene3D program behind /demos/orrery.
func LodestarMeridianProgram() scene.Props {
	return scene.Props{
		Width: 1280, Height: 720,
		Label:      "Lodestar Meridian — clockwork star-system engine",
		AriaLabel:  "Lodestar Meridian, a clockwork orrery with a glowing heart, three spinning armatures, three orbiting planets, and a transit moon that triggers a flare",
		Background: "#050d18", Controls: "orbit", AutoRotate: scene.Bool(false), Responsive: scene.Bool(true), FillHeight: scene.Bool(true),
		PreferWebGPU: scene.Bool(true), CanvasAlpha: scene.Bool(false),
		UnsupportedMessage: "Interactive 3D is unavailable in this browser. The Lodestar Meridian explanation and source links remain available beside the canvas.",
		Stats:              scene.Bool(true),
		ControlTarget:      scene.Vec3(0, 3.22, 0), ControlMinDistance: 8.5, ControlMaxDistance: 20,
		MaxFPS: 60, MaxDevicePixelRatio: 1.5, MaxPixels: orreryMaxPixels,
		AdaptiveQuality: scene.Bool(true), AdaptiveTargetFrameMS: 16.7, AdaptiveWarmupFrames: 18, AdaptivePostFX: scene.Bool(true),
		Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, orreryCameraY, orreryCameraZ), FOV: 45, Near: 0.1, Far: 90},
		Environment: scene.Environment{
			AmbientColor: "#adc5cf", AmbientIntensity: 0.38,
			FogColor: "#050d18", FogDensity: 0.012,
			Sky: &scene.Sky{Mode: "gradient", TopColor: "#030610", HorizonColor: "#0b1323", BottomColor: "#030510"},
			// The transit flare brightens the whole frame for a second; auto
			// exposure eases the exposure down and back, as an eye would.
			AutoExposure: &scene.AutoExposure{MinExposure: 0.75, MaxExposure: 1, Key: 0.14, SpeedUp: 1.5, SpeedDown: 2.5},
		},
		// Motion blur streaks the planets along their orbits, and TAA (last)
		// keeps the thin armatures unbroken as they turn.
		PostFX: scene.PostFX{MaxPixels: orreryMaxPixels, Effects: []scene.PostEffect{
			scene.MotionBlur{Strength: 0.35},
			scene.Bloom{Mode: "mip", Threshold: 0.98, Strength: 0.16, Radius: 10, Scale: 0.5},
			scene.Tonemap{Mode: scene.TonemapACES, Exposure: 0.83},
			scene.Vignette{Intensity: 0.16},
			scene.TAA{HistoryWeight: 0.9, ClampGamma: 1.25},
		}},
		// Rung 0 runs motion blur and TAA; the governor sheds them first, then
		// every post effect, when a slower device misses the frame target.
		QualityLadder: []scene.QualityRung{
			{Name: "full", PostEffects: []string{"motionBlur", "bloom", "toneMapping", "vignette", "taa"}},
			{Name: "lite", PostEffects: []string{"bloom", "toneMapping", "vignette"}},
			{Name: "raw"},
		},
		Shadows: scene.Shadows{MaxPixels: scene.ShadowMaxPixels1024},
		Graph:   scene.NewGraph(orreryNodes()...),
	}
}

// orreryNodes declares the whole world in a fixed order. The order is part of
// the demo contract: graph animation channels address targets by node index,
// so reordering this list would silently retarget the choreography. The
// builder resolves indices by stable node ID instead of hardcoding numbers.
func orreryNodes() []scene.Node {
	iron := scene.StandardMaterial{Color: "#35434e", Roughness: 0.5, Metalness: 0.32, Clearcoat: 0.2, Wireframe: scene.Bool(false)}
	brass := scene.StandardMaterial{Color: "#d8ae70", Roughness: 0.42, Metalness: 0.38, Clearcoat: 0.28, Wireframe: scene.Bool(false)}
	glassArmature := scene.StandardMaterial{Color: "#828bb7", Roughness: 0.38, Metalness: 0.3, Clearcoat: 0.42, Wireframe: scene.Bool(false)}
	copper := scene.StandardMaterial{Color: "#cf825b", Roughness: 0.42, Metalness: 0.4, Clearcoat: 0.28, Wireframe: scene.Bool(false)}
	porcelain := scene.StandardMaterial{Color: "#e8e6df", Roughness: 0.5, Metalness: 0.05, Clearcoat: 0.3, Wireframe: scene.Bool(false)}
	verdigris := scene.StandardMaterial{Color: "#5da58f", Roughness: 0.55, Metalness: 0.35, Clearcoat: 0.3, Wireframe: scene.Bool(false)}
	darkmoon := scene.StandardMaterial{Color: "#343045", Roughness: 0.56, Metalness: 0.2, Wireframe: scene.Bool(false)}

	nodes := []scene.Node{
		scene.DirectionalLight{
			ID: "orrery-key", Color: "#fff1db", Intensity: 1.7,
			Direction: scene.Vec3(-0.5, -1, -0.42), CastShadow: true, ShadowBias: -0.001, ShadowSize: 1024, ShadowSoftness: 0.1,
		},
		scene.PointLight{
			ID: "orrery-heart-light", Color: "#ccb9ff", Intensity: 1.8,
			Position: scene.Vec3(0, orreryHeartY, 0), Range: 16, Decay: 2,
		},
		scene.HemisphereLight{
			ID: "orrery-horizon", SkyColor: "#6680a0", GroundColor: "#28313b", Intensity: 0.45,
		},

		// The iron dial receives the moving shadows of the armatures.
		scene.Mesh{
			ID: "orrery-dais-base", Geometry: scene.CylinderGeometry{RadiusTop: 2.98, RadiusBottom: 3.25, Height: 0.5, Segments: 48},
			Material: iron, Position: scene.Vec3(0, 0.25, 0), CastShadow: true, ReceiveShadow: true,
		},
		scene.Mesh{
			ID: "orrery-dais-step", Geometry: scene.CylinderGeometry{RadiusTop: 2.48, RadiusBottom: 2.68, Height: 0.32, Segments: 48},
			Material: iron, Position: scene.Vec3(0, 0.66, 0), CastShadow: true, ReceiveShadow: true,
		},
		scene.Mesh{
			ID:       "orrery-ecliptic-ring",
			Geometry: scene.TorusGeometry{Radius: 3.82, Tube: 0.045, RadialSegments: 128, TubularSegments: 12},
			Material: brass,
			Position: scene.Vec3(0, orreryHeartY, 0), Rotation: scene.Rotate(0.52, 0, -0.16),
			CastShadow: true, ReceiveShadow: true,
		},

		// The lodestone heart and its halo. Their emissive uniforms are the
		// ignition ramp and the mid-transit flare; see orreryHeartEmissiveAnim
		// and orreryHaloEmissiveAnim below.
		scene.Mesh{
			ID:            "orrery-heart",
			Geometry:      scene.SphereGeometry{Radius: 0.62, Segments: 36},
			Material:      scene.StandardMaterial{Color: "#8773bf", Roughness: 0.38, Metalness: 0.22, Clearcoat: 0.45, Emissive: 0.35, Wireframe: scene.Bool(false)},
			Position:      scene.Vec3(0, orreryHeartY, 0),
			CastShadow:    true,
			MaterialAnims: []scene.MaterialUniformAnim{orreryHeartEmissiveAnim()},
		},
		scene.Mesh{
			ID:       "orrery-heart-halo",
			Geometry: scene.TorusGeometry{Radius: 0.95, Tube: 0.035, RadialSegments: 72, TubularSegments: 8},
			Material: scene.StandardMaterial{Color: "#554d7d", Roughness: 0.42, Metalness: 0.2, Emissive: 0.24, Wireframe: scene.Bool(false)},
			Position: scene.Vec3(0, orreryHeartY, 0), Rotation: scene.Rotate(math.Pi/2.6, 0.2, 0),
			CastShadow:    true,
			MaterialAnims: []scene.MaterialUniformAnim{orreryHaloEmissiveAnim()},
		},

		// Armillary armatures: three glass-dark rings tilted around the heart,
		// each turning slowly about its own symmetry axis. Constant procedural
		// spin reads as clockwork; the phase-specific storytelling stays in the
		// keyframe tracks.
		scene.Mesh{
			ID:       "orrery-armillary-alpha",
			Geometry: scene.TorusGeometry{Radius: 1.72, Tube: 0.05, RadialSegments: 96, TubularSegments: 10},
			Material: glassArmature,
			Position: scene.Vec3(0, orreryHeartY, 0), Rotation: scene.Rotate(math.Pi/3.1, 0.35, 0),
			Spin:       scene.Rotate(0, 0.24, 0),
			CastShadow: true,
		},
		scene.Mesh{
			ID:       "orrery-armillary-beta",
			Geometry: scene.TorusGeometry{Radius: 2.36, Tube: 0.045, RadialSegments: 96, TubularSegments: 10},
			Material: glassArmature,
			Position: scene.Vec3(0, orreryHeartY, 0), Rotation: scene.Rotate(-math.Pi/2.6, -0.5, math.Pi/5),
			Spin:       scene.Rotate(-0.02, -0.19, 0.03),
			CastShadow: true,
		},
		scene.Mesh{
			ID:       "orrery-armillary-gamma",
			Geometry: scene.TorusGeometry{Radius: 3.11, Tube: 0.04, RadialSegments: 96, TubularSegments: 10},
			Material: brass,
			Position: scene.Vec3(0, orreryHeartY, 0), Rotation: scene.Rotate(math.Pi/4.2, 1.05, -math.Pi/7),
			Spin:       scene.Rotate(0.02, 0.14, -0.02),
			CastShadow: true,
		},

		// The procession: three planets riding the ecliptic circles. Their
		// translation channels are generated from closed-form circular keys.
		scene.Mesh{
			ID: "orrery-planet-cinder", Geometry: scene.SphereGeometry{Radius: 0.17, Segments: 20},
			Material: copper, Position: scene.Vec3(orreryCinderRadius, orreryHeartY, 0), CastShadow: true,
		},
		scene.Mesh{
			ID: "orrery-planet-porcelain", Geometry: scene.SphereGeometry{Radius: 0.23, Segments: 20},
			Material: porcelain, Position: scene.Vec3(-orreryPorcelainRadius, orreryHeartY, 0), CastShadow: true,
		},
		scene.Mesh{
			ID: "orrery-planet-verdigris", Geometry: scene.SphereGeometry{Radius: 0.2, Segments: 20},
			Material: verdigris, Position: scene.Vec3(0, orreryHeartY, orreryVerdigrisRadius), CastShadow: true,
		},

		// The moon orbits between the halo and the innermost armature.
		scene.Mesh{
			ID: "orrery-transit-moon", Geometry: scene.SphereGeometry{Radius: 0.24, Segments: 20},
			Material: darkmoon, Position: orreryMoonPosition(0), CastShadow: true,
		},

		// Depth layer: a seeded, deterministic star dome. Fixed LCG seed, no
		// textures, no assets.
		orreryStars(),
		orreryDial(brass),
	}

	nodes = append(nodes, orreryProcessionClip(indexOfOrreryNode(nodes)))
	if len(nodes) > orreryNodeBudget {
		panic("lodestar meridian exceeds its scene node budget")
	}
	return nodes
}

// Each long brass mark denotes one second of the procession. All 96
// divisions share one box geometry, with longer hands at the quarters.
func orreryDial(brass scene.StandardMaterial) scene.InstancedMesh {
	const ticks = 96
	dial := scene.InstancedMesh{
		ID: "orrery-dial", Count: ticks, Material: brass, ReceiveShadow: true,
		Geometry:  scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
		Positions: make([]scene.Vector3, ticks), Rotations: make([]scene.Euler, ticks), Scales: make([]scene.Vector3, ticks),
	}
	for i := range dial.Positions {
		width, length := 0.032, 0.14
		switch {
		case i%24 == 0:
			width, length = 0.074, 0.78
		case i%4 == 0:
			width, length = 0.056, 0.39
		}
		a := 2 * math.Pi * float64(i) / ticks
		r := 2.39 - length/2
		dial.Positions[i] = scene.Vec3(r*math.Sin(a), 0.84, r*math.Cos(a))
		dial.Rotations[i] = scene.Rotate(0, a, 0)
		dial.Scales[i] = scene.Vec3(width, 0.04, length)
	}
	return dial
}

// orreryProcessionClip declares the four transform channels of the
// demonstration cycle: three planetary processions and the transit crossing.
func orreryProcessionClip(indexOf func(string) int) scene.AnimationClip {
	return scene.AnimationClip{
		Name:     "meridian-procession",
		Duration: orreryCycleSeconds,
		Channels: []scene.AnimationChannel{
			orreryPlanetChannel("orrery-planet-cinder", indexOf, orreryOrbitSpec{
				Radius: orreryCinderRadius, PeriodSeconds: 6, SamplesPerRevolution: 16, Phase: 0,
			}, scene.Vec3(orreryCinderRadius, orreryHeartY, 0)),
			orreryPlanetChannel("orrery-planet-porcelain", indexOf, orreryOrbitSpec{
				Radius: orreryPorcelainRadius, PeriodSeconds: 8, SamplesPerRevolution: 16, Phase: math.Pi / 3,
			}, scene.Vec3(-orreryPorcelainRadius, orreryHeartY, 0)),
			orreryPlanetChannel("orrery-planet-verdigris", indexOf, orreryOrbitSpec{
				Radius: orreryVerdigrisRadius, PeriodSeconds: 12, SamplesPerRevolution: 20, Phase: 2 * math.Pi / 3,
			}, scene.Vec3(0, orreryHeartY, orreryVerdigrisRadius)),
			orreryTransitChannel(indexOf("orrery-transit-moon")),
		},
	}
}

type orreryOrbitSpec struct {
	Radius               float64
	PeriodSeconds        float64 // must divide orreryCycleSeconds exactly
	SamplesPerRevolution int
	Phase                float64 // radians at t=0
}

// orreryPlanetChannel samples one closed circular orbit across the full
// demonstration cycle. The first and last keys carry the same pose, so the
// track loops seamlessly; periods divide the cycle, so revolutions close.
//
// Channel translation values are composed by the shared runtime as offsets
// from the node's AUTHORED pose (see AnimationChannel docs), so every key here
// stores orbitPoint(t) − park: the rendered planet rides the declared circle
// exactly, whatever pose the node authors, and the loop closes bit-exactly.
func orreryPlanetChannel(nodeID string, indexOf func(string) int, spec orreryOrbitSpec, park scene.Vector3) scene.AnimationChannel {
	revolutions := orreryCycleSeconds / spec.PeriodSeconds
	keys := int(revolutions) * spec.SamplesPerRevolution
	times := make([]float64, keys+1)
	values := make([]float64, 3*(keys+1))
	for i := 0; i <= keys; i++ {
		if i == keys {
			// Close the loop bit-exactly: the final key reuses the opening
			// pose instead of recomputing it through trigonometry.
			times[i] = orreryCycleSeconds
			copy(values[3*i:], values[0:3])
			continue
		}
		t := orreryCycleSeconds * float64(i) / float64(keys)
		theta := spec.Phase + 2*math.Pi*float64(i)/float64(keys)*revolutions
		times[i] = t
		values[3*i] = spec.Radius*math.Cos(theta) - park.X
		values[3*i+1] = orreryHeartY - park.Y
		values[3*i+2] = spec.Radius*math.Sin(theta) - park.Z
	}
	return scene.AnimationChannel{
		TargetNode: indexOf(nodeID), Property: "translation", Interpolation: "LINEAR",
		Times: times, Values: values,
	}
}

// The moon moves in a plane containing the initial eye-to-heart ray. Its
// angular speed peaks at transit and stays positive throughout the loop.
func orreryMoonPosition(t float64) scene.Vector3 {
	phase := 2 * math.Pi * (t - orreryTransitMid) / orreryCycleSeconds
	angle := phase + 0.9*math.Sin(phase)
	inclination := math.Atan2(orreryCameraY-orreryHeartY, orreryCameraZ)
	r := orreryMoonRadius * math.Cos(angle)
	return scene.Vec3(orreryMoonRadius*math.Sin(angle), orreryHeartY+r*math.Sin(inclination), r*math.Cos(inclination))
}

func orreryTransitChannel(target int) scene.AnimationChannel {
	// A 0.3 s cadence puts the 13.2 s flare on an exact key.
	const steps = 80
	origin := orreryMoonPosition(0)
	times := make([]float64, steps+1)
	values := make([]float64, 3*(steps+1))
	for i := 0; i < steps; i++ {
		times[i] = orreryCycleSeconds * float64(i) / steps
		p := orreryMoonPosition(times[i])
		values[3*i], values[3*i+1], values[3*i+2] = p.X-origin.X, p.Y-origin.Y, p.Z-origin.Z
	}
	times[steps] = orreryCycleSeconds
	return scene.AnimationChannel{
		TargetNode: target, Property: "translation", Interpolation: "LINEAR",
		Times: times, Values: values,
	}
}

// orreryHeartEmissiveAnim ramps the heart from banked embers to cruise
// brightness during ignition, then flares at mid-transit. First and last
// values match so the material track loops cleanly.
func orreryHeartEmissiveAnim() scene.MaterialUniformAnim {
	return scene.MaterialUniformAnim{
		Uniform: "emissive", Arity: 1, Interp: "LINEAR",
		Times:  []float64{0, 3, 12.9, orreryTransitMid, 13.9, orreryCycleSeconds},
		Values: []float64{0.12, 1.85, 1.85, 3.4, 1.85, 0.12},
		Loop:   true, Duration: orreryCycleSeconds,
	}
}

// orreryHaloEmissiveAnim pulses the halo ring on the transit beat only.
func orreryHaloEmissiveAnim() scene.MaterialUniformAnim {
	return scene.MaterialUniformAnim{
		Uniform: "emissive", Arity: 1, Interp: "LINEAR",
		Times:  []float64{0, 12.6, orreryTransitMid, 14.3, orreryCycleSeconds},
		Values: []float64{0.06, 0.06, 1.7, 0.06, 0.06},
		Loop:   true, Duration: orreryCycleSeconds,
	}
}

// orreryStars builds the seeded background dome: 220 glow points scattered on
// a shell between radius 26 and 40, kept above the observatory floor line.
// A fixed-split LCG makes the field byte-for-byte reproducible.
func orreryStars() scene.Points {
	const (
		count      = orreryStarCount
		innerR     = 26.0
		shellDepth = 14.0
	)
	state := uint64(20260822)
	next := func() float64 {
		state = state*6364136223846793005 + 1442695040888963407
		return float64(state>>33) / float64(uint64(1)<<31)
	}
	positions := make([]scene.Vector3, 0, count)
	for len(positions) < count {
		x := next()*2 - 1
		y := next()*1.12 - 0.06
		z := next()*2 - 1
		length := math.Sqrt(x*x + y*y + z*z)
		if length < 0.2 || length > 1 {
			continue
		}
		radius := innerR + shellDepth*next()
		positions = append(positions, scene.Vec3(
			x/length*radius,
			y/length*radius,
			z/length*radius,
		))
	}
	return scene.Points{
		ID: "orrery-starfield", Count: len(positions), Positions: positions,
		Color: "#dfe4f5", Style: scene.PointStyleGlow, Size: 0.9,
		Opacity: 0.9, BlendMode: scene.BlendAdditive, Attenuation: true,
		MaxPixelSize: 2,
	}
}

// indexOfOrreryNode resolves a stable mesh ID to its graph index. Animation
// channels address nodes positionally; resolving through IDs keeps the
// declaration honest if the list ever grows.
func indexOfOrreryNode(nodes []scene.Node) func(string) int {
	index := make(map[string]int, len(nodes))
	for i, node := range nodes {
		if mesh, ok := node.(scene.Mesh); ok && mesh.ID != "" {
			index[mesh.ID] = i
		}
	}
	return func(id string) int {
		if i, ok := index[id]; ok {
			return i
		}
		panic("lodestar meridian: unknown animation target " + id)
	}
}
