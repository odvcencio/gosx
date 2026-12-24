package bundle

import (
	"encoding/binary"
	"math"
	"slices"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

func TestHalfFloatBits(t *testing.T) {
	for _, row := range []struct {
		in   float32
		want uint16
	}{
		{0, 0}, {1, 0x3c00}, {0.5, 0x3800}, {-2, 0xc000}, {65504, 0x7bff}, {1e9, 0x7bff}, {-1e9, 0xfbff},
		{float32(math.Inf(1)), 0x7bff}, {float32(math.NaN()), 0},
		{1.0 / (1 << 24), 1}, {1.0 / (1 << 14), 0x0400},
		{0.99999, 0x3c00}, // rounding carries into the exponent
	} {
		if got := halfFloatBits(row.in); got != row.want {
			t.Errorf("halfFloatBits(%g) = %#04x, want %#04x", row.in, got, row.want)
		}
	}
}

// TestWhiteInstanceColorsAreZeroLanes protects compute passes that write their
// own instance records with zeros after the pick ID.
func TestWhiteInstanceColorsAreZeroLanes(t *testing.T) {
	for name, colors := range map[string][]float64{"none": nil, "rgb": {1, 1, 1}, "rgba": {1, 1, 1, 1}, "too short": {0, 0}} {
		record := slices.Repeat([]byte{0}, instanceRecordStride)
		instanceColorsInto(record, colors, 1, true)
		if tail := binary.LittleEndian.Uint64(record[68:]); tail != 0 {
			t.Errorf("%s: color lanes = %#x, want zero", name, tail)
		}
	}
}

// drawPair draws two boxes of one batch, left and right, and returns the color at
// the centre of each. A second frame with other colors must upload them.
func drawPair(t *testing.T, material engine.RenderMaterial, frames ...[]float64) (left, right [3]uint8) {
	t.Helper()
	const size = 64
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	for _, colors := range frames {
		if err := r.Frame(engine.RenderBundle{
			Background:  "#000000",
			Camera:      engine.RenderCamera{Mode: "orthographic", Z: 5, Left: -2, Right: 2, Bottom: -2, Top: 2, Near: 0.1, Far: 10},
			Environment: engine.RenderEnvironment{AmbientColor: "#ffffff", AmbientIntensity: 0.6, SkyColor: "#000000", GroundColor: "#000000"},
			Materials:   []engine.RenderMaterial{material},
			InstancedMeshes: []engine.RenderInstancedMesh{{ID: "pair", Kind: "cube", Size: 1, InstanceCount: 2, Colors: colors,
				Transforms: append(scaledTransform(1, -1, 0, 0), scaledTransform(1, 1, 0, 0)...)}},
		}, size, size, 0); err != nil {
			t.Fatal(err)
		}
	}
	at := func(x int) [3]uint8 { c := device.Framebuffer().RGBAAt(x, size/2); return [3]uint8{c.R, c.G, c.B} }
	return at(size / 4), at(size * 3 / 4)
}

func TestInstanceColorsReachThePicture(t *testing.T) {
	white := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Roughness: 1}
	plain, _ := drawPair(t, white, nil)

	for name, colors := range map[string][]float64{"rgba": {1, 0, 0, 1, 0, 0, 1, 1}, "rgb": {1, 0, 0, 0, 0, 1}} {
		// The first frame draws white, so this also proves the second upload.
		left, right := drawPair(t, white, nil, colors)
		if left[0] != plain[0] || left[1] > plain[1]/2 || right[2] != plain[2] || right[1] > plain[1]/2 {
			t.Errorf("%s: left %v and right %v, want red and blue next to white %v", name, left, right, plain)
		}
	}
	if left, right := drawPair(t, white, []float64{1, 0}); left != plain || right != plain {
		t.Errorf("a list too short for every instance colors %v and %v, want white %v", left, right, plain)
	}

	// Alpha fades a blended material only, and an alpha test always counts it.
	faded := []float64{1, 1, 1, 0.25, 1, 1, 1, 1}
	if left, right := drawPair(t, white, faded); left != right {
		t.Errorf("an opaque material shows the instance alpha: %v and %v", left, right)
	}
	// The box shows its front and its back, so an eighth covers about a quarter.
	faded[3] = 0.125
	blended := white
	blended.BlendMode, blended.Opacity = "alpha", 1
	if left, right := drawPair(t, blended, faded); int(left[0]) > int(right[0])*2/3 || left[0] == 0 {
		t.Errorf("an eighth of the alpha gives %v next to %v", left, right)
	}
	masked := white
	masked.AlphaCutoff = 0.5
	if left, right := drawPair(t, masked, faded); left != [3]uint8{} || right != plain {
		t.Errorf("an alpha test at 0.5 gives %v and %v, want nothing and %v", left, right, plain)
	}
}
