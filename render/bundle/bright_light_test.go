//go:build !js || !wasm

package bundle

import (
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// TestVeryBrightPassesStayFinite draws light far above the 65,504 that a half float
// holds with the passes that add their own. The tone curve makes a finite color
// white and an infinite one black.
func TestVeryBrightPassesStayFinite(t *testing.T) {
	bloom := engine.RenderPostEffect{Kind: "bloom", Params: map[string]float64{"threshold": 0.8, "intensity": 0.5}}
	glow := scene.DecalMaterial{Name: "m", EmissiveColor: "#ffffff", EmissiveIntensity: 1e6}
	decal := decalWall([]scene.DecalMaterial{glow}, scene.ProjectedDecal{Material: "m", Size: scene.Vec3(20, 20, 2)})
	rays := sunBehindBar(engine.RenderPostEffect{Kind: "godrays"}, bloom)
	rays.Lights[0].Color, rays.Lights[0].Intensity = "#ffffff", 1e7
	for name, b := range map[string]engine.RenderBundle{
		"sky":      {Environment: engine.RenderEnvironment{EnvMap: flatHDR(255, 255, 255, 143), World: &engine.RenderWorld{Sky: &engine.RenderSky{Mode: "environment", Intensity: 100}}}, PostEffects: []engine.RenderPostEffect{bloom}},
		"decal":    decal,
		"god rays": rays,
	} {
		b.Environment.ToneMapping = "aces"
		img := drawSkyFrame(t, b, Config{SRGBColors: true})
		for _, at := range [][2]int{{20, 20}, {14, 20}, {26, 17}} {
			if c := skyPixel(img, at[0], at[1]); min(c[0], c[1], c[2]) < 230 {
				t.Errorf("%s: pixel %v is %v, want white", name, at, c)
			}
		}
	}
}
