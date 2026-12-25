package headless

import (
	"bytes"
	"runtime"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
)

// TestPicturesDoNotDependOnTheNumberOfProcessors draws meshes, see-through ones among
// them, with every kind of pass that is split over the processors.
func TestPicturesDoNotDependOnTheNumberOfProcessors(t *testing.T) {
	draw := func(processors int, effects ...string) []byte {
		t.Helper()
		defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(processors))
		scene := determinismScene()
		scene.Materials = append(scene.Materials[:len(scene.Materials):len(scene.Materials)], engine.RenderMaterial{Color: "#40a0ff", Opacity: 0.5, RenderPass: "alpha"})
		pane := scene.InstancedMeshes[len(scene.InstancedMeshes)-1]
		pane.ID, pane.MaterialIndex = "pane", len(scene.Materials)-1
		pane.Transforms = append([]float64(nil), pane.Transforms...)
		pane.Transforms[12] += 0.3
		pane.Transforms[14] += 1
		scene.InstancedMeshes = append(scene.InstancedMeshes[:len(scene.InstancedMeshes):len(scene.InstancedMeshes)], pane)
		for _, kind := range effects {
			scene.PostEffects = append(scene.PostEffects, engine.RenderPostEffect{Kind: kind})
		}
		device, surface := New(200, 150)
		renderer, err := bundle.New(bundle.Config{Device: device, Surface: surface})
		if err != nil {
			t.Fatal(err)
		}
		defer renderer.Destroy()
		for frame := range 2 {
			if err := renderer.Frame(scene, 200, 150, float64(frame)/60); err != nil {
				t.Fatal(err)
			}
		}
		return append([]byte(nil), device.Framebuffer().Pix...)
	}
	for _, effects := range [][]string{nil, {"gtao", "ssr"}, {"ssao", "bloom", "taa"}, {"wboit", "smaa", "vignette"}} {
		one := draw(1, effects...)
		for _, processors := range []int{2, 4, 7} {
			if !bytes.Equal(draw(processors, effects...), one) {
				t.Errorf("%v: %d processors draw another picture than one", effects, processors)
			}
		}
	}
}

func TestRowsCoverEveryRowOnceAndPassPanicsOn(t *testing.T) {
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(4))
	for _, rows := range []int{1, 3, 4, 97} {
		seen := make([]int, rows)
		inRows(rows, parallelPixels, func(first, step int) {
			for y := first; y < rows; y += step {
				seen[y]++
			}
		})
		for y, n := range seen {
			if n != 1 {
				t.Errorf("row %d of %d ran %d times", y, rows, n)
			}
		}
	}
	// A server that recovers from a panic must be able to recover from this one.
	defer func() {
		if got := recover(); got != "lost" {
			t.Errorf("the caller recovers %v, want the panic of the worker", got)
		}
	}()
	inRows(8, parallelPixels, func(first, _ int) {
		if first == 3 {
			panic("lost")
		}
	})
}
