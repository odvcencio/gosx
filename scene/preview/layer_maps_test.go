package preview_test

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

// plainMap is an image of one color, as a data URL.
func plainMap(t *testing.T, size int, c color.NRGBA) string {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	for i := 0; i < len(img.Pix); i += 4 {
		copy(img.Pix[i:], []byte{c.R, c.G, c.B, c.A})
	}
	var file bytes.Buffer
	if err := png.Encode(&file, img); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(file.Bytes())
}

// drawLayered shows a ball in front of a wall of two colors, under one light.
func drawLayered(t *testing.T, instanced bool, material scene.StandardMaterial) *image.RGBA {
	t.Helper()
	ball := scene.Node(scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 32}, Material: material})
	if instanced {
		ball = scene.InstancedMesh{ID: "ball", Count: 1, Geometry: scene.SphereGeometry{Radius: 1, Segments: 32}, Material: material,
			Positions: []scene.Vector3{{}}}
	}
	result, err := preview.Render(scene.Props{
		Camera:      scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 4), FOV: 40},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.4},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vec3(-0.4, -0.5, -1)},
			scene.Mesh{ID: "left", Geometry: scene.BoxGeometry{Width: 3, Height: 6, Depth: 0.1}, Material: scene.FlatMaterial{Color: "#d02020"}, Position: scene.Vec3(-1.5, 0, -2)},
			scene.Mesh{ID: "right", Geometry: scene.BoxGeometry{Width: 3, Height: 6, Depth: 0.1}, Material: scene.FlatMaterial{Color: "#2040d0"}, Position: scene.Vec3(1.5, 0, -2)},
			ball,
		),
	}, preview.Options{Width: 96, Height: 96, DisableShadows: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range result.Bundle.Diagnostics {
		if strings.Contains(d.Message, "Map") || strings.Contains(d.Message, "could not read") {
			t.Fatalf("reported: %s", d.Message)
		}
	}
	return result.Image
}

// farthest is the largest difference of one color channel between two pictures.
func farthest(a, b *image.RGBA) (most int) {
	for i := range a.Pix {
		most = max(most, max(int(a.Pix[i])-int(b.Pix[i]), int(b.Pix[i])-int(a.Pix[i])))
	}
	return most
}

func middleOf(picture *image.RGBA) *image.RGBA {
	out := image.NewRGBA(image.Rect(0, 0, 40, 40))
	draw.Draw(out, out.Bounds(), picture, image.Pt(28, 28), draw.Src)
	return out
}

// TestLayerMapsReadTheirChannel gives each map one color, which must draw what the
// same number in the field that it scales draws. The other channels hold a color that
// would show if the renderer read them.
func TestLayerMapsReadTheirChannel(t *testing.T) {
	type material = scene.StandardMaterial
	coat := material{Color: "#602020", Roughness: 0.8, Clearcoat: 1, ClearcoatRoughness: 0.8}
	fabric := material{Color: "#202020", Roughness: 0.9, SheenColor: &[3]float64{1, 1, 1}, SheenRoughness: scene.Float(0.9)}
	film := material{Color: "#101010", Roughness: 0.3, Metalness: 1, Iridescence: 1, IridescenceThicknessMin: scene.Float(180), IridescenceThicknessMax: scene.Float(520)}
	metal := material{Color: "#c0c0c0", Roughness: 0.4, Metalness: 1, Anisotropy: 0.9}
	turnedBack := metal
	turnedBack.Anisotropy = -0.9
	glass := material{Color: "#ffffff", Roughness: 0.05, Transmission: 1, Thickness: 3, AttenuationColor: &[3]float64{0.2, 0.9, 0.4}, AttenuationDistance: 3}
	leaf := material{Color: "#204010", Roughness: 0.9, DiffuseTransmission: 1}
	cases := []struct {
		name string
		base material
		// with sets the map, and same the fields that must draw the same.
		with, same func(*material)
	}{
		{"coat roughness in green", coat,
			func(m *material) { m.ClearcoatRoughnessMap = plainMap(t, 1, color.NRGBA{255, 51, 255, 255}) },
			func(m *material) { m.ClearcoatRoughness = 0.16 }},
		{"sheen color as sRGB", fabric,
			func(m *material) { m.SheenColorMap = plainMap(t, 1, color.NRGBA{255, 188, 0, 255}) },
			func(m *material) { m.SheenColor = &[3]float64{1, 0.5029, 0} }},
		{"sheen color map alone", material{Color: "#202020", Roughness: 0.9},
			func(m *material) { m.SheenColorMap = plainMap(t, 1, color.NRGBA{255, 0, 0, 255}) },
			func(m *material) { m.SheenColor = &[3]float64{1, 0, 0} }},
		{"sheen roughness in alpha", fabric,
			func(m *material) { m.SheenRoughnessMap = plainMap(t, 1, color.NRGBA{255, 255, 255, 51}) },
			func(m *material) { m.SheenRoughness = scene.Float(0.18) }},
		{"film thickness in green", film,
			func(m *material) { m.IridescenceThicknessMap = plainMap(t, 1, color.NRGBA{255, 0, 255, 255}) },
			func(m *material) { m.IridescenceThicknessMax = scene.Float(180) }},
		{"direction of the stretch", metal,
			func(m *material) { m.AnisotropyMap = plainMap(t, 1, color.NRGBA{255, 255, 255, 255}) },
			func(m *material) { m.AnisotropyRotation = 0.7854 }},
		{"direction of a negative stretch", turnedBack,
			func(m *material) { m.AnisotropyMap = plainMap(t, 1, color.NRGBA{255, 255, 255, 255}) },
			func(m *material) { m.Anisotropy, m.AnisotropyRotation = 0.9, 0.7854 }},
		{"strength of the stretch in blue", metal,
			func(m *material) { m.AnisotropyMap = plainMap(t, 1, color.NRGBA{255, 127, 0, 255}) },
			func(m *material) { m.Anisotropy = 0 }},
		{"transmission in red", glass,
			func(m *material) { m.TransmissionMap = plainMap(t, 1, color.NRGBA{102, 255, 255, 255}) },
			func(m *material) { m.Transmission = 0.4 }},
		{"thickness in green", glass,
			func(m *material) { m.ThicknessMap = plainMap(t, 1, color.NRGBA{255, 0, 255, 255}) },
			func(m *material) { m.Thickness = 0 }},
		{"light that shines through in alpha", leaf,
			func(m *material) { m.DiffuseTransmissionMap = plainMap(t, 1, color.NRGBA{255, 255, 255, 102}) },
			func(m *material) { m.DiffuseTransmission = 0.4 }},
		{"color of that light as sRGB", leaf,
			func(m *material) { m.DiffuseTransmissionColorMap = plainMap(t, 1, color.NRGBA{255, 188, 0, 255}) },
			func(m *material) { m.DiffuseTransmissionColor = &[3]float64{1, 0.5029, 0} }},
		{"several maps at once", coat,
			func(m *material) {
				m.SheenColor, m.SheenRoughness = &[3]float64{1, 1, 1}, scene.Float(0.9)
				m.ClearcoatRoughnessMap = plainMap(t, 1, color.NRGBA{255, 51, 255, 255})
				m.SheenColorMap = plainMap(t, 700, color.NRGBA{0, 255, 0, 255})
				m.SheenRoughnessMap = plainMap(t, 512, color.NRGBA{255, 255, 255, 51})
			},
			func(m *material) {
				m.ClearcoatRoughness, m.SheenColor, m.SheenRoughness = 0.16, &[3]float64{0, 1, 0}, scene.Float(0.18)
			}},
	}
	for _, c := range cases {
		for _, instanced := range []bool{false, true} {
			name := c.name
			if instanced {
				name += ", instanced"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				mapped, plain := c.base, c.base
				c.with(&mapped)
				c.same(&plain)
				picture := drawLayered(t, instanced, mapped)
				if d := farthest(picture, drawLayered(t, instanced, plain)); d > 2 {
					t.Errorf("the map and the number differ by %d of 255", d)
				}
				if d := farthest(picture, drawLayered(t, instanced, c.base)); d < 8 {
					t.Errorf("the map changes the picture by %d of 255 only", d)
				}
			})
		}
	}
}

// TestClearcoatNormalMapBendsOnlyTheCoat checks the bent highlight, its strength, and
// that a flat map changes nothing.
func TestClearcoatNormalMapBendsOnlyTheCoat(t *testing.T) {
	show := func(coat float64, texel color.NRGBA, scale *float64) *image.RGBA {
		return drawLayered(t, false, scene.StandardMaterial{Color: "#102040", Roughness: 0.9, Clearcoat: coat, ClearcoatRoughness: 0.5,
			ClearcoatNormalMap: plainMap(t, 1, texel), ClearcoatNormalScale: scale})
	}
	tilted, flat := color.NRGBA{190, 128, 230, 255}, color.NRGBA{128, 128, 255, 255}
	straight := show(1, flat, scene.Float(0))
	// At the silhouette the smoothing of edges turns a tiny change into a visible one.
	if d := farthest(middleOf(show(1, flat, nil)), middleOf(straight)); d > 3 {
		t.Errorf("a flat map moves the coat by %d of 255", d)
	}
	if d := farthest(show(1, tilted, nil), straight); d < 40 {
		t.Errorf("a tilted map moves the coat by %d of 255 only", d)
	}
	if d := farthest(show(1, tilted, scene.Float(0)), straight); d > 1 {
		t.Errorf("a scale of zero leaves %d of 255", d)
	}
	if d := farthest(show(0, tilted, nil), show(0, flat, nil)); d != 0 {
		t.Errorf("without a coat the map changes %d of 255", d)
	}
}
