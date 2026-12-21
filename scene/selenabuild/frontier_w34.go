package selenabuild

import (
	"encoding/json"
	"fmt"

	"m31labs.dev/selena/artifact"
	"m31labs.dev/selena/emit/metal"
	"m31labs.dev/selena/emit/wgsl"
	"m31labs.dev/selena/ir"
)

// ComputeCapabilityProfile reports the optional compute features required to
// execute lowered atomic, barrier, and subgroup operations on a target GPU.
type ComputeCapabilityProfile struct {
	RequiresAtomics   bool
	RequiresSubgroups bool
	RequiresBarriers  bool
}

// VisBufferTileWGSL emits a per-material 8x8 tile-classified VisBuffer compute
// shader in WGSL using Selena Wave 34's tile emitter.
func VisBufferTileWGSL(m ir.Module, cfg wgsl.VisBufferTileConfig) (string, error) {
	return wgsl.EmitVisBufferTileWGSL(m, cfg)
}

// VisBufferTileMetal emits a per-material 8x8 tile-classified VisBuffer compute
// shader in Metal Shading Language using Selena Wave 34's tile emitter.
func VisBufferTileMetal(m ir.Module, cfg metal.VisBufferTileConfig) (string, error) {
	return metal.EmitVisBufferTileMetal(m, cfg)
}

// EmitComputeOpWGSL lowers an IR compute primitive to WGSL and reports which
// capability flags it needs.
func EmitComputeOpWGSL(op any) (string, ComputeCapabilityProfile, error) {
	switch v := op.(type) {
	case ir.AtomicOp:
		code, err := wgsl.EmitAtomicOp(v)
		return code, ComputeCapabilityProfile{RequiresAtomics: true}, err
	case ir.SubgroupBallot:
		code, err := wgsl.EmitSubgroupBallot(v)
		return code, ComputeCapabilityProfile{RequiresSubgroups: true}, err
	case ir.SubgroupExclusiveAdd:
		code, err := wgsl.EmitSubgroupExclusiveAdd(v)
		return code, ComputeCapabilityProfile{RequiresSubgroups: true}, err
	case ir.WorkgroupBarrier:
		code, err := wgsl.EmitWorkgroupBarrier(v)
		return code, ComputeCapabilityProfile{RequiresBarriers: true}, err
	default:
		return "", ComputeCapabilityProfile{}, fmt.Errorf("selenabuild: unsupported compute op %T", op)
	}
}

// EmitComputeOpMetal lowers an IR compute primitive to Metal Shading Language
// and reports which capability flags it needs.
func EmitComputeOpMetal(op any) (string, ComputeCapabilityProfile, error) {
	switch v := op.(type) {
	case ir.AtomicOp:
		code, err := metal.EmitAtomicOp(v)
		return code, ComputeCapabilityProfile{RequiresAtomics: true}, err
	case ir.SubgroupBallot:
		code, err := metal.EmitSubgroupBallot(v)
		return code, ComputeCapabilityProfile{RequiresSubgroups: true}, err
	case ir.SubgroupExclusiveAdd:
		code, err := metal.EmitSubgroupExclusiveAdd(v)
		return code, ComputeCapabilityProfile{RequiresSubgroups: true}, err
	case ir.WorkgroupBarrier:
		code, err := metal.EmitWorkgroupBarrier(v)
		return code, ComputeCapabilityProfile{RequiresBarriers: true}, err
	default:
		return "", ComputeCapabilityProfile{}, fmt.Errorf("selenabuild: unsupported compute op %T", op)
	}
}

// BuildPipelineManifest constructs a deterministic warmup manifest from a
// decoded Selena shader artifact.
func BuildPipelineManifest(art artifact.Artifact) (artifact.PipelineManifest, error) {
	return artifact.BuildPipelineManifest(art)
}

// DiffPipelineManifests computes structural shader and layout changes between
// two Selena pipeline manifests.
func DiffPipelineManifests(oldM, newM artifact.PipelineManifest) artifact.PipelineManifestDiff {
	return artifact.DiffPipelineManifests(oldM, newM)
}

// WarmupDescriptor mirrors the JSON record consumed by GoSX's IndexedDB
// pipeline prewarm cache (client/runtime/scene3d/pipeline-idb-cache.ts).
type WarmupDescriptor struct {
	Kind                  string            `json:"kind"`
	Label                 string            `json:"label"`
	Material              string            `json:"material"`
	Stage                 string            `json:"stage"`
	Target                string            `json:"target"`
	ShaderSHA256          string            `json:"shaderSHA256"`
	BindGroupLayoutSHA256 string            `json:"bindGroupLayoutSHA256"`
	Specialization        map[string]string `json:"specializationConstants,omitempty"`
	RequiredCapabilities  []string          `json:"requiredCapabilities,omitempty"`
}

// ManifestToWarmupJSON converts a Selena PipelineManifest into canonical JSON
// warmup descriptors ready for Scene3D pipeline-idb-cache prewarming.
func ManifestToWarmupJSON(m artifact.PipelineManifest) ([]byte, error) {
	out := make([]WarmupDescriptor, 0, len(m.Entries))
	for _, entry := range m.Entries {
		var caps []string
		caps = append(caps, entry.RequiredWebGPUCapabilities...)
		caps = append(caps, entry.RequiredMetalCapabilities...)
		out = append(out, WarmupDescriptor{
			Kind:                  "selena-manifest-entry",
			Label:                 fmt.Sprintf("%s:%s:%s", entry.Material, entry.Target, entry.Stage),
			Material:              entry.Material,
			Stage:                 entry.Stage,
			Target:                string(entry.Target),
			ShaderSHA256:          entry.ShaderSHA256,
			BindGroupLayoutSHA256: entry.BindGroupLayoutSHA256,
			Specialization:        entry.SpecializationConstants,
			RequiredCapabilities:  caps,
		})
	}
	return json.Marshal(out)
}
