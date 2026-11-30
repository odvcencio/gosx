package docs

import (
	"fmt"
	"math"
	"time"

	"m31labs.dev/gosx/scene"
)

func addMuseumTemporalFixtures(props *scene.Props) {
	wire := scene.StandardMaterial{Color: "#242c2f", Roughness: .54, Metalness: .42}
	for i := range 18 {
		radius := .00065 + .00048*float64(i%6)
		props.Graph.Nodes = append(props.Graph.Nodes, scene.Mesh{
			ID: fmt.Sprintf("reference-wire-%02d", i), Material: wire,
			Position:      scene.Vec3(3.07+float64(i)*.091, 1.96, 3.04+float64(i%2)*.02),
			Rotation:      scene.Rotate(.03*float64(i%5), 0, -.26+.031*float64(i)),
			Geometry:      scene.CylinderGeometry{RadiusTop: radius, RadiusBottom: radius, Height: 1.65, Segments: 6},
			ReceiveShadow: true,
		})
	}
	for i := range 5 {
		props.Graph.Nodes = append(props.Graph.Nodes, scene.Model{
			ID: fmt.Sprintf("reference-frond-%d", i), Src: museumAssets + "wind-frond.glb", ClipSampled: true,
			Position: scene.Vec3(4.63+float64(i)*.215, .07, 2.79+.17*float64(i%2)),
			Rotation: scene.Rotate(0, -.47+.31*float64(i), -.29+.15*float64(i)),
			Scale:    scene.Vec3(.78+.08*float64(i), .89+.094*float64(i), .90), ReceiveShadow: true,
		})
	}
	props.Graph.Nodes = append(props.Graph.Nodes, scene.Model{
		ID: "reference-wing", Src: museumAssets + "articulated-wing.glb", ClipSampled: true,
		Position: scene.Vec3(-2.53, 1.60, -9.74), Rotation: scene.Rotate(-.14, .18, -.20),
		ReceiveShadow: true, CastShadow: true,
	})
}

// The three held shots isolate silhouette motion from camera motion. The
// exterior-to-interior and return cuts also cross a wide luminance range.
func museumTemporalTimeline() *scene.Timeline {
	plan := galleryTimeline()
	for _, key := range []galleryCameraKey{
		{12 * time.Second, 3.95, 1.85, 5.80, .04, 0},
		{14 * time.Second, -2.39, 1.90, -6.65, .02, .02},
		museumWirePanStart,
	} {
		hold := func(property string, value float64) scene.Tween {
			return scene.Tween{Camera: true, Property: property, From: value, To: value, Duration: 2 * time.Second}
		}
		plan.At(key.at, hold("x", key.x), hold("y", key.y), hold("z", key.z),
			hold("rotationX", key.pitch), hold("rotationY", key.yaw))
	}
	return plan
}

var museumWirePanStart = galleryCameraKey{16 * time.Second, 4.84, 1.59, 5.30, .16, -.025}

func addMuseumWirePan(plan *scene.Timeline) {
	start := museumWirePanStart
	const travel = -.26
	// Translate along camera right at fixed orientation so the wires and
	// facade move at different screen speeds without a cut at the join.
	const panDuration = 3 * time.Second
	plan.Then(
		scene.Tween{Camera: true, Property: "x", From: start.x, To: start.x + travel*math.Cos(start.yaw), Duration: panDuration},
		scene.Tween{Camera: true, Property: "z", From: start.z, To: start.z + travel*math.Sin(start.yaw), Duration: panDuration},
	)
}

func setMuseumReferenceResolution(props *scene.Props, scale int) {
	props.Width, props.Height = 1920*scale, 1080*scale
	props.MaxPixels = props.Width * props.Height
	props.PostFX.MaxPixels = props.MaxPixels
	effects := props.PostFX.Effects[:0]
	for _, effect := range props.PostFX.Effects {
		if _, temporal := effect.(scene.TAA); !temporal {
			effects = append(effects, effect)
		}
	}
	props.PostFX.Effects = effects
}
