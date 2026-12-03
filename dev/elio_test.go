package dev

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestElioOnlyChangeHotSwapsWithoutReloadRestartOrStaleApp(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "compute", "ocean.elio")
	restarts := 0
	var asked []string
	s := &Server{
		Dir:      dir,
		OnChange: func() error { restarts++; return nil },
		PreflightChange: func([]string) error {
			t.Fatal("a .elio-only change must not run Go/GSX preflight")
			return nil
		},
		ElioChange: func(paths []string) ([]ElioUpdate, error) {
			asked = paths
			return []ElioUpdate{{
				Source:  "compute/ocean.elio",
				GraphID: "ocean-sim",
				Name:    "ocean",
				SHA256:  "deadbeef",
				Module: map[string]any{
					"kernels": map[string]any{"step": map[string]any{"entry": "main", "wgsl": "@compute fn main(){}"}},
					"graphs":  map[string]any{"webgpu/high": map[string]any{"version": 1, "backend": "webgpu"}},
				},
				Params: map[string]any{"windSpeed": 12.0},
			}}, nil
		},
	}
	events := captureEvents(t, s)
	s.emitChange([]string{path})
	got := drainEvents(events)
	if _, ok := got["reload"]; ok {
		t.Fatalf("a .elio change must not reload the page; got %v", keys(got))
	}
	if restarts != 0 {
		t.Fatalf("a .elio change restarted the app %d times", restarts)
	}
	if len(asked) != 1 || asked[0] != path {
		t.Fatalf("ElioChange got %v", asked)
	}
	ev, ok := got["elio"]
	if !ok {
		t.Fatalf("expected an elio event; got %v", keys(got))
	}
	var payload ElioUpdate
	if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Source != "compute/ocean.elio" || payload.GraphID != "ocean-sim" || payload.SHA256 != "deadbeef" {
		t.Fatalf("elio payload = %+v", payload)
	}

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Sec-Fetch-Dest", "document")
	s.refreshStaleApp(req)
	if restarts != 0 {
		t.Fatalf("page load after elio hot swap restarted %d times, want 0", restarts)
	}
}

func TestElioCompileErrorKeepsThePage(t *testing.T) {
	s := &Server{
		Dir:      t.TempDir(),
		OnChange: func() error { t.Fatal("no restart on an Elio error"); return nil },
		ElioChange: func([]string) ([]ElioUpdate, error) {
			return nil, errors.New("elio ocean.elio: kernel type mismatch")
		},
	}
	events := captureEvents(t, s)
	s.emitChange([]string{filepath.Join(s.Dir, "ocean.elio")})
	got := drainEvents(events)
	if _, ok := got["reload"]; ok {
		t.Fatal("an Elio compile error must not reload")
	}
	if ev, ok := got["build-error"]; !ok || !strings.Contains(ev.Data, "kernel type mismatch") {
		t.Fatalf("expected a build-error with the diagnostic; got %v", got)
	}
}

func TestMixedElioAndGoChangeStillRestarts(t *testing.T) {
	restarts := 0
	s := &Server{
		Dir:        t.TempDir(),
		OnChange:   func() error { restarts++; return nil },
		ElioChange: func([]string) ([]ElioUpdate, error) { t.Fatal("mixed change must not hot-swap"); return nil, nil },
	}
	events := captureEvents(t, s)
	s.emitChange([]string{filepath.Join(s.Dir, "ocean.elio"), filepath.Join(s.Dir, "main.go")})
	if _, ok := drainEvents(events)["reload"]; !ok || restarts != 1 {
		t.Fatalf("mixed change: restarts=%d", restarts)
	}
}

func TestElioSwapScriptInjectedOnlyWithHook(t *testing.T) {
	page := "<html><head></head><body></body></html>"
	without := (&Server{}).injectDevScripts(page)
	if strings.Contains(without, "data-gosx-dev-elio") {
		t.Fatal("elio swap script injected without an ElioChange hook")
	}
	with := (&Server{ElioChange: func([]string) ([]ElioUpdate, error) { return nil, nil }}).injectDevScripts(page)
	for _, want := range []string{
		`data-gosx-dev-elio`,
		`addEventListener("elio"`,
		`addEventListener("elio-uniforms"`,
		`__gosx_dev_elio_swap`,
		`__gosx_dev_elio_patch_uniforms`,
		`window.__gosxDevEvents`,
		`kind:6`,
	} {
		if !strings.Contains(with, want) {
			t.Fatalf("elio swap script lacks %q", want)
		}
	}
	if strings.Index(with, "data-gosx-dev-reload") > strings.Index(with, "data-gosx-dev-elio") {
		t.Fatal("the elio swap script must follow the reload script that opens the EventSource")
	}
}

func TestElioUniformLivePatchHTTPAndSSE(t *testing.T) {
	s := &Server{Dir: t.TempDir()}
	events := captureEvents(t, s)

	badReq := httptest.NewRequest(http.MethodPost, "/gosx/dev/elio/uniforms", strings.NewReader(`{"graphId":"g1"}`))
	badRec := httptest.NewRecorder()
	s.Handler().ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("empty uniform patch status = %d, want 400", badRec.Code)
	}

	req := httptest.NewRequest(http.MethodPost, "/gosx/dev/elio/uniforms", strings.NewReader(`{"graphId":"ocean-sim","params":{"windSpeed":18.5},"uniforms":{"choppy":1.2}}`))
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("uniform patch status = %d, body = %s", rec.Code, rec.Body.String())
	}

	got := drainEvents(events)
	ev, ok := got["elio-uniforms"]
	if !ok {
		t.Fatalf("expected elio-uniforms SSE event; got %v", keys(got))
	}
	var decoded ElioUniformPatch
	if err := json.Unmarshal([]byte(ev.Data), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.GraphID != "ocean-sim" || decoded.Params["windSpeed"] != 18.5 || decoded.Uniforms["choppy"] != 1.2 {
		t.Fatalf("decoded patch = %+v", decoded)
	}
}
