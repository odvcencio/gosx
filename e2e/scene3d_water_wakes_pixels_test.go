//go:build e2e

package e2e

import (
	"bytes"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"m31labs.dev/gosx/scene"
)

// shaderErrorsInit names a rejected shader in the console.
const shaderErrorsInit = `
	if (typeof GPUDevice !== "undefined") {
		const compile = GPUDevice.prototype.createShaderModule;
		GPUDevice.prototype.createShaderModule = function (d) {
			const module = compile.call(this, d);
			module.getCompilationInfo().then((info) => {
				for (const m of info.messages) if (m.type === "error") console.error("wgsl " + d.label + " " + m.lineNum + ":" + m.linePos + " " + m.message);
			});
			return module;
		};
	}
`

type wakeShot struct {
	water    image.Image
	caustics []int
}

// TestScene3DWaterWakesPixels moves an unseen body across the water with wakes
// on and off. A still body leaves the water as it is; a moving one changes it.
func TestScene3DWaterWakesPixels(t *testing.T) {
	ocean, pool := oceanProbe(2), poolProbe()
	ocean.wakes.Emitters[0].Strength = 2
	for _, water := range []struct {
		name   string
		reach  float64             // the body runs from -reach to +reach along x
		optics *scene.OpticsConfig // a feature that renders the scene in HDR
		probe  wakeProbe
		pool   bool
	}{
		{name: "ocean", reach: 8, probe: ocean},
		{name: "ocean-optics", reach: 8, probe: ocean, optics: &scene.OpticsConfig{Enabled: true}},
		{name: "pool", reach: 0.7, probe: pool, pool: true},
	} {
		t.Run(water.name, func(t *testing.T) {
			const steps = 24
			w := water.probe
			w.step = 2 * water.reach / steps
			run := func(wakes bool) (still, moved wakeShot) {
				var config *scene.WaterWakesConfig
				if wakes {
					config = &w.wakes
				}
				props := w.props(hiddenBoat(-water.reach), config)
				props.Environment.Optics = water.optics
				browser := openWakeProbe(t, w, props, nil, recordPassLabels+shaderErrorsInit)
				shoot := func() (shot wakeShot) {
					img, err := png.Decode(bytes.NewReader(browser.screenshotElement(t, "canvas")))
					if err != nil {
						t.Fatal(err)
					}
					shot.water = img
					if water.pool {
						browser.eval(t, `window.__readFloor()`, &shot.caustics)
					}
					return shot
				}
				still = shoot()
				w.sail(t, browser, 200, -water.reach, steps)
				moved = shoot()
				if wakes {
					requirePass(t, browser, "gosx-water-wake-sim")
					if water.pool {
						requirePass(t, browser, "gosx-water-wake-compose")
						requirePass(t, browser, "gosx-water-wake-caustic-gain")
					}
				}
				healthy(t, browser, "after the run")
				return still, moved
			}
			plainStill, plainMoved := run(false)
			wakeStill, wakeMoved := run(true)
			if dir := os.Getenv("GOSX_SHOT_DIR"); dir != "" {
				for name, shot := range map[string]wakeShot{"plain-still": plainStill, "plain-moved": plainMoved, "wake-still": wakeStill, "wake-moved": wakeMoved} {
					var out bytes.Buffer
					if err := png.Encode(&out, shot.water); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(dir, water.name+"-"+name+".png"), out.Bytes(), 0o644); err != nil {
						t.Fatal(err)
					}
				}
			}
			if n := differingPixels(plainStill.water, plainMoved.water, 2); n != 0 {
				t.Fatalf("the water without wakes changed by %d pixels; the comparison needs a still sea", n)
			}
			if n := differingPixels(plainStill.water, wakeStill.water, 2); n != 0 {
				t.Errorf("a still body changed %d pixels", n)
			}
			n := differingPixels(plainMoved.water, wakeMoved.water, 2)
			t.Logf("moving body: %d pixels changed", n)
			if n < 200 {
				t.Errorf("a moving body changed only %d pixels", n)
			}
			if water.pool {
				count := func(a, b []int) (changed int) {
					for i := range a {
						if d := a[i] - b[i]; d > 2 || d < -2 {
							changed++
						}
					}
					return changed
				}
				if c := count(plainStill.caustics, wakeStill.caustics); c != 0 {
					t.Errorf("a still body changed %d caustic samples", c)
				}
				t.Logf("brightest floor sample: plain %d, wakes %d", slices.Max(plainMoved.caustics), slices.Max(wakeMoved.caustics))
				c := count(plainMoved.caustics, wakeMoved.caustics)
				t.Logf("moving body: %d of %d caustic samples changed", c, len(wakeMoved.caustics))
				if c < 100 {
					t.Errorf("only %d caustic samples changed under the pool water", c)
				}
			}
		})
	}
}
