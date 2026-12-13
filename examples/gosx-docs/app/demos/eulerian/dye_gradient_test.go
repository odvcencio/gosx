package eulerian_test

import (
	"math"
	"os"
	"strings"
	"testing"
)

// dyeSource returns dye.sel decoded from its YAML data wrapper.
func dyeSource(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("dye.sel")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	s = strings.ReplaceAll(s, "\\n", "\n")
	s = strings.ReplaceAll(s, "\\\"", "\"")
	return s
}

func TestDyeDirectionalEdgeLightFromBilinearGradient(t *testing.T) {
	src := dyeSource(t)

	// Gradient derived in the existing single load branch, no extra samples.
	if n := strings.Count(src, "load(densityField,"); n != 1 {
		t.Fatalf("densityField load count = %d, want 1", n)
	}
	for _, want := range []string{
		"gradX = mix(texel.g - texel.r, texel.a - texel.b, f.y)",
		"gradY = mix(texel.b - texel.r, texel.a - texel.g, f.x)",
		"smoke = mix(mix(texel.r, texel.g, f.x), mix(texel.b, texel.a, f.x), f.y)",
	} {
		if !strings.Contains(src, want) {
			t.Errorf("missing %q", want)
		}
	}
	// Gradient assignments must sit inside the load branch.
	loadAt := strings.Index(src, "load(densityField,")
	branchEnd := strings.Index(src[loadAt:], "\n        }")
	if branchEnd < 0 {
		t.Fatal("load branch does not close at expected indent")
	}
	branch := src[loadAt : loadAt+branchEnd]
	for _, want := range []string{"gradX =", "gradY ="} {
		if !strings.Contains(branch, want) {
			t.Errorf("load branch missing %q", want)
		}
	}

	// Bounded soft directional term, keyed from upper left (the disk light
	// grows with +localPos.y and shrinks with +localPos.x): a left/top edge
	// has gradX > 0 / gradY < 0 and must face the key.
	for _, want := range []string{
		"clamp((0.66 * gradX - 0.75 * gradY) / (gradLen + 0.0001), -1.0, 1.0)",
		"gradLen / (gradLen + 0.08)",
		"vec3f(0.22, 0.33, 0.50) * clamp(edgeLight, 0.0, 1.0)",  // cool key
		"vec3f(0.20, 0.09, 0.02) * clamp(-edgeLight, 0.0, 1.0)", // muted warm transmission
		"smoothstep(0.033, 0.12, smoke) * (1.0 - smoothstep(0.40, 0.65, smoke))",
		"mix(rim, litFluid,",
	} {
		if !strings.Contains(src, want) {
			t.Errorf("missing %q", want)
		}
	}

	// No synthetic motion or extra fields.
	for _, banned := range []string{"sin(", "cos(", "time", "noise", "texture("} {
		if strings.Contains(strings.ToLower(src), banned) {
			t.Errorf("source contains banned %q", banned)
		}
	}

	// Numeric mirror of the shader terms: zero field and white core are
	// untouched, and the key side is lit cool while the far side warms.
	edgeLight := func(dx, dy float64) float64 {
		l := math.Hypot(dx, dy)
		facing := math.Max(-1, math.Min(1, (0.66*dx-0.75*dy)/(l+0.0001)))
		return facing * (l / (l + 0.08))
	}
	smoothstep := func(a, b, x float64) float64 {
		u := math.Max(0, math.Min(1, (x-a)/(b-a)))
		return u * u * (3 - 2*u)
	}
	mask := func(smoke float64) float64 {
		return smoothstep(0.033, 0.12, smoke) * (1 - smoothstep(0.40, 0.65, smoke))
	}
	if got := edgeLight(0, 0) * mask(0); got != 0 {
		t.Errorf("zero field edge term = %v, want 0 (night protected)", got)
	}
	if got := mask(0); got != 0 {
		t.Errorf("zero field mask = %v, want 0", got)
	}
	if got := mask(0.78); got != 0 {
		t.Errorf("white-core mask = %v, want 0 (core protected)", got)
	}
	if !(edgeLight(0.2, -0.2) > 0.5) {
		t.Errorf("upper-left facing edge = %v, want strongly positive", edgeLight(0.2, -0.2))
	}
	if !(edgeLight(-0.2, 0.2) < -0.5) {
		t.Errorf("lower-right facing edge = %v, want strongly negative (warm side)", edgeLight(-0.2, 0.2))
	}
	if m := mask(0.25); !(m > 0.9) {
		t.Errorf("mid-density edge mask = %v, want ~1", m)
	}
	// Saturation stays bounded for arbitrarily steep gradients.
	if got := math.Abs(edgeLight(100, -100)); got > 1 {
		t.Errorf("steep gradient edgeLight magnitude = %v, want <= 1", got)
	}
}
