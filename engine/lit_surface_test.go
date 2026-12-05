package engine

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestLitSurfaceConfigJSON(t *testing.T) {
	for _, tc := range []struct {
		name string
		opts []LitSurfaceOption
		want LitSurfaceConfig
	}{
		{"defaults", nil, LitSurfaceConfig{Width: 37, Height: 19, Scaling: ScalePixelPerfect, Backend: "auto"}},
		{"options", []LitSurfaceOption{WithLitBackend("webgl2"), WithLitScaling(ScaleFill), WithLitClearColor(1, 2, 3, 255)}, LitSurfaceConfig{Width: 37, Height: 19, Scaling: ScaleFill, Backend: "webgl2", ClearColor: [4]uint8{1, 2, 3, 255}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := LitSurface("screen", 37, 19, tc.opts...)
			if cfg.Name != "screen" || cfg.Kind != KindSurface || cfg.MountID != "gosx-lit-screen" || cfg.PixelSurface != nil {
				t.Fatalf("unexpected mount: %#v", cfg)
			}
			wantCaps := []Capability{CapLitSurface, CapCanvas}
			if !reflect.DeepEqual(cfg.Capabilities, wantCaps) || !reflect.DeepEqual(cfg.RequiredCapabilities, wantCaps) {
				t.Fatalf("capabilities: %v / %v", cfg.Capabilities, cfg.RequiredCapabilities)
			}
			if err := cfg.Validate(); err != nil {
				t.Fatal(err)
			}
			data, err := json.Marshal(cfg)
			if err != nil {
				t.Fatal(err)
			}
			var decoded Config
			if err := json.Unmarshal(data, &decoded); err != nil {
				t.Fatal(err)
			}
			if decoded.LitSurface == nil || !reflect.DeepEqual(*decoded.LitSurface, tc.want) {
				t.Fatalf("round trip: %s", data)
			}
			var props map[string]int
			if err := json.Unmarshal(decoded.Props, &props); err != nil {
				t.Fatal(err)
			}
			if props["width"] != 37 || props["height"] != 19 {
				t.Fatalf("props: %v", props)
			}
			t.Logf("%s", data)
		})
	}
}
