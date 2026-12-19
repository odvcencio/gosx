//go:build !js || !wasm || !(gosx_runtime_core || gosx_tiny_islands_only || gosx_runtime_collab)

package vm

import (
	"testing"
)

func TestSceneSurfaceMaterialMapsDedup(t *testing.T) {
	strength := 0.0
	makeObject := func() sceneObject {
		node := resolvedNode{Kind: "mesh", Props: map[string]any{
			"id": "surface", "kind": "plane", "specularIntensityMap": "spec-intensity.png",
			"specularColorMap": "spec-color.png", "heightMap": "height.png",
			"parallaxScale": 0.125, "ormMap": "orm.png", "occlusionMap": "occlusion.png",
			"occlusionStrength":   strength,
			"diffuseTransmission": 0.45, "diffuseTransmissionColor": []any{0.1, 0., 1.},
			"diffuseTransmissionMap": "a.png", "diffuseTransmissionColorMap": "tint.png",
		}}
		return sceneObjectFromResolvedNode(0, node)
	}

	object := makeObject()
	if object.SpecularIntensityMap != "spec-intensity.png" || object.SpecularColorMap != "spec-color.png" || object.HeightMap != "height.png" || object.ParallaxScale != 0.125 || object.ORMMap != "orm.png" || object.OcclusionMap != "occlusion.png" {
		t.Fatalf("surface map properties not resolved: %+v", object)
	}
	if object.OcclusionStrength == nil || *object.OcclusionStrength != 0 {
		t.Fatalf("explicit zero occlusion strength lost: %v", object.OcclusionStrength)
	}

	material := resolveRenderMaterial(object)
	if material.SpecularIntensityMap != "spec-intensity.png" || material.SpecularColorMap != "spec-color.png" || material.HeightMap != "height.png" || material.ParallaxScale != 0.125 || material.ORMMap != "orm.png" || material.OcclusionMap != "occlusion.png" {
		t.Fatalf("surface maps not packed into material: %+v", material)
	}
	if material.OcclusionStrength == nil || *material.OcclusionStrength != 0 {
		t.Fatalf("explicit zero occlusion strength not packed: %v", material.OcclusionStrength)
	}

	if material.DiffuseTransmission != .45 || material.DiffuseTransmissionColor == nil ||
		*material.DiffuseTransmissionColor != [3]float64{.1, 0, 1} || material.DiffuseTransmissionMap != "a.png" || material.DiffuseTransmissionColorMap != "tint.png" {
		t.Fatalf("thin surface data was lost: %+v", material)
	}
	key := renderMaterialKey(material)
	if key != renderMaterialKey(resolveRenderMaterial(makeObject())) {
		t.Fatal("equal material pointers/values must produce the same key")
	}
	if !renderMaterialEqual(material, resolveRenderMaterial(makeObject())) {
		t.Fatal("equal material pointers/values must compare equal")
	}

	for _, change := range []struct {
		name string
		edit func(map[string]any)
	}{
		{"specular intensity path", func(p map[string]any) { p["specularIntensityMap"] = "other.png" }},
		{"specular color path", func(p map[string]any) { p["specularColorMap"] = "other.png" }},
		{"height path", func(p map[string]any) { p["heightMap"] = "other.png" }},
		{"diffuse transmission", func(p map[string]any) { p["diffuseTransmission"] = 0.0 }},
		{"diffuse tint", func(p map[string]any) { p["diffuseTransmissionColor"] = []any{0., 0., 0.} }},
		{"diffuse factor path", func(p map[string]any) { p["diffuseTransmissionMap"] = "other.png" }},
		{"diffuse color path", func(p map[string]any) { p["diffuseTransmissionColorMap"] = "other.png" }},
		{"parallax scale", func(p map[string]any) { p["parallaxScale"] = 0.25 }},
		{"orm path", func(p map[string]any) { p["ormMap"] = "other.png" }},
		{"occlusion path", func(p map[string]any) { p["occlusionMap"] = "other.png" }},
		{"occlusion strength", func(p map[string]any) { p["occlusionStrength"] = 0.5 }},
	} {
		t.Run(change.name, func(t *testing.T) {
			props := map[string]any{
				"id": "surface", "kind": "plane", "specularIntensityMap": "spec-intensity.png",
				"specularColorMap": "spec-color.png", "heightMap": "height.png",
				"parallaxScale": 0.125, "ormMap": "orm.png", "occlusionMap": "occlusion.png",
				"occlusionStrength":   0.0,
				"diffuseTransmission": 0.45, "diffuseTransmissionColor": []any{0.1, 0., 1.},
				"diffuseTransmissionMap": "a.png", "diffuseTransmissionColorMap": "tint.png",
			}
			change.edit(props)
			changed := resolveRenderMaterial(sceneObjectFromResolvedNode(0, resolvedNode{Kind: "mesh", Props: props}))
			if renderMaterialKey(changed) == key || renderMaterialEqual(material, changed) {
				t.Fatal("distinct surface material should not share identity/equality")
			}
		})
	}

}
