package scene

import (
	"encoding/json"
	"maps"
)

// VisBufferMaterials are the materials of the mesh at VisBufferConfig.DAGURL:
// the one at index i shows on the triangles with material ID i. They are drawn
// opaque, with their colors, factors and color, normal, roughness, metalness,
// occlusion and emissive maps. Shaders, transparency and CSS variables have no
// effect.
type VisBufferMaterials []Material

// MarshalJSON writes the properties of each material, as an object that uses it
// does. A nil material is the default one, so the ones after it keep their
// index. A CustomMaterial goes without its shader, as the standard material that
// it extends.
func (m VisBufferMaterials) MarshalJSON() ([]byte, error) {
	out := make([]map[string]any, len(m))
	for i, material := range m {
		switch custom := material.(type) {
		case CustomMaterial:
			material = custom.StandardMaterial
		case *CustomMaterial:
			material = nil
			if custom != nil {
				material = custom.StandardMaterial
			}
		}
		if out[i] = legacyMaterial(material); out[i] == nil {
			out[i] = map[string]any{}
		}
	}
	return json.Marshal(out)
}

// UnmarshalJSON reads what MarshalJSON writes. The materials it returns write
// the same properties again, but have none of the types of this package.
func (m *VisBufferMaterials) UnmarshalJSON(data []byte) error {
	var read []materialProperties
	if err := json.Unmarshal(data, &read); err != nil {
		return err
	}
	*m = make(VisBufferMaterials, len(read))
	for i, material := range read {
		(*m)[i] = material
	}
	return nil
}

// materialProperties is a material that was read from JSON.
type materialProperties map[string]any

func (materialProperties) sceneMaterial() {}

func (p materialProperties) legacyMaterial() map[string]any { return maps.Clone(p) }
