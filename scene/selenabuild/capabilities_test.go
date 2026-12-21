package selenabuild

import (
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/selena/ir"
	"m31labs.dev/selena/materiallib"
	"m31labs.dev/selena/result"
)

func TestNegotiateCapabilities(t *testing.T) {
	const all = ir.CapabilityF16 | ir.CapabilitySubgroups | ir.CapabilityRayQueries | ir.CapabilityMeshStages
	arrays := []ir.ResourceArray{
		{Name: "textures", Kind: ir.ResourceTexture2D, Count: 4, DescriptorIndexing: true},
		{Name: "storage", Kind: ir.ResourceStorageBuffer, Count: 12, DescriptorIndexing: true},
		{Name: "cube", Kind: ir.ResourceTextureCube, Count: 3},
		{Name: "runtime", Kind: ir.ResourceTexture2D, Count: 0},
	}

	got := NegotiateCapabilities(all, arrays)
	want := BackendCapabilities{
		RequiredWebGPUFeatures: []string{
			"shader-f16", "subgroups", "ray-query", "mesh-shader",
			"texture-binding-array", "storage-resource-binding-array",
		},
		MetalFeatureTier:           "metal3",
		RequiresDescriptorIndexing: true,
		ResourceArrayBudget:        19,
		CapabilityNames:            []string{"f16", "subgroups", "ray-queries", "mesh-stages"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("NegotiateCapabilities() = %+v, want %+v", got, want)
	}

	// Capability and binding-array requirements have a canonical order that
	// does not change with the order of resource declarations.
	reversed := []ir.ResourceArray{arrays[1], arrays[0], arrays[3], arrays[2]}
	if reordered := NegotiateCapabilities(all, reversed); !reflect.DeepEqual(reordered, got) {
		t.Fatalf("resource declaration order changed negotiation: %+v vs %+v", reordered, got)
	}
}

func TestNegotiateCapabilitiesEmptyAndNonIndexedArrays(t *testing.T) {
	got := NegotiateCapabilities(0, []ir.ResourceArray{
		{Name: "texture", Kind: ir.ResourceTextureCube, Count: 5},
		{Name: "negative", Kind: ir.ResourceStorageBuffer, Count: -2, DescriptorIndexing: true},
	})
	want := BackendCapabilities{
		RequiredWebGPUFeatures:     []string{"storage-resource-binding-array"},
		MetalFeatureTier:           "metal1",
		RequiresDescriptorIndexing: true,
		ResourceArrayBudget:        5,
		CapabilityNames:            []string{},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("NegotiateCapabilities() = %+v, want %+v", got, want)
	}

	empty := NegotiateCapabilities(0, nil)
	if empty.MetalFeatureTier != "metal1" || empty.ResourceArrayBudget != 0 || empty.RequiresDescriptorIndexing ||
		len(empty.RequiredWebGPUFeatures) != 0 || len(empty.CapabilityNames) != 0 {
		t.Fatalf("empty capabilities = %+v", empty)
	}
}

func TestFrontierPacks(t *testing.T) {
	want := []FrontierPackInfo{
		{Name: "hdr", Module: materiallib.Module("hdr")},
		{Name: "volumetrics", Module: materiallib.Module("volumetrics")},
		{Name: "splats", Module: materiallib.Module("splats")},
		{Name: "hair", Module: materiallib.Module("hair")},
		{Name: "layers", Module: materiallib.Module("layers")},
		{Name: "clouds", Module: materiallib.Module("clouds")},
		{Name: "optics", Module: materiallib.Module("optics")},
	}
	if got := FrontierPacks(); !reflect.DeepEqual(got, want) {
		t.Fatalf("FrontierPacks() = %+v, want %+v", got, want)
	}

	// All bundled packs must be discoverable and compile through the material
	// library path, which also makes their helper declarations available.
	for _, pack := range want {
		t.Run(pack.Name, func(t *testing.T) {
			got, err := CompileFrontierPack(pack.Name, result.TargetWGSL)
			if err != nil {
				t.Fatalf("CompileFrontierPack(%q): %v", pack.Name, err)
			}
			if got.Name != pack.Name || got.Module != pack.Module || len(got.Source) == 0 || len(got.Functions) == 0 {
				t.Fatalf("compiled pack = name %q, module %q, source bytes %d, functions %d", got.Name, got.Module, len(got.Source), len(got.Functions))
			}
		})
	}
}

func TestCompileFrontierPackRejectsUnknownName(t *testing.T) {
	if _, err := CompileFrontierPack("unknown"); err == nil || !strings.Contains(err.Error(), "unknown frontier pack") {
		t.Fatalf("CompileFrontierPack(unknown) error = %v", err)
	}
}
