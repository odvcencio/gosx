package bundle

import (
	"encoding/binary"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// TestParticleColorsFitTheSurfaceFormat checks the colors that reach the
// particle shader. A surface that encodes sRGB itself needs them decoded, as it
// does the background and unlit colors.
func TestParticleColorsFitTheSurfaceFormat(t *testing.T) {
	half := 128.0 / 255
	for _, tc := range []struct {
		name    string
		format  gpu.TextureFormat
		effects []engine.RenderPostEffect
		want    float64
	}{
		{"plain format", gpu.FormatBGRA8Unorm, nil, half},
		{"format with encoding", gpu.FormatBGRA8UnormSRGB, nil, linearizeSRGB(half)},
		// With a listed tone curve the pass holds light, and the color goes in as before.
		{"tone curve", gpu.FormatBGRA8UnormSRGB, []engine.RenderPostEffect{{Kind: "tonemap"}}, half},
	} {
		device := newFakeDevice()
		r, err := New(Config{Device: device, Surface: fakeSurface{}, SRGBColors: true})
		if err != nil {
			t.Fatal(err)
		}
		r.surfaceFormat = tc.format
		b := engine.RenderBundle{PostEffects: tc.effects, ComputeParticles: []engine.RenderComputeParticles{{ID: "sparks", Count: 1,
			Material: engine.RenderParticleMaterial{Color: "#808080", ColorEnd: "#808080"}}}}
		if err := r.Frame(b, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
		found := false
		for _, write := range device.queue.writes {
			if write.buffer != r.particleCache["sparks"].sceneUniformBuf {
				continue
			}
			found = true
			for _, offset := range []int{80, 96} {
				if got := float64(math.Float32frombits(binary.LittleEndian.Uint32(write.data[offset:]))); math.Abs(got-tc.want) > 1e-6 {
					t.Errorf("%s: color at byte %d = %v, want %v", tc.name, offset, got, tc.want)
				}
			}
		}
		if !found {
			t.Errorf("%s: no particle uniforms were written", tc.name)
		}
		r.Destroy()
	}
}
