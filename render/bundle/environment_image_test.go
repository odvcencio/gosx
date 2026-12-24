package bundle

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"math"
	"testing"

	"m31labs.dev/gosx/assetpipe/hdrimage"
	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle/ktx2"
	"m31labs.dev/gosx/render/gpu/headless"
)

// The columns of the test panoramas face -X, -Z, +X and +Z, because U is 0 at -X
// and grows through -Z.
var panoramaColumns = [4]color.RGBA{{255, 0, 0, 255}, {0, 255, 0, 255}, {0, 0, 255, 255}, {200, 200, 0, 255}}

func pngPanorama(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 64, 32))
	for i := range 64 * 32 {
		// A column is centred on its direction, so the first one wraps around.
		img.SetRGBA(i%64, i/64, panoramaColumns[(i%64+8)/16%4])
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(data.Bytes())
}

// flatHDR is a Radiance image of one color. The mantissas are out of 256 and the
// exponent is 128 plus a power of two.
func flatHDR(r, g, b, exponent byte) string {
	data := []byte("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 4\n")
	return "data:image/vnd.radiance;base64," + base64.StdEncoding.EncodeToString(append(data, bytes.Repeat([]byte{r, g, b, exponent}, 8)...))
}

// drawWall draws a wall that fills the frame and faces the camera at +Z, and
// returns the color at the centre.
func drawWall(t *testing.T, env engine.RenderEnvironment, material engine.RenderMaterial, setup func(*Renderer)) [3]uint8 {
	t.Helper()
	return drawLitWall(t, env, material, setup)
}

func drawLitWall(t *testing.T, env engine.RenderEnvironment, material engine.RenderMaterial, setup func(*Renderer), lights ...engine.RenderLight) [3]uint8 {
	t.Helper()
	const size = 32
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	if setup != nil {
		setup(r)
	}
	if err := r.Frame(engine.RenderBundle{
		Background: "#000000", Environment: env, Materials: []engine.RenderMaterial{material},
		Camera: engine.RenderCamera{Mode: "orthographic", Z: 5, Left: -1, Right: 1, Bottom: -1, Top: 1, Near: 0.1, Far: 10},
		// This light shines on the back. Without any light the renderer adds one.
		Lights:          append(lights, engine.RenderLight{Kind: "directional", DirectionZ: 1, Intensity: 1}),
		InstancedMeshes: []engine.RenderInstancedMesh{{ID: "wall", Kind: "cube", Size: 3, InstanceCount: 1, Transforms: scaledTransform(1, 0, 0, 0)}},
	}, size, size, 0); err != nil {
		t.Fatal(err)
	}
	c := device.Framebuffer().RGBAAt(size/2, size/2)
	return [3]uint8{c.R, c.G, c.B}
}

func colorsNear(got, want [3]uint8, tolerance int) bool {
	for i := range got {
		if d := int(got[i]) - int(want[i]); d > tolerance || d < -tolerance {
			return false
		}
	}
	return true
}

func TestEnvironmentImageIsReflected(t *testing.T) {
	mirror := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Metalness: 1, Roughness: 0.001}
	url := pngPanorama(t)
	// A turn of the environment by 90 degrees brings the +X column to the front,
	// as rotateEnvY does in the browser.
	for i, column := range []int{3, 2, 1, 0} {
		env := engine.RenderEnvironment{EnvMap: url, EnvRotation: float64(i) * math.Pi / 2, ToneMapping: "linear",
			// The image replaces these colors.
			AmbientColor: "#ff00ff", AmbientIntensity: 5, SkyColor: "#ff00ff", SkyIntensity: 5, GroundColor: "#ff00ff", GroundIntensity: 5}
		c := panoramaColumns[column]
		if got, want := drawWall(t, env, mirror, nil), [3]uint8{c.R, c.G, c.B}; !colorsNear(got, want, 4) {
			t.Errorf("turned %d degrees, the mirror shows %v, want %v", i*90, got, want)
		}
	}
}

func TestEnvironmentImageLightsRoughSurfaces(t *testing.T) {
	rough := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Roughness: 1}
	got := drawWall(t, engine.RenderEnvironment{EnvMap: pngPanorama(t), ToneMapping: "linear"}, rough, nil)
	// The mean of the image in linear light, times 0.96 for diffuse light and
	// 0.04 * 0.35 for the rough reflection.
	mean := [3]float64{(1 + math.Pow((200.0/255+0.055)/1.055, 2.4)) / 4, 0, 0.25}
	mean[1] = mean[0]
	var want [3]uint8
	for i, v := range mean {
		want[i] = linearToSRGBByte(float32(v * (0.96 + 0.04*0.35)))
	}
	if !colorsNear(got, want, 2) {
		t.Errorf("the rough wall is %v, want the mean light %v", got, want)
	}
}

func TestHDREnvironmentKeepsBrightValues(t *testing.T) {
	mirror := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Metalness: 1, Roughness: 0.001}
	// The pixels are 4, 2 and 1. An eighth of that is 0.5, 0.25 and 0.125.
	got := drawWall(t, engine.RenderEnvironment{EnvMap: flatHDR(128, 64, 32, 131), EnvIntensity: 0.125, ToneMapping: "linear"}, mirror, nil)
	want := [3]uint8{linearToSRGBByte(0.5), linearToSRGBByte(0.25), linearToSRGBByte(0.125)}
	if !colorsNear(got, want, 4) {
		t.Errorf("the mirror shows %v, want %v", got, want)
	}
}

func TestEnvironmentSourcesAndPlaceholders(t *testing.T) {
	lut, err := ibl.BakeBRDFLUT(16, 8)
	if err != nil {
		t.Fatal(err)
	}
	data := func(b []byte) string {
		return "data:image/ktx2;base64," + base64.StdEncoding.EncodeToString(b)
	}
	panorama := buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 2, 1, 1, 1, 1, [][]byte{{0, 128, 0, 255, 0, 128, 0, 255}})
	for name, tc := range map[string]struct {
		url         string
		placeholder bool
	}{
		"png": {pngPanorama(t), false}, "hdr": {flatHDR(128, 128, 128, 129), false}, "ktx2 image": {data(panorama), false},
		"brdf table": {data(lut), true}, "broken": {"data:image/png;base64,AAAA", true}, "missing": {"/env/none.hdr", true},
	} {
		device, surface := headless.New(4, 4)
		r, err := New(Config{Device: device, Surface: surface})
		if err != nil {
			t.Fatal(err)
		}
		env, err := r.environmentTexture(tc.url)
		if err != nil {
			t.Errorf("%s: %v", name, err)
		} else if (env.levels == 0) != tc.placeholder {
			t.Errorf("%s: %d levels, want a placeholder: %v", name, env.levels, tc.placeholder)
		}
		r.Destroy()
	}

	registered := func(r *Renderer) {
		if err := r.RegisterRGBATexture("studio", []byte{0, 128, 0, 255, 0, 128, 0, 255}, 2, 1); err != nil {
			t.Fatal(err)
		}
	}
	mirror := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Metalness: 1, Roughness: 0.001}
	if got := drawWall(t, engine.RenderEnvironment{EnvMap: "studio", ToneMapping: "linear"}, mirror, registered); !colorsNear(got, [3]uint8{0, 128, 0}, 2) {
		t.Errorf("a registered image shows %v, want green", got)
	}
}

// TestHugeImageIsRefusedFromItsHeader covers files of a few bytes that declare a
// size no machine has the memory for. Decoding one would end the process.
func TestHugeImageIsRefusedFromItsHeader(t *testing.T) {
	device, surface := headless.New(4, 4)
	r, err := New(Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()

	header := []byte("IHDR\x00\x01\x00\x00\x00\x01\x00\x00\x08\x06\x00\x00\x00") // 65536 by 65536, RGBA8
	huge := append([]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0d"), header...)
	huge = binary.BigEndian.AppendUint32(huge, crc32.ChecksumIEEE(header))
	if _, err := r.LoadImageTexture(huge, ""); !errors.Is(err, hdrimage.ErrTooLarge) {
		t.Errorf("PNG: %v, want %v", err, hdrimage.ErrTooLarge)
	}
	hdr := []byte("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16777216 +X 1099511627776\n")
	if _, err := r.loadRadianceHDR(hdr); !errors.Is(err, hdrimage.ErrTooLarge) {
		t.Errorf("HDR: %v, want %v", err, hdrimage.ErrTooLarge)
	}
}
