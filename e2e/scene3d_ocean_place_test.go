//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"math"
	"testing"
	"time"

	"m31labs.dev/gosx/oceanspec"
	"m31labs.dev/gosx/scene"
)

// drawnSea is what the page reads back from the GPU: heights at places, the wave time and
// the drift of the water. Boat holds the heights that a boat on WebGPU gets.
type drawnSea struct {
	Places         [][2]float64
	Heights, Boat  []float64
	Time           float64
	WaterX, WaterZ float64
	Error          string
}

// The sea hardly moves, so readings of different frames belong together. performance.now
// stands still while the page asks like a boat, because a boat ignores readings of slow frames.
const drawnSeaScript = `(async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms)), out = {Places: [], Heights: [], Boat: [], Error: ""};
  await window.__gosx.scene3d.whenReady("sea");
  const w = window.__gosx.scene3d.oceanWater("sea");
  for (let i = 0; i < 40; i++) out.Places.push([(20 + 13 * i) * Math.cos(2.4 * i), (20 + 13 * i) * Math.sin(2.4 * i)]);
  for (let i = 0; i < 1000 && w[4] !== 1; i++) await wait(50);
  out.Places.forEach((p, i) => { w[18 + 2 * i] = p[0]; w[19 + 2 * i] = p[1]; });
  w[10] = out.Places.length;
  const ask = %q === "webgpu", sampler = window.__gosx_scene3d_ocean_fft_api.sampler({sample: () => ({})}, {data: [0]}, 0), now = performance.now;
  let boat = [], first = w[17];
  for (let i = 0; i < 2000 && (w[17] < first + 4 || (ask && !(boat.length && boat.every(Number.isFinite)))); i++) {
    if (ask) {
      performance.now = () => 0;
      sampler.begin();
      boat = out.Places.map((p) => sampler.probed(p[0], p[1]).y);
      performance.now = now;
    }
    await wait(20);
  }
  if (w[13] !== 1) out.Error = "no reading of the drawn sea";
  out.Heights = out.Places.map((_, i) => w[146 + 3 * i]);
  if (ask) out.Boat = boat;
  out.Time = w[1]; out.WaterX = w[2]; out.WaterZ = w[3];
  window.__drawnSea = JSON.stringify(out);
})().catch((error) => { window.__drawnSea = JSON.stringify({Error: String(error)}); }); ""`

// TestScene3DSpectralSeaLiesWhereGoHasIt compares the drawn waves of a spectral ocean with
// scene.OceanQuery, given all long waves of the spectrum. The sea was drawn half a texel of
// each wave texture beside that, 12.5 m for the longest waves.
func TestScene3DSpectralSeaLiesWhereGoHasIt(t *testing.T) {
	root := e2eRepoRoot(t)
	// A strong wind over a long way makes waves that are long against the texels.
	spectrum := scene.OceanSpectrum{WindSpeed: 30, Fetch: 2000, Spread: 8, Seed: 7}
	props := scene.Props{Width: 320, Height: 240, Camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 40, Z: 20}, FOV: 60, Near: 0.1, Far: 5000}}
	props.Graph = scene.NewGraph(scene.Mesh{ID: "buoy", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.StandardMaterial{Color: "#cc2200"}})
	props.Environment.Ocean = &scene.Ocean{
		WindDirection: 30, Spectrum: &spectrum,
		Presentation: &scene.OceanPresentation{TimeScale: 0.0001, WaterDriftX: 0.001},
	}
	ocean := *props.SceneIR().Environment.Ocean
	params := oceanspec.Params{
		WindSpeed: ocean.Spectrum.WindSpeed, FetchKm: ocean.Spectrum.Fetch, Gamma: ocean.GraphParams["gamma"], Spread: ocean.GraphParams["spread"],
		WindDir: oceanspec.Direction(ocean.WindDirection), SwellDir: oceanspec.Direction(ocean.Spectrum.SwellDirection), Seed: ocean.Spectrum.Seed,
	}
	ocean.SwellWaves = nil
	for i, cascade := range []oceanspec.Cascade{{Size: 1600, KMin: 2 * math.Pi / 1600, KMax: 0.12}, {Size: 250, KMin: 0.12, KMax: 0.8}} {
		for _, wave := range oceanspec.Bins(params, cascade, i) {
			ocean.SwellWaves = append(ocean.SwellWaves, scene.OceanWave{DirX: wave.DirX, DirZ: wave.DirZ, K: wave.K, Omega: wave.Omega, Amplitude: wave.Amplitude, Phase: wave.Phase})
		}
	}
	query := scene.NewOceanQuery(ocean, "high", nil)

	for _, backend := range renderUpgradeBackends() {
		t.Run(backend, func(t *testing.T) {
			props := props
			if backend == "webgpu" {
				props.PreferWebGPU = scene.Bool(true)
			} else {
				props.ForceWebGL, props.RequireWebGL = scene.Bool(true), scene.Bool(true)
			}
			browser := renderUpgradeBrowser(t, backend, 320, 240, "")
			browser.navigate(t, renderUpgradeServer(t, root, renderUpgradePage(t, "sea", 320, 240, props))+"/")
			var raw string
			for deadline := time.Now().Add(30 * time.Second); raw != backend; time.Sleep(100 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatalf("the page draws on %q, want %q", raw, backend)
				}
				browser.eval(t, `document.querySelector("[data-gosx-scene3d-mounted]")?.getAttribute("data-gosx-scene3d-backend")||""`, &raw)
			}
			browser.eval(t, fmt.Sprintf(drawnSeaScript, backend), &raw)
			for deadline := time.Now().Add(60 * time.Second); raw == ""; time.Sleep(100 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatal("the page never answered")
				}
				browser.eval(t, `window.__drawnSea||""`, &raw)
			}
			var sea drawnSea
			if err := json.Unmarshal([]byte(raw), &sea); err != nil || sea.Error != "" {
				t.Fatalf("%v %s", err, sea.Error)
			}
			readings := map[string][]float64{"the drawn sea": sea.Heights}
			if backend == "webgpu" {
				readings["the water under a boat"] = sea.Boat
			}
			for name, heights := range readings {
				var off, waves float64
				for i, place := range sea.Places {
					want := query.Sample(place[0]-sea.WaterX, place[1]-sea.WaterZ, sea.Time).Position.Y
					off += (heights[i] - want) * (heights[i] - want)
					waves += want * want
				}
				off, waves = math.Sqrt(off/float64(len(heights))), math.Sqrt(waves/float64(len(heights)))
				t.Logf("%s: waves %.2f m, %.2f m off", name, waves, off)
				if waves < 1 || off > waves/10 {
					t.Errorf("%s is %.2f m off Go's query, with waves of %.2f m (RMS)", name, off, waves)
				}
			}
		})
	}
}
