package preview

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/ibl"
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

// bakedGreen is baked image light that comes green from every side.
func bakedGreen(t *testing.T) scene.EnvironmentIBL {
	t.Helper()
	probe, err := ibl.BakeProbeFunc(4, func(ibl.Vec3) ibl.Vec3 { return ibl.Vec3{Y: 1} }, ibl.ProbeBakeOptions{IrradianceSize: 4, Samples: 8})
	if err != nil {
		t.Fatal(err)
	}
	table, err := ibl.BakeBRDFLUT(16, 16)
	if err != nil {
		t.Fatal(err)
	}
	url := func(data []byte) scene.TextureDescriptor {
		return scene.TextureDescriptor{URI: "data:image/ktx2;base64," + base64.StdEncoding.EncodeToString(data)}
	}
	light := scene.EnvironmentIBL{BRDFModel: ibl.BRDFModel, RoughnessPerLevel: probe.RoughnessPerLevel,
		Radiance: url(probe.RadianceKTX2), Irradiance: url(probe.IrradianceKTX2), BRDFLUT: url(table)}
	light.Radiance.MipLevels = probe.RadianceMipLevels
	return light
}

func TestBakedImageLight(t *testing.T) {
	wrong := func(change func(*scene.EnvironmentIBL)) scene.EnvironmentIBL {
		light := bakedGreen(t)
		change(&light)
		return light
	}
	for name, tc := range map[string]struct {
		light scene.EnvironmentIBL
		drawn bool
	}{
		"baked":        {bakedGreen(t), true},
		"other model":  {wrong(func(l *scene.EnvironmentIBL) { l.BRDFModel = "charlie" }), false},
		"other levels": {wrong(func(l *scene.EnvironmentIBL) { l.RoughnessPerLevel[1] = 0.9 }), false},
		"too few":      {wrong(func(l *scene.EnvironmentIBL) { l.RoughnessPerLevel = l.RoughnessPerLevel[:1] }), false},
		"no table":     {wrong(func(l *scene.EnvironmentIBL) { l.BRDFLUT.URI = "" }), false},
	} {
		ir := scene.SceneIR{
			Objects:     []scene.ObjectIR{{ID: "ball", Kind: "sphere", Radius: 1, Color: "#ffffff", Roughness: 1}},
			Environment: scene.EnvironmentIR{IBL: tc.light, ToneMapping: "none"},
		}
		result, err := RenderIR(ir, Options{Width: 40, Height: 40, Camera: &scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50}})
		if err != nil {
			t.Fatal(err)
		}
		reported := false
		for _, d := range result.Bundle.Diagnostics {
			reported = reported || strings.Contains(d.Message, "ibl")
		}
		c := result.Image.RGBAAt(20, 28)
		if green := int(c.G) > int(c.R)+40; green != tc.drawn || reported == tc.drawn {
			t.Errorf("%s: color %v, reported %v, want drawn %v", name, c, reported, tc.drawn)
		}
	}
}
