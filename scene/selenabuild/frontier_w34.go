package selenabuild

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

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

// WarmupEntry mirrors the JSON record consumed by Scene3D's pipeline cache.
// The original manifest metadata fields remain available for older consumers;
// wgsl/msl carry the concrete source needed to warm the shader module.
type WarmupEntry struct {
	Kind                  string                   `json:"kind"`
	Label                 string                   `json:"label"`
	Material              string                   `json:"material"`
	Stage                 string                   `json:"stage"`
	Target                string                   `json:"target"`
	ShaderSHA256          string                   `json:"shaderSHA256"`
	BindGroupLayoutSHA256 string                   `json:"bindGroupLayoutSHA256"`
	Specialization        map[string]string        `json:"specializationConstants,omitempty"`
	RequiredCapabilities  []string                 `json:"requiredCapabilities,omitempty"`
	WGSL                  string                   `json:"wgsl,omitempty"`
	MSL                   string                   `json:"msl,omitempty"`
	EntryPoint            string                   `json:"entryPoint,omitempty"`
	RequiredFeatures      []string                 `json:"requiredFeatures,omitempty"`
	Hash                  string                   `json:"hash,omitempty"`
	Descriptor            warmupPipelineDescriptor `json:"descriptor,omitempty"`
}

// WarmupDescriptor is retained as the original public type name.
type WarmupDescriptor = WarmupEntry

type warmupPipelineDescriptor struct {
	Stage            string            `json:"stage"`
	EntryPoint       string            `json:"entryPoint,omitempty"`
	RequiredFeatures []string          `json:"requiredFeatures,omitempty"`
	Specialization   map[string]string `json:"specializationConstants,omitempty"`
}

// BuildWarmupManifest creates source-bearing warmup entries from an artifact.
// An empty target includes every target present in the artifact.
func BuildWarmupManifest(art artifact.Artifact, target string) ([]WarmupEntry, error) {
	manifest, err := BuildPipelineManifest(art)
	if err != nil {
		return nil, err
	}
	sources := make(map[string]map[string]string, len(art.Materials))
	for _, material := range art.Materials {
		byTarget := make(map[string]string, len(material.Shaders))
		for _, shader := range material.Shaders {
			byTarget[string(shader.Target)] = shader.Source
		}
		sources[material.Name] = byTarget
	}

	out := make([]WarmupEntry, 0, len(manifest.Entries))
	for _, entry := range manifest.Entries {
		entryTarget := string(entry.Target)
		if target != "" && entryTarget != target {
			continue
		}
		source := sources[entry.Material][entryTarget]
		if source == "" {
			return nil, fmt.Errorf("selenabuild: no %s shader source for material %q", entryTarget, entry.Material)
		}
		features := append([]string(nil), entry.RequiredWebGPUCapabilities...)
		features = append(features, entry.RequiredMetalCapabilities...)
		features = uniqueSortedStrings(features)
		stage := shaderStage(source, string(entry.Stage), entryTarget)
		entryPoint := shaderEntryPoint(source, stage, entryTarget)
		warm := WarmupEntry{
			Kind:                  "shader-module",
			Label:                 fmt.Sprintf("%s:%s:%s", entry.Material, entry.Target, stage),
			Material:              entry.Material,
			Stage:                 stage,
			Target:                entryTarget,
			ShaderSHA256:          entry.ShaderSHA256,
			BindGroupLayoutSHA256: entry.BindGroupLayoutSHA256,
			Specialization:        entry.SpecializationConstants,
			RequiredCapabilities:  append([]string(nil), features...),
			EntryPoint:            entryPoint,
			RequiredFeatures:      append([]string(nil), features...),
			Hash:                  entry.ShaderSHA256,
			Descriptor: warmupPipelineDescriptor{
				Stage: stage, EntryPoint: entryPoint,
				RequiredFeatures: append([]string(nil), features...),
				Specialization:   entry.SpecializationConstants,
			},
		}
		if strings.EqualFold(entryTarget, "wgsl") {
			warm.WGSL = source
		} else if strings.EqualFold(entryTarget, "metal") || strings.EqualFold(entryTarget, "msl") {
			warm.MSL = source
		}
		out = append(out, warm)
	}
	return out, nil
}

// ManifestToWarmupJSON converts a Selena PipelineManifest into canonical JSON
// warmup descriptors. Pass the source artifact to include shader text; the
// one-argument form remains supported for metadata-only legacy callers.
func ManifestToWarmupJSON(m artifact.PipelineManifest, source ...artifact.Artifact) ([]byte, error) {
	if len(source) > 0 {
		entries, err := BuildWarmupManifest(source[0], "")
		if err != nil {
			return nil, err
		}
		return json.Marshal(entries)
	}
	out := make([]WarmupEntry, 0, len(m.Entries))
	for _, entry := range m.Entries {
		caps := append([]string(nil), entry.RequiredWebGPUCapabilities...)
		caps = append(caps, entry.RequiredMetalCapabilities...)
		caps = uniqueSortedStrings(caps)
		out = append(out, WarmupEntry{
			Kind:     "selena-manifest-entry",
			Label:    fmt.Sprintf("%s:%s:%s", entry.Material, entry.Target, entry.Stage),
			Material: entry.Material, Stage: string(entry.Stage), Target: string(entry.Target),
			ShaderSHA256:          entry.ShaderSHA256,
			BindGroupLayoutSHA256: entry.BindGroupLayoutSHA256,
			Specialization:        entry.SpecializationConstants,
			RequiredCapabilities:  caps, RequiredFeatures: append([]string(nil), caps...),
			Hash:       entry.ShaderSHA256,
			Descriptor: warmupPipelineDescriptor{Stage: string(entry.Stage), RequiredFeatures: append([]string(nil), caps...), Specialization: entry.SpecializationConstants},
		})
	}
	return json.Marshal(out)
}

func uniqueSortedStrings(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		if value == "" {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	sort.Strings(out)
	return out
}

// shaderStage reports the annotated entry-point stage when the artifact uses
// the generic module stage marker.
func shaderStage(source, declared, target string) string {
	if declared != "" && declared != "module" {
		return strings.ToLower(declared)
	}
	if strings.EqualFold(target, "wgsl") {
		for _, stage := range []string{"compute", "vertex", "fragment"} {
			if strings.Contains(source, "@"+stage) {
				return stage
			}
		}
		return declared
	}
	for _, line := range strings.Split(source, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) > 0 {
			switch strings.ToLower(fields[0]) {
			case "kernel", "vertex", "fragment":
				return strings.ToLower(fields[0])
			}
		}
	}
	return declared
}

// shaderEntryPoint extracts the function selected by a shader-stage annotation.
func shaderEntryPoint(source, stage, target string) string {
	stage = strings.ToLower(stage)
	if strings.EqualFold(target, "wgsl") {
		remaining := source
		for {
			i := strings.Index(remaining, "fn ")
			if i < 0 {
				return ""
			}
			start := len(source) - len(remaining) + i
			after := remaining[i+3:]
			name := after
			if end := strings.IndexAny(name, " (\t\r\n"); end >= 0 {
				name = name[:end]
			}
			if strings.Contains(source[:start], "@"+stage) {
				return name
			}
			remaining = remaining[i+3:]
		}
	}
	for _, line := range strings.Split(source, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, stage+" ") && line != stage {
			continue
		}
		if open := strings.IndexByte(line, '('); open >= 0 {
			before := strings.Fields(line[:open])
			if len(before) > 0 {
				return before[len(before)-1]
			}
		}
	}
	return ""
}
