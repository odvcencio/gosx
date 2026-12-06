package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/hydrate"
)

// TestIslandProgramPreloadHints verifies island programs are emitted as
// fetch preloads (not prefetches), with a WASM type for AOT/inferred-WASM
// programs and no type for binary (.gxi) programs.
func TestIslandProgramPreloadHints(t *testing.T) {
	for _, tc := range []struct {
		name    string
		island  hydrate.IslandEntry
		want    string
		wantTyp bool
	}{
		{
			name:   "gxi",
			island: hydrate.IslandEntry{Component: "Counter", ProgramRef: "/gosx/islands/Counter.gxi", ProgramFormat: "bin"},
			want:   `<link rel="preload" href="/gosx/islands/Counter.gxi" as="fetch" crossorigin>`,
		},
		{
			name:    "aot wasm",
			island:  hydrate.IslandEntry{Component: "Counter", ProgramRef: "/gosx/islands/Counter.wasm", ProgramFormat: "aot"},
			want:    `<link rel="preload" href="/gosx/islands/Counter.wasm" as="fetch" type="application/wasm" crossorigin>`,
			wantTyp: true,
		},
		{
			name:    "inferred wasm",
			island:  hydrate.IslandEntry{Component: "Counter", ProgramRef: "/gosx/islands/Counter.wasm"},
			want:    `<link rel="preload" href="/gosx/islands/Counter.wasm" as="fetch" type="application/wasm" crossorigin>`,
			wantTyp: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := NewRenderer("main")
			r.SetBundle("main", "/gosx/runtime.wasm")
			r.SetRuntime("/gosx/runtime.wasm", "", 0)
			r.Manifest().Islands = []hydrate.IslandEntry{tc.island}

			hints := gosx.RenderHTML(r.PreloadHints())
			if !strings.Contains(hints, tc.want) {
				t.Fatalf("expected island preload %q in hints:\n%s", tc.want, hints)
			}
			if strings.Contains(hints, `rel="prefetch"`) && strings.Contains(hints, tc.island.ProgramRef) {
				t.Fatalf("island program %s must not be prefetched:\n%s", tc.island.ProgramRef, hints)
			}
			if tc.wantTyp && !strings.Contains(hints, `type="application/wasm"`) {
				t.Fatalf("expected WASM type for %s:\n%s", tc.island.ProgramRef, hints)
			}
			if !tc.wantTyp && strings.Contains(hints, tc.island.ProgramRef) && strings.Contains(hints, `type="application/wasm"`) {
				// The shared runtime also carries a WASM type; only fail if
				// the island tag itself carries one.
				for _, line := range strings.Split(hints, "\n") {
					if strings.Contains(line, tc.island.ProgramRef) && strings.Contains(line, `type="application/wasm"`) {
						t.Fatalf("gxi island preload must not carry WASM type: %s", line)
					}
				}
			}
		})
	}
}

// TestIslandProgramPreloadHintsDeduplicatesProgramRef verifies duplicate
// islands sharing a ProgramRef emit a single preload link.
func TestIslandProgramPreloadHintsDeduplicatesProgramRef(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetRuntime("/gosx/runtime.wasm", "", 0)
	entry := hydrate.IslandEntry{Component: "Counter", ProgramRef: "/gosx/islands/Counter.gxi", ProgramFormat: "bin"}
	r.Manifest().Islands = []hydrate.IslandEntry{entry, entry}

	hints := gosx.RenderHTML(r.PreloadHints())
	const want = `<link rel="preload" href="/gosx/islands/Counter.gxi" as="fetch" crossorigin>`
	if got := strings.Count(hints, want); got != 1 {
		t.Fatalf("expected exactly 1 deduplicated island preload, got %d:\n%s", got, hints)
	}
	if got := strings.Count(hints, "/gosx/islands/Counter.gxi"); got != 1 {
		t.Fatalf("expected ProgramRef to appear once, got %d:\n%s", got, hints)
	}
}
