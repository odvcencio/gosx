package deformable

import (
	"os"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/selena/artifact/builder"
)

var clothPresets = []string{PresetHeroCape, PresetClothFold, PresetTrampolineDrop}
var materialSlugs = []string{MaterialVelvetSheen, MaterialBacklitSilk, MaterialHeavyWool, MaterialBrushedAlloy}

// buildStudioScene mirrors page.server.go: SceneConfigForOptions, then
// configureStudio, then the Selena material swap.
func buildStudioScene(t *testing.T, preset, slug string) scene.Props {
	t.Helper()
	config := SceneConfigForOptions(DemoOptions{Preset: preset, Material: slug})
	configureStudio(&config.Scene, config.Preset, LightingAtelier)
	if err := applyStudioMaterial(&config.Scene, config.Preset, slug); err != nil {
		t.Fatal(err)
	}
	return config.Scene
}

func findMesh(t *testing.T, props scene.Props, id string) scene.Mesh {
	t.Helper()
	for _, n := range props.Graph.Nodes {
		if m, ok := n.(scene.Mesh); ok && m.ID == id {
			return m
		}
	}
	t.Fatalf("mesh %q not found", id)
	return scene.Mesh{}
}

func TestStudioMaterialOnAllClothPresetsAndSlugs(t *testing.T) {
	for _, preset := range clothPresets {
		for _, slug := range materialSlugs {
			// Original before the swap (configureStudio already applied).
			config := SceneConfigForOptions(DemoOptions{Preset: preset, Material: slug})
			configureStudio(&config.Scene, config.Preset, LightingAtelier)
			original := config.Scene
			origMesh := findMesh(t, original, preset)
			origStd, ok := origMesh.Material.(scene.StandardMaterial)
			if !ok {
				t.Fatalf("%s/%s: original material is %T, want StandardMaterial", preset, slug, origMesh.Material)
			}

			got := buildStudioScene(t, preset, slug)
			mesh := findMesh(t, got, preset)
			custom, ok := mesh.Material.(scene.CustomMaterial)
			if !ok {
				t.Fatalf("%s/%s: material is %T, want CustomMaterial", preset, slug, mesh.Material)
			}
			// Exact transport: only the selected material, both targets.
			// Surface is a fragment hook with no displacement hooks, so
			// fragments are transported and vertices are intentionally empty.
			if custom.FragmentWGSL == "" || custom.FragmentGLSL == "" || custom.VertexWGSL != "" || custom.VertexGLSL != "" {
				t.Fatalf("%s/%s: want nonempty fragment and empty vertex WGSL/GLES shader source", preset, slug)
			}
			// Selected-name evidence: the transported fragments must be the
			// artifact shaders for exactly this slug's material, not merely
			// non-empty (any of the four) or the file default.
			wantName := studioSelenaMaterialName(slug)
			art, err := studioArtifact()
			if err != nil {
				t.Fatal(err)
			}
			mat, ok := art.Material(wantName)
			if !ok {
				t.Fatalf("%s/%s: artifact has no material %q", preset, slug, wantName)
			}
			for _, sh := range mat.Shaders {
				switch string(sh.Target) {
				case "wgsl":
					if custom.FragmentWGSL != sh.Source {
						t.Fatalf("%s/%s: FragmentWGSL is not artifact %q wgsl fragment", preset, slug, wantName)
					}
				case "gles":
					if custom.FragmentGLSL != sh.Fragment {
						t.Fatalf("%s/%s: FragmentGLSL is not artifact %q gles fragment", preset, slug, wantName)
					}
				}
			}
			// Engine defaults a nil Wireframe to scene.Bool(false).
			if origStd.Wireframe == nil {
				origStd.Wireframe = scene.Bool(false)
			}
			if !reflect.DeepEqual(custom.StandardMaterial, origStd) {
				t.Fatalf("%s/%s: standard base changed: %+v vs %+v", preset, slug, custom.StandardMaterial, origStd)
			}
			// Target mesh preserved except Material; all other nodes and
			// all PBD/NeDO deformable data identical to the original.
			mesh.Material = origMesh.Material
			if !reflect.DeepEqual(mesh, origMesh) {
				t.Fatalf("%s/%s: target mesh changed beyond Material", preset, slug)
			}
			got.Graph.Nodes = replaceMesh(got.Graph.Nodes, mesh)
			if !reflect.DeepEqual(got.Graph.Nodes, original.Graph.Nodes) {
				t.Fatalf("%s/%s: non-target nodes changed", preset, slug)
			}
			if !reflect.DeepEqual(got.Deformables, original.Deformables) {
				t.Fatalf("%s/%s: deformable (PBD/NeDO) data changed", preset, slug)
			}
		}
	}
}

func replaceMesh(nodes []scene.Node, want scene.Mesh) []scene.Node {
	out := make([]scene.Node, len(nodes))
	for i, n := range nodes {
		if m, ok := n.(scene.Mesh); ok && m.ID == want.ID {
			out[i] = want
		} else {
			out[i] = n
		}
	}
	return out
}

func TestStudioMaterialFallbackOnError(t *testing.T) {
	config := SceneConfigForOptions(DemoOptions{Preset: PresetHeroCape, Material: MaterialVelvetSheen})
	configureStudio(&config.Scene, config.Preset, LightingAtelier)
	before := findMesh(t, config.Scene, PresetHeroCape).Material
	if err := applyStudioMaterialFrom(&config.Scene, PresetHeroCape, MaterialVelvetSheen, scene.SelenaArtifact{}); err == nil {
		t.Fatal("empty artifact accepted")
	}
	if after := findMesh(t, config.Scene, PresetHeroCape).Material; !reflect.DeepEqual(after, before) {
		t.Fatal("fallback StandardMaterial not preserved on error")
	}
}

func TestStudioMaterialNonClothUnaffected(t *testing.T) {
	for _, preset := range []string{PresetJellyDrop, PresetSquishyBar, PresetCrushShell} {
		config := SceneConfigForOptions(DemoOptions{Preset: preset})
		configureStudio(&config.Scene, config.Preset, LightingAtelier)
		// Copy the node slice: config.Scene shares its backing array, so
		// plain `original := config.Scene` would alias a mutation made by
		// applyStudioMaterial and the comparison below could not see it.
		originalNodes := append([]scene.Node(nil), config.Scene.Graph.Nodes...)
		if err := applyStudioMaterial(&config.Scene, config.Preset, MaterialBrushedAlloy); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(config.Scene.Graph.Nodes, originalNodes) {
			t.Fatalf("%s: nodes changed", preset)
		}
	}
}

func TestStudioArtifactMatchesSource(t *testing.T) {
	source, err := os.ReadFile("studio.sel")
	if err != nil {
		t.Fatal(err)
	}
	file, err := studioArtifact()
	if err != nil {
		t.Fatal(err)
	}
	if err := builder.Check(file, source); err != nil {
		t.Fatalf("studio.sel.json does not match studio.sel: %v (regenerate per studio_material.go)", err)
	}
	wantNames := []string{"StudioVelvet", "StudioSilk", "StudioWool", "StudioAlloy"}
	if names := file.Names(); !reflect.DeepEqual(names, wantNames) {
		t.Fatalf("artifact material names = %v, want %v", names, wantNames)
	}
	if want := []string{"cinema", "textile"}; !reflect.DeepEqual(file.Options.Modules, want) {
		t.Fatalf("artifact modules = %v, want %v", file.Options.Modules, want)
	}
	targets := make([]string, len(file.Options.Targets))
	for i, tgt := range file.Options.Targets {
		targets[i] = string(tgt)
	}
	if want := []string{"wgsl", "gles"}; !reflect.DeepEqual(targets, want) {
		t.Fatalf("artifact targets = %v, want %v", targets, want)
	}
}

func TestStudioVelvetNativeV2AnisotropyRetainsAuthoredSheenRoughness(t *testing.T) {
	file, err := studioArtifact()
	if err != nil {
		t.Fatal(err)
	}
	base, _, err := scene.MaterialFromSelenaArtifact(file, scene.SelenaMaterialOptions{Material: "StudioVelvet"})
	if err != nil {
		t.Fatal(err)
	}
	beforeWGSL, beforeGLSL := base.FragmentWGSL, base.FragmentGLSL
	beforeSurface, ok := base.ShaderLayout["surface"].(map[string]any)
	if !ok {
		t.Fatalf("StudioVelvet surface metadata is %T", base.ShaderLayout["surface"])
	}
	var beforeOutputs []string
	switch v := beforeSurface["outputs"].(type) {
	case []string:
		beforeOutputs = append([]string(nil), v...)
	case []any:
		for _, e := range v {
			if s, ok := e.(string); ok {
				beforeOutputs = append(beforeOutputs, s)
			}
		}
	}
	beforeVersion := beforeSurface["version"]
	if !strings.Contains(beforeWGSL, "sheenRoughness") || !strings.Contains(beforeGLSL, "sheenRoughness") {
		t.Fatal("StudioVelvet artifact is not native v2 sheenRoughness in both fragments")
	}

	fallback := 0.8125 // distinct from Velvet's authored 0.36
	got, err := scene.ApplySelenaSurfaceV2(base, scene.SelenaSurfaceV2Options{
		SelenaMaterialOptions: scene.SelenaMaterialOptions{
			Standard: scene.StandardMaterial{SheenRoughness: &fallback},
		},
		Lobes: scene.SelenaSurfaceV2Lobes{Anisotropy: scene.SelenaSurfaceFloat(0.42)},
	})
	if err != nil {
		t.Fatal(err)
	}
	for name, frag := range map[string]string{"WGSL": got.FragmentWGSL, "GLSL": got.FragmentGLSL} {
		if !strings.Contains(frag, "sheenRoughness") || strings.Contains(frag, "0.8125") {
			t.Fatalf("%s: authored sheenRoughness not retained over Standard fallback", name)
		}
		if !strings.Contains(frag, "anisotropy") || !strings.Contains(frag, "0.42") {
			t.Fatalf("%s: explicit anisotropy missing from fragment", name)
		}
	}
	surface, ok := got.ShaderLayout["surface"].(map[string]any)
	if !ok {
		t.Fatalf("output surface metadata is %T", got.ShaderLayout["surface"])
	}
	if surface["version"] != scene.SelenaSurfaceV2Version {
		t.Fatalf("surface version = %v, want %v", surface["version"], scene.SelenaSurfaceV2Version)
	}
	outputs, _ := surface["outputs"].([]string)
	for _, want := range []string{"sheenRoughness", "anisotropy"} {
		found := false
		for _, o := range outputs {
			found = found || o == want
		}
		if !found {
			t.Fatalf("surface outputs %v missing %q", outputs, want)
		}
	}
	var baseOutputs []string
	switch v := beforeSurface["outputs"].(type) {
	case []string:
		baseOutputs = append([]string(nil), v...)
	case []any:
		for _, e := range v {
			if s, ok := e.(string); ok {
				baseOutputs = append(baseOutputs, s)
			}
		}
	}
	if base.FragmentWGSL != beforeWGSL || base.FragmentGLSL != beforeGLSL ||
		!reflect.DeepEqual(baseOutputs, beforeOutputs) || beforeSurface["version"] != beforeVersion {
		t.Fatal("ApplySelenaSurfaceV2 mutated its input material")
	}
}
