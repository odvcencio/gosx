package docs

import (
	"fmt"
	"time"

	"m31labs.dev/gosx/examples/gosx-docs/app/demos/scene3d-bench/museumlighting"
	"m31labs.dev/gosx/motion"
	"m31labs.dev/gosx/scene"
)

const (
	museumAssets  = "/models/scene3d-bench/"
	museumTerrain = museumAssets + "desert-terrain.glb"
	museumFossils = museumAssets + "museum-fossils.glb"
)

type galleryCameraKey struct {
	at         time.Duration
	x, y, z    float64
	pitch, yaw float64
}

var galleryCamera = []galleryCameraKey{
	{0, 3.4, 1.88, 13.4, .045, .25},
	{4 * time.Second, .18, 1.78, 2.9, .015, .04},
	{8 * time.Second, .32, 1.70, -4.8, .025, .10},
	{12 * time.Second, 2.35, 1.67, -7.2, .035, .63},
}

// addMuseumStressLights layers ceiling spots and low accent lights across the
// gallery. Each overlaps nearby fixtures and keeps its own finite range.
func addMuseumStressLights(props *scene.Props) {
	colors := [...]string{"#ffd9b2", "#b7ceff", "#ffc382"}
	for row := range 8 {
		for col := range 12 {
			x, z := -5.72+float64(col)*1.04, -1.18-float64(row)*1.59
			props.Graph.Nodes = append(props.Graph.Nodes, scene.SpotLight{
				ID: fmt.Sprintf("gallery-spot-%02d-%02d", row, col), Position: scene.Vec3(x, 4.36, z),
				Direction: scene.Vec3(-x*.065, -1, -.13), Color: colors[(row+col)%len(colors)],
				Intensity: 1.35, Range: 5.1, Angle: .60, Penumbra: .72,
			})
		}
	}
	for row := range 6 {
		for col := range 12 {
			x, z := -6.15+float64(col)*1.12, -1.85-float64(row)*1.94
			y := .55 + float64((col+row)%3)*.48
			props.Graph.Nodes = append(props.Graph.Nodes, scene.PointLight{
				ID: fmt.Sprintf("gallery-accent-%02d-%02d", row, col), Position: scene.Vec3(x, y, z),
				Color: colors[(2*row+col)%len(colors)], Intensity: .18, Range: 1.65,
			})
		}
	}
}

// addMuseumMotion places thin moving metalwork in front of the fossil and the
// rear wall fins so their depth and silhouettes change independently.
func addMuseumMotion(props *scene.Props) {
	brass := scene.StandardMaterial{Color: "#f2bf60", Metalness: .58, Roughness: .32}
	steel := scene.StandardMaterial{Color: "#bad4da", Metalness: .43, Roughness: .36}
	props.Graph.Nodes = append(props.Graph.Nodes,
		scene.Mesh{
			ID: "orbit-outer-ring", Position: scene.Vec3(-1.12, 2.17, -9.62), Material: brass,
			Geometry: scene.TorusGeometry{Radius: .93, Tube: .035, RadialSegments: 12, TubularSegments: 96},
			Rotation: scene.Rotate(.21, -.35, 0), Spin: scene.Rotate(.61, 1.18, .24), ReceiveShadow: true,
		},
		scene.Mesh{
			ID: "orbit-inner-ring", Position: scene.Vec3(-1.12, 2.17, -9.62), Material: steel,
			Geometry: scene.TorusGeometry{Radius: .66, Tube: .026, RadialSegments: 10, TubularSegments: 72},
			Rotation: scene.Rotate(-.72, .33, 0), Spin: scene.Rotate(-.92, .68, .37), ReceiveShadow: true,
		},
		scene.Mesh{
			ID: "orbit-pointer", Position: scene.Vec3(-1.12, 2.17, -9.62), Material: brass,
			Geometry: scene.BoxGeometry{Width: 1.23, Height: .048, Depth: .048},
			Rotation: scene.Rotate(.11, 0, .64), Spin: scene.Rotate(.35, -.58, 1.86), ReceiveShadow: true,
		},
		scene.Mesh{
			ID: "pendulum-ring", Position: scene.Vec3(-1.75, 1.85, -5.63), Material: brass,
			Geometry: scene.TorusGeometry{Radius: .46, Tube: .045, RadialSegments: 12, TubularSegments: 56},
			Drift:    scene.Vec3(.52, .16, .12), DriftSpeed: 2.4, DriftPhase: .4,
			Spin: scene.Rotate(.67, 1.75, .45), ReceiveShadow: true,
		},
	)
}

func galleryTimeline() *scene.Timeline {
	plan := scene.NewTimeline("daylight-interior")
	ease := motion.Ease{Kind: motion.EaseInOutPow, Args: []float64{2}}
	for i := 1; i < len(galleryCamera); i++ {
		from, to := galleryCamera[i-1], galleryCamera[i]
		tween := func(property string, a, b float64) scene.Tween {
			return scene.Tween{Camera: true, Property: property, From: a, To: b, Duration: to.at - from.at, Ease: ease}
		}
		plan.At(from.at,
			tween("x", from.x, to.x), tween("y", from.y, to.y), tween("z", from.z, to.z),
			tween("rotationX", from.pitch, to.pitch), tween("rotationY", from.yaw, to.yaw),
		)
	}
	return plan
}

// benchDaylightScene uses one sun for the desert and the roof opening. The
// interior's cool fill and amber spot separate the fossil from its rock bed.
func benchDaylightScene() scene.Props {
	sandstone := scene.StandardMaterial{Color: "#eac7a0", Texture: museumAssets + "sandstone.jpg",
		NormalMap: museumAssets + "sandstone-normal.png", NormalScale: scene.Float(.53), Roughness: .84}
	plaster := scene.StandardMaterial{Color: "#c2af99", Roughness: .78}
	bronze := scene.StandardMaterial{Color: "#8c674c", Metalness: .64, Roughness: .34}
	dark := scene.StandardMaterial{Color: "#283134", Roughness: .66, Metalness: .14}
	floor := scene.StandardMaterial{Color: "#aa8f78", Roughness: .45, Metalness: .08}
	path := scene.StandardMaterial{Color: "#b88f6f", Roughness: .93}
	plinth := scene.StandardMaterial{Color: "#423b36", Roughness: .68}
	cabinet := scene.StandardMaterial{Color: "#544135", Roughness: .70, Clearcoat: .18}
	fixture := scene.StandardMaterial{Color: "#fff0d0", Emissive: 3.2, EmissiveColor: &[3]float64{1, .72, .48}}
	box := func(id string, material scene.Material, x, y, z, width, height, depth float64) scene.Mesh {
		return scene.Mesh{ID: id, Material: material, Position: scene.Vec3(x, y, z),
			Geometry: scene.BoxGeometry{Width: width, Height: height, Depth: depth}, CastShadow: true, ReceiveShadow: true}
	}
	sun := scene.SunDirectionFromAngles(44, 142)
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "desert-sun", Color: "#ffca99", Intensity: 4.2,
			Direction: scene.Vec3(-sun.X, -sun.Y, -sun.Z), CastShadow: true, ShadowSize: 1536,
			ShadowCascades: 3, ShadowDistance: 32, ShadowBias: .002, ShadowSoftness: .065},
		scene.Model{ID: "desert-landscape", Src: museumTerrain, ReceiveShadow: true},
		box("walkway", path, 0, -.10, 9.7, 5.9, .19, 19.4),
		box("approach-left", sandstone, -6.35, .18, 5.4, 5.4, .63, .55),
		box("approach-right", sandstone, 6.35, .18, 4.2, 5.4, .63, .55),
		box("gallery-floor", floor, 0, -.18, -7, 14, .34, 14),
		box("facade-left", sandstone, -4.25, 2.75, 0, 5.5, 5.5, .50),
		box("facade-right", sandstone, 4.25, 2.75, 0, 5.5, 5.5, .50),
		box("entry-lintel", sandstone, 0, 4.55, 0, 3, 1.9, .50),
		box("museum-sign-panel", dark, -4.53, 4.0625, .28, 3.96, 1, .055),
		box("entry-jamb-left", bronze, -1.46, 1.80, .28, .12, 3.6, .25),
		box("entry-jamb-right", bronze, 1.46, 1.80, .28, .12, 3.6, .25),
		box("entry-canopy", dark, 0, 3.67, .84, 4.35, .19, 2.0),
		box("entry-lamp", fixture, 0, 3.54, .46, 2.9, .04, .12),
		box("gallery-west", plaster, -6.86, 2.75, -7, .28, 5.5, 14),
		box("gallery-east", sandstone, 6.86, 2.75, -7, .28, 5.5, 14),
		box("gallery-rear", dark, 0, 2.75, -13.9, 14, 5.5, .28),
		box("gallery-ceiling-trim", bronze, -6.67, 5.27, -7, .17, .14, 14),
		// Four roof sections frame a slot that throws sunlight across the walk.
		box("roof-front", plaster, 0, 5.47, -1.65, 14, .34, 3.3),
		box("roof-rear", plaster, 0, 5.47, -9.5, 14, .34, 9),
		box("roof-west", plaster, -4.1, 5.47, -4.15, 5.8, .34, 1.7),
		box("roof-east", plaster, 4.1, 5.47, -4.15, 5.8, .34, 1.7),
		box("exhibit-wall", dark, 0, 2.35, -13.5, 8.2, 4.7, .12),
		box("exhibit-plinth", plinth, 0, .46, -10.71, 3.92, .92, 2.0),
		box("exhibit-plinth-edge", bronze, 0, .926, -10.71, 3.93, .065, 2.01),
		box("exhibit-track", dark, 0, 4.97, -8.92, 4.7, .08, .18),
		box("exhibit-lamp", fixture, .3, 4.91, -8.92, 2.35, .04, .13),
		box("left-display-case", cabinet, -4.66, .60, -7.21, 2.20, 1.20, 2.45),
		box("left-display-top", bronze, -4.66, 1.21, -7.21, 2.20, .07, 2.45),
		box("right-display-case", cabinet, 4.96, .58, -11.51, 1.45, 1.16, 2.35),
		box("right-display-top", bronze, 4.96, 1.18, -11.51, 1.45, .07, 2.35),
		scene.Model{ID: "ammonite-display", Src: museumFossils, Position: scene.Vec3(0, 0, -10.87), CastShadow: true, ReceiveShadow: true},
		scene.SpotLight{ID: "exhibit-key", Position: scene.Vec3(2.15, 4.72, -8.16), Direction: scene.Vec3(-2.15, -2.64, -2.09),
			Color: "#ffd5a1", Intensity: 23, Range: 10.5, Angle: .66, Penumbra: .62, CastShadow: true, ShadowSize: 1024, ShadowBias: .0016},
		scene.SpotLight{ID: "exhibit-rim", Position: scene.Vec3(-2.23, 4.32, -10.81), Direction: scene.Vec3(2.2, -2.0, .45),
			Color: "#ffc377", Intensity: 15, Range: 5.5, Angle: .70, Penumbra: .85},
		scene.PointLight{ID: "exhibit-fill", Position: scene.Vec3(-3.21, 2.76, -8.93), Color: "#91bdff", Intensity: 11, Range: 9},
		scene.PointLight{ID: "entry-bounce", Position: scene.Vec3(0, 2.65, -1.65), Color: "#ffe0b1", Intensity: 8, Range: 7},
		scene.PointLight{ID: "roof-bounce", Position: scene.Vec3(.85, 4.20, -4.18), Color: "#b4d0ff", Intensity: 10, Range: 7},
	}
	for i := 0; i < 8; i++ {
		x := 2.28 + float64(i)*.53
		nodes = append(nodes, box(fmt.Sprintf("east-screen-%02d", i), bronze, x, 2.53, .39, .17, 3.95, .36))
	}
	for i := 0; i < 15; i++ {
		x := -5.52 + float64(i)*.78
		nodes = append(nodes, box(fmt.Sprintf("exhibit-fins-%02d", i), cabinet, x, 2.75, -13.39, .19, 4.6, .22))
	}
	for i := 0; i < 12; i++ {
		z := .4 + float64(i)*1.61
		nodes = append(nodes, box(fmt.Sprintf("walkway-joint-%02d", i), plinth, 0, -.002, z, 5.8, .008, .022))
	}
	for i := 0; i < 5; i++ {
		z := -1.5 - float64(i)*2.43
		nodes = append(nodes, box(fmt.Sprintf("floor-joint-%02d", i), bronze, 0, -.006, z, 13.55, .012, .026))
	}
	start := galleryCamera[0]
	return scene.Props{
		Width: 1024, Height: 640, Background: "#9bb7c9", AriaLabel: "A sandstone desert path leading into a natural history museum",
		Responsive: scene.Bool(true), FillHeight: scene.Bool(true), PreferWebGPU: scene.Bool(true),
		RenderBeforeModels: scene.Bool(true),
		AutoRotate:         scene.Bool(false), DragToRotate: scene.Bool(false), Timelines: scene.Bool(true),
		AdaptiveQuality: scene.Bool(false), AdaptivePostFX: scene.Bool(false),
		MaxDevicePixelRatio: 1.5, MaxPixels: scene.PostFXMaxPixels1080p, MSAASamples: 1,
		Camera: scene.PerspectiveCamera{Position: scene.Vec3(start.x, start.y, start.z), Rotation: scene.Rotate(start.pitch, start.yaw, 0), FOV: 54, PortraitFOV: 58, Near: .08, Far: 164},
		Environment: scene.Environment{
			LightModel: "physical", AmbientColor: "#cbd7ed", AmbientIntensity: .23, FogColor: "#dabc9d", FogDensity: .008,
			Probes:       museumlighting.Probes(museumAssets),
			Sky:          &scene.Sky{Mode: "physical", SunDirection: sun, Turbidity: 4.1},
			AutoExposure: &scene.AutoExposure{MinExposure: .58, MaxExposure: 3.4, Key: .23, SpeedUp: 2.0, SpeedDown: 1.5},
		},
		PostFX: scene.PostFX{MaxPixels: scene.PostFXMaxPixels1080p, Effects: []scene.PostEffect{
			scene.Bloom{Mode: "mip", Threshold: 1.5, Strength: .15, Radius: 7, Scale: .5},
			scene.Tonemap{Mode: scene.TonemapGT, Exposure: 1, Contrast: 1},
			scene.TAA{HistoryWeight: .88, ClampGamma: 1.2},
		}},
		Graph: scene.NewGraph(nodes...),
	}
}
