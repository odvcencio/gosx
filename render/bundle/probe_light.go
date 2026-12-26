package bundle

import (
	"math"
	"strings"

	"m31labs.dev/gosx/engine"
)

// probeLight holds the diffuse light of every light probe and of the spherical
// harmonics of the environment, in the seven vec4 that both browser renderers
// use. Three vec4 hold the terms that are constant or linear in the normal, one
// per color channel, and three hold XY, YZ, ZZ and ZX. The last one holds the
// X²-Y² term of each channel, and is one in w when there is any light.
type probeLight [28]float32

// Each factor is a basis constant times the cosine lobe of its band.
const (
	probeBand0  = 0.282094792
	probeBand1  = 0.325735008
	probeBand2  = 0.273137108
	probeBandZZ = 0.078847891
	probeBandXY = 0.136568554
)

// resolveProbeLight reads the environment's harmonics only when no image lights
// the scene.
func resolveProbeLight(b *engine.RenderBundle, imageLit bool) probeLight {
	var out probeLight
	for i := range b.Lights {
		light := &b.Lights[i]
		if !lightHasHarmonics(light) {
			continue
		}
		intensity := light.Intensity
		if intensity == 0 {
			intensity = 1
		}
		tint := parseCSSColor(light.Color, [3]float32{1, 1, 1})
		out.add(light.Coefficients, [3]float64{float64(tint[0]) * intensity, float64(tint[1]) * intensity, float64(tint[2]) * intensity}, 0)
	}
	if own := worldOf(b.Environment.World).IBL.SphericalHarmonics; own != nil && !imageLit {
		intensity := b.Environment.EnvIntensity
		if intensity == 0 {
			intensity = 1
		}
		intensity = math.Max(0, intensity)
		out.add(own, [3]float64{intensity, intensity, intensity}, b.Environment.EnvRotation)
	}
	return out
}

// lightHasHarmonics reports a probe whose coefficients take the place of its flat
// light.
func lightHasHarmonics(light *engine.RenderLight) bool {
	return light.Coefficients != nil && strings.EqualFold(strings.TrimSpace(light.Kind), "light-probe")
}

// add folds one set of coefficients in, turned about the Y axis as rotateEnvY
// turns an environment.
func (p *probeLight) add(c *[9][3]float64, gain [3]float64, turn float64) {
	cos, sin := math.Cos(turn), math.Sin(turn)
	for j, g := range gain {
		l1, l2 := g*probeBand1, g*probeBand2
		zz := c[6][j] * g * probeBandZZ
		x, y, z, level := c[3][j]*l1, c[1][j]*l1, c[2][j]*l1, c[0][j]*g*probeBand0-zz
		xy, yz, z2, zx, w := c[4][j]*l2, c[5][j]*l2, 3*zz, c[7][j]*l2, c[8][j]*g*probeBandXY

		x, z = cos*x-sin*z, sin*x+cos*z
		xx := w*cos*cos + z2*sin*sin - zx*sin*cos
		shift := (xx - w) / 2
		xy, yz = xy*cos-yz*sin, xy*sin+yz*cos
		z2, zx = w*sin*sin+z2*cos*cos+zx*sin*cos-shift, 2*sin*cos*(w-z2)+zx*(cos*cos-sin*sin)
		w, level = (xx+w)/2, level+shift

		for i, v := range [4]float64{x, y, z, level} {
			p[4*j+i] += float32(v)
		}
		for i, v := range [4]float64{xy, yz, z2, zx} {
			p[12+4*j+i] += float32(v)
		}
		p[24+j] += float32(w)
	}
	p[27] = 1
}
