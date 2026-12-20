package metal

import (
	"errors"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

type fakeDevice struct{ gpu.Device }

type fakeHost struct {
	device gpu.Device
	caps   Capabilities
}

func (h fakeHost) Open() (gpu.Device, Capabilities, error) { return h.device, h.caps, nil }
func (h fakeHost) Probe() (Capabilities, error)            { return h.caps, nil }

func validCapabilities() Capabilities {
	return Capabilities{
		OS:                     "darwin",
		GraphicsBackend:        "metal",
		AdapterName:            "test-gpu",
		PreferredSurfaceFormat: "bgra8unorm",
		Limits:                 map[string]uint64{"maxTextureDimension2D": 16384},
		Features:               []string{"shader-f16"},
		Formats:                []string{"bgra8unorm", "rgba16float"},
	}
}

func TestValidateCapabilities(t *testing.T) {
	caps := validCapabilities()
	if err := ValidateCapabilities(caps); err != nil {
		t.Fatal(err)
	}
	for _, mutate := range []func(*Capabilities){
		func(c *Capabilities) { c.OS = "linux" },
		func(c *Capabilities) { c.GraphicsBackend = "vulkan" },
		func(c *Capabilities) { c.AdapterName = "" },
		func(c *Capabilities) { c.PreferredSurfaceFormat = "" },
		func(c *Capabilities) { c.Formats = nil },
		func(c *Capabilities) { c.Formats = []string{"", "rgba8unorm"} },
		func(c *Capabilities) { c.Formats = []string{"rgba8unorm", "RGBA8UNORM"} },
	} {
		bad := validCapabilities()
		mutate(&bad)
		if err := ValidateCapabilities(bad); err == nil {
			t.Fatalf("ValidateCapabilities(%+v) succeeded", bad)
		}
	}
}

func TestProbeAndOpenUseRegisteredNativeHost(t *testing.T) {
	if !platformSupportsMetal() {
		t.Skip("native Metal host is only available on darwin")
	}
	defer RegisterNativeHost(nil)
	device := &fakeDevice{}
	caps := validCapabilities()
	RegisterNativeHost(fakeHost{device: device, caps: caps})

	got, err := ProbeCapabilities()
	if err != nil || got.AdapterName != caps.AdapterName {
		t.Fatalf("ProbeCapabilities() = %+v, %v", got, err)
	}
	got.Formats[0] = "mutated"
	if caps.Formats[0] != "bgra8unorm" {
		t.Fatal("probe leaked mutable capability slices")
	}
	wrapped, err := Wrap(device, caps)
	if err != nil {
		t.Fatal(err)
	}
	if !wrapped.SupportsTextureFormat(gpu.FormatRGBA16Float) || wrapped.SupportsTextureFormat(gpu.FormatR32Uint) {
		t.Fatal("texture-format support does not match measured formats")
	}
	wrapped.Capabilities().Limits["maxTextureDimension2D"] = 1
	if wrapped.Capabilities().Limits["maxTextureDimension2D"] != 16384 {
		t.Fatal("capabilities accessor leaked mutable limits")
	}

	opened, err := Open()
	if err != nil || opened.Device != device {
		t.Fatalf("Open() = %v, %v", opened, err)
	}
}

func TestProbeUnavailableWithoutNativeHost(t *testing.T) {
	defer RegisterNativeHost(nil)
	RegisterNativeHost(nil)
	if _, err := ProbeCapabilities(); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("ProbeCapabilities error = %v", err)
	}
	if _, err := Open(); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Open error = %v", err)
	}
}

func TestWrapRequiresDeviceAndValidCapabilities(t *testing.T) {
	if _, err := Wrap(nil, validCapabilities()); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("Wrap nil device error = %v", err)
	}
	if _, err := Wrap(&fakeDevice{}, Capabilities{}); err == nil {
		t.Fatal("Wrap accepted empty capability report")
	}
}

func TestFormatName(t *testing.T) {
	if got := FormatName(gpu.FormatBGRA8Unorm); got != "bgra8unorm" {
		t.Fatalf("FormatName = %q", got)
	}
	if got := FormatName(gpu.FormatUndefined); got != "" {
		t.Fatalf("unknown FormatName = %q", got)
	}
}

func TestNonDarwinPlatformReportsUnavailable(t *testing.T) {
	if platformSupportsMetal() {
		t.Skip("darwin has a native Metal platform hook")
	}
	if _, err := Open(); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Open error = %v", err)
	}
}

var _ NativeHost = fakeHost{}
