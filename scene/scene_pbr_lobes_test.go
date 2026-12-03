package scene

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func fullPBRLobeTestMaterial() StandardMaterial {
	return StandardMaterial{
		Color:                   "#d4af37",
		Roughness:               0.35,
		Metalness:               0.2,
		Clearcoat:               0.85,
		ClearcoatRoughness:      0.18,
		ClearcoatRoughnessMap:   "/tex/coat-rough.png",
		ClearcoatNormalMap:      "/tex/coat-normal.png",
		ClearcoatNormalScale:    Float(0.65),
		Sheen:                   0.75,
		SheenColor:              &[3]float64{0.9, 0.35, 0.5},
		SheenRoughness:          Float(0.42),
		SheenColorMap:           "/tex/sheen-color.png",
		SheenRoughnessMap:       "/tex/sheen-rough.png",
		Transmission:            0.9,
		TransmissionMap:         "/tex/transmission.png",
		Dispersion:              0.45,
		Subsurface:              0.6,
		Thickness:               1.25,
		ThicknessMap:            "/tex/thickness.png",
		Iridescence:             0.8,
		IridescenceIOR:          Float(1.48),
		IridescenceThicknessMin: Float(120),
		IridescenceThicknessMax: Float(560),
		IridescenceThicknessMap: "/tex/iri-thick.png",
		Anisotropy:              0.7,
		AnisotropyRotation:      1.047,
		AnisotropyMap:           "/tex/aniso.png",
	}
}

func assertNearF64(t *testing.T, label string, got, want float64) {
	t.Helper()
	if math.Abs(got-want) > 1e-6 {
		t.Fatalf("%s = %v, want %v", label, got, want)
	}
}

func assertPtrNearF64(t *testing.T, label string, got *float64, want float64) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s = nil, want %v", label, want)
	}
	assertNearF64(t, label, *got, want)
}

func TestPBRLobesLowerIntoObjectModelInstancedAndCanonicalIR(t *testing.T) {
	mat := fullPBRLobeTestMaterial()
	props := Props{
		Graph: NewGraph(
			Mesh{
				ID:       "pbr-mesh",
				Geometry: CubeGeometry{Size: 1},
				Material: mat,
			},
			Model{
				ID:       "pbr-model",
				Src:      "/models/car.glb",
				Material: mat,
			},
			InstancedMesh{
				ID:        "pbr-inst",
				Count:     2,
				Geometry:  CubeGeometry{Size: 1},
				Material:  mat,
				Positions: []Vector3{{0, 0, 0}, {2, 0, 0}},
			},
		),
	}

	sceneIR := props.SceneIR()
	if len(sceneIR.Objects) != 1 || len(sceneIR.Models) != 1 || len(sceneIR.InstancedMeshes) != 1 {
		t.Fatalf("unexpected lowered counts: obj=%d model=%d inst=%d", len(sceneIR.Objects), len(sceneIR.Models), len(sceneIR.InstancedMeshes))
	}

	o := sceneIR.Objects[0]
	assertNearF64(t, "object.ClearcoatRoughness", o.ClearcoatRoughness, 0.18)
	if o.ClearcoatRoughnessMap != "/tex/coat-rough.png" {
		t.Fatalf("object.ClearcoatRoughnessMap = %q", o.ClearcoatRoughnessMap)
	}
	if o.ClearcoatNormalMap != "/tex/coat-normal.png" {
		t.Fatalf("object.ClearcoatNormalMap = %q", o.ClearcoatNormalMap)
	}
	assertPtrNearF64(t, "object.ClearcoatNormalScale", o.ClearcoatNormalScale, 0.65)
	if o.SheenColor == nil || math.Abs(o.SheenColor[1]-0.35) > 1e-6 {
		t.Fatalf("object.SheenColor = %+v", o.SheenColor)
	}
	assertPtrNearF64(t, "object.SheenRoughness", o.SheenRoughness, 0.42)
	if o.SheenColorMap != "/tex/sheen-color.png" || o.SheenRoughnessMap != "/tex/sheen-rough.png" {
		t.Fatalf("object sheen maps = %q, %q", o.SheenColorMap, o.SheenRoughnessMap)
	}
	if o.TransmissionMap != "/tex/transmission.png" {
		t.Fatalf("object.TransmissionMap = %q", o.TransmissionMap)
	}
	assertNearF64(t, "object.Dispersion", o.Dispersion, 0.45)
	assertNearF64(t, "object.Subsurface", o.Subsurface, 0.6)
	assertPtrNearF64(t, "object.IridescenceIOR", o.IridescenceIOR, 1.48)
	assertPtrNearF64(t, "object.IridescenceThicknessMin", o.IridescenceThicknessMin, 120)
	assertPtrNearF64(t, "object.IridescenceThicknessMax", o.IridescenceThicknessMax, 560)
	if o.IridescenceThicknessMap != "/tex/iri-thick.png" {
		t.Fatalf("object.IridescenceThicknessMap = %q", o.IridescenceThicknessMap)
	}
	assertNearF64(t, "object.AnisotropyRotation", o.AnisotropyRotation, 1.047)
	if o.AnisotropyMap != "/tex/aniso.png" {
		t.Fatalf("object.AnisotropyMap = %q", o.AnisotropyMap)
	}

	m := sceneIR.Models[0]
	assertNearF64(t, "model.Dispersion", m.Dispersion, 0.45)
	assertNearF64(t, "model.Subsurface", m.Subsurface, 0.6)
	if m.TransmissionMap != "/tex/transmission.png" || m.ClearcoatNormalMap != "/tex/coat-normal.png" {
		t.Fatalf("model maps = %q, %q", m.TransmissionMap, m.ClearcoatNormalMap)
	}

	inst := sceneIR.InstancedMeshes[0]
	assertNearF64(t, "inst.ClearcoatRoughness", inst.ClearcoatRoughness, 0.18)
	assertNearF64(t, "inst.Dispersion", inst.Dispersion, 0.45)
	assertNearF64(t, "inst.Subsurface", inst.Subsurface, 0.6)
	assertNearF64(t, "inst.AnisotropyRotation", inst.AnisotropyRotation, 1.047)
	if inst.TransmissionMap != "/tex/transmission.png" || inst.AnisotropyMap != "/tex/aniso.png" {
		t.Fatalf("inst maps = %q, %q", inst.TransmissionMap, inst.AnisotropyMap)
	}

	lp := o.legacyProps()
	for _, key := range []string{
		"clearcoatRoughness", "clearcoatRoughnessMap", "clearcoatNormalMap", "clearcoatNormalScale",
		"sheenColor", "sheenRoughness", "sheenColorMap", "sheenRoughnessMap",
		"transmissionMap", "dispersion", "subsurface",
		"iridescenceIOR", "iridescenceThicknessMin", "iridescenceThicknessMax", "iridescenceThicknessMap",
		"anisotropyRotation", "anisotropyMap",
	} {
		if _, ok := lp[key]; !ok {
			t.Fatalf("ObjectIR.legacyProps() missing %q", key)
		}
	}

	canonical := props.CanonicalIR()
	if len(canonical.Materials) != 1 {
		t.Fatalf("canonical material count = %d, want 1 (identical materials dedupe cleanly)", len(canonical.Materials))
	}
	cm := canonical.Materials[0]
	assertNearF64(t, "IRMaterial.ClearcoatRoughness", cm.ClearcoatRoughness, 0.18)
	assertNearF64(t, "IRMaterial.Dispersion", cm.Dispersion, 0.45)
	assertNearF64(t, "IRMaterial.Subsurface", cm.Subsurface, 0.6)
	assertPtrNearF64(t, "IRMaterial.ClearcoatNormalScale", cm.ClearcoatNormalScale, 0.65)
	assertPtrNearF64(t, "IRMaterial.IridescenceIOR", cm.IridescenceIOR, 1.48)
	if cm.TransmissionMap != "/tex/transmission.png" || cm.SheenColorMap != "/tex/sheen-color.png" {
		t.Fatalf("IRMaterial maps = %q, %q", cm.TransmissionMap, cm.SheenColorMap)
	}
	mat2 := mat
	mat2.Dispersion = 0.9
	distinctIR := (Props{
		Graph: NewGraph(
			Mesh{ID: "m1", Geometry: CubeGeometry{Size: 1}, Material: mat},
			Mesh{ID: "m2", Geometry: CubeGeometry{Size: 1}, Material: mat2},
		),
	}).CanonicalIR()
	if len(distinctIR.Materials) != 2 {
		t.Fatalf("distinct dispersion canonical materials = %d, want 2", len(distinctIR.Materials))
	}

	wire, err := json.Marshal(sceneIR)
	if err != nil {
		t.Fatalf("json.Marshal(sceneIR): %v", err)
	}
	var roundTrip SceneIR
	if err := json.Unmarshal(wire, &roundTrip); err != nil {
		t.Fatalf("json.Unmarshal(sceneIR): %v", err)
	}
	assertNearF64(t, "roundTrip.Objects[0].Dispersion", roundTrip.Objects[0].Dispersion, 0.45)
	if roundTrip.Objects[0].TransmissionMap != "/tex/transmission.png" {
		t.Fatalf("roundTrip TransmissionMap = %q", roundTrip.Objects[0].TransmissionMap)
	}
	assertPtrNearF64(t, "roundTrip.Objects[0].IridescenceThicknessMax", roundTrip.Objects[0].IridescenceThicknessMax, 560)
}

func TestPBRLobesZeroValueBackwardCompatible(t *testing.T) {
	ir := (Props{
		Graph: NewGraph(Mesh{
			ID:       "plain",
			Geometry: CubeGeometry{Size: 1},
			Material: StandardMaterial{Color: "#ffffff", Roughness: 0.4, Transmission: 0.7},
		}),
	}).SceneIR()
	wire, err := json.Marshal(ir)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	for _, absent := range []string{
		"clearcoatRoughness", "clearcoatNormalMap", "clearcoatNormalScale",
		"sheenColor", "sheenRoughness", "transmissionMap", "dispersion",
		"iridescenceIOR", "iridescenceThickness", "anisotropyRotation", "anisotropyMap",
	} {
		if strings.Contains(string(wire), absent) {
			t.Fatalf("zero-value material leaked %q into wire: %s", absent, wire)
		}
	}
}

func TestPBRLobesDiffEqualDetectsChanges(t *testing.T) {
	base := (Props{Graph: NewGraph(Mesh{ID: "a", Geometry: CubeGeometry{Size: 1}, Material: fullPBRLobeTestMaterial()})}).SceneIR().Objects[0]
	same := (Props{Graph: NewGraph(Mesh{ID: "a", Geometry: CubeGeometry{Size: 1}, Material: fullPBRLobeTestMaterial()})}).SceneIR().Objects[0]
	if !provenObjectFieldsEqual(&base, &same, 0) {
		t.Fatal("identical PBR lobe objects reported unequal")
	}

	diffCoat := same
	diffCoat.ClearcoatRoughness = 0.9
	if provenObjectFieldsEqual(&base, &diffCoat, 0) {
		t.Fatal("ClearcoatRoughness change missed by provenObjectFieldsEqual")
	}

	diffDisp := same
	diffDisp.Dispersion = 0.1
	if provenObjectFieldsEqual(&base, &diffDisp, 0) {
		t.Fatal("Dispersion change missed by provenObjectFieldsEqual")
	}

	diffMap := same
	diffMap.TransmissionMap = "/tex/other-trans.png"
	if provenObjectFieldsEqual(&base, &diffMap, 0) {
		t.Fatal("TransmissionMap change missed by provenObjectFieldsEqual")
	}

	diffRot := same
	diffRot.AnisotropyRotation = 0.25
	if provenObjectFieldsEqual(&base, &diffRot, 0) {
		t.Fatal("AnisotropyRotation change missed by provenObjectFieldsEqual")
	}

	diffIri := same
	diffIri.IridescenceIOR = Float(1.75)
	if provenObjectFieldsEqual(&base, &diffIri, 0) {
		t.Fatal("IridescenceIOR change missed by provenObjectFieldsEqual")
	}
}
