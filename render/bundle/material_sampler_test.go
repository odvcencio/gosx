package bundle

import (
	"regexp"
	"strconv"
	"testing"

	"m31labs.dev/gosx/internal/scene3drenderersource"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/headless"
)

type samplerRecorder struct {
	gpu.Device
	samplers map[string]gpu.SamplerDesc
}

func (d *samplerRecorder) CreateSampler(desc gpu.SamplerDesc) (gpu.Sampler, error) {
	d.samplers[desc.Label] = desc
	return d.Device.CreateSampler(desc)
}

// A different value on one side makes foreshortened textures softer there.
func TestMaterialSamplerMatchesBrowserAnisotropy(t *testing.T) {
	source := scene3drenderersource.ReadBackend(t, "webgpu")
	match := regexp.MustCompile(`addressModeU: am\(descriptor\.wrapS\).*maxAnisotropy: (\d+)`).FindStringSubmatch(source)
	if match == nil {
		t.Fatal("the browser material sampler sets no maxAnisotropy")
	}
	want, err := strconv.Atoi(match[1])
	if err != nil {
		t.Fatal(err)
	}
	device, surface := headless.New(16, 16)
	recorder := &samplerRecorder{Device: device, samplers: make(map[string]gpu.SamplerDesc)}
	renderer, err := New(Config{Device: recorder, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer renderer.Destroy()
	got := recorder.samplers["bundle.material.sampler"]
	if got.MaxAnisotropy != want {
		t.Errorf("material sampler MaxAnisotropy = %d, browser uses %d", got.MaxAnisotropy, want)
	}
	if got.MagFilter != gpu.FilterLinear || got.MinFilter != gpu.FilterLinear || got.MipmapFilter != gpu.FilterLinear {
		t.Error("anisotropic filtering needs three linear filters")
	}
}
