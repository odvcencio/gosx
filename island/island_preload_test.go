package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/hydrate"
)

func TestIslandProgramHintsKeepDefaultPriority(t *testing.T) {
	r := islandProgramHintRenderer()
	r.Manifest().Islands = []hydrate.IslandEntry{{ProgramRef: "/gosx/islands/Counter.gxi"}}
	r.Manifest().ComputeIslands = []hydrate.ComputeIslandEntry{
		{ProgramRef: "/gosx/islands/Counter.gxi"},
		{ProgramRef: "/gosx/islands/Worker.wasm", ProgramFormat: "aot"},
	}
	hints := gosx.RenderHTML(r.PreloadHints())
	for _, want := range []string{
		`<link rel="prefetch" href="/gosx/islands/Counter.gxi">`,
		`<link rel="prefetch" href="/gosx/islands/Worker.wasm">`,
	} {
		if strings.Count(hints, want) != 1 {
			t.Fatalf("expected one %s in %s", want, hints)
		}
	}
}

func TestIslandProgramPreloadHints(t *testing.T) {
	r := islandProgramHintRenderer()
	r.EnableIslandProgramPreload()
	r.Manifest().Islands = []hydrate.IslandEntry{
		{ProgramRef: "/gosx/islands/Static.gxi", Static: true},
		{ProgramRef: "/gosx/islands/Counter.gxi", ProgramFormat: "bin"},
		{ProgramRef: "/gosx/islands/Renderer?build=1", ProgramFormat: "aot"},
	}
	r.Manifest().ComputeIslands = []hydrate.ComputeIslandEntry{
		{ProgramRef: "/gosx/islands/Counter.gxi", ProgramFormat: "bin"},
		{ProgramRef: "/gosx/islands/Worker.wasm?mode=dev&v=1"},
	}
	hints := gosx.RenderHTML(r.PreloadHints())
	for _, want := range []string{
		`<link rel="preload" href="/gosx/islands/Counter.gxi" as="fetch" crossorigin>`,
		`<link rel="preload" href="/gosx/islands/Renderer?build=1" as="fetch" type="application/wasm" crossorigin>`,
		`<link rel="preload" href="/gosx/islands/Worker.wasm?mode=dev&amp;v=1" as="fetch" type="application/wasm" crossorigin>`,
	} {
		if strings.Count(hints, want) != 1 {
			t.Fatalf("expected one %s in %s", want, hints)
		}
	}
	if strings.Contains(hints, "Static.gxi") || strings.Contains(hints, `rel="prefetch"`) {
		t.Fatalf("unexpected program hint in %s", hints)
	}
}

func islandProgramHintRenderer() *Renderer {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetRuntime("/gosx/runtime.wasm", "", 0)
	return r
}
