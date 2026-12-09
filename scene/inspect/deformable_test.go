package inspect_test

import (
	"testing"

	"m31labs.dev/gosx/scene/inspect"
)

func TestInspectReportsDeformablesCountAndFeatures(t *testing.T) {
	payload := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"objects": [{"id": "cape", "kind": "box", "width": 1, "height": 1, "depth": 0.1}],
		"deformables": [{
			"id": "cape-sim",
			"targetObjectId": "cape",
			"kind": "cloth",
			"solver": {"optimizerModel": "nedo-96-fp16.mll", "iterations": 4, "collisionMode": "dat"}
		}]
	}`)

	report, err := inspect.InspectJSON("cape.scene.json", payload, inspect.Options{})
	if err != nil {
		t.Fatalf("InspectJSON: %v", err)
	}
	if report.Surface.Deformables != 1 {
		t.Fatalf("Surface.Deformables = %d, want 1", report.Surface.Deformables)
	}
	if report.FeatureUse["deformable"] != 1 || report.FeatureUse["deformable.cloth"] != 1 || report.FeatureUse["deformable.dat"] != 1 {
		t.Fatalf("unexpected FeatureUse: %+v", report.FeatureUse)
	}
}
