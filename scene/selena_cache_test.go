//go:build !js || !wasm

package scene

import (
	"bytes"
	"encoding/json"
	"sync"
	"testing"

	"m31labs.dev/selena"
	"m31labs.dev/selena/bindings"
)

func TestSelenaCacheMatchesFreshCompileAndIsolatesResults(t *testing.T) {
	source := []byte(selenaDefaultsSource)
	opts := SelenaMaterialOptions{Uniforms: map[string]any{"gain": float32(2)}}
	cached, layout, err := CompileSelenaMaterial(source, opts)
	if err != nil {
		t.Fatal(err)
	}
	result, err := selena.Compile(source, selena.CompileOptions{Targets: selenaMaterialTargets(opts), Optimize: true})
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := selenaCustomMaterial(result, opts)
	if err != nil {
		t.Fatal(err)
	}
	fresh.VertexWGSL = selenaPointsWGSLRuntimeFrameLayout(fresh.VertexWGSL)
	fresh.FragmentWGSL = selenaPointsWGSLRuntimeFrameLayout(fresh.FragmentWGSL)
	a, _ := json.Marshal(cached)
	b, _ := json.Marshal(fresh)
	if !bytes.Equal(a, b) {
		t.Fatal("cached material wire output changed")
	}
	expected := layout.UniformBlock.Defaults[0].Values[0]
	layout.UniformBlock.Defaults[0].Values[0] = 99
	cached.Uniforms["gain"] = float32(99)
	opts.Uniforms["gain"] = float32(3)
	next, nextLayout, err := CompileSelenaMaterial(source, opts)
	if err != nil {
		t.Fatal(err)
	}
	if next.Uniforms["gain"] != float32(3) || nextLayout.UniformBlock.Defaults[0].Values[0] != expected {
		t.Fatal("cached results or per-call overrides leaked")
	}
}

func TestSelenaCacheClonesSurfaceOutputs(t *testing.T) {
	orig := bindings.Layout{
		Kind: bindings.SurfaceKindSurface,
		Surface: &bindings.SurfaceHook{
			ABI:          SelenaSurfaceABIv2,
			Outputs:      []string{"sheenColor", "anisotropy"},
			TextureNames: []string{"albedo"},
		},
	}
	cloned := cloneSelenaLayout(orig)
	cloned.Surface.Outputs[0] = "mutated"
	cloned.Surface.TextureNames[0] = "mutated"
	if orig.Surface.Outputs[0] != "sheenColor" {
		t.Fatalf("cloneSelenaLayout mutated orig Outputs: %v", orig.Surface.Outputs)
	}
	if orig.Surface.TextureNames[0] != "albedo" {
		t.Fatalf("cloneSelenaLayout mutated orig TextureNames: %v", orig.Surface.TextureNames)
	}
}

func TestSelenaCacheConcurrent(t *testing.T) {
	source := []byte(selenaDefaultsSource)
	if _, _, err := CompileSelenaMaterial(source, SelenaMaterialOptions{}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 5; j++ {
				if _, _, err := CompileSelenaMaterial(source, SelenaMaterialOptions{}); err != nil {
					t.Error(err)
				}
			}
		}()
	}
	wg.Wait()
}

func TestSelenaCacheWarmupAndTelemetry(t *testing.T) {
	ResetSelenaCompileCache()
	if s := SelenaCompileCacheStats(); s != (SelenaCacheStats{}) {
		t.Fatalf("expected zeroed cache stats after reset, got %+v", s)
	}

	srcA := []byte(selenaDefaultsSource)
	srcB := []byte(`
material WarmSurface {
	param tint : color = rgb(0.3, 0.6, 0.9)
	surface(geo) -> Surface {
		return pbr(tint, 0.4, 0.1)
	}
}
`)
	stats, err := WarmupSelenaCache(
		SelenaWarmupSpec{Source: srcA},
		SelenaWarmupSpec{Source: srcB},
	)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Warmups != 2 || stats.Misses != 0 || stats.Hits != 0 || stats.Entries != 2 || stats.Bytes <= 0 {
		t.Fatalf("unexpected warmup stats: %+v", stats)
	}

	// Re-warming an already cached material counts as a hit, not a second warmup.
	alreadyWarm, err := WarmupSelenaMaterial(srcA, SelenaMaterialOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !alreadyWarm {
		t.Fatal("expected WarmupSelenaMaterial on already-cached source to report alreadyWarm=true")
	}

	if _, _, err := CompileSelenaMaterial(srcA, SelenaMaterialOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := CompileSelenaMaterial(srcB, SelenaMaterialOptions{}); err != nil {
		t.Fatal(err)
	}
	stats = SelenaCompileCacheStats()
	if stats.Hits != 3 || stats.Misses != 0 || stats.Warmups != 2 {
		t.Fatalf("expected 3 hits, 0 misses, 2 warmups; got %+v", stats)
	}

	// Cold compile increments Misses.
	srcC := []byte(`
material ColdSurface {
	surface(geo) -> Surface {
		return pbr(rgb(0.5, 0.5, 0.5), 0.5, 0.0)
	}
}
`)
	if _, _, err := CompileSelenaMaterial(srcC, SelenaMaterialOptions{}); err != nil {
		t.Fatal(err)
	}
	stats = SelenaCompileCacheStats()
	if stats.Misses != 1 || stats.Hits != 3 || stats.Warmups != 2 || stats.Entries != 3 {
		t.Fatalf("after cold compile: %+v", stats)
	}
}
