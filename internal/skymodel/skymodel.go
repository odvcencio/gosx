// Package skymodel evaluates the analytic daylight sky of scene.Sky.
//
// It follows Preetham, Shirley and Smits, "A Practical Analytic Model for
// Daylight" (SIGGRAPH 1999), in the single-scattering real-time form of Hoffman
// and Preetham, "Rendering Outdoor Light Scattering in Real Time" (GDC 2002). The
// shaders (sceneSkyPhysicalShaderSource and render/bundle/sky.go) and
// sceneSkyPhysicalParams in 16c-scene-shared-pbr.ts implement the same steps;
// keep them in step.
package skymodel

import (
	"math"

	"m31labs.dev/gosx/det"
)

const (
	defaultTurbidity = 10
	defaultRayleigh  = 2
	defaultMie       = 0.005
	defaultMieG      = 0.8
	defaultDiskDeg   = 0.53
	// Optical depth of the Rayleigh and Mie layers at the zenith, meters.
	rayleighZenith = 8400
	mieZenith      = 1250
	// Sun illuminance and its fall-off as the sun nears the horizon.
	sunEE        = 1000
	sunCutoff    = math.Pi / 1.95
	sunSteepness = 1.5
)

// Total Rayleigh scattering coefficient at sea level for 680, 550 and
// 450 nm (1/m), and the Mie wavelength term pi*(2pi/lambda)^(v-2)*K with
// Junge exponent v = 4 and K = (0.686, 0.678, 0.666).
var (
	totalRayleigh = [3]float64{5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5}
	mieConst      = [3]float64{1.8399918514433978e14, 2.7798023919660528e14, 4.0790479543861094e14}
)

// Params are the authored values. Zero means the default of scene.Sky, and the
// ranges are the caller's to keep.
type Params struct {
	Sun                            [3]float64 // a unit vector toward the sun
	Turbidity, Rayleigh, Mie, MieG float64
	SunDiskRadius                  float64 // degrees, negative for no disk
	Tint                           [3]int  // sRGB bytes
	TintStrength, ZenithDarken     float64
}

// Terms holds the parts that do not depend on the view direction. The browser
// computes the same values once per frame.
type Terms struct {
	BetaR, BetaM  [3]float64
	SunE, SunFade float64
	Sun           [3]float64
	DiskCos, G    float64 // DiskCos is 2 without a disk
	// TintStrength and Darken are exactly 0 when unset, which makes both terms
	// exact no-ops.
	Tint                 [3]int
	TintStrength, Darken float64
}

// tintGamma decodes the 8-bit sRGB tint colour to the sky's radiance units. The
// shaders use the same exponent.
const tintGamma = 2.2

func orDefault(v, def float64) float64 {
	if v == 0 {
		return def
	}
	return v
}

// New prepares a sky.
func New(s Params) Terms {
	turbidity := orDefault(s.Turbidity, defaultTurbidity)
	rayleigh := orDefault(s.Rayleigh, defaultRayleigh)
	mie := orDefault(s.Mie, defaultMie)
	disk := orDefault(s.SunDiskRadius, defaultDiskDeg)
	p := Terms{Sun: s.Sun, G: orDefault(s.MieG, defaultMieG), Tint: s.Tint}
	p.TintStrength = math.Max(0, math.Min(1, s.TintStrength))
	p.Darken = math.Max(0, math.Min(1, s.ZenithDarken))
	zenith := det.Acos(math.Max(-1, math.Min(1, p.Sun[1])))
	p.SunE = float64(sunEE * math.Max(0, 1-det.Exp(-((sunCutoff-zenith)/sunSteepness))))
	p.SunFade = 1 - math.Max(0, math.Min(1, 1-det.Exp(p.Sun[1])))
	// Below the horizon the fade can exceed a small authored Rayleigh value;
	// a negative coefficient would make the extinction grow and pow() NaN.
	rayleighCoefficient := math.Max(0, rayleigh-(1-p.SunFade))
	c := float64(0.2 * turbidity * 10e-18)
	for i := 0; i < 3; i++ {
		p.BetaR[i] = float64(totalRayleigh[i] * rayleighCoefficient)
		p.BetaM[i] = float64(0.434 * c * mieConst[i] * mie)
	}
	if disk < 0 {
		p.DiskCos = 2 // cos never exceeds 1: no disk
	} else {
		p.DiskCos = det.Cos(disk * math.Pi / 180)
	}
	return p
}

// SunLight returns the light of the sun at sea level, in the units of Radiance.
func (p Terms) SunLight() (light [3]float64) {
	zenith := det.Acos(math.Max(0, math.Min(1, p.Sun[1])))
	inverse := 1 / (det.Cos(zenith) + float64(0.15*det.Pow(93.885-zenith*180/math.Pi, -1.253)))
	for i := range light {
		depth := float64(p.BetaR[i]*rayleighZenith*inverse) + float64(p.BetaM[i]*mieZenith*inverse)
		light[i] = float64(det.Exp(-depth) * p.SunE * 0.012)
	}
	return light
}

// Radiance returns the linear radiance along a unit direction. The result is
// display-referred for the ACES tone mapper at exposure about 0.5 to 1.
func (p Terms) Radiance(dir [3]float64) [3]float64 {
	zenith := det.Acos(math.Max(0, math.Min(1, dir[1])))
	inverse := 1 / (det.Cos(zenith) + float64(0.15*det.Pow(93.885-zenith*180/math.Pi, -1.253)))
	sR := float64(rayleighZenith * inverse)
	sM := float64(mieZenith * inverse)
	cosTheta := float64(dir[0]*p.Sun[0]) + float64(dir[1]*p.Sun[1]) + float64(dir[2]*p.Sun[2])
	rPhase := float64(3 / (16 * math.Pi) * (1 + float64(cosTheta*cosTheta)))
	g2 := float64(p.G * p.G)
	mPhase := 1 / (4 * math.Pi) * (1 - g2) / det.Pow(1-float64(2*p.G*cosTheta)+g2, 1.5)
	horizonMix := math.Max(0, math.Min(1, det.Pow(1-p.Sun[1], 5)))
	disk := 0.0
	if p.DiskCos <= 1 {
		disk = smoothstep(p.DiskCos, p.DiskCos+0.00002, cosTheta)
	}
	exponent := 1 / (1.2 + float64(1.2*p.SunFade))
	offset := [3]float64{0, 0.0003, 0.00075}
	var out [3]float64
	for i := 0; i < 3; i++ {
		fex := det.Exp(-(float64(p.BetaR[i]*sR) + float64(p.BetaM[i]*sM)))
		scatter := (float64(p.BetaR[i]*rPhase) + float64(p.BetaM[i]*mPhase)) / math.Max(p.BetaR[i]+p.BetaM[i], 1e-30)
		lin := det.Pow(math.Max(float64(p.SunE*scatter*(1-fex)), 0), 1.5)
		lin = float64(lin * mix(1, det.Pow(math.Max(float64(p.SunE*scatter*fex), 0), 0.5), horizonMix))
		l0 := float64(0.1*fex) + float64(p.SunE*19000*fex*disk)
		color := float64((lin+l0)*0.04) + offset[i]
		out[i] = det.Pow(math.Max(color, 0), exponent)
	}
	return p.shape(dir, out)
}

// shape applies ZenithDarken and the horizon tint to the radiance, in that
// order. The shaders do the same after the Preetham terms.
//
//	darkening: rad *= 1 - ZenithDarken * smoothstep(0.2, 1, dir.y)
//	tint:      w = pow(1 - max(dir.y, 0), 3)
//	           face = 0.5 + 0.5 * dot(dirXZ, sunXZ) / sqrt(max(|dirXZ|^2 * |sunXZ|^2, 1e-12))
//	           k = w * face * HorizonTintStrength
//	           rad = rad * (1 - k) + tint * k
//
// A zero ZenithDarken or HorizonTintStrength skips its term, so the output
// is bit-identical to a sky that never had the fields.
func (p Terms) shape(dir [3]float64, rad [3]float64) [3]float64 {
	if p.Darken > 0 {
		scale := 1 - float64(p.Darken*smoothstep(0.2, 1, dir[1]))
		for i := range rad {
			rad[i] = float64(rad[i] * scale)
		}
	}
	if p.TintStrength > 0 {
		w := det.Pow(1-math.Max(dir[1], 0), 3)
		dd := float64(dir[0]*dir[0]) + float64(dir[2]*dir[2])
		ss := float64(p.Sun[0]*p.Sun[0]) + float64(p.Sun[2]*p.Sun[2])
		dot := float64(dir[0]*p.Sun[0]) + float64(dir[2]*p.Sun[2])
		face := 0.5 + float64(0.5*dot/math.Sqrt(math.Max(float64(dd*ss), 1e-12)))
		k := float64(float64(w*face) * p.TintStrength)
		for i := range rad {
			tint := float64(det.Pow(float64(p.Tint[i])/255, tintGamma))
			rad[i] = float64(rad[i]*(1-k)) + float64(tint*k)
		}
	}
	return rad
}

func smoothstep(e0, e1, x float64) float64 {
	t := math.Max(0, math.Min(1, (x-e0)/(e1-e0)))
	return float64(t * t * (3 - 2*t))
}

func mix(a, b, t float64) float64 { return a + float64((b-a)*t) }
