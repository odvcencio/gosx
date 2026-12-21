package dev

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"

	"m31labs.dev/gosx/scene/selenabuild"
)

func TestSelenaParamUIEnrichPreservesExistingFields(t *testing.T) {
	update := &SelenaUpdate{Source: "materials/lava.sel", Materials: []map[string]any{
		{"material": "Lava", "customFragment": "shader"},
		{"material": "Stone", "shaderLayout": map[string]any{"id": 3}},
	}}
	source := []byte(`material Lava {
 param roughness : float = 0.4 // @range(0, 1) @preset("Gloss", roughness=0.1)
}
material Stone {
 param tint : color = rgb(1, 0, 0) // @color
}`)
	if err := EnrichSelenaUpdateWithParamUI(update, source); err != nil {
		t.Fatal(err)
	}
	if update.Materials[0]["customFragment"] != "shader" || update.Materials[1]["shaderLayout"].(map[string]any)["id"] != 3 {
		t.Fatalf("material fields changed: %+v", update.Materials)
	}
	ui := update.Materials[0]["paramUI"].(selenabuild.ParamUISchema)
	if len(ui.Controls) != 1 || ui.Controls[0].Name != "roughness" || len(ui.Presets) != 1 {
		t.Fatalf("Lava metadata = %+v", ui)
	}
	stone := update.Materials[1]["paramUI"].(selenabuild.ParamUISchema)
	if len(stone.Controls) != 1 || stone.Controls[0].Name != "tint" || !stone.Controls[0].Color {
		t.Fatalf("Stone metadata = %+v", stone)
	}
}

func TestSelenaParamUIExportHandlerFormatsSnippets(t *testing.T) {
	body, _ := json.Marshal(map[string]any{"material": "Lava", "values": map[string]any{"roughness": .3}})
	req := httptest.NewRequest("POST", "/?format=go", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	HandleSelenaPresetExport(rec, req)
	if rec.Code != 200 || !bytes.Contains(rec.Body.Bytes(), []byte(`"roughness"`)) || rec.Header().Get("Content-Type") != "text/plain; charset=utf-8" {
		t.Fatalf("response %d %q headers=%v", rec.Code, rec.Body.String(), rec.Header())
	}
	bad := httptest.NewRecorder()
	HandleSelenaPresetExport(bad, httptest.NewRequest("GET", "/", nil))
	if bad.Code != 405 {
		t.Fatalf("GET status = %d", bad.Code)
	}
}
