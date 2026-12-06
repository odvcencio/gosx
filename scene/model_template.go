package scene

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
)

// modelTemplateThreshold is the smallest encoded size, in bytes, of a model's
// shared fields that qualifies for hoisting into SceneIR.ModelTemplates.
const modelTemplateThreshold = 512

// modelTemplateIDPrefix starts the content-hash id of a model template.
const modelTemplateIDPrefix = "mt:"

// ModelTemplateIR is the part of a ModelIR that many models share: the
// authored-material uniforms and shader layout, and the attachment list.
// A scene of many identical athletes repeats these on every model; a template
// writes them once. The fields have the wire names and shapes they have on a
// model.
type ModelTemplateIR struct {
	CustomUniforms map[string]any `json:"customUniforms,omitempty"`
	ShaderLayout   map[string]any `json:"shaderLayout,omitempty"`
	Attachments    []AttachmentIR `json:"attachments,omitempty"`
}

func modelTemplateOf(m *ModelIR) ModelTemplateIR {
	return ModelTemplateIR{CustomUniforms: m.CustomUniforms, ShaderLayout: m.ShaderLayout, Attachments: m.Attachments}
}

func modelHasTemplateFields(m *ModelIR) bool {
	return m.Template == "" && (len(m.CustomUniforms) > 0 || len(m.ShaderLayout) > 0 || len(m.Attachments) > 0)
}

// hoistModelTemplates moves the shared fields of models that repeat them into
// ir.ModelTemplates. A model whose CustomUniforms, ShaderLayout and Attachments
// encode to the same bytes (at least modelTemplateThreshold of them) as another
// model's gets Template set and the three fields cleared. Models alone in their
// template, and small ones, stay inline. It writes only to private copies:
// ir.Models and ir.ModelTemplates are replaced, never edited, so the caller's
// slices and maps are untouched.
func hoistModelTemplates(ir *SceneIR) {
	candidates := 0
	for i := range ir.Models {
		if modelHasTemplateFields(&ir.Models[i]) {
			candidates++
		}
	}
	if candidates < 2 {
		return
	}
	ids := make([]string, len(ir.Models))
	counts := map[string]int{}
	templates := map[string]ModelTemplateIR{}
	for i := range ir.Models {
		m := &ir.Models[i]
		if !modelHasTemplateFields(m) {
			continue
		}
		t := modelTemplateOf(m)
		raw, err := json.Marshal(t)
		if err != nil || len(raw) < modelTemplateThreshold {
			continue
		}
		sum := sha256.Sum256(raw)
		id := modelTemplateIDPrefix + fmt.Sprintf("%x", sum[:8])
		ids[i] = id
		counts[id]++
		templates[id] = t
	}
	hoisted := false
	for i := range ids {
		if ids[i] != "" && counts[ids[i]] < 2 {
			ids[i] = ""
		}
		if ids[i] != "" {
			hoisted = true
		}
	}
	if !hoisted {
		return
	}
	models := append([]ModelIR(nil), ir.Models...)
	lib := make(map[string]ModelTemplateIR, len(ir.ModelTemplates))
	//gosx:allow map-range copies each entry independently; order does not matter
	for id, t := range ir.ModelTemplates {
		lib[id] = t
	}
	for i, id := range ids {
		if id == "" {
			continue
		}
		models[i].Template = id
		models[i].CustomUniforms = nil
		models[i].ShaderLayout = nil
		models[i].Attachments = nil
		lib[id] = templates[id]
	}
	ir.Models = models
	ir.ModelTemplates = lib
}

// inflateModelTemplates reverses hoistModelTemplates on a decoded SceneIR: each
// model that names a template in ir.ModelTemplates gets the template's fields
// back (any field the model carries itself wins), then Template is cleared.
// The attachment slice and the uniform and layout maps are copied one level
// deep, so two models never share a slice or map a consumer might edit. A name
// with no template is cleared and the model is left as it is. ir.ModelTemplates
// is cleared afterward.
func inflateModelTemplates(ir *SceneIR) {
	if len(ir.ModelTemplates) == 0 {
		for i := range ir.Models {
			ir.Models[i].Template = ""
		}
		return
	}
	for i := range ir.Models {
		m := &ir.Models[i]
		t, ok := ir.ModelTemplates[m.Template]
		m.Template = ""
		if !ok {
			continue
		}
		if len(m.CustomUniforms) == 0 {
			m.CustomUniforms = cloneAnyMap(t.CustomUniforms)
		}
		if len(m.ShaderLayout) == 0 {
			m.ShaderLayout = cloneAnyMap(t.ShaderLayout)
		}
		if len(m.Attachments) == 0 && len(t.Attachments) > 0 {
			m.Attachments = append([]AttachmentIR(nil), t.Attachments...)
		}
	}
	ir.ModelTemplates = nil
}

func cloneAnyMap(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	out := make(map[string]any, len(in))
	//gosx:allow map-range copies each entry independently; order does not matter
	for k, v := range in {
		out[k] = v
	}
	return out
}
