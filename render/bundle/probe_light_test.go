package bundle

import (
	"math"
	"testing"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/engine"
)

// testHarmonics gives every band and channel a value of its own. The first band
// keeps the light positive in every direction.
func testHarmonics() (*[9][3]float64, ibl.SH9) {
	var c [9][3]float64
	var sh ibl.SH9
	for i := range c {
		c[i] = [3]float64{0.11 * float64(i%4), -0.07 * float64(i%5), 0.05 * float64(i%3+1)}
		if i == 0 {
			c[i] = [3]float64{3, 4, 5}
		}
		sh[i] = ibl.Vec3{X: c[i][0], Y: c[i][1], Z: c[i][2]}
	}
	return &c, sh
}

func (p *probeLight) at(n [3]float64) (out [3]float64) {
	x, y, z := n[0], n[1], n[2]
	for j := range out {
		for i, v := range [4]float64{x, y, z, 1} {
			out[j] += float64(p[4*j+i]) * v
		}
		for i, v := range [4]float64{x * y, y * z, z * z, z * x} {
			out[j] += float64(p[12+4*j+i]) * v
		}
		out[j] += float64(p[24+j]) * (x*x - y*y)
	}
	return out
}

// TestProbeLightMatchesTheBakedIrradiance compares the packed terms with the
// irradiance that assetpipe/ibl evaluates from the same coefficients.
func TestProbeLightMatchesTheBakedIrradiance(t *testing.T) {
	coefficients, sh := testHarmonics()
	for _, turn := range []float64{0, 0.7, -2} {
		packed := resolveProbeLight(&engine.RenderBundle{Environment: engine.RenderEnvironment{
			EnvIntensity: 0.5, EnvRotation: turn, World: &engine.RenderWorld{IBL: engine.RenderIBL{SphericalHarmonics: coefficients}}}}, false)
		for _, n := range [][3]float64{{1, 0, 0}, {0, 1, 0}, {0, 0, 1}, {-1, 0, 0}, {0.48, -0.6, 0.64}, {-0.36, 0.48, -0.8}} {
			sin, cos := math.Sincos(turn)
			want := ibl.IrradianceFromSH(sh, ibl.Vec3{X: n[0]*cos + n[2]*sin, Y: n[1], Z: n[2]*cos - n[0]*sin})
			got := packed.at(n)
			for j, w := range [3]float64{want.X, want.Y, want.Z} {
				if math.Abs(got[j]-0.5*w) > 1e-5 {
					t.Errorf("turn %g, normal %v, channel %d: %g, want %g", turn, n, j, got[j], 0.5*w)
				}
			}
		}
	}
}

func TestLightProbeCoefficientsLightTheWall(t *testing.T) {
	wall := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Roughness: 1}
	dark := engine.RenderEnvironment{ToneMapping: "linear", AmbientColor: "#000000", SkyColor: "#000000", GroundColor: "#000000"}
	draw := func(env engine.RenderEnvironment, lights ...engine.RenderLight) [3]uint8 {
		t.Helper()
		return drawLitWall(t, env, wall, nil, lights...)
	}
	// The second band is Y, Z, X. The wall faces +Z, so red light comes from the
	// front, green from the back and blue from above.
	c := [9][3]float64{0: {0.5, 0.5, 0.5}, 1: {0, 0, 1}, 2: {1, -1, 0}}
	probe := engine.RenderLight{Kind: "light-probe", Color: "#ffffff", Intensity: 1, Coefficients: &c}
	level := func(front float64) uint8 {
		return linearToSRGBByte(float32(math.Max(0, 0.5*probeBand0+front*probeBand1)))
	}
	got, want := draw(dark, probe), [3]uint8{level(1), level(-1), level(0)}
	if !colorsNear(got, want, 1) {
		t.Errorf("the probe lights the wall %v, want %v", got, want)
	}
	probe.Coefficients = nil
	if got := draw(dark, probe); !colorsNear(got, [3]uint8{255, 255, 255}, 0) {
		t.Errorf("a probe without coefficients gives %v, want flat light", got)
	}

	own := dark
	own.World = &engine.RenderWorld{IBL: engine.RenderIBL{SphericalHarmonics: &c}}
	if got := draw(own); !colorsNear(got, want, 1) {
		t.Errorf("the harmonics of the environment light the wall %v, want %v", got, want)
	}
	own.EnvMap = flatHDR(0, 128, 0, 129)
	if got := draw(own); got[0] > 10 || got[1] < 200 {
		t.Errorf("with an environment image the wall is %v, want its green alone", got)
	}
}
