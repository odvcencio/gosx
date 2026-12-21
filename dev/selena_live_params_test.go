package dev

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEmitSelenaAddsParamUIMetadataFromChangedSource(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "materials", "lava.sel")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	source := []byte(`material Lava {
  param roughness : float = 0.4 // @range(0, 1) @preset("Gloss", roughness=0.1)
}`)
	if err := os.WriteFile(path, source, 0o644); err != nil {
		t.Fatal(err)
	}

	s := &Server{
		Dir: dir,
		SelenaChange: func([]string) ([]SelenaUpdate, error) {
			return []SelenaUpdate{{Source: "materials/lava.sel", Materials: []map[string]any{{
				"material": "Lava", "customFragment": "shader", "shaderLayout": map[string]any{"material": "Lava"},
			}}}}, nil
		},
	}
	events := captureEvents(t, s)
	s.emitSelena([]string{path})
	got := drainEvents(events)
	event, ok := got["selena"]
	if !ok {
		t.Fatalf("expected a selena event, got %v", keys(got))
	}
	var payload struct {
		Materials []map[string]any `json:"materials"`
	}
	if err := json.Unmarshal([]byte(event.Data), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Materials) != 1 {
		t.Fatalf("event materials = %+v", payload.Materials)
	}
	paramUI, ok := payload.Materials[0]["paramUI"].(map[string]any)
	if !ok {
		t.Fatalf("paramUI metadata missing from event material: %+v", payload.Materials[0])
	}
	controls, ok := paramUI["controls"].([]any)
	if !ok || len(controls) != 1 || controls[0].(map[string]any)["name"] != "roughness" {
		t.Fatalf("paramUI controls = %#v", paramUI["controls"])
	}
	presets, ok := paramUI["presets"].([]any)
	if !ok || len(presets) != 1 {
		t.Fatalf("paramUI presets = %#v", paramUI["presets"])
	}
}

func TestSelenaPresetExportEndpoint(t *testing.T) {
	handler := (&Server{}).Handler()
	request := httptest.NewRequest(http.MethodPost, "/gosx/dev/selena/export-preset?format=go", strings.NewReader(`{"material":"Lava","values":{"roughness":0.3,"tint":"#336699"}}`))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	body := response.Body.String()
	if response.Code != http.StatusOK ||
		response.Header().Get("Content-Type") != "text/plain; charset=utf-8" ||
		!strings.Contains(body, `"roughness": 0.3`) ||
		!strings.Contains(body, `"tint": "#336699"`) ||
		strings.Index(body, `"roughness"`) > strings.Index(body, `"tint"`) {
		t.Fatalf("export endpoint response = %d %q headers=%v", response.Code, body, response.Header())
	}
}
