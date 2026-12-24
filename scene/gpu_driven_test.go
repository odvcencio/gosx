package scene

import (
	"encoding/json"
	"log"
	"math"
	"os"
	"reflect"
	"strings"
	"testing"
)

// gpuDrivenTestProps is a small scene with one instanced batch, the thing the
// GPU-driven mode acts on.
func gpuDrivenTestProps(mode *GPUDriven) Props {
	return Props{
		GPUDriven: mode,
		Graph: NewGraph(InstancedMesh{
			ID:        "crates",
			Count:     3,
			Geometry:  BoxGeometry{Width: 1, Height: 1, Depth: 1},
			Positions: []Vector3{{X: -2}, {X: 0}, {X: 2}},
		}),
	}
}

func TestGPUDrivenUnsetLowersToNothing(t *testing.T) {
	ir := gpuDrivenTestProps(nil).SceneIR()
	if ir.GPUDriven != nil {
		t.Fatalf("GPUDriven = %#v, want nil when the scene does not opt in", ir.GPUDriven)
	}
	data, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "gpuDriven") {
		t.Fatalf("wire carries gpuDriven for a scene that did not opt in: %s", data)
	}
}

func TestGPUDrivenLowersDefaults(t *testing.T) {
	ir := gpuDrivenTestProps(&GPUDriven{}).SceneIR()
	want := &GPUDrivenIR{Occlusion: false, ShadowCulling: true}
	if !reflect.DeepEqual(ir.GPUDriven, want) {
		t.Fatalf("GPUDriven = %#v, want %#v", ir.GPUDriven, want)
	}
	data, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"gpuDriven":{"shadowCulling":true}`) {
		t.Fatalf("wire = %s, want it to contain \"gpuDriven\":{\"shadowCulling\":true}", data)
	}
}

func TestGPUDrivenLowersExplicitFlags(t *testing.T) {
	off := false
	ir := gpuDrivenTestProps(&GPUDriven{Occlusion: true, ShadowCulling: &off}).SceneIR()
	want := &GPUDrivenIR{Occlusion: true, ShadowCulling: false}
	if !reflect.DeepEqual(ir.GPUDriven, want) {
		t.Fatalf("GPUDriven = %#v, want %#v", ir.GPUDriven, want)
	}
	data, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"gpuDriven":{"occlusion":true,"shadowCulling":false}`) {
		t.Fatalf("wire = %s, want it to contain \"gpuDriven\":{\"occlusion\":true,\"shadowCulling\":false}", data)
	}
}

func TestGPUDrivenLowersSkinnedFrustum(t *testing.T) {
	t.Run("enabled", func(t *testing.T) {
		ir := gpuDrivenTestProps(&GPUDriven{SkinnedFrustum: true}).SceneIR()
		want := &GPUDrivenIR{ShadowCulling: true, SkinnedFrustum: true}
		if !reflect.DeepEqual(ir.GPUDriven, want) {
			t.Fatalf("GPUDriven = %#v, want %#v", ir.GPUDriven, want)
		}
		directBytes, err := json.Marshal(ir)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(directBytes), `"gpuDriven":{"shadowCulling":true,"skinnedFrustum":true}`) {
			t.Fatalf("wire = %s, want skinnedFrustum opt-in", directBytes)
		}
		legacyBytes, err := json.Marshal(ir.legacyProps())
		if err != nil {
			t.Fatal(err)
		}
		var direct, legacy any
		if err := json.Unmarshal(directBytes, &direct); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(legacyBytes, &legacy); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(direct, legacy) {
			t.Fatalf("direct vs legacy mismatch\n direct: %s\n legacy: %s", directBytes, legacyBytes)
		}
	})

	t.Run("disabled is omitted", func(t *testing.T) {
		ir := gpuDrivenTestProps(&GPUDriven{}).SceneIR()
		if ir.GPUDriven.SkinnedFrustum {
			t.Fatalf("SkinnedFrustum = true, want false by default")
		}
		directBytes, err := json.Marshal(ir)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(directBytes), "skinnedFrustum") {
			t.Fatalf("wire carries disabled skinnedFrustum: %s", directBytes)
		}
		legacyBytes, err := json.Marshal(ir.legacyProps())
		if err != nil {
			t.Fatal(err)
		}
		var direct, legacy any
		if err := json.Unmarshal(directBytes, &direct); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(legacyBytes, &legacy); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(direct, legacy) {
			t.Fatalf("direct vs legacy mismatch\n direct: %s\n legacy: %s", directBytes, legacyBytes)
		}
	})
}

// The map-tree path (LegacyProps) and the reflection path (MarshalJSON) must
// agree, as TestSceneIRDirectMarshalMatchesLegacy requires for every field.
func TestGPUDrivenDirectMarshalMatchesLegacy(t *testing.T) {
	for _, mode := range []*GPUDriven{{}, {Occlusion: true}} {
		ir := gpuDrivenTestProps(mode).SceneIR()
		directBytes, err := json.Marshal(ir)
		if err != nil {
			t.Fatal(err)
		}
		legacyBytes, err := json.Marshal(ir.legacyProps())
		if err != nil {
			t.Fatal(err)
		}
		var direct, legacy any
		if err := json.Unmarshal(directBytes, &direct); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(legacyBytes, &legacy); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(direct, legacy) {
			t.Fatalf("direct vs legacy mismatch\n direct: %s\n legacy: %s", directBytes, legacyBytes)
		}
	}
}

func TestGPUDrivenRoundTripsThroughUnmarshal(t *testing.T) {
	ir := gpuDrivenTestProps(&GPUDriven{Occlusion: true}).SceneIR()
	data, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	var decoded SceneIR
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decoded.GPUDriven, ir.GPUDriven) {
		t.Fatalf("decoded GPUDriven = %#v, want %#v", decoded.GPUDriven, ir.GPUDriven)
	}
}

// The mode is performance-only: it must not move the honesty-gate verdict.
func TestGPUDrivenDoesNotChangeBackendCaps(t *testing.T) {
	plain := gpuDrivenTestProps(nil).SceneIR()
	driven := gpuDrivenTestProps(&GPUDriven{Occlusion: true}).SceneIR()
	if !reflect.DeepEqual(plain.BackendCaps, driven.BackendCaps) {
		t.Fatalf("BackendCaps changed with GPUDriven:\n plain:  %#v\n driven: %#v", plain.BackendCaps, driven.BackendCaps)
	}
}

func TestGPUDrivenChangeIsReportedForRemount(t *testing.T) {
	previous := gpuDrivenTestProps(nil).SceneIR()
	next := gpuDrivenTestProps(&GPUDriven{}).SceneIR()
	diff := DiffScene(previous, next, DiffOptions{})
	if !reflect.DeepEqual(diff.RemountFields, []string{"GPUDriven"}) {
		t.Fatalf("RemountFields = %v, want [GPUDriven]", diff.RemountFields)
	}
	if len(diff.Commands) != 0 {
		t.Fatalf("commands = %#v, want none", diff.Commands)
	}
}

func TestGPUDrivenBatchSettingsReachTheBrowser(t *testing.T) {
	batch := NewGPUDrivenBatch("crates",
		WithLODThresholds([]GPUDrivenLODLevel{
			{MeshID: "crates", MaxDistance: 20, MinScreenRadius: 8, IndexCount: 36},
			{MeshID: "crates-far", MaxDistance: 100, IndexCount: 12, FirstIndex: 3, BaseVertex: 1},
		}),
		WithHiZOcclusion(true), WithSubgroupCulling(true), WithSABTransformRing(true), WithDepthRadixSort(true),
	)
	ir := gpuDrivenTestProps(&GPUDriven{Batches: []GPUDrivenBatch{batch}}).SceneIR()

	// A batch that asks for occlusion turns it on for the camera.
	if !ir.GPUDriven.Occlusion {
		t.Fatalf("GPUDriven = %#v, want occlusion on", ir.GPUDriven)
	}
	data, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	want := `"gpuDriven":{"enabled":true,"batches":[{"name":"crates","lods":[` +
		`{"meshId":"crates","maxDistance":20,"minScreenRadius":8,"indexCount":36},` +
		`{"meshId":"crates-far","maxDistance":100,"indexCount":12,"firstIndex":3,"baseVertex":1}],` +
		`"maxInstances":100000,"hiZOcclusion":true,"subgroupCulling":true,"sabTransformRing":true,"sortByDepth":true}]}`
	if !strings.Contains(string(data), want) {
		t.Fatalf("wire = %s\nwant it to contain %s", data, want)
	}
	if !DetectLazyFeatures(data).GPUDriven {
		t.Fatal("the batch settings do not ask for the gpu-driven chunk")
	}
}

func TestGPUDrivenWithoutBatchesLoadsNoController(t *testing.T) {
	data, err := json.Marshal(gpuDrivenTestProps(&GPUDriven{Occlusion: true}).SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	if DetectLazyFeatures(data).GPUDriven {
		t.Fatalf("instancing alone asks for the controller chunk: %s", data)
	}
}

// wireWithBatches lowers a scene with the given batches and returns the wire
// form and what was logged meanwhile.
func wireWithBatches(t *testing.T, batches ...GPUDrivenBatch) (string, string) {
	t.Helper()
	var logged strings.Builder
	log.SetOutput(&logged)
	defer log.SetOutput(os.Stderr)
	data, err := json.Marshal(gpuDrivenTestProps(&GPUDriven{Batches: batches}).SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	return string(data), logged.String()
}

func TestGPUDrivenInvalidBatchIsReportedAndNotSent(t *testing.T) {
	levels := func(radii ...float32) []GPUDrivenLODLevel {
		out := make([]GPUDrivenLODLevel, len(radii))
		for i, radius := range radii {
			out[i] = GPUDrivenLODLevel{MeshID: "crates", MinScreenRadius: radius}
		}
		return out
	}
	for name, bad := range map[string]GPUDrivenBatch{
		"five levels":       {Name: "bad", LODs: levels(80, 40, 20, 10, 1)},
		"NaN threshold":     {Name: "bad", LODs: levels(float32(math.NaN()), 1)},
		"wrong order":       {Name: "bad", LODs: levels(2, 50)},
		"negative capacity": {Name: "bad", MaxInstances: -5},
		"empty name":        {Name: " "},
	} {
		t.Run(name, func(t *testing.T) {
			wire, logged := wireWithBatches(t, bad, GPUDrivenBatch{Name: "good", SortByDepth: true})
			if !strings.Contains(wire, `"name":"good"`) {
				t.Fatalf("the valid batch was not sent: %s", wire)
			}
			if strings.Contains(wire, `"name":"bad"`) || strings.Contains(wire, `"name":" "`) {
				t.Fatalf("the invalid batch was sent: %s", wire)
			}
			if !strings.Contains(logged, "GPU-driven batch") {
				t.Fatalf("nothing was reported: %q", logged)
			}
		})
	}
}

func TestGPUDrivenBatchMayLeaveDefaultsOut(t *testing.T) {
	for name, batch := range map[string]GPUDrivenBatch{
		"no levels":      NewGPUDrivenBatch("crates", WithDepthRadixSort(true)),
		"no index count": NewGPUDrivenBatch("crates", WithLODThresholds([]GPUDrivenLODLevel{{MeshID: "crates", MinScreenRadius: 8}, {MeshID: "far"}})),
		"own mesh":       {Name: "crates", LODs: []GPUDrivenLODLevel{{MinScreenRadius: 8}}},
	} {
		t.Run(name, func(t *testing.T) {
			wire, logged := wireWithBatches(t, batch)
			if !strings.Contains(wire, `"name":"crates"`) || logged != "" {
				t.Fatalf("batch not sent as it is: wire %s, log %q", wire, logged)
			}
		})
	}
}
