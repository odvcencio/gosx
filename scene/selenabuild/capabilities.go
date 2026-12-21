// Package selenabuild adds compiler capability negotiation and bundled frontier
// material-pack discovery on top of the pinned Selena APIs.
package selenabuild

import (
	"fmt"
	"strings"

	selena "m31labs.dev/selena"
	"m31labs.dev/selena/hir"
	"m31labs.dev/selena/ir"
	"m31labs.dev/selena/materiallib"
	"m31labs.dev/selena/result"
)

// BackendCapabilities describes the backend requirements represented by a
// Selena module and its resource arrays. Lists are returned in stable order.
type BackendCapabilities struct {
	RequiredWebGPUFeatures     []string
	MetalFeatureTier           string
	RequiresDescriptorIndexing bool
	ResourceArrayBudget        int
	CapabilityNames            []string
}

// NegotiateCapabilities translates Selena's capability bits and resource
// arrays into the backend features an application must provide. ResourceArrayBudget
// is the sum of the statically declared array counts; non-positive counts do not
// contribute because they do not describe a finite descriptor budget.
func NegotiateCapabilities(caps ir.Capability, arrays []ir.ResourceArray) BackendCapabilities {
	out := BackendCapabilities{
		RequiredWebGPUFeatures: make([]string, 0, 6),
		MetalFeatureTier:       "metal1",
		CapabilityNames:        make([]string, 0, 4),
	}

	// Keep this table in canonical order so results never depend on bit order or
	// map iteration.
	capabilities := []struct {
		bit       ir.Capability
		name      string
		webGPU    string
		metalTier int
	}{
		{ir.CapabilityF16, "f16", "shader-f16", 2},
		{ir.CapabilitySubgroups, "subgroups", "subgroups", 2},
		{ir.CapabilityRayQueries, "ray-queries", "ray-query", 3},
		{ir.CapabilityMeshStages, "mesh-stages", "mesh-shader", 3},
	}
	metalTier := 1
	for _, capability := range capabilities {
		if !caps.Has(capability.bit) {
			continue
		}
		out.CapabilityNames = append(out.CapabilityNames, capability.name)
		out.RequiredWebGPUFeatures = append(out.RequiredWebGPUFeatures, capability.webGPU)
		if capability.metalTier > metalTier {
			metalTier = capability.metalTier
		}
	}
	out.MetalFeatureTier = fmt.Sprintf("metal%d", metalTier)

	maxInt := int(^uint(0) >> 1)
	needsTextureBindingArray := false
	needsStorageBindingArray := false
	for _, array := range arrays {
		if array.Count > 0 {
			if array.Count > maxInt-out.ResourceArrayBudget {
				out.ResourceArrayBudget = maxInt
			} else {
				out.ResourceArrayBudget += array.Count
			}
		}
		if !array.DescriptorIndexing {
			continue
		}
		out.RequiresDescriptorIndexing = true
		switch array.Kind {
		case ir.ResourceTexture2D, ir.ResourceTextureCube:
			needsTextureBindingArray = true
		case ir.ResourceStorageBuffer:
			needsStorageBindingArray = true
		}
	}
	if needsTextureBindingArray {
		out.RequiredWebGPUFeatures = append(out.RequiredWebGPUFeatures, "texture-binding-array")
	}
	if needsStorageBindingArray {
		out.RequiredWebGPUFeatures = append(out.RequiredWebGPUFeatures, "storage-resource-binding-array")
	}
	return out
}

// FrontierPackInfo identifies a material library pack bundled with Selena.
type FrontierPackInfo struct {
	Name   string
	Module materiallib.Module
}

// FrontierPacks lists the bundled frontier material packs in stable order.
func FrontierPacks() []FrontierPackInfo {
	return []FrontierPackInfo{
		{Name: "hdr", Module: materiallib.Module("hdr")},
		{Name: "volumetrics", Module: materiallib.Module("volumetrics")},
		{Name: "splats", Module: materiallib.Module("splats")},
		{Name: "hair", Module: materiallib.Module("hair")},
		{Name: "layers", Module: materiallib.Module("layers")},
		{Name: "clouds", Module: materiallib.Module("clouds")},
		{Name: "optics", Module: materiallib.Module("optics")},
	}
}

// CompiledPack contains the source, helper functions, and compiler output for a
// bundled frontier material pack.
type CompiledPack struct {
	Name      string
	Module    materiallib.Module
	Source    []byte
	Functions []hir.FuncDecl
	Result    selena.Result
}

// CompileFrontierPack loads and compiles a bundled frontier pack. An empty
// target list uses Selena's compiler defaults.
func CompileFrontierPack(name string, targets ...result.Target) (CompiledPack, error) {
	name = strings.TrimSpace(name)
	var info FrontierPackInfo
	for _, candidate := range FrontierPacks() {
		if candidate.Name == name {
			info = candidate
			break
		}
	}
	if info.Name == "" {
		return CompiledPack{}, fmt.Errorf("selena: unknown frontier pack %q", name)
	}

	source, err := materiallib.Source(info.Module)
	if err != nil {
		return CompiledPack{}, fmt.Errorf("selena: load frontier pack %q: %w", name, err)
	}
	functions, err := materiallib.Functions(info.Module)
	if err != nil {
		return CompiledPack{}, fmt.Errorf("selena: inspect frontier pack %q: %w", name, err)
	}
	// Frontier modules are helper-function libraries and do not declare a
	// material. Append a tiny probe material so the compiler validates the
	// pack's functions along with a concrete target program.
	compileSource := append(append([]byte(nil), source...), []byte("\nmaterial SelenaFrontierPackProbe {\n    surface(geo) -> color { return rgb(0.0, 0.0, 0.0) }\n}\n")...)
	compiled, err := materiallib.Compile(compileSource, selena.CompileOptions{Targets: append([]result.Target(nil), targets...)})
	if err != nil {
		return CompiledPack{}, fmt.Errorf("selena: compile frontier pack %q: %w", name, err)
	}
	return CompiledPack{
		Name:      info.Name,
		Module:    info.Module,
		Source:    source,
		Functions: functions,
		Result:    compiled,
	}, nil
}
