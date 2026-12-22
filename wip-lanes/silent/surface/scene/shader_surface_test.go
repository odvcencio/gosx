package scene

import (
	"math"
	"testing"
)

func TestShaderSurfaceRejectsInvalidShapeAndBudgets(t *testing.T) {
	for _, surface := range []ShaderSurface{{Shape: "unknown"}, {MaxPixels: -1}, {MaxFrameRate: math.NaN()}, {MaxDevicePixelRatio: math.Inf(1)}} {
		if _, err := surface.EngineConfig(); err == nil {
			t.Fatalf("accepted invalid surface %+v", surface)
		}
	}
}

func TestShaderSurfaceInteractiveTurnsSolidShapes(t *testing.T) {
	for _, c := range []struct {
		surface ShaderSurface
		want    string
	}{
		{ShaderSurface{Shape: ShaderSphere, Interactive: true}, ControlOrbit},
		{ShaderSurface{Shape: ShaderSphere}, ""},
		{ShaderSurface{Shape: ShaderPlane, Interactive: true}, ""},
	} {
		props, err := c.surface.Scene()
		if err != nil {
			t.Fatal(err)
		}
		if props.Controls != c.want {
			t.Errorf("%s interactive=%v: controls = %q, want %q", c.surface.Shape, c.surface.Interactive, props.Controls, c.want)
		}
	}
}
