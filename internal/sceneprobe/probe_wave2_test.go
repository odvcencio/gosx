package sceneprobe

import (
	"encoding/json"
	"slices"
	"testing"
)

func TestProbeScansMaterialsPostEffectsWarmupAndSurfaceDataTextures(t *testing.T) {
	rawNamedMat := json.RawMessage(`{"scene":{"materials":[{"shaderLayout":{"context":["wind"]}}]}}`)
	if !Decode(rawNamedMat).NeedsSelenaLighting() {
		t.Fatal("expected named Materials with wind context to request selena-lighting")
	}

	rawPost := json.RawMessage(`{"scene":{"postEffects":[{"kind":"customPost","shaderLayout":{"context":["exposure"]}}]}}`)
	if !Decode(rawPost).NeedsSelenaLighting() {
		t.Fatal("expected PostEffects customPost with exposure context to request selena-lighting")
	}
	for _, raw := range []string{
		`{"scene":{"postEffects":["taa",{"kind":"customPost","shaderLayout":{"context":["exposure"]}}]}}`,
		`{"scene":{"postEffects":[{"kind":"customPost","shaderLayout":{"context":["exposure"]}},"taa"]}}`,
	} {
		if !Decode(json.RawMessage(raw)).NeedsSelenaLighting() {
			t.Fatalf("string postEffects sibling hid customPost lighting: %s", raw)
		}
	}

	rawWarmup := json.RawMessage(`{"scene":{"shaderWarmup":{"materials":[{"shaderLayout":{"textures":[{"name":"depth","engine":"opaqueDepth"}]}}]}}}`)
	if !Decode(rawWarmup).NeedsSelenaLighting() {
		t.Fatal("expected ShaderWarmup.Materials with opaqueDepth to request selena-lighting")
	}

	rawSurfaceData := json.RawMessage(`{"scene":{"materials":[{"shaderLayout":{"surfaceTextures":[{"uri":"gosx:data:height"}]}}]}}`)
	if !Decode(rawSurfaceData).NeedsSelenaDataTexture() {
		t.Fatal("expected SurfaceTextures with gosx:data: URI to request data-texture chunk")
	}

	rawSurfaceStream := json.RawMessage(`{"scene":{"objects":[{"shaderLayout":{"surfaceTextures":[{"uri":"/rock.ktx2","previewURI":"/rock-preview.KTX2"}]}}]}}`)
	probe := Decode(rawSurfaceStream)
	if len(probe.Scene.Objects) != 1 || !slices.Contains(probe.Scene.Objects[0].Textures(), "/rock-preview.KTX2") {
		t.Fatalf("expected SurfaceTextures previewURI in Record.Textures(), got %v", probe.Scene.Objects[0].Textures())
	}
}

func TestProbeDetectsComputeGraphs(t *testing.T) {
	if !Decode(json.RawMessage(`{"scene":{"computeGraphs":[{"id":"sim"}]}}`)).NeedsElioGraphs() {
		t.Fatal("expected enabled ComputeGraphs entry to request Elio graphs")
	}
	if Decode(json.RawMessage(`{"scene":{"computeGraphs":[{"id":"sim","enabled":false}]}}`)).NeedsElioGraphs() {
		t.Fatal("expected disabled ComputeGraphs entry not to request Elio graphs")
	}
	if !Decode(json.RawMessage(`{"environment":{"ocean":{"spectrum":{"windSpeed":8}}}}`)).NeedsElioGraphs() {
		t.Fatal("expected ocean spectrum to satisfy NeedsElioGraphs")
	}
}

func TestProbeDetectsWaterSystems(t *testing.T) {
	for _, raw := range []string{
		`{"waterSystems":[{"id":"pool"}]}`,
		`{"scene":{"waterSystems":[{"id":"pool"}]}}`,
		`{"waterSystems":[{"id":"pool"}],"controls":123}`,
	} {
		if !Decode(json.RawMessage(raw)).NeedsWaterSystems() {
			t.Fatalf("expected waterSystems in %s to satisfy NeedsWaterSystems", raw)
		}
	}
	for _, raw := range []string{
		`{"waterSystems":[]}`,
		`{"scene":{"objects":[{"id":"box"}]}}`,
		`{invalid`,
	} {
		if Decode(json.RawMessage(raw)).NeedsWaterSystems() {
			t.Fatalf("did not expect %s to satisfy NeedsWaterSystems", raw)
		}
	}
}
