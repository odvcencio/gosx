//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

// shadowedAt wants each rectangle of dark to lose light with the setting and
// each rectangle of same to keep it.
func shadowedAt(dark []image.Rectangle, same ...image.Rectangle) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		for _, r := range dark {
			if a, b := meanLight(without, r), meanLight(with, r); a-b < 12 {
				return fmt.Errorf("%v: light %.0f without and %.0f with the setting, want a shadow at least 12 darker", r, a, b)
			}
		}
		for _, r := range same {
			if a, b := meanLight(without, r), meanLight(with, r); a-b > 8 || b-a > 8 {
				return fmt.Errorf("%v: light %.0f without and %.0f with the setting, want it unchanged", r, a, b)
			}
		}
		return nil
	}
}

func meanLight(img image.Image, r image.Rectangle) float64 {
	sum := 0
	for y := r.Min.Y; y < r.Max.Y; y++ {
		for x := r.Min.X; x < r.Max.X; x++ {
			p := pixel8(img, x, y)
			sum += p[0] + p[1] + p[2]
		}
	}
	return float64(sum) / float64(3*r.Dx()*r.Dy())
}

// shadowWall is a wall that faces the camera, so that a shadow on it has a
// plain place in the picture: 43 pixels to one world unit around (160, 120).
func shadowWall(shadows scene.Shadows, nodes ...scene.Node) scene.Props {
	wall := scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 8, Height: 6, Depth: 0.1}, Position: scene.Vector3{Z: -0.05},
		Material: scene.StandardMaterial{Color: "#d0d0d0", Roughness: 1}, ReceiveShadow: true}
	return scene.Props{
		Background:  "#101820",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 30},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.15},
		Shadows:     shadows,
		Graph:       scene.NewGraph(append([]scene.Node{wall}, nodes...)...),
	}
}

func shadowBlock(x, y, z, size float64) scene.Mesh {
	return scene.Mesh{ID: "block", Geometry: scene.CubeGeometry{Size: size}, Position: scene.Vector3{X: x, Y: y, Z: z},
		Material: scene.StandardMaterial{Color: "#c06030", Roughness: 1}, CastShadow: true, ReceiveShadow: true}
}

func TestScene3DShadowSettings(t *testing.T) {
	lamp := func(cast bool) scene.PointLight {
		return scene.PointLight{ID: "lamp", Color: "#ffffff", Intensity: 8, Position: scene.Vector3{Z: 2.5}, Range: 12, CastShadow: cast, ShadowSize: 512}
	}
	point := func(shadows scene.Shadows, cast bool) scene.Props {
		return shadowWall(shadows, lamp(cast), shadowBlock(0.7, 0, 1, 0.5))
	}
	// The block is 1 unit off the wall, so each sun throws its shadow 1 unit
	// along its direction: right, left and down.
	suns := func(shadows scene.Shadows) scene.Props {
		sun := func(id string, x, y float64) scene.DirectionalLight {
			return scene.DirectionalLight{ID: id, Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{X: x, Y: y, Z: -1}, CastShadow: true, ShadowSize: 1024}
		}
		return shadowWall(shadows, sun("east", 1, 0), sun("west", -1, 0), sun("south", 0, -1), shadowBlock(0, 0, 1, 0.6))
	}
	// Each of these materials moves its block 1.2 units to the right, so the
	// block and its shadow from a sun that shines to the right both move. The
	// shadow of the block where the mesh stands would hide behind the block.
	surface, _, err := scene.CompileSelenaSurfaceV2([]byte(shiftedSurfaceSource), scene.SelenaSurfaceV2Options{})
	if err != nil {
		t.Fatal(err)
	}
	full, _, err := scene.CompileSelenaMaterial([]byte(shiftedMeshSource), scene.SelenaMaterialOptions{})
	if err != nil {
		t.Fatal(err)
	}
	holes, _, err := scene.CompileSelenaSurfaceV2([]byte(holedSurfaceSource), scene.SelenaSurfaceV2Options{
		SelenaMaterialOptions: scene.SelenaMaterialOptions{Standard: scene.StandardMaterial{AlphaCutoff: 0.5}},
	})
	if err != nil {
		t.Fatal(err)
	}
	hook := scene.CustomMaterial{StandardMaterial: scene.StandardMaterial{Color: "#c06030", Roughness: 1}, VertexGLSL: "position.x += 1.2;"}
	shaped := func(material scene.Material, x float64, cast bool) scene.Props {
		block := shadowBlock(x, 0, 1, 0.6)
		block.Material, block.CastShadow = material, cast
		return shadowWall(scene.Shadows{}, scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 1, Z: -1}, CastShadow: true, ShadowSize: 1024}, block)
	}
	moved := func(name string, material scene.Material, backends ...string) settingCase {
		return settingCase{name: name, backends: backends, without: shaped(material, -1, false), with: shaped(material, -1, true),
			check: shadowedAt([]image.Rectangle{image.Rect(202, 112, 218, 128)}, image.Rect(30, 30, 80, 80), image.Rect(112, 112, 128, 128))}
	}
	below := image.Rect(152, 156, 168, 170)
	right := image.Rect(196, 112, 206, 128)
	runSettingCases(t, []settingCase{
		{name: "point-cast-shadow", without: point(scene.Shadows{}, false), with: point(scene.Shadows{}, true),
			check: shadowedAt([]image.Rectangle{image.Rect(230, 114, 244, 126)}, image.Rect(60, 40, 120, 90), image.Rect(60, 150, 120, 200))},
		{name: "point-cast-shadow-atlas", without: point(scene.Shadows{Atlas: true}, false), with: point(scene.Shadows{Atlas: true}, true),
			check: shadowedAt([]image.Rectangle{image.Rect(230, 114, 244, 126)}, image.Rect(60, 40, 120, 90), image.Rect(60, 150, 120, 200))},
		{name: "atlas-three-lights", without: suns(scene.Shadows{}), with: suns(scene.Shadows{Atlas: true}),
			check: shadowedAt([]image.Rectangle{below}, right, image.Rect(30, 30, 80, 80))},
		{name: "atlas-size", without: suns(scene.Shadows{Atlas: true}), with: suns(scene.Shadows{Atlas: true, AtlasSize: 256}),
			check: changesPixels(200, 3)},
		{name: "atlas-max-pixels", without: suns(scene.Shadows{Atlas: true}), with: suns(scene.Shadows{Atlas: true, AtlasMaxPixels: 3 * 128 * 128}),
			check: changesPixels(200, 3)},
		moved("displaced-surface", surface),
		moved("displaced-selena-mesh", full),
		moved("custom-vertex-hook", hook, "webgl"),
		// Stripes of the surface are cut out, so its shadow has gaps.
		{name: "surface-cutout", without: shaped(surface, -1, true), with: shaped(holes, 0.2, true), check: shadowedAt(nil)},
	})
}

const shiftedSurfaceSource = `material ShiftedSurface {
 param tint : color = rgb(0.75, 0.38, 0.19)
 vertex(geo) -> vec3 { return geo.position + vec3f(1.2, 0.0, 0.0) }
 surface(geo) -> Surface { return pbr(tint, 0.9, 0.0) }
}`

const shiftedMeshSource = `material ShiftedMesh {
 vertex(geo) -> vec4 { return mvp * vec4f(geo.position + vec3f(1.2, 0.0, 0.0), 1.0) }
 surface(geo) -> color { return rgb(0.75, 0.38, 0.19) }
}`

const holedSurfaceSource = `material HoledSurface {
 param tint : color = rgb(0.75, 0.38, 0.19)
 surface(geo) -> Surface { return withAlpha(pbr(tint, 0.9, 0.0), step(0.5, fract(geo.uv.x * 3.0))) }
}`
