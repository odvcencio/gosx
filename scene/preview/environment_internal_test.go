package preview

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestEnvironmentImageComesFromAnAssetRoot lights a scene with an image that the
// document names by its web path.
func TestEnvironmentImageComesFromAnAssetRoot(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 2, 1))
	draw.Draw(img, img.Rect, image.NewUniform(color.RGBA{0, 255, 0, 255}), image.Point{}, draw.Src)
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "green.png"), data.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	ir := scene.SceneIR{
		Objects:     []scene.ObjectIR{{ID: "ball", Kind: "sphere", Radius: 1, Color: "#ffffff", Roughness: 1}},
		Environment: scene.EnvironmentIR{EnvMap: "/green.png", ToneMapping: "none"},
	}
	result, err := RenderIR(ir, Options{Width: 40, Height: 40, Camera: &scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50}, AssetRoots: []string{root}})
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range result.Bundle.Diagnostics {
		if d.Code == "scene.native.texture_placeholder" || d.Code == "scene.preview.unresolved_texture" {
			t.Errorf("the image is reported as missing: %+v", d)
		}
	}
	// The lower edge of the ball gets no other light.
	c := result.Image.RGBAAt(20, 28)
	if int(c.G) < 200 || int(c.R) > int(c.G)*4/5 {
		t.Errorf("the ball is %v, want it green", c)
	}
}
