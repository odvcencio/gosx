package dev

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"m31labs.dev/gosx/scene/selenabuild"
)

// EnrichSelenaUpdateWithParamUI parses source annotations and attaches a
// material-specific paramUI schema to every material entry in update.
func EnrichSelenaUpdateWithParamUI(update *SelenaUpdate, source []byte) error {
	if update == nil {
		return errors.New("dev: nil Selena update")
	}
	schema, err := selenabuild.ParseParamUI(source)
	if err != nil {
		return err
	}
	for _, material := range update.Materials {
		if material == nil {
			continue
		}
		name, _ := material["material"].(string)
		material["paramUI"] = paramUISchemaForMaterial(schema, name)
	}
	return nil
}

func paramUISchemaForMaterial(schema selenabuild.ParamUISchema, name string) selenabuild.ParamUISchema {
	filtered := selenabuild.ParamUISchema{Controls: []selenabuild.ParamUIControl{}, Presets: []selenabuild.ParamUIPreset{}}
	for _, control := range schema.Controls {
		if control.Material == name {
			filtered.Controls = append(filtered.Controls, control)
		}
	}
	for _, preset := range schema.Presets {
		if preset.Material == name {
			filtered.Presets = append(filtered.Presets, preset)
		}
	}
	return filtered
}

// HandleSelenaPresetExport serves formatted Selena and Go preset snippets.
// POST JSON with material and values; use ?format=selena or ?format=go for a
// plain-text response. With no format, both snippets are returned as JSON.
func HandleSelenaPresetExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	var request struct {
		Material string         `json:"material"`
		Values   map[string]any `json:"values"`
		Format   string         `json:"format"`
	}
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(&request); err != nil {
		http.Error(w, "invalid preset request: "+err.Error(), http.StatusBadRequest)
		return
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		http.Error(w, "invalid preset request: expected one JSON object", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(request.Material) == "" {
		http.Error(w, "material is required", http.StatusBadRequest)
		return
	}
	if request.Values == nil {
		request.Values = map[string]any{}
	}
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = strings.ToLower(strings.TrimSpace(request.Format))
	}
	selena := selenabuild.FormatPresetAsSelena(request.Material, request.Values)
	goCode := selenabuild.FormatPresetAsGo(request.Material, request.Values)
	switch format {
	case "sel", "selena":
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, selena)
	case "go", "golang":
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, goCode)
	case "", "both":
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		if err := json.NewEncoder(w).Encode(map[string]string{"selena": selena, "go": goCode}); err != nil {
			return
		}
	default:
		http.Error(w, fmt.Sprintf("unsupported preset format %q", format), http.StatusBadRequest)
	}
}
