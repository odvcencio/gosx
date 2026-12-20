// Package metal adapts native Metal devices to render/gpu.Device. The package
// has no cgo or third-party native dependency: desktop hosts can register an
// implementation of NativeHost, while platforms without one fail explicitly.
package metal

import (
	"errors"
	"fmt"
	"strings"
	"sync"

	"m31labs.dev/gosx/render/gpu"
)

// ErrUnavailable reports that no native Metal host has been registered or that
// Metal is unavailable on this platform.
var ErrUnavailable = errors.New("metal: native Metal host unavailable")

// Capabilities are observed values supplied by a native host. Limits uses the
// WebGPU GPUSupportedLimits JSON field names so desktop parity can map them
// without confusing an absent measurement with a synthetic baseline.
type Capabilities struct {
	OS                     string            `json:"os"`
	GraphicsBackend        string            `json:"graphicsBackend"`
	AdapterName            string            `json:"adapterName"`
	IsFallbackAdapter      bool              `json:"isFallbackAdapter,omitempty"`
	PreferredSurfaceFormat string            `json:"preferredSurfaceFormat"`
	Limits                 map[string]uint64 `json:"limits"`
	Features               []string          `json:"features"`
	Formats                []string          `json:"formats"`
}

// NativeHost is implemented by a desktop's native graphics layer. Probe must
// report measured hardware values; it must not return baseline expectations.
type NativeHost interface {
	Open() (gpu.Device, Capabilities, error)
	Probe() (Capabilities, error)
}

var registeredHost struct {
	sync.RWMutex
	host NativeHost
}

// RegisterNativeHost installs the desktop host hook. Passing nil clears it.
// Registration is intended to happen during application startup.
func RegisterNativeHost(host NativeHost) {
	registeredHost.Lock()
	registeredHost.host = host
	registeredHost.Unlock()
}

func nativeHost() NativeHost {
	registeredHost.RLock()
	defer registeredHost.RUnlock()
	return registeredHost.host
}

// Device is a validated Metal device with its hardware-reported capabilities.
type Device struct {
	gpu.Device
	capabilities Capabilities
}

var _ gpu.Device = (*Device)(nil)
var _ gpu.TextureFormatSupporter = (*Device)(nil)

// Wrap validates and annotates a device returned by a native host.
func Wrap(native gpu.Device, capabilities Capabilities) (*Device, error) {
	if native == nil {
		return nil, fmt.Errorf("metal: %w: host returned a nil device", gpu.ErrInvalidDesc)
	}
	if err := ValidateCapabilities(capabilities); err != nil {
		return nil, err
	}
	return &Device{Device: native, capabilities: cloneCapabilities(capabilities)}, nil
}

// ValidateCapabilities rejects incomplete or mislabeled hardware reports.
func ValidateCapabilities(c Capabilities) error {
	if strings.ToLower(strings.TrimSpace(c.OS)) != "darwin" ||
		strings.ToLower(strings.TrimSpace(c.GraphicsBackend)) != "metal" {
		return fmt.Errorf("metal: capability report must identify darwin/metal hardware")
	}
	if strings.TrimSpace(c.AdapterName) == "" {
		return fmt.Errorf("metal: capability report has no adapter name")
	}
	if strings.TrimSpace(c.PreferredSurfaceFormat) == "" {
		return fmt.Errorf("metal: capability report has no preferred surface format")
	}
	if len(c.Formats) == 0 {
		return fmt.Errorf("metal: capability report has no supported formats")
	}
	seen := make(map[string]bool, len(c.Formats))
	for _, format := range c.Formats {
		format = strings.ToLower(strings.TrimSpace(format))
		if format == "" || seen[format] {
			return fmt.Errorf("metal: invalid or duplicate format %q", format)
		}
		seen[format] = true
	}
	return nil
}

// Capabilities returns a defensive copy of the hardware report.
func (d *Device) Capabilities() Capabilities { return cloneCapabilities(d.capabilities) }

// SupportsTextureFormat reports host-measured format support.
func (d *Device) SupportsTextureFormat(format gpu.TextureFormat) bool {
	name := textureFormatName(format)
	for _, supported := range d.capabilities.Formats {
		if strings.EqualFold(name, supported) {
			return name != ""
		}
	}
	return false
}

// ProbeCapabilities returns measured native Metal capabilities, or
// ErrUnavailable if the host has no registered native implementation.
func ProbeCapabilities() (Capabilities, error) {
	if !platformSupportsMetal() {
		return Capabilities{}, ErrUnavailable
	}
	host := nativeHost()
	if host == nil {
		return Capabilities{}, ErrUnavailable
	}
	caps, err := host.Probe()
	if err != nil {
		return Capabilities{}, err
	}
	if err := ValidateCapabilities(caps); err != nil {
		return Capabilities{}, err
	}
	return cloneCapabilities(caps), nil
}

// Open initializes a device through the registered native host.
func Open() (*Device, error) {
	if !platformSupportsMetal() {
		return nil, ErrUnavailable
	}
	host := nativeHost()
	if host == nil {
		return nil, ErrUnavailable
	}
	native, caps, err := host.Open()
	if err != nil {
		return nil, err
	}
	return Wrap(native, caps)
}

func cloneCapabilities(c Capabilities) Capabilities {
	c.Limits = cloneMap(c.Limits)
	c.Features = append([]string(nil), c.Features...)
	c.Formats = append([]string(nil), c.Formats...)
	return c
}

func cloneMap(src map[string]uint64) map[string]uint64 {
	if src == nil {
		return nil
	}
	copy := make(map[string]uint64, len(src))
	for key, value := range src {
		copy[key] = value
	}
	return copy
}

func textureFormatName(format gpu.TextureFormat) string {
	switch format {
	case gpu.FormatRGBA8Unorm:
		return "rgba8unorm"
	case gpu.FormatRGBA8UnormSRGB:
		return "rgba8unorm-srgb"
	case gpu.FormatBGRA8Unorm:
		return "bgra8unorm"
	case gpu.FormatBGRA8UnormSRGB:
		return "bgra8unorm-srgb"
	case gpu.FormatR8Unorm:
		return "r8unorm"
	case gpu.FormatRG8Unorm:
		return "rg8unorm"
	case gpu.FormatRGBA16Float:
		return "rgba16float"
	case gpu.FormatRGBA32Float:
		return "rgba32float"
	case gpu.FormatRGB9E5Ufloat:
		return "rgb9e5ufloat"
	case gpu.FormatRGB10A2Unorm:
		return "rgb10a2unorm"
	case gpu.FormatDepth16Unorm:
		return "depth16unorm"
	case gpu.FormatDepth24Plus:
		return "depth24plus"
	case gpu.FormatDepth24PlusStencil8:
		return "depth24plus-stencil8"
	case gpu.FormatDepth32Float:
		return "depth32float"
	case gpu.FormatR32Uint:
		return "r32uint"
	default:
		return ""
	}
}

// FormatName maps the gpu format enum to the canonical WebGPU format name.
func FormatName(format gpu.TextureFormat) string { return textureFormatName(format) }

