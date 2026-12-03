package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/hydrate"
)

func TestAOTPagesAdvertiseOnlyTheirIslandRuntime(t *testing.T) {
	for _, tc := range []struct {
		name    string
		islands []hydrate.IslandEntry
		compute bool
		wantVM  bool
	}{
		{name: "aot", islands: []hydrate.IslandEntry{{ProgramFormat: "aot", ProgramRef: "/gosx/Counter.wasm"}}},
		{name: "wasm", islands: []hydrate.IslandEntry{{ProgramFormat: "wasm"}}},
		{name: "inferred wasm", islands: []hydrate.IslandEntry{{ProgramRef: "/gosx/Counter.wasm"}}},
		{name: "mixed", islands: []hydrate.IslandEntry{{ProgramFormat: "aot"}, {ProgramFormat: "bin"}}, wantVM: true},
		{name: "legacy", islands: []hydrate.IslandEntry{{ProgramFormat: "json"}}, wantVM: true},
		{name: "compute", islands: []hydrate.IslandEntry{{ProgramFormat: "aot"}}, compute: true, wantVM: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := NewRenderer("page")
			r.SetBundle("page", "/gosx/runtime.wasm")
			r.SetRuntime("/gosx/runtime.wasm", "", 0)
			r.Manifest().Islands = tc.islands
			if tc.compute {
				r.Manifest().ComputeIslands = []hydrate.ComputeIslandEntry{{Component: "Worker"}}
			}
			plan := r.clientRuntimePlan()
			if plan.SharedRuntime != tc.wantVM || plan.WASMExec != tc.wantVM {
				t.Fatalf("runtime plan = %+v", plan)
			}
			manifest := r.clientManifest()
			if (manifest.Runtime.Path != "") != tc.wantVM || (len(manifest.Bundles) > 0) != tc.wantVM {
				t.Fatalf("manifest = %+v", manifest)
			}
			head := gosx.RenderHTML(r.PageHead())
			if strings.Contains(head, "wasm_exec.js") != tc.wantVM {
				t.Fatalf("wasm shim selection = %s", head)
			}
		})
	}
}
