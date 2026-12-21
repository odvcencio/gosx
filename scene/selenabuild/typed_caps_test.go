package selenabuild

import (
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/selena/ir"
	"m31labs.dev/selena/result"
)

type halfCapabilityFixture struct{}

func (halfCapabilityFixture) IsHalf() bool { return true }

func TestInspectModuleCapabilitiesEmpty(t *testing.T) {
	got := InspectModuleCapabilities(ir.Module{})
	want := BackendCapabilities{
		RequiredWebGPUFeatures: []string{},
		MetalFeatureTier:       "metal1",
		CapabilityNames:        []string{},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("InspectModuleCapabilities(empty) = %+v, want %+v", got, want)
	}
}

func TestInspectTypedValueFindsHalfSubgroupAndSampleArray(t *testing.T) {
	// Keep these feature nodes nested as they are in stage interfaces, outputs,
	// and expression bodies so the walker must follow multiple IR containers.
	moduleFixture := struct {
		Uniforms   []any
		Attributes []any
		Outputs    []any
		Body       any
	}{
		Uniforms:   []any{halfCapabilityFixture{}},
		Attributes: []any{ir.SampleArray{Array: "textures"}},
		Outputs:    []any{ir.SubgroupOp{Op: "add"}},
		Body:       []any{ir.SampleArray{Array: "otherTextures"}, ir.SubgroupOp{Op: "shuffle"}},
	}
	got := inspectTypedValue(moduleFixture)
	want := BackendCapabilities{
		RequiredWebGPUFeatures:     []string{"shader-f16", "subgroups", "texture-binding-array"},
		MetalFeatureTier:           "metal2",
		RequiresDescriptorIndexing: true,
		CapabilityNames:            []string{"f16", "subgroups"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("inspectTypedValue() = %+v, want %+v", got, want)
	}
}

func TestCapabilityNegotiationReportsUnsupportedTargets(t *testing.T) {
	caps := BackendCapabilities{
		RequiredWebGPUFeatures: []string{"subgroups", "texture-binding-array"},
		MetalFeatureTier:       "metal2",
		CapabilityNames:        []string{"subgroups"},
	}
	got, err := capabilityNegotiationReport(caps, []result.Target{
		result.TargetWGSL, result.TargetGLSL, result.TargetGLES,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.UnsupportedTargets, []result.Target{result.TargetGLSL, result.TargetGLES}) {
		t.Fatalf("unsupported targets = %v", got.UnsupportedTargets)
	}
	if len(got.Diagnostics) != 4 {
		t.Fatalf("diagnostics = %+v, want one for each unsupported target/feature", got.Diagnostics)
	}
	for _, diagnostic := range got.Diagnostics {
		if diagnostic.Target != result.TargetGLSL && diagnostic.Target != result.TargetGLES {
			t.Errorf("diagnostic for supported target: %+v", diagnostic)
		}
		if diagnostic.Feature != "subgroups" && diagnostic.Feature != "texture-binding-array" {
			t.Errorf("unexpected diagnostic feature: %+v", diagnostic)
		}
		if !strings.Contains(diagnostic.Message, string(diagnostic.Target)) {
			t.Errorf("diagnostic does not identify target: %+v", diagnostic)
		}
	}
}

func TestEmitWithCapabilityNegotiationRejectsUnknownTarget(t *testing.T) {
	if _, err := EmitWithCapabilityNegotiation(ir.Module{}, []result.Target{"unknown"}); err == nil ||
		!strings.Contains(err.Error(), "unknown target") {
		t.Fatalf("EmitWithCapabilityNegotiation(unknown target) error = %v", err)
	}
}

func TestEmitWithCapabilityNegotiationPreservesRequestedTargets(t *testing.T) {
	targets := []result.Target{result.TargetWGSL, result.TargetMetal}
	got, err := EmitWithCapabilityNegotiation(ir.Module{}, targets)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.Targets, targets) || len(got.Diagnostics) != 0 || len(got.UnsupportedTargets) != 0 {
		t.Fatalf("negotiation report = %+v", got)
	}
}
