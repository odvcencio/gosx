//go:build !js || !wasm || gosx_selena_compiler

package scene

import (
	"fmt"
	"slices"
	"strings"

	"m31labs.dev/gosx/scene/shadergraph"
	"m31labs.dev/selena"
	"m31labs.dev/selena/bindings"
	"m31labs.dev/selena/materiallib"
)

// The functions in this file compile .sel source at run time. They link the
// Selena compiler (parser, tree-sitter grammar, lowerer and emitters), so they
// exist in native builds and in js/wasm builds only with
// -tags gosx_selena_compiler. Browser code loads compiled materials from
// artifact files instead; see MaterialFromSelenaArtifact.

// CompileSelenaMaterial compiles Selena .sel source into GoSX's native
// CustomMaterial transport. Selena is Scene3D's default shader authoring
// backend: the returned material carries GLSL ES 3.00 for WebGL2 and WGSL for WebGPU,
// plus the binding layout the runtime uses to wire uniforms and textures.
func CompileSelenaMaterial(source []byte, opts SelenaMaterialOptions) (CustomMaterial, bindings.Layout, error) {
	result, err := compileSelenaCached(source, selena.CompileOptions{
		Material:              opts.Material,
		SpecularMRT:           opts.SpecularMRT,
		Targets:               selenaMaterialTargets(opts),
		FirstInstanceLocation: opts.FirstInstanceLocation,
		Optimize:              true,
	}, opts.Modules)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	material, err := compileMaterialFromSelena(result, opts)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	return material, selenaWebGL2Layout(result.Layout), nil
}

// CompileSelenaSurfaceV2 compiles a surface-kind Selena .sel source and upgrades
// it with Surface v2 Wave B physical lobe outputs and optional `selenaDisplace`
// vertex displacement hooks.
func CompileSelenaSurfaceV2(source []byte, opts SelenaSurfaceV2Options) (CustomMaterial, bindings.Layout, error) {
	material, layout, err := CompileSelenaMaterial(source, opts.SelenaMaterialOptions)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	if layout.Kind != bindings.SurfaceKindSurface {
		return CustomMaterial{}, bindings.Layout{}, fmt.Errorf("selena surface v2 material %q has kind %q, expected %q", layout.Material, layout.Kind, bindings.SurfaceKindSurface)
	}
	upgraded, err := ApplySelenaSurfaceV2(material, opts)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	return upgraded, layout, nil
}

// SelenaSurfaceV3Options configures compilation and ABI v3 upgrade of a
// surface-kind Selena material with structured composition hooks and WGSL
// override constant specialization metadata.
type SelenaSurfaceV3Options struct {
	SelenaSurfaceV2Options
	Overrides      []shadergraph.OverrideSpec
	OverrideValues map[string]any
	// Hooks adds code to the shaders, keyed by place. Before the surface
	// function runs: fragOverrides and fragDecls (module declarations),
	// fragDerivatives and fragMaterialBegin (statements that see and may change
	// geo). After it: fragMaterialEnd, fragNormalBegin, fragNormalEnd and
	// fragSurfaceOverride (statements that may change the record s, in that
	// order). In the vertex shader: vertOverrides and vertDecls (declarations)
	// and vertDisplace (statements that move gosxPos; not with Displace). A
	// name may end in .glsl or .wgsl to give code for one backend; a bare name
	// is used by both, so its code must be valid in both languages. Other names
	// are an error. The default is no code.
	Hooks map[string]string
}

// CompileSelenaSurfaceV3 compiles a surface-kind Selena .sel source and upgrades
// it to ABI v3 (`selena.surface.v3`) with structured composition hook markers
// and WGSL `override` constant specialization metadata (`GPUProgrammableStage.constants`).
func CompileSelenaSurfaceV3(source []byte, opts SelenaSurfaceV3Options) (CustomMaterial, bindings.Layout, error) {
	material, layout, err := CompileSelenaSurfaceV2(source, opts.SelenaSurfaceV2Options)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	upgraded, err := ApplySelenaSurfaceV3(material, opts)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	if layout.Surface != nil {
		surfaceCopy := *layout.Surface
		surfaceCopy.ABI = shadergraph.SurfaceABIv3
		layout.Surface = &surfaceCopy
	}
	return upgraded, layout, nil
}

// ApplySelenaSurfaceV3 upgrades a surface-kind Selena CustomMaterial to ABI v3,
// emitting WGSL `override` declarations and populating structured composition
// hook + `GPUProgrammableStage.constants` specialization metadata.
func ApplySelenaSurfaceV3(mat CustomMaterial, opts SelenaSurfaceV3Options) (CustomMaterial, error) {
	if mat.ShaderBackend != "selena" || mat.ShaderLayout == nil || mat.ShaderLayout["kind"] != string(bindings.SurfaceKindSurface) {
		return CustomMaterial{}, fmt.Errorf("ApplySelenaSurfaceV3 requires a surface-kind Selena CustomMaterial")
	}
	surfaceRaw, ok := mat.ShaderLayout["surface"].(map[string]any)
	if !ok || surfaceRaw == nil {
		return CustomMaterial{}, fmt.Errorf("ApplySelenaSurfaceV3: missing shaderLayout.surface metadata")
	}
	if err := shadergraph.ValidateOverrideSpecs(opts.Overrides); err != nil {
		return CustomMaterial{}, err
	}

	fragDecls, err := shadergraph.EmitWGSLOverrides(opts.Overrides, shadergraph.StageFragment)
	if err != nil {
		return CustomMaterial{}, err
	}
	vertDecls, err := shadergraph.EmitWGSLOverrides(opts.Overrides, shadergraph.StageVertex)
	if err != nil {
		return CustomMaterial{}, err
	}
	if fragDecls != "" {
		mat.FragmentWGSL = fragDecls + mat.FragmentWGSL
	}
	if vertDecls != "" && strings.TrimSpace(mat.VertexWGSL) != "" {
		mat.VertexWGSL = vertDecls + mat.VertexWGSL
	}

	stageConstants := make(map[string]map[string]float64)
	if fc, err := shadergraph.StageConstants(opts.Overrides, shadergraph.StageFragment, opts.OverrideValues); err != nil {
		return CustomMaterial{}, err
	} else if len(fc) > 0 {
		stageConstants[string(shadergraph.StageFragment)] = fc
	}
	if vc, err := shadergraph.StageConstants(opts.Overrides, shadergraph.StageVertex, opts.OverrideValues); err != nil {
		return CustomMaterial{}, err
	} else if len(vc) > 0 {
		stageConstants[string(shadergraph.StageVertex)] = vc
	}

	var outputs []string
	switch rawOutputs := surfaceRaw["outputs"].(type) {
	case []string:
		outputs = rawOutputs
	case []any:
		for _, item := range rawOutputs {
			if name, ok := item.(string); ok && name != "" {
				outputs = append(outputs, name)
			}
		}
	}
	displace, _ := surfaceRaw["displace"].(bool)
	hooks := map[string]string{
		"fragOverrides":       shadergraph.MarkerFragOverrides,
		"fragDecls":           shadergraph.MarkerFragDecls,
		"fragDerivatives":     shadergraph.MarkerFragDerivatives,
		"fragMaterialBegin":   shadergraph.MarkerFragMaterialBegin,
		"fragMaterialEnd":     shadergraph.MarkerFragMaterialEnd,
		"fragNormalBegin":     shadergraph.MarkerFragNormalBegin,
		"fragNormalEnd":       shadergraph.MarkerFragNormalEnd,
		"fragSurfaceOverride": shadergraph.MarkerFragSurfaceOverride,
		"vertOverrides":       shadergraph.MarkerVertOverrides,
		"vertDecls":           shadergraph.MarkerVertDecls,
		"vertDisplace":        shadergraph.MarkerVertDisplace,
	}
	if added, err := applySelenaSurfaceHooks(&mat, opts.Hooks); err != nil {
		return CustomMaterial{}, err
	} else if added {
		displace = true
	}

	layoutCopy := make(map[string]any, len(mat.ShaderLayout))
	//gosx:allow map-range shallow-copies top-level layout keys; surface sub-map is replaced below.
	for k, v := range mat.ShaderLayout {
		layoutCopy[k] = v
	}
	surface := shadergraph.SurfaceHookMetadata(surfaceRaw, outputs, displace, opts.Overrides, stageConstants, hooks)
	if selenaSurfaceHooksTransmit(opts.Hooks) {
		surface["transmits"] = true
	}
	layoutCopy["surface"] = surface
	mat.ShaderLayout = layoutCopy
	return mat, nil
}

// CompileSelenaBundle compiles one .sel source into an ordered set of Scene3D
// custom materials. Each requested material name is compiled through the shared
// compile cache with its own standard material and host uniform overrides.
// Passing no material options compiles Selena's default material.
func CompileSelenaBundle(source []byte, materials ...SelenaMaterialOptions) ([]SelenaCompiledMaterial, error) {
	if len(materials) == 0 {
		materials = []SelenaMaterialOptions{{}}
	}
	// Link every module any material asks for; a helper no material calls
	// changes no output.
	var modules []string
	for _, opts := range materials {
		for _, m := range opts.Modules {
			if !slices.Contains(modules, m) {
				modules = append(modules, m)
			}
		}
	}

	out := make([]SelenaCompiledMaterial, 0, len(materials))
	for _, opts := range materials {
		result, err := compileSelenaCached(source, selena.CompileOptions{
			Material:              opts.Material,
			SpecularMRT:           opts.SpecularMRT,
			Targets:               selenaMaterialTargets(opts),
			FirstInstanceLocation: opts.FirstInstanceLocation,
			Optimize:              true,
		}, modules)
		if err != nil {
			label := opts.Material
			if strings.TrimSpace(label) == "" {
				label = "<default>"
			}
			return nil, fmt.Errorf("selena material %s: %w", label, err)
		}
		material, err := compileMaterialFromSelena(result, opts)
		if err != nil {
			return nil, err
		}
		out = append(out, SelenaCompiledMaterial{
			Name:     result.Material.Name,
			Material: material,
			Layout:   selenaWebGL2Layout(result.Layout),
		})
	}
	return out, nil
}

// CompileSelenaPoints compiles a Selena .sel source whose target material has
// kind "points". The returned CustomMaterial carries the GLSL vertex/fragment
// programs and the WGSL module, ready to attach to a Points layer via
// Points.Material. An error is returned if the compiled material's surface kind
// is not "points", or if the linked Selena bindings are too old to expose
// surface-kind metadata.
func CompileSelenaPoints(source []byte, opts SelenaMaterialOptions) (CustomMaterial, bindings.Layout, error) {
	result, err := compileSelenaCached(source, selena.CompileOptions{
		Material:              opts.Material,
		SpecularMRT:           opts.SpecularMRT,
		Targets:               selenaMaterialTargets(opts),
		FirstInstanceLocation: opts.FirstInstanceLocation,
		Optimize:              true,
	}, opts.Modules)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	if err := validateSelenaSurfaceKind(result, "points"); err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	material, err := compileMaterialFromSelena(result, opts)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	return material, selenaWebGL2Layout(result.Layout), nil
}

// CompileSelenaParticleRender compiles a Selena .sel source whose target
// material has kind "points" for use as the render-pass override on a
// ComputeParticles system. The returned CustomMaterial carries the authored
// GLSL and WGSL shaders, ready to attach via ComputeParticles.RenderMaterial.
//
// "kind points" covers both Points layers (vertex-buffer path) and
// ComputeParticle render overrides (storage-buffer path); the binding contract
// differs at group(2) only — the gosx browser pipeline routes the shader to
// the correct layout automatically based on the entry type.
func CompileSelenaParticleRender(source []byte, opts SelenaMaterialOptions) (CustomMaterial, bindings.Layout, error) {
	return CompileSelenaPoints(source, opts)
}

// CompileSelenaPost compiles a Selena .sel source whose target material has
// kind "post". The returned CustomMaterial carries WGSL and GLSL shaders
// conforming to the Selena post contract:
//
//	WGSL: fullscreen triangle via @builtin(vertex_index) (3 verts, no vertex
//	  buffers), entries vertexMain/fragmentMain.
//	  @group(0): binding(0) texture_2d<f32> sceneColor, (1) sampler,
//	    (2) texture_depth_2d sceneDepth, (3) sampler,
//	    (4) uniform UserUniforms (present only when params declared).
//
//	GLSL (WebGL2): vertex uses attribute vec2 a_position (fullscreen quad),
//	  v_uv = a_position*0.5+0.5; fragment samples _sceneColor/_sceneDepth
//	  samplers by name.
//
// An error is returned if the compiled material's kind is not "post", or if the
// linked Selena bindings are too old to expose surface-kind metadata.
func CompileSelenaPost(source []byte, opts SelenaMaterialOptions) (CustomMaterial, bindings.Layout, error) {
	result, err := compileSelenaCached(source, selena.CompileOptions{
		Material:              opts.Material,
		SpecularMRT:           opts.SpecularMRT,
		Targets:               selenaMaterialTargets(opts),
		FirstInstanceLocation: opts.FirstInstanceLocation,
		Optimize:              true,
	}, opts.Modules)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	if err := validateSelenaSurfaceKind(result, "post"); err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	material, err := compileMaterialFromSelena(result, opts)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	return material, selenaWebGL2Layout(result.Layout), nil
}

// CompileSelenaCustomPost compiles a Selena .sel source whose target material
// has kind "post" and wraps it as a CustomPost pass. It is the compile-time
// counterpart of CustomPostFromSelenaArtifact.
//
// This file carries the compiler build tag (`!js || !wasm ||
// gosx_selena_compiler`); there is no js/wasm stub file for the compile
// functions, so on js/wasm without that tag CompileSelenaPost (and therefore
// this wrapper) is absent, matching CompileSelenaMaterial. Browser code uses
// CustomPostFromSelenaArtifact instead.
func CompileSelenaCustomPost(name string, source []byte, opts SelenaMaterialOptions) (CustomPost, bindings.Layout, error) {
	mat, layout, err := CompileSelenaPost(source, opts)
	if err != nil {
		return CustomPost{}, bindings.Layout{}, err
	}
	return CustomPostFromSelenaMaterial(name, mat), layout, nil
}

// selenaCompile compiles source, first linking the named material library
// modules when there are any.
func selenaCompile(source []byte, opts selena.CompileOptions, modules []string) (selena.Result, error) {
	if len(modules) == 0 {
		return selena.Compile(source, opts)
	}
	return materiallib.Compile(source, opts, selenaLibraryModules(modules)...)
}

func selenaLibraryModules(names []string) []materiallib.Module {
	out := make([]materiallib.Module, len(names))
	for i, name := range names {
		out[i] = materiallib.Module(strings.TrimSpace(name))
	}
	return out
}
