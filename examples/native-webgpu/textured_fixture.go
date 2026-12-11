package main

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"

	"m31labs.dev/gosx/scene"
)

func texturedFixture(shadows bool) (scene.Graph, error) {
	tiles, err := fixtureTexture(func(x, y int) color.NRGBA {
		if x%16 < 1 || y%16 < 1 {
			return color.NRGBA{R: 95, G: 87, B: 78, A: 255}
		}
		grain := uint8((x*11 + y*7 + x*y*3) % 15)
		if (x/16+y/16)%2 == 0 {
			return color.NRGBA{R: 178 + grain, G: 164 + grain, B: 140 + grain, A: 255}
		}
		return color.NRGBA{R: 143 + grain, G: 131 + grain, B: 113 + grain, A: 255}
	})
	if err != nil {
		return scene.Graph{}, err
	}
	ribs, err := fixtureTexture(func(x, y int) color.NRGBA {
		rib := uint8((x % 16) * (15 - x%16) / 2)
		return color.NRGBA{R: 138 + rib, G: 58 + rib/2, B: 38 + rib/3 + uint8(y%7), A: 255}
	})
	if err != nil {
		return scene.Graph{}, err
	}
	bands, err := fixtureTexture(func(x, y int) color.NRGBA {
		switch {
		case y%32 < 2 || x < 2:
			return color.NRGBA{R: 202, G: 224, B: 216, A: 255}
		case (x/16+y/32)%2 == 0:
			return color.NRGBA{R: 43, G: 131, B: 137, A: 255}
		default:
			return color.NRGBA{R: 25, G: 92, B: 110, A: 255}
		}
	})
	if err != nil {
		return scene.Graph{}, err
	}

	tile := scene.StandardMaterial{Color: "#ffffff", Texture: tiles, Roughness: 0.81}
	ceramic := scene.StandardMaterial{Color: "#ffffff", Texture: bands, Roughness: 0.39, Metalness: 0.18}
	ribbed := scene.StandardMaterial{Color: "#ffffff", Texture: ribs, Roughness: 0.58}
	return scene.NewGraph(
		scene.Mesh{ID: "tile-floor", Geometry: scene.PlaneGeometry{Width: 13, Height: 11},
			Position: scene.Vec3(0, -0.02, 0),
			Material: tile, ReceiveShadow: true},
		scene.Mesh{ID: "plinth", Geometry: scene.BoxGeometry{Width: 2.15, Height: 0.44, Depth: 1.7},
			Position: scene.Vec3(-0.45, 0.22, 0.35), Rotation: scene.Euler{Y: 0.18},
			Material: ribbed, CastShadow: shadows, ReceiveShadow: true},
		scene.Mesh{ID: "glazed-sphere", Geometry: scene.SphereGeometry{Radius: 0.88, Segments: 48},
			Position: scene.Vec3(-0.45, 1.32, 0.35),
			Material: ceramic, CastShadow: shadows, ReceiveShadow: true},
		scene.Mesh{ID: "tall-column", Geometry: scene.BoxGeometry{Width: 0.85, Height: 2.4, Depth: 0.94},
			Position: scene.Vec3(1.6, 1.2, -0.8), Rotation: scene.Euler{Y: -0.35},
			Material: ribbed, CastShadow: shadows, ReceiveShadow: true},
		scene.Mesh{ID: "short-column", Geometry: scene.BoxGeometry{Width: 0.6, Height: 1.14, Depth: 0.68},
			Position: scene.Vec3(2.55, 0.57, 0.15), Rotation: scene.Euler{Y: 0.31},
			Material: ceramic, CastShadow: shadows, ReceiveShadow: true},
		scene.Mesh{ID: "low-block", Geometry: scene.BoxGeometry{Width: 0.96, Height: 0.46, Depth: 0.76},
			Position: scene.Vec3(-2.2, 0.23, 0.45), Rotation: scene.Euler{Y: -0.42},
			Material: ceramic, CastShadow: shadows, ReceiveShadow: true},
		scene.DirectionalLight{ID: "sun", Color: "#fff1dc", Intensity: 3,
			Direction: scene.Vec3(0.8, -1.3, 0.55), CastShadow: shadows,
			ShadowSize: 2048, ShadowCascades: 3, ShadowBias: 0.0015},
	), nil
}

// Inline PNGs give both backends byte-identical textures without network or
// filesystem dependencies.
func fixtureTexture(pixel func(x, y int) color.NRGBA) (string, error) {
	const size = 128
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	for y := range size {
		for x := range size {
			img.SetNRGBA(x, y, pixel(x, y))
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		return "", err
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(encoded.Bytes()), nil
}
