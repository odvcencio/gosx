package scene

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene/capability"
)

func TestGradientSkyWireHasNoPhysicalKeys(t *testing.T) {
	props := Props{Environment: Environment{Sky: &Sky{Mode: "gradient", TopColor: "#123456"}}}
	wire, err := json.Marshal(props.SceneIR().Environment)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"sunDirection", "turbidity", "rayleigh", "mieCoefficient", "mieDirectionalG", "sunDiskRadius"} {
		if strings.Contains(string(wire), key) {
			t.Fatalf("gradient sky wire carries %q: %s", key, wire)
		}
	}
}

func TestPhysicalSkyLowersNormalizedAndFillsFallbackStops(t *testing.T) {
	props := Props{Environment: Environment{Sky: &Sky{
		Mode: " Physical ", SunDirection: Vector3{Y: 3, Z: -4}, Turbidity: 40, Rayleigh: -1, MieDirectionalG: 2, SunDiskRadius: 9,
	}}}
	ir := props.SceneIR()
	sky := ir.Environment.Sky
	if sky == nil || sky.Mode != "physical" {
		t.Fatalf("sky = %#v", sky)
	}
	if math.Abs(sky.SunDirection.Y-0.6) > 1e-12 || math.Abs(sky.SunDirection.Z+0.8) > 1e-12 {
		t.Fatalf("sun direction not normalized: %#v", sky.SunDirection)
	}
	if sky.Turbidity != 20 || sky.Rayleigh != 0 || sky.MieDirectionalG != 0.999 || sky.SunDiskRadius != 5 {
		t.Fatalf("parameters not clamped: %#v", sky)
	}
	for _, stop := range []string{sky.TopColor, sky.HorizonColor, sky.BottomColor} {
		if len(stop) != 7 || stop[0] != '#' {
			t.Fatalf("fallback stops not filled: %#v", sky)
		}
	}
	if !featureSet(collectFeatures(ir))[capability.FeatureSkyPhysical] {
		t.Fatalf("physical sky did not raise %s", capability.FeatureSkyPhysical)
	}
	authored := Props{Environment: Environment{Sky: &Sky{Mode: "physical", HorizonColor: "#010203"}}}
	if got := authored.SceneIR().Environment.Sky.HorizonColor; got != "#010203" {
		t.Fatalf("an authored stop was replaced: %s", got)
	}
}

func TestPhysicalSkyZeroSunDirectionUsesDefault(t *testing.T) {
	sky := normalizeSky(&Sky{Mode: "physical"})
	want := SunDirectionFromAngles(6, 0)
	if math.Abs(sky.SunDirection.Y-want.Y) > 1e-12 || math.Abs(sky.SunDirection.Z-want.Z) > 1e-12 {
		t.Fatalf("sun = %#v, want %#v", sky.SunDirection, want)
	}
}

func TestPhysicalSkyRadianceBehavesLikeDaylight(t *testing.T) {
	noon := Sky{Mode: "physical", SunDirection: SunDirectionFromAngles(60, 0)}
	r, _, b := noon.PhysicalRadiance(Vector3{Y: 1}, false)
	if !(b > r) {
		t.Fatalf("noon zenith should be blue: r=%v b=%v", r, b)
	}
	sunset := Sky{Mode: "physical", SunDirection: SunDirectionFromAngles(2, 0)}
	r, _, b = sunset.PhysicalRadiance(Vector3{Y: 0.03, Z: -1}, false)
	if !(r > b) {
		t.Fatalf("sunset horizon toward the sun should be red: r=%v b=%v", r, b)
	}
	awayR, _, _ := sunset.PhysicalRadiance(Vector3{Y: 0.03, Z: 1}, false)
	if !(r > awayR) {
		t.Fatalf("the horizon toward the sun should be brighter than away from it: %v <= %v", r, awayR)
	}
	sunDir := sunset.SunDirection
	withSun, _, _ := sunset.PhysicalRadiance(sunDir, true)
	without, _, _ := sunset.PhysicalRadiance(sunDir, false)
	if !(withSun > 3*without) {
		t.Fatalf("the sun disk should dominate: with=%v without=%v", withSun, without)
	}
	hidden := sunset
	hidden.SunDiskRadius = -1
	if got, _, _ := hidden.PhysicalRadiance(sunDir, true); got != without {
		t.Fatalf("a negative disk radius should hide the sun: %v vs %v", got, without)
	}
	for _, dir := range []Vector3{{Y: -1}, {X: 1}, {Z: -1, Y: -0.3}, {}} {
		r, g, b := noon.PhysicalRadiance(dir, true)
		for _, v := range []float64{r, g, b} {
			if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
				t.Fatalf("radiance along %#v is %v %v %v", dir, r, g, b)
			}
		}
	}
	bright := noon
	bright.Intensity = 2
	r1, _, _ := noon.PhysicalRadiance(Vector3{Y: 1}, false)
	r2, _, _ := bright.PhysicalRadiance(Vector3{Y: 1}, false)
	if math.Abs(r2-2*r1) > 1e-12 {
		t.Fatalf("intensity should scale linearly: %v vs %v", r2, 2*r1)
	}
}

// TestPhysicalSkyParamsGolden pins the per-frame parameter block that the
// browser packs (sceneSkyPhysicalParams in 16c-scene-shared-pbr.ts). The
// JavaScript test scene3d-sky-physical.test.ts asserts the same numbers.
func TestPhysicalSkyParamsGolden(t *testing.T) {
	p := newPhysicalSkyParams(Sky{Mode: "physical", SunDirection: SunDirectionFromAngles(8, 20), Turbidity: 6, Rayleigh: 1.5, MieCoefficient: 0.004, MieDirectionalG: 0.85, SunDiskRadius: 0.6})
	got := []float64{p.betaR[0], p.betaR[1], p.betaR[2], p.sunE, p.betaM[0], p.betaM[1], p.betaM[2], p.sunFade, p.diskCos}
	want := []float64{8.706814e-06, 2.034437e-05, 4.539885e-05, 1.130223e+02, 3.833071e-06, 5.790884e-06, 8.497473e-06, 1, 9.999452e-01}
	for i := range got {
		if math.Abs(got[i]-want[i]) > 1e-6*math.Abs(want[i]) {
			t.Fatalf("param %d = %.6e, want %.6e (all: %.6e)", i, got[i], want[i], got)
		}
	}
	c := p.radiance(normalizeSunDirection(Vector3{X: 0.2, Y: 0.1, Z: -1}))
	for _, v := range c {
		if !(v > 0) {
			t.Fatalf("radiance = %v", c)
		}
	}
}

// TestPhysicalSkyNeverProducesNaN sweeps the allowed parameter space around
// the horizon, where the sun fade can exceed a small Rayleigh value.
func TestPhysicalSkyNeverProducesNaN(t *testing.T) {
	for el := -12.0; el <= 12; el += 0.25 {
		for _, rayleigh := range []float64{0.0005, 0.005, 0.02, 0.2, 2, 8} {
			for _, turbidity := range []float64{1, 10, 20} {
				for _, mie := range []float64{0.0001, 0.005, 0.1} {
					s := Sky{Mode: "physical", SunDirection: SunDirectionFromAngles(el, 30), Rayleigh: rayleigh, Turbidity: turbidity, MieCoefficient: mie}
					for _, dir := range []Vector3{{Y: 1}, {Y: 0.01, Z: -1}, {Y: -0.5, X: 1}, s.SunDirection} {
						r, g, b := s.PhysicalRadiance(dir, true)
						if math.IsNaN(r+g+b) || math.IsInf(r+g+b, 0) || r < 0 || g < 0 || b < 0 {
							t.Fatalf("el=%v rayleigh=%v turbidity=%v mie=%v dir=%v gives %v %v %v", el, rayleigh, turbidity, mie, dir, r, g, b)
						}
					}
					n := normalizeSky(&s)
					for _, stop := range []string{n.TopColor, n.HorizonColor, n.BottomColor} {
						if len(stop) != 7 || strings.ContainsAny(stop[1:], "-+NI") {
							t.Fatalf("el=%v rayleigh=%v: invalid fallback stop %q", el, rayleigh, stop)
						}
					}
				}
			}
		}
	}
}

// skyGridDirections is the direction grid that the zero-value tests sweep:
// elevations from below the horizon to the zenith around the full compass.
func skyGridDirections() []Vector3 {
	var dirs []Vector3
	for el := -20.0; el <= 90; el += 5 {
		for az := 0.0; az < 360; az += 30 {
			dirs = append(dirs, SunDirectionFromAngles(el, az))
		}
	}
	return dirs
}

// skyGridHash hashes the bit patterns of PhysicalRadiance over the grid, for
// a set of skies, with and without the sun disk.
func skyGridHash(skies []Sky) string {
	h := sha256.New()
	var buf [8]byte
	for _, s := range skies {
		for _, dir := range skyGridDirections() {
			for _, disk := range []bool{false, true} {
				r, g, b := s.PhysicalRadiance(dir, disk)
				for _, v := range []float64{r, g, b} {
					binary.LittleEndian.PutUint64(buf[:], math.Float64bits(v))
					h.Write(buf[:])
				}
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func skyGridSkies() []Sky {
	return []Sky{
		{Mode: "physical"},
		{Mode: "physical", SunDirection: SunDirectionFromAngles(2, 40), Rayleigh: 5, Intensity: 0.68},
		{Mode: "physical", SunDirection: SunDirectionFromAngles(45, 200), Turbidity: 4, MieCoefficient: 0.02, MieDirectionalG: 0.9},
		{Mode: "physical", SunDirection: SunDirectionFromAngles(-4, 10), Turbidity: 16, Rayleigh: 3, SunDiskRadius: 2},
	}
}

// TestPhysicalSkyZeroTintFieldsAreBitIdentical pins the output of the model
// with HorizonTint, HorizonTintStrength and ZenithDarken unset. The hash was
// computed with the code before those fields existed (origin/main,
// 6 December 2026), so a changed bit anywhere on the grid fails the test.
func TestPhysicalSkyZeroTintFieldsAreBitIdentical(t *testing.T) {
	const before = "f0a371a4623267b94b4491f3ce49047edb663c501f17c9b1afc455290601af2e"
	if got := skyGridHash(skyGridSkies()); got != before {
		t.Fatalf("zero-value sky changed: hash %s, want %s", got, before)
	}
	// A tint colour with zero strength, and a strength with no colour, are
	// also exact no-ops.
	var withColour, withStrength []Sky
	for _, s := range skyGridSkies() {
		c := s
		c.HorizonTint = "#ff8040"
		withColour = append(withColour, c)
		d := s
		d.HorizonTintStrength = 0.8
		withStrength = append(withStrength, d)
	}
	if got := skyGridHash(withColour); got != before {
		t.Fatalf("tint colour with zero strength changed the output: %s", got)
	}
	if got := skyGridHash(withStrength); got != before {
		t.Fatalf("tint strength with no colour changed the output: %s", got)
	}
}

func skyDisplayByte(v float64) int { return int(math.Round(srgbEncodeSky(acesSky(v)) * 255)) }

func skyDisplayRGB(s Sky, dir Vector3) [3]int {
	r, g, b := s.PhysicalRadiance(dir, false)
	return [3]int{skyDisplayByte(r), skyDisplayByte(g), skyDisplayByte(b)}
}

// TestPhysicalSkyHorizonTintWarmsSunSideAndKeepsBlueZenith is the sunset case
// from issue 989: a 2 degree sun with high Rayleigh gives a mauve horizon.
func TestPhysicalSkyHorizonTintWarmsSunSideAndKeepsBlueZenith(t *testing.T) {
	base := Sky{Mode: "physical", SunDirection: SunDirectionFromAngles(2, 0), Rayleigh: 5, Intensity: 0.68}
	tinted := base
	tinted.HorizonTint = "#ff6a2a"
	tinted.HorizonTintStrength = 0.85
	tinted.ZenithDarken = 0.35

	sunSide := SunDirectionFromAngles(4, 0)
	away := SunDirectionFromAngles(4, 180)
	zenith := Vector3{Y: 1}

	was := skyDisplayRGB(base, sunSide)
	now := skyDisplayRGB(tinted, sunSide)
	t.Logf("sun side near horizon: base rgb %v (r-b %d), tinted rgb %v (r-b %d)", was, was[0]-was[2], now, now[0]-now[2])
	if now[0]-now[2] < 40 {
		t.Fatalf("tinted sun-side red-blue = %d, want >= 40 (rgb %v)", now[0]-now[2], now)
	}
	if was[0]-was[2] >= 40 {
		t.Fatalf("the untinted sky already reaches red-blue %d; the test does not show the tint", was[0]-was[2])
	}
	top := skyDisplayRGB(tinted, zenith)
	t.Logf("zenith: tinted rgb %v, base rgb %v", top, skyDisplayRGB(base, zenith))
	if top[2] <= top[0] {
		t.Fatalf("zenith blue %d must exceed red %d", top[2], top[0])
	}
	// The tint fades away from the sun and towards the zenith.
	opposite := skyDisplayRGB(tinted, away)
	if opposite[0]-opposite[2] >= now[0]-now[2] {
		t.Fatalf("anti-sun red-blue %d should be below sun-side %d", opposite[0]-opposite[2], now[0]-now[2])
	}
	if hi := skyDisplayRGB(tinted, SunDirectionFromAngles(60, 0)); hi[2] <= hi[0] {
		t.Fatalf("blue should lead red high in the sky: %v", hi)
	}
	// ZenithDarken lowers the zenith and leaves the horizon alone.
	noDark := tinted
	noDark.ZenithDarken = 0
	r0, _, _ := noDark.PhysicalRadiance(zenith, false)
	r1, _, _ := tinted.PhysicalRadiance(zenith, false)
	if math.Abs(r1-r0*(1-0.35)) > 1e-12*r0 {
		t.Fatalf("zenith darken: %v, want %v", r1, r0*0.65)
	}
	h0, _, _ := noDark.PhysicalRadiance(Vector3{X: 1, Y: 0.05}, false)
	h1, _, _ := tinted.PhysicalRadiance(Vector3{X: 1, Y: 0.05}, false)
	if h0 != h1 {
		t.Fatalf("ZenithDarken changed the horizon: %v vs %v", h0, h1)
	}
}

// TestPhysicalSkyHorizonTintFormula checks the terms against hand-computed values.
func TestPhysicalSkyHorizonTintFormula(t *testing.T) {
	s := Sky{Mode: "physical", SunDirection: SunDirectionFromAngles(3, 90), HorizonTint: "#ff8000", HorizonTintStrength: 0.5}
	plain := s
	plain.HorizonTint = ""
	dir := normalizeSunDirection(SunDirectionFromAngles(10, 90+60))
	w := math.Pow(1-dir.Y, 3)
	sun := normalizeSunDirection(s.SunDirection)
	face := 0.5 + 0.5*(dir.X*sun.X+dir.Z*sun.Z)/math.Sqrt((dir.X*dir.X+dir.Z*dir.Z)*(sun.X*sun.X+sun.Z*sun.Z))
	k := w * face * 0.5
	tint := [3]float64{math.Pow(1, 2.2), math.Pow(128.0/255, 2.2), 0}
	r, g, b := s.PhysicalRadiance(dir, false)
	pr, pg, pb := plain.PhysicalRadiance(dir, false)
	for i, pair := range [][2]float64{{r, pr}, {g, pg}, {b, pb}} {
		want := pair[1]*(1-k) + tint[i]*k
		if math.Abs(pair[0]-want) > 1e-12 {
			t.Fatalf("channel %d = %v, want %v", i, pair[0], want)
		}
	}
}

func TestPhysicalSkyHorizonTintNormalizeAndWire(t *testing.T) {
	n := normalizeSky(&Sky{Mode: "physical", HorizonTint: " #ff8000 ", HorizonTintStrength: 4, ZenithDarken: -1})
	if n.HorizonTint != "#ff8000" || n.HorizonTintStrength != 1 || n.ZenithDarken != 0 {
		t.Fatalf("normalized = %q %v %v", n.HorizonTint, n.HorizonTintStrength, n.ZenithDarken)
	}
	raw, err := json.Marshal(normalizeSky(&Sky{Mode: "physical"}))
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"horizonTint", "zenithDarken"} {
		if strings.Contains(string(raw), key) {
			t.Fatalf("an unset field leaks %q onto the wire: %s", key, raw)
		}
	}
	raw, _ = json.Marshal(n)
	for _, key := range []string{`"horizonTint":"#ff8000"`, `"horizonTintStrength":1`} {
		if !strings.Contains(string(raw), key) {
			t.Fatalf("wire lacks %s: %s", key, raw)
		}
	}
}
