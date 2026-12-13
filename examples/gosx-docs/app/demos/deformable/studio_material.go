package deformable

import (
	_ "embed"
	"fmt"
	"sync"

	"m31labs.dev/gosx/scene"
)

// studioSelJSON is the prebuilt Selena artifact for studio.sel. Loading it
// links no Selena compiler; only the selected material is transported.
//
// Regenerate reproducibly from this directory with the pinned Selena
// module (v0.8.0; no sibling checkout required):
//
//	GOWORK=off go run m31labs.dev/selena/cmd/selena artifact -modules cinema,textile -targets wgsl,gles -path studio.sel -o studio.sel.json studio.sel
//
//go:embed studio.sel.json
var studioSelJSON []byte

var studioArtifact = sync.OnceValues(func() (scene.SelenaArtifact, error) {
	return scene.DecodeSelenaArtifact(studioSelJSON)
})

func studioSelenaMaterialName(slug string) string {
	switch NormalizeMaterialPreset(slug, PresetHeroCape) {
	case MaterialBacklitSilk:
		return "StudioSilk"
	case MaterialHeavyWool:
		return "StudioWool"
	case MaterialBrushedAlloy:
		return "StudioAlloy"
	default:
		return "StudioVelvet"
	}
}

// applyStudioMaterial replaces only the material of the mesh whose ID equals
// preset, for the three cloth presets, after configureStudio. All other
// mesh data (geometry, transform, shadows) and every other node — including
// scene.Deformables carrying the PBD/NeDO solver — are left untouched. On
// error the existing StandardMaterial is preserved and the error returned.
func applyStudioMaterial(props *scene.Props, preset, materialSlug string) error {
	switch preset {
	case PresetHeroCape, PresetClothFold, PresetTrampolineDrop:
	default:
		return nil
	}
	file, err := studioArtifact()
	if err != nil {
		return fmt.Errorf("studio material: %w", err)
	}
	return applyStudioMaterialFrom(props, preset, materialSlug, file)
}

func applyStudioMaterialFrom(props *scene.Props, preset, materialSlug string, file scene.SelenaArtifact) error {
	if props == nil {
		return nil
	}
	slug := NormalizeMaterialPreset(materialSlug, preset)
	name := studioSelenaMaterialName(slug)
	for i, node := range props.Graph.Nodes {
		mesh, ok := node.(scene.Mesh)
		if !ok || mesh.ID != preset {
			continue
		}
		var existing scene.StandardMaterial
		switch m := mesh.Material.(type) {
		case scene.StandardMaterial:
			existing = m
		case scene.CustomMaterial:
			existing = m.StandardMaterial
		default:
			existing = standardMaterialForPreset(slug)
		}
		custom, _, err := scene.MaterialFromSelenaArtifact(file, scene.SelenaMaterialOptions{Standard: existing, Material: name})
		if err != nil {
			return fmt.Errorf("studio material %s: %w", name, err)
		}
		mesh.Material = custom
		props.Graph.Nodes[i] = mesh
		return nil
	}
	return fmt.Errorf("studio material: mesh %q not found", preset)
}
