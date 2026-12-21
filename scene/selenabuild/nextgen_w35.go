package selenabuild

import (
	"fmt"

	"m31labs.dev/selena"
	"m31labs.dev/selena/artifact"
	"m31labs.dev/selena/emit/gles"
	"m31labs.dev/selena/emit/glsl"
	"m31labs.dev/selena/emit/metal"
	"m31labs.dev/selena/emit/wgsl"
	"m31labs.dev/selena/hir"
	"m31labs.dev/selena/ir"
	"m31labs.dev/selena/materiallib"
	"m31labs.dev/selena/postchain"
	"m31labs.dev/selena/result"
	"m31labs.dev/selena/sim"
)

// CompilePBRModifier compiles a declarative PBR surface modifier for the
// requested targets. Selena's default target set is used when targets is empty.
func CompilePBRModifier(spec hir.PBRModifierSpec, targets ...result.Target) (selena.PBRModifierResult, error) {
	return selena.CompilePBRModifier(spec, targets...)
}

// CreativeBeautyModules returns Selena's opt-in creative-beauty and PBR
// material modules.
func CreativeBeautyModules() []materiallib.Module {
	return materiallib.CreativeModules()
}

// EmitSimEffectWGSL emits the WGSL compute and render modules for an effect.
func EmitSimEffectWGSL(spec sim.EffectSpec) (string, error) {
	return sim.EmitWGSL(spec)
}

// EmitSimEffectMetal emits the Metal compute and render source for an effect.
func EmitSimEffectMetal(spec sim.EffectSpec) (string, error) {
	return sim.EmitMetal(spec)
}

// SimEffectRuntimeJSON serializes the allocation and parameter metadata for a
// simulation effect as deterministic JSON.
func SimEffectRuntimeJSON(spec sim.EffectSpec) ([]byte, error) {
	return spec.MarshalRuntimeJSON()
}

// EmitPostChainBundle emits shader sources and descriptor JSON for a complete
// post-processing chain.
func EmitPostChainBundle(chain postchain.Chain) (postchain.Bundle, error) {
	return postchain.EmitBundle(chain)
}

// PresetPostChain returns a built-in post-processing chain by its Selena preset
// name. The boolean is false when name does not identify a preset.
func PresetPostChain(name string) (postchain.Chain, bool) {
	preset, ok := postchain.Presets()[name]
	return preset, ok
}

// ParseSelenaParamUIMetadata parses parameter controls and presets annotated in
// Selena source text.
func ParseSelenaParamUIMetadata(source []byte) (artifact.ParamUISchema, error) {
	return artifact.ParseParamUIMetadata(source)
}

// ExportSelenaPreset formats a material's parameter values as a Selena
// @preset annotation.
func ExportSelenaPreset(materialName string, values map[string]any) string {
	return artifact.ExportPresetAsSelena(materialName, values)
}

// EmitDerivativeHelper emits the target-specific builtin or helper name for an
// IR derivative operation.
func EmitDerivativeHelper(op ir.DerivativeOp, target result.Target) (string, error) {
	switch target {
	case result.TargetWGSL:
		return wgsl.EmitDerivativeOp(op)
	case result.TargetMetal:
		return metal.EmitDerivativeOp(op)
	case result.TargetGLSL:
		return glsl.EmitDerivativeOp(op)
	case result.TargetGLES:
		return gles.EmitDerivativeOp(op)
	default:
		return "", fmt.Errorf("selenabuild: unsupported derivative target %q", target)
	}
}
