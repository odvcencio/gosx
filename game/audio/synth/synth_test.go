package synth

import (
	"encoding/binary"
	"flag"
	"math"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/game/audio/wav"
)

var wavDir = flag.String("synth-wav-dir", "", "write all recipes as 48 kHz WAV files to this directory")

func TestRecipes(t *testing.T) {
	// Independent duration expectations from pixelcore's returned durations.
	durations := map[Recipe]float64{
		"jump": .12, "land": .16, "land_hard": .26, "whoosh": .19, "hit": .13,
		"hurt": .3, "pickup": .4, "ignite": .85, "ui_move": .06, "ui_select": .19,
		"ui_back": .19, "dash": .22, "step": .05, "blip": .05, "error": .22,
		"death": .95, "splash": .4, "growl": .62, "explosion": .95, "generic": .1,
		"hum": 8, "machine": 8, "rain": 8, "wind": 8, "water": 8, "fire": 8, "default": 8,
	}
	if len(Recipes()) != len(durations) {
		t.Fatal("recipe inventory changed")
	}
	for _, recipe := range Recipes() {
		t.Run(string(recipe), func(t *testing.T) {
			for _, rate := range []int{8000, 44100, 48000, 96000} {
				a, err := Render(recipe, 1, rate)
				if err != nil {
					t.Fatal(err)
				}
				b, err := Render(recipe, 1, rate)
				if err != nil {
					t.Fatal(err)
				}
				if Duration(recipe) != durations[recipe] || len(a) != int(math.Round(durations[recipe]*float64(rate))) {
					t.Fatalf("%d Hz: wrong duration: %d frames", rate, len(a))
				}
				var peak, energy float64
				for i, v := range a {
					if math.Float32bits(v) != math.Float32bits(b[i]) {
						t.Fatalf("%d Hz: renders differ at frame %d", rate, i)
					}
					if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
						t.Fatalf("%d Hz: non-finite sample", rate)
					}
					peak = max(peak, math.Abs(float64(v)))
					energy += float64(v) * float64(v)
				}
				if peak > 1 || peak < .005 || energy/float64(len(a)) < 1e-7 {
					t.Fatalf("%d Hz: peak %.6f, energy %.6f", rate, peak, energy)
				}
				if durations[recipe] == 8 {
					delta := math.Abs(float64(a[len(a)-1] - a[0]))
					if delta > 1e-5 {
						t.Fatalf("%d Hz: loop boundary delta %.8f", rate, delta)
					}
					// The join must be sustained audio, not two fades to silence.
					var seamEnergy float64
					for _, v := range a[len(a)-rate/50:] {
						seamEnergy += float64(v) * float64(v)
					}
					if seamEnergy/float64(rate/50) < energy/float64(len(a))*.02 {
						t.Fatalf("%d Hz: loop fades out at the join", rate)
					}
				} else if a[0] != 0 || a[len(a)-1] != 0 {
					t.Fatalf("%d Hz: one-shot ends are not zero", rate)
				}
				if rate == 48000 {
					t.Logf("%s: duration %.3fs peak %.6f deterministic; boundary delta %.8f", recipe, durations[recipe], peak, math.Abs(float64(a[len(a)-1]-a[0])))
				}
			}
		})
	}
}

func TestResolve(t *testing.T) {
	cases := []struct {
		id    string
		want  Recipe
		pitch float64
	}{
		{"jump", "jump", 1}, {"land-hard", "land_hard", 1},
		{"footstep_metal", "step", 1.6}, {"double-jump", "jump", 1.5},
		{"door_slam", "hit", 1}, {"coin_get", "pickup", 1}, {"ui_tick", "ui_move", 1},
		{"open_tick", "ui_select", 1}, {"foot_explosion", "step", 1},
		{"fire", "hit", 1}, {"uiFAIL", "ui_move", 1},
		{"zqx_alpha", "generic", .7 + 8.0/12}, {"zqx_beta", "generic", .7 + 2.0/12},
	}
	for _, tc := range cases {
		r, p := Resolve(tc.id)
		if r != tc.want || math.Abs(p-tc.pitch) > 1e-15 {
			t.Errorf("Resolve(%q) = (%q, %.17g), want (%q, %.17g)", tc.id, r, p, tc.want, tc.pitch)
		}
	}
	_, a := Resolve("zqx_alpha")
	_, b := Resolve("zqx_beta")
	if a == b {
		t.Fatal("different unknown fixtures have identical pitch")
	}
	// Known UTF-16 polynomial result, including a supplementary code point.
	_, p := Resolve("🦊")
	var h uint32 = 0xd83e*31 + 0xdd8a
	if p != .7+float64(h%13)/12 {
		t.Fatal("hash does not match JS UTF-16")
	}
	for name, a := range aliases {
		r, p := Resolve(name)
		if r != a.Recipe || p != a.Pitch {
			t.Errorf("alias %s lost precedence", name)
		}
	}
	for id, want := range map[string]Recipe{"hum": "hum", "machine_hum": "hum", "ambient-rain": "rain", "river_water": "water", "zqx": "default"} {
		if got := ResolveLoop(id); got != want {
			t.Errorf("ResolveLoop(%q) = %q, want %q", id, got, want)
		}
	}
}

func TestCacheAndVariants(t *testing.T) {
	var cache Cache
	seen := make(map[Sound]bool)
	for _, sound := range Variants() {
		if seen[sound] {
			t.Fatalf("duplicate variant: %+v", sound)
		}
		seen[sound] = true
		a, err := cache.Render(sound.Recipe, sound.Pitch, 48000)
		if err != nil {
			t.Fatal(err)
		}
		b, err := cache.Render(sound.Recipe, sound.Pitch, 48000)
		if err != nil || &a[0] != &b[0] {
			t.Fatal("cache did not reuse PCM")
		}
		var energy float64
		for _, sample := range a {
			if math.IsNaN(float64(sample)) || math.Abs(float64(sample)) > 1 {
				t.Fatalf("invalid variant PCM: %+v", sound)
			}
			energy += float64(sample * sample)
		}
		if energy == 0 {
			t.Fatalf("silent variant: %+v", sound)
		}
	}
	a, _ := cache.Render("hit", 1, 44100)
	b, _ := cache.Render("hit", 1, 48000)
	c, _ := cache.Render("hit", 1.2, 48000)
	if &a[0] == &b[0] || &b[0] == &c[0] {
		t.Fatal("sample rate or pitch missing from cache key")
	}
	for _, tc := range []struct {
		pitch float64
		rate  int
	}{{0, 48000}, {math.NaN(), 48000}, {math.Inf(1), 48000}, {1, 0}, {1, 192001}} {
		if _, err := Render("hit", tc.pitch, tc.rate); err == nil {
			t.Fatal("invalid render accepted")
		}
	}
	if _, err := Render("unknown", 1, 48000); err == nil {
		t.Fatal("unknown recipe accepted")
	}
}

func TestBiquadResponses(t *testing.T) {
	// Independent signals distinguish low/high/band pass behavior.
	measure := func(kind string, hz float64) float64 {
		var f biquad
		f.configure(kind, 1000, .7, 48000)
		var energy float64
		for i := 0; i < 4800; i++ {
			y := f.tick(math.Sin(2 * math.Pi * hz * float64(i) / 48000))
			if i >= 2400 {
				energy += y * y
			}
		}
		return energy / 2400
	}
	if measure("lowpass", 100) < 100*measure("lowpass", 10000) || measure("highpass", 10000) < 100*measure("highpass", 100) {
		t.Fatal("low/high pass do not reject the stop band")
	}
	if measure("bandpass", 1000) < 10*measure("bandpass", 100) || measure("bandpass", 1000) < 10*measure("bandpass", 10000) {
		t.Fatal("band pass does not isolate the center frequency")
	}
}

func TestWriteWAV(t *testing.T) {
	if *wavDir == "" {
		t.Skip("set -synth-wav-dir to audition all recipes")
	}
	if err := os.MkdirAll(*wavDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, recipe := range Recipes() {
		pcm, err := Render(recipe, 1, 48000)
		if err != nil {
			t.Fatal(err)
		}
		data := wav.PCM16(1, 48000, len(pcm), func(f, _ int) int16 { return int16(pcm[f] * 32767) })
		if err := os.WriteFile(filepath.Join(*wavDir, string(recipe)+".wav"), data, 0o644); err != nil {
			t.Fatal(err)
		}
		if binary.LittleEndian.Uint32(data[40:]) != uint32(len(pcm)*2) {
			t.Fatal("invalid WAV payload size")
		}
	}
	t.Logf("wrote %d mono 48 kHz WAV files to %s", len(Recipes()), *wavDir)
}

func BenchmarkRender(b *testing.B) {
	for _, recipe := range Recipes() {
		b.Run(string(recipe), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, err := Render(recipe, 1, 48000); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
