package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx/examples/turbofan/cycle"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/runtimetest"
)

// Exercise GSX evaluation and the document shell together: a mount without its
// runtime head looks like a valid page but can never render the engine.
func TestTurbofanPageIncludesRuntime(t *testing.T) {
	app, err := newApp()
	if err != nil {
		t.Fatal(err)
	}
	// Without a runtime build the server omits the engine mount and its scripts.
	app.SetRuntimeRoot(runtimetest.Root(t))
	t.Cleanup(island.ResetManifestRoot)
	handler := app.Build()
	for _, target := range []string{"/", "/?shell=full&motion=paused&view=intake"} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, target, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", target, response.Code, response.Body.String())
		}
		body := response.Body.String()
		for _, fragment := range []string{"Inside the turbofan", "turbofan.css", "GoSXScene3D", "bootstrap", `"id":"fan"`, "Fan &amp; bypass",
			`data-gosx-engine="TurbofanCycle"`, `"runtime":"go-wasm"`, `/gosx/assets/go-wasm/cycle.`, `data-cycle-output="net-thrust">99.5`, `data-cycle-station="45"`} {
			if !strings.Contains(body, fragment) {
				t.Fatalf("%s: page is missing %q", target, fragment)
			}
		}
	}
}

func TestMappedProfileServerFallback(t *testing.T) {
	app, err := newApp()
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest("GET", "/?model=jt9d", nil))
	if w.Code != 200 {
		t.Fatal(w.Code)
	}
	mapped, err := cycle.JT9D()
	if err != nil {
		t.Fatal(err)
	}
	r, err := mapped.Solve(cycle.MappedInputs{FuelFlowKGS: 2.055})
	if err != nil {
		t.Fatal(err)
	}
	vals := cycle.FormatMapped(r, err).Values
	for _, s := range []string{`data-cycle-mode="mapped"`, `data-cycle-model="mapped" aria-pressed="true"`, `data-cycle-model="generic" aria-pressed="false"`, `data-cycle-output="n1">` + vals["n1"] + `<`, `data-cycle-output="n2">` + vals["n2"] + `<`, `data-cycle-output="mapped-opr">` + vals["mapped-opr"] + `<`, `data-cycle-output="mapped-bypass">` + vals["mapped-bypass"] + `<`, `data-cycle-output="net-thrust">213.5`, `ICAO 1PW026`, `SCALED NASA MAPS`, `unfitted check`, `data-render-output="n1">3944 rpm`, `data-map-dot="LPT"`, `data-public-limit="d-n1"`, `EXCEEDS published maximum`, `speed-incompatible`, `data-public-comparison="hot-turbine-inlet"`} {
		if !strings.Contains(w.Body.String(), s) {
			t.Errorf("mapped server page missing %q", s)
		}
	}
}
