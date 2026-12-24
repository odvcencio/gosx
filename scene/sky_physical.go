package scene

import (
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/internal/skymodel"
)

// SunDirectionFromAngles returns the unit direction toward a sun at the
// given elevation above the horizon and azimuth, in degrees. Azimuth 0
// faces -Z; positive azimuth turns toward +X.
func SunDirectionFromAngles(elevationDeg, azimuthDeg float64) Vector3 {
	el := elevationDeg * math.Pi / 180
	az := azimuthDeg * math.Pi / 180
	return Vector3{X: float64(det.Sin(az) * det.Cos(el)), Y: det.Sin(el), Z: float64(-det.Cos(az) * det.Cos(el))}
}

func normalizeSunDirection(v Vector3) Vector3 {
	length := math.Sqrt(float64(v.X*v.X) + float64(v.Y*v.Y) + float64(v.Z*v.Z))
	if length < 1e-9 || math.IsNaN(length) || math.IsInf(length, 0) {
		return SunDirectionFromAngles(6, 0)
	}
	return Vector3{X: v.X / length, Y: v.Y / length, Z: v.Z / length}
}

// physicalSkyParams holds the per-sky terms that do not depend on the view
// direction.
type physicalSkyParams struct {
	skymodel.Terms
	intensity float64
}

// physicalSkyTint parses HorizonTint ("#rgb" or "#rrggbb") into 8-bit
// channels and reports false for a missing or malformed colour.
func physicalSkyTint(hex string) ([3]int, bool) {
	hex = strings.TrimSpace(hex)
	if !strings.HasPrefix(hex, "#") {
		return [3]int{}, false
	}
	rgb, ok := crowdHexRGB(hex)
	if !ok {
		return [3]int{}, false
	}
	return [3]int{int(rgb[0]), int(rgb[1]), int(rgb[2])}, true
}

func newPhysicalSkyParams(s Sky) physicalSkyParams {
	sun := normalizeSunDirection(s.SunDirection)
	params := skymodel.Params{Sun: [3]float64{sun.X, sun.Y, sun.Z}, Turbidity: s.Turbidity, Rayleigh: s.Rayleigh,
		Mie: s.MieCoefficient, MieG: s.MieDirectionalG, SunDiskRadius: s.SunDiskRadius, ZenithDarken: s.ZenithDarken}
	if tint, ok := physicalSkyTint(s.HorizonTint); ok {
		params.Tint, params.TintStrength = tint, s.HorizonTintStrength
	}
	p := physicalSkyParams{Terms: skymodel.New(params), intensity: s.Intensity}
	if p.intensity == 0 {
		p.intensity = 1
	}
	return p
}

// PhysicalRadiance returns the linear radiance of a physical-mode sky seen
// along dir (any length; it is normalized). includeSun adds the sun disk;
// leave it out when baking IBL, because the key DirectionalLight already
// carries the sun and a tiny, very bright disk makes prefiltered maps noisy.
// The result is display-referred for the ACES tone mapper at exposure
// about 0.5 to 1, like the reference real-time implementations.
func (s Sky) PhysicalRadiance(dir Vector3, includeSun bool) (r, g, b float64) {
	p := newPhysicalSkyParams(s)
	if !includeSun {
		p.DiskCos = 2
	}
	out := p.radiance(normalizeSunDirection(dir))
	return out[0], out[1], out[2]
}

func (p physicalSkyParams) radiance(dir Vector3) [3]float64 {
	out := p.Radiance([3]float64{dir.X, dir.Y, dir.Z})
	for i := range out {
		out[i] = float64(out[i] * p.intensity)
	}
	return out
}

// fillPhysicalSkyGradient sets any unset gradient stop to the model's color
// at the zenith, the horizon (facing the sun's azimuth) and below the
// horizon, through ACES and the sRGB transfer, so a backend without the
// physical pass still shows a matching background.
func fillPhysicalSkyGradient(s *Sky) {
	p := newPhysicalSkyParams(*s)
	p.DiskCos = 2
	flat := det.Hypot(p.Sun[0], p.Sun[2])
	toward := Vector3{X: 0, Y: 0, Z: -1}
	if flat > 1e-6 {
		toward = Vector3{X: p.Sun[0] / flat, Z: p.Sun[2] / flat}
	}
	hex := func(dir Vector3) string {
		c := p.radiance(normalizeSunDirection(dir))
		var b [3]int
		for i := range c {
			b[i] = int(math.Round(float64(srgbEncodeSky(acesSky(c[i])) * 255)))
		}
		return fmt.Sprintf("#%02x%02x%02x", b[0], b[1], b[2])
	}
	if s.TopColor == "" {
		s.TopColor = hex(Vector3{Y: 1})
	}
	if s.HorizonColor == "" {
		s.HorizonColor = hex(Vector3{X: toward.X, Y: 0.02, Z: toward.Z})
	}
	if s.BottomColor == "" {
		s.BottomColor = hex(Vector3{X: toward.X, Y: -0.2, Z: toward.Z})
	}
}

// acesSky is the Narkowicz fit of the ACES filmic curve.
func acesSky(x float64) float64 {
	v := (x * (float64(2.51*x) + 0.03)) / (float64(x*(float64(2.43*x)+0.59)) + 0.14)
	return math.Max(0, math.Min(1, v))
}

func srgbEncodeSky(c float64) float64 {
	if c <= 0.0031308 {
		return float64(c * 12.92)
	}
	return float64(1.055*det.Pow(c, 1/2.4)) - 0.055
}
