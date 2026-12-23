package docs

import (
	"testing"

	"m31labs.dev/gosx/scene"
)

func TestStudiesUseSelenaAndEOS(t *testing.T) {
	for _, item := range studies {
		t.Run(item.Slug, func(t *testing.T) {
			props, err := deformableScene(item, false)
			if err != nil {
				t.Fatal(err)
			}
			deformable := props.Deformables[0]
			if deformable.Kind != item.Kind || deformable.Solver.OptimizerModel != modelURL {
				t.Fatalf("unexpected solver declaration: %+v", deformable)
			}
			foundSpecimen := false
			for _, node := range props.Graph.Nodes {
				mesh, ok := node.(scene.Mesh)
				if !ok {
					continue
				}
				material, ok := mesh.Material.(scene.CustomMaterial)
				if !ok || material.ShaderBackend != "selena" || material.FragmentWGSL == "" {
					t.Errorf("mesh %q must use a compiled Selena material", mesh.ID)
				}
				if mesh.ID == deformable.TargetObjectID {
					foundSpecimen = true
				}
			}
			if !foundSpecimen {
				t.Fatal("solver target is absent from the scene")
			}
		})
	}
}

func TestSheetPinsFollowTheRail(t *testing.T) {
	for _, metal := range []bool{false, true} {
		sheet := hangingSheet(metal)
		pins := railPins()
		if len(pins) != sheetSlices+1 {
			t.Fatalf("got %d pins for %d columns", len(pins), sheetSlices+1)
		}
		for i, index := range pins {
			p := index * 3
			if index != i || sheet.Positions[p+1] != railHeight || sheet.Positions[p+2] != railDepth {
				t.Fatalf("metal %v vertex %d is off the rail", metal, index)
			}
		}
	}
}
