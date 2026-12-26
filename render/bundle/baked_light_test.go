package bundle

import (
	"encoding/base64"
	"encoding/binary"
	"testing"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/assetpipe/ktx2"
	"m31labs.dev/gosx/engine"
)

func bakedURL(t *testing.T, data []byte, err error) string {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	return "data:image/ktx2;base64," + base64.StdEncoding.EncodeToString(data)
}

// flatCube is a cube of one color per mip level, the largest level first.
func flatCube(t *testing.T, levels ...ibl.Vec3) string {
	t.Helper()
	var chain ibl.Chain
	for i, color := range levels {
		cube := ibl.NewCube(1 << (len(levels) - 1 - i))
		for texel := range 6 * cube.Texels() {
			cube.Set(texel/cube.Texels(), texel%cube.Size, texel%cube.Texels()/cube.Size, color)
		}
		chain = append(chain, cube)
	}
	data, err := ibl.EncodeCubeKTX2(chain, nil)
	return bakedURL(t, data, err)
}

func brdfTable(t *testing.T) string {
	t.Helper()
	data, err := ibl.BakeBRDFLUT(32, 256)
	return bakedURL(t, data, err)
}

// TestBakedLightKeepsEnergy puts white surfaces under even light. They must send
// all of it back, so they look like the light, whatever their roughness is.
func TestBakedLightKeepsEnergy(t *testing.T) {
	half := ibl.Vec3{X: 0.5, Y: 0.5, Z: 0.5}
	baked := engine.RenderIBL{Radiance: flatCube(t, half, half, half), Irradiance: flatCube(t, half), BRDFLUT: brdfTable(t)}
	want := linearToSRGBByte(0.5)
	for _, metalness := range []float64{0, 1} {
		for _, roughness := range []float64{0.1, 0.5, 1} {
			env := engine.RenderEnvironment{ToneMapping: "linear",
				// The baked light replaces these colors.
				AmbientColor: "#ff00ff", AmbientIntensity: 5, SkyColor: "#ff00ff", SkyIntensity: 5, GroundColor: "#ff00ff", GroundIntensity: 5, World: &engine.RenderWorld{IBL: baked}}
			got := drawWall(t, env, engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Metalness: metalness, Roughness: roughness}, nil)
			if !colorsNear(got, [3]uint8{want, want, want}, 2) {
				t.Errorf("metalness %g, roughness %g: %v, want %d", metalness, roughness, got, want)
			}
		}
	}
}

func TestBakedLightPicksTheMipLevelByRoughness(t *testing.T) {
	red, green, blue := ibl.Vec3{X: 1}, ibl.Vec3{Y: 1}, ibl.Vec3{Z: 1}
	baked := engine.RenderIBL{Radiance: flatCube(t, red, green, blue), Irradiance: flatCube(t, ibl.Vec3{}), BRDFLUT: brdfTable(t)}
	for i, roughness := range []float64{0.001, 0.5, 1} {
		got := drawWall(t, engine.RenderEnvironment{ToneMapping: "linear", World: &engine.RenderWorld{IBL: baked}}, engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Metalness: 1, Roughness: roughness}, nil)
		for c := range got {
			if bright := got[c] > 150; bright != (c == i) {
				t.Errorf("roughness %g: %v, want only channel %d bright", roughness, got, i)
			}
		}
	}
}

func TestBakedLightTurnsWithTheEnvironment(t *testing.T) {
	// The +X side of the light is red. A quarter turn brings +X to the front.
	side := ibl.CubeFromRadiance(16, func(dir ibl.Vec3) (r, g, b float64) {
		if dir.X > 0.7 {
			return 1, 0, 0
		}
		return 0, 1, 0
	})
	data, err := ibl.EncodeCubeKTX2(ibl.Chain{side}, nil)
	baked := engine.RenderIBL{Radiance: bakedURL(t, data, err), Irradiance: flatCube(t, ibl.Vec3{}), BRDFLUT: brdfTable(t)}
	mirror := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Metalness: 1, Roughness: 0.001}
	for _, tc := range []struct {
		turn float64
		red  bool
	}{{0, false}, {1.5707963, true}, {-1.5707963, false}} {
		got := drawWall(t, engine.RenderEnvironment{EnvRotation: tc.turn, ToneMapping: "linear", World: &engine.RenderWorld{IBL: baked}}, mirror, nil)
		if red := got[0] > got[1]; red != tc.red {
			t.Errorf("turned by %g: %v, want red %v", tc.turn, got, tc.red)
		}
	}
}

// TestBakedLightNeedsAllThreeTextures falls back to the environment map.
func TestBakedLightNeedsAllThreeTextures(t *testing.T) {
	// A file of 104 bytes that declares a cube of 65536 by 65536 texels.
	huge := append([]byte("\xabKTX 20\xbb\r\n\x1a\n"), make([]byte, 92)...)
	for at, value := range map[int]uint32{12: ktx2.VkFormatR16G16B16A16Sfloat, 20: 65536, 24: 65536, 36: 6, 40: 1} {
		binary.LittleEndian.PutUint32(huge[at:], value)
	}
	white, table := flatCube(t, ibl.Vec3{X: 1, Y: 1, Z: 1}), brdfTable(t)
	mirror := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Metalness: 1, Roughness: 0.001}
	for name, baked := range map[string]engine.RenderIBL{
		"no table":     {Radiance: white, Irradiance: white},
		"no radiance":  {Radiance: "/env/none.ktx2", Irradiance: white, BRDFLUT: table},
		"table a cube": {Radiance: white, Irradiance: white, BRDFLUT: white},
		"huge":         {Radiance: bakedURL(t, huge, nil), Irradiance: white, BRDFLUT: table},
		"swapped":      {Radiance: table, Irradiance: white, BRDFLUT: table},
	} {
		var renderer *Renderer
		got := drawWall(t, engine.RenderEnvironment{EnvMap: flatHDR(0, 128, 0, 129), ToneMapping: "linear", World: &engine.RenderWorld{IBL: baked}}, mirror, func(r *Renderer) { renderer = r })
		if !colorsNear(got, [3]uint8{0, 255, 0}, 4) {
			t.Errorf("%s: %v, want the green of the environment map", name, got)
		}
		if len(renderer.Stats().Unsupported) == 0 {
			t.Errorf("%s: nothing reported", name)
		}
	}
}
