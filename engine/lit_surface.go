package engine

import "encoding/json"

// LitSurfaceConfig describes a main-thread lit 2D mount. It deliberately has no
// dependency on render/lit2d's scene types or packed frame format.
type LitSurfaceConfig struct {
	Width      int         `json:"width"`
	Height     int         `json:"height"`
	Scaling    ScalingMode `json:"scaling,omitempty"`
	ClearColor [4]uint8    `json:"clearColor,omitempty"`
	// Backend is auto (WebGPU first), webgpu, or webgl2. An explicit backend
	// never falls back, so tests and applications can require one backend.
	Backend string `json:"backend,omitempty"`
}

// LitSurface creates a managed GPU pixel surface. The runtime exposes upload,
// screen passes, present and asynchronous capture through context.runtime.frame().
// Neither WebGPU nor WebGL2 available means the authored mount fallback remains.
func LitSurface(name string, width, height int, opts ...LitSurfaceOption) Config {
	ls := &LitSurfaceConfig{Width: width, Height: height, Scaling: ScalePixelPerfect, Backend: "auto"}
	for _, opt := range opts {
		opt(ls)
	}
	caps := []Capability{CapLitSurface, CapCanvas}
	props, _ := json.Marshal(map[string]any{"width": width, "height": height})
	return Config{
		Name: name, Kind: KindSurface, MountID: "gosx-lit-" + name,
		Capabilities: caps, RequiredCapabilities: caps, LitSurface: ls, Props: props,
	}
}

// LitSurfaceOption configures a lit surface.
type LitSurfaceOption func(*LitSurfaceConfig)

// WithLitScaling selects the same scaling modes as PixelSurface.
func WithLitScaling(mode ScalingMode) LitSurfaceOption {
	return func(c *LitSurfaceConfig) { c.Scaling = mode }
}

// WithLitClearColor sets the letterbox RGBA bytes.
func WithLitClearColor(r, g, b, a uint8) LitSurfaceOption {
	return func(c *LitSurfaceConfig) { c.ClearColor = [4]uint8{r, g, b, a} }
}

// WithLitBackend selects auto, webgpu or webgl2.
func WithLitBackend(backend string) LitSurfaceOption {
	return func(c *LitSurfaceConfig) { c.Backend = backend }
}
