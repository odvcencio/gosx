package preview

import (
	"image/color"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// leaf draws a thin sheet that faces the camera and returns the color in its middle.
func leaf(t *testing.T, material scene.StandardMaterial, environment scene.Environment, lights ...scene.Node) color.RGBA {
	t.Helper()
	material.Roughness = 1
	environment.ToneMapping = "none"
	nodes := append([]scene.Node{scene.Mesh{ID: "leaf", Material: material,
		Geometry: scene.BoxGeometry{Width: 2, Height: 2, Depth: 0.01}}}, lights...)
	result, err := Render(scene.Props{
		Camera:      scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 4), FOV: 40},
		Environment: environment,
		Graph:       scene.NewGraph(nodes...),
	}, Options{Width: 48, Height: 48, DisablePostFX: true})
	if err != nil {
		t.Fatal(err)
	}
	return result.Image.RGBAAt(24, 24)
}

func thinSheet(share float64, tint ...float64) scene.StandardMaterial {
	material := scene.StandardMaterial{Color: "#808080", DiffuseTransmission: share}
	if len(tint) == 3 {
		material.DiffuseTransmissionColor = (*[3]float64)(tint)
	}
	return material
}

// TestLightShinesThroughAThinSheet puts each kind of light behind the sheet. Only the
// share that shines through can reach the camera, in the color of that light's path.
func TestLightShinesThroughAThinSheet(t *testing.T) {
	behind, toCamera := scene.Vec3(0, 0, -2), scene.Vec3(0, 0, 1)
	for name, light := range map[string]scene.Node{
		"directional": scene.DirectionalLight{ID: "l", Color: "#ffffff", Intensity: 2, Direction: toCamera},
		"point":       scene.PointLight{ID: "l", Color: "#ffffff", Intensity: 8, Position: behind},
		"spot":        scene.SpotLight{ID: "l", Color: "#ffffff", Intensity: 8, Position: behind, Direction: toCamera, Angle: 0.6},
		"rect":        scene.RectAreaLight{ID: "l", Color: "#ffffff", Intensity: 8, Position: behind, Direction: toCamera, Width: 1, Height: 1},
	} {
		solid := leaf(t, thinSheet(0), scene.Environment{}, light)
		if solid.R > 2 || solid.G > 2 || solid.B > 2 {
			t.Errorf("%s: a solid sheet shows %v under light from behind, want black", name, solid)
		}
		green := leaf(t, thinSheet(1, 0, 1, 0), scene.Environment{}, light)
		if green.G < 60 || green.R > 2 || green.B > 2 {
			t.Errorf("%s: a green leaf shows %v under light from behind, want green", name, green)
		}
	}
}

// TestLightThroughAThinSheetFollowsTheFormula checks the amount: the light times the
// share, the color and what isn't reflected (96%), over pi.
func TestLightThroughAThinSheetFollowsTheFormula(t *testing.T) {
	lamp := scene.DirectionalLight{ID: "l", Color: "#ffffff", Intensity: 2, Direction: scene.Vec3(0, 0, 1)}
	got := leaf(t, thinSheet(0.5), scene.Environment{}, lamp)
	want := 255 * 2 * 0.5 * 0.96 / math.Pi
	if math.Abs(float64(got.R)-want) > 2 {
		t.Errorf("half of the light through a white sheet shows %d, want %.0f", got.R, want)
	}
	metal := thinSheet(0.5)
	metal.Metalness = 1
	if dark := leaf(t, metal, scene.Environment{}, lamp); dark.R > 2 {
		t.Errorf("a metal sheet shows %v, want no light through it", dark)
	}
}

// TestThinSheetLosesTheLightThatItLetsThrough lights the front.
func TestThinSheetLosesTheLightThatItLetsThrough(t *testing.T) {
	lamp := scene.DirectionalLight{ID: "l", Color: "#ffffff", Intensity: 2, Direction: scene.Vec3(0, 0, -1)}
	solid, half, all := leaf(t, thinSheet(0), scene.Environment{}, lamp), leaf(t, thinSheet(0.5), scene.Environment{}, lamp),
		leaf(t, thinSheet(1), scene.Environment{}, lamp)
	if !(solid.R > half.R+20 && half.R > all.R+20) {
		t.Errorf("the front shows %d, %d and %d as the share grows, want less each time", solid.R, half.R, all.R)
	}
}

// TestSkyAndGroundLightCrossAThinSheet looks down on a sheet that lies flat, so
// that only the ground light can come through.
func TestSkyAndGroundLightCrossAThinSheet(t *testing.T) {
	draw := func(share float64, ambient bool) color.RGBA {
		props := scene.Props{Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, 4, 0), Rotation: scene.Rotate(-math.Pi/2, 0, 0), FOV: 40}}
		material := thinSheet(share)
		material.Color, material.Roughness = "#ffffff", 1
		nodes := []scene.Node{scene.Mesh{ID: "leaf", Geometry: scene.BoxGeometry{Width: 2, Height: 0.01, Depth: 2}, Material: material}}
		props.Environment.ToneMapping = "none"
		if ambient {
			props.Environment.SkyColor, props.Environment.SkyIntensity = "#ff0000", 0.5
			props.Environment.GroundColor, props.Environment.GroundIntensity = "#0000ff", 0.5
		} else {
			nodes = append(nodes, scene.HemisphereLight{ID: "h", SkyColor: "#ff0000", GroundColor: "#0000ff", Intensity: 0.5})
		}
		props.Graph = scene.NewGraph(nodes...)
		result, err := Render(props, Options{Width: 48, Height: 48, DisablePostFX: true})
		if err != nil {
			t.Fatal(err)
		}
		return result.Image.RGBAAt(24, 24)
	}
	for _, ambient := range []bool{false, true} {
		solid, thin := draw(0, ambient), draw(1, ambient)
		if solid.R < 100 || solid.B > 60 {
			t.Errorf("environment %v: a solid sheet shows %v from above, want the sky", ambient, solid)
		}
		if thin.B < 100 || thin.R > 60 {
			t.Errorf("environment %v: a thin sheet shows %v from above, want the ground", ambient, thin)
		}
	}
}
