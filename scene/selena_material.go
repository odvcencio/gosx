package scene

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"m31labs.dev/gosx/engine"

	"m31labs.dev/selena/bindings"
	"m31labs.dev/selena/result"
)

// SelenaMaterialOptions controls how .sel source is compiled into a Scene3D
// CustomMaterial. Material selects a named material from the source; empty uses
// Selena's default of the last material in the program.
type SelenaMaterialOptions struct {
	// SpecularMRT retains coverage-preserving color/specular fragment variants
	// for selective browser bloom. Missing companions emit zero specular.
	SpecularMRT bool
	Material    string
	// Standard carries the pipeline state of the material (opacity, blend mode,
	// alpha cutoff, IOR and specular, rim light, wireframe). A surface-kind
	// material takes its colour and other factors from its own code and rejects
	// them here.
	Standard StandardMaterial
	// Uniforms overrides the material's params by name, and binds its textures:
	// a URL string or a SelenaTexture (a surface material also takes a
	// SelenaMipStream). A name the material does not declare is an error.
	Uniforms map[string]any
	// Targets adds artifacts to transport alongside the browser programs.
	// Use result.AllTargets() to retain all programs for native adapters.
	Targets []result.Target
	// Modules lists Selena material library modules (for example "lighting")
	// that run-time compilation links before compiling. The artifact path
	// ignores it: an artifact file records the modules it was built with.
	Modules []string
	// FirstInstanceLocation sets the vertex location of the first declared
	// `instance` attribute (matching Elio cull records when 4).
	FirstInstanceLocation int
}

// SelenaCompiledMaterial is one Scene3D material produced from a Selena source
// bundle, with its host binding layout kept next to the custom shader payload.
type SelenaCompiledMaterial struct {
	Name     string
	Material CustomMaterial
	Layout   bindings.Layout
}

func validateSelenaSurfaceKind(res result.Result, want string) error {
	got, ok := selenaSurfaceKind(res.Layout)
	if !ok {
		return fmt.Errorf(
			"selena material %q cannot be validated as kind %q because the linked m31labs.dev/selena bindings.Layout does not expose surface kind metadata",
			res.Material.Name, want,
		)
	}
	if got != want {
		return fmt.Errorf("selena material %q has kind %q, expected %q", res.Material.Name, got, want)
	}
	return nil
}

func selenaSurfaceKind(layout any) (string, bool) {
	value := reflect.ValueOf(layout)
	for value.Kind() == reflect.Pointer || value.Kind() == reflect.Interface {
		if value.IsNil() {
			return "", false
		}
		value = value.Elem()
	}
	if value.Kind() != reflect.Struct {
		return "", false
	}
	field := value.FieldByName("Kind")
	if !field.IsValid() || field.Kind() != reflect.String {
		return "", false
	}
	kind := strings.TrimSpace(field.String())
	return kind, kind != ""
}

// checkSelenaUniformNames rejects a value for a name the material does not
// declare: it would be packed nowhere and the default would draw.
func checkSelenaUniformNames(layout bindings.Layout, overrides map[string]any) error {
	var declared []string
	for _, field := range layout.UniformBlock.Fields {
		declared = append(declared, field.Name)
	}
	for _, texture := range layout.Textures {
		declared = append(declared, texture.Name)
	}
	for _, state := range layout.States {
		declared = append(declared, state.Name)
	}
	slices.Sort(declared)
	declared = slices.Compact(declared)
	var unknown []string
	//gosx:allow map-range the names are sorted before they are reported
	for name := range overrides {
		if _, found := slices.BinarySearch(declared, name); !found && strings.TrimSpace(name) != "" {
			unknown = append(unknown, strconv.Quote(name))
		}
	}
	if len(unknown) == 0 {
		return nil
	}
	slices.Sort(unknown)
	return fmt.Errorf("selena material %q does not declare %s; it declares %s",
		layout.Material, strings.Join(unknown, ", "), strings.Join(declared, ", "))
}

// addSelenaPrograms puts the artifacts of every requested target into the layout.
func addSelenaPrograms(layout map[string]any, res result.Result, opts SelenaMaterialOptions) {
	if len(opts.Targets) == 0 {
		return
	}
	programs := make(map[string]any, len(res.Artifacts))
	for _, artifact := range res.Artifacts {
		programs[string(artifact.Target)] = engine.ShaderProgram{
			Source: artifact.Source, Vertex: artifact.Vertex, Fragment: artifact.Fragment,
		}
	}
	layout["programs"] = programs
}

// bindSelenaMeshTextures replaces SelenaTexture values by their URL, which is
// what the browser reads, and notes the colour space in the layout.
func bindSelenaMeshTextures(material *CustomMaterial, textures []bindings.Texture) error {
	entries, _ := material.ShaderLayout["textures"].([]any)
	for i, texture := range textures {
		switch material.Uniforms[texture.Name].(type) {
		case SelenaTexture, *SelenaTexture:
		case SelenaMipStream, *SelenaMipStream:
			return fmt.Errorf("texture %s: only a surface material streams a SelenaMipStream", texture.Name)
		default:
			continue
		}
		binding, err := selenaSurfaceTexture(texture.Name, material.Uniforms[texture.Name])
		if err != nil {
			return err
		}
		material.Uniforms[texture.Name] = binding.URL
		if i < len(entries) {
			if entry, ok := entries[i].(map[string]any); ok {
				entry["colorSpace"] = string(binding.ColorSpace)
			}
		}
	}
	return nil
}

func selenaCustomMaterial(res result.Result, opts SelenaMaterialOptions) (CustomMaterial, error) {
	if err := checkSelenaUniformNames(res.Layout, opts.Uniforms); err != nil {
		return CustomMaterial{}, err
	}
	for _, texture := range res.Layout.Textures {
		ref, _ := opts.Uniforms[texture.Name].(string)
		if err := validateSelenaDataTextureRef(texture, ref); err != nil {
			return CustomMaterial{}, err
		}
	}
	if res.Layout.Kind == bindings.SurfaceKindSurface {
		return selenaSurfaceMaterial(res, opts)
	}
	wgsl, ok := res.Artifact(result.TargetWGSL)
	if !ok || strings.TrimSpace(wgsl.Source) == "" {
		return CustomMaterial{}, fmt.Errorf("selena material %q did not emit WGSL", res.Material.Name)
	}
	glsl, ok := res.Artifact(result.TargetGLES)
	if !ok || strings.TrimSpace(glsl.Vertex) == "" || strings.TrimSpace(glsl.Fragment) == "" {
		return CustomMaterial{}, fmt.Errorf("selena material %q did not emit GLSL vertex/fragment shaders", res.Material.Name)
	}

	material := CustomMaterial{
		StandardMaterial: opts.Standard,
		ShaderBackend:    "selena",
		ShaderLayout:     selenaWebGL2LayoutMap(res.Layout),
		VertexGLSL:       glsl.Vertex,
		FragmentGLSL:     glsl.Fragment,
		VertexWGSL:       wgsl.Source,
		FragmentWGSL:     wgsl.Source,
		Uniforms:         selenaUniforms(res.Layout, opts.Uniforms),
	}
	if glsl.SpecularMRT != nil {
		material.SpecularFragmentGLSL = glsl.SpecularMRT.Fragment
	}
	if wgsl.SpecularMRT != nil {
		material.SpecularFragmentWGSL = wgsl.SpecularMRT.Source
	}
	if kind, ok := selenaSurfaceKind(res.Layout); ok && kind == "post" {
		// GoSX's WebGL post pass binds a_position and draws a four-vertex quad.
		// Selena's GLES wrapper uses a three-vertex triangle and top-left UVs.
		// Keep the GLES fragment, and supply the host's bottom-left quad contract.
		material.VertexGLSL = selenaPostWebGL2Vertex
	}
	addSelenaPrograms(material.ShaderLayout, res, opts)
	if err := bindSelenaMeshTextures(&material, res.Layout.Textures); err != nil {
		return CustomMaterial{}, fmt.Errorf("selena material %q: %w", res.Material.Name, err)
	}
	if material.Wireframe == nil {
		material.Wireframe = Bool(false)
	}
	return material, nil
}

// MaterialFromSelena adapts precompiled Selena artifacts to Scene3D using the
// same WebGL2, WebGPU, post-processing and native-program contracts as
// CompileSelenaMaterial. Layout and Artifacts are required; the parsed program
// and intermediate representation need not be retained in a shipped bundle.
// This avoids compiling shader source at startup or reimplementing backend
// selection and host binding layout in applications.
func validateSelenaUniformValues(layout bindings.Layout, uniforms map[string]any, allowMissing bool) error {
	// Reserved transforms are supplied per draw and may not have authored
	// defaults. Validate every authored value without publishing placeholders
	// that could shadow the renderer's transforms.
	validation := make(map[string]any, len(uniforms)+len(layout.UniformBlock.Fields)+3)
	//gosx:allow map-range copies each entry independently; order does not matter
	for name, value := range uniforms {
		validation[name] = value
	}
	validation["mvp"] = selenaIdentityMat4
	validation["modelMatrix"] = selenaIdentityMat4
	validation["normalMatrix"] = selenaIdentityMat3
	hasDefault := make(map[string]bool, len(layout.UniformBlock.Defaults))
	for _, d := range layout.UniformBlock.Defaults {
		hasDefault[d.Name] = true
	}
	for _, field := range layout.UniformBlock.Fields {
		if _, ok := validation[field.Name]; ok {
			continue
		}
		if field.Class == "context" || (allowMissing && !hasDefault[field.Name]) {
			validation[field.Name] = selenaZeroValue(field)
		}
	}
	if err := validateSelenaLayoutUniforms(layout, validation, true); err != nil {
		return fmt.Errorf("Selena material %s: %w", layout.Material, err)
	}
	return nil
}

func adaptSelenaMaterial(res result.Result, opts SelenaMaterialOptions, allowMissing bool) (CustomMaterial, error) {
	if res.Layout.Material == "" {
		return CustomMaterial{}, fmt.Errorf("Selena artifact layout has no material name")
	}
	if res.Material.Name == "" {
		res.Material.Name = res.Layout.Material
	}
	if res.Layout.Kind == bindings.SurfaceKindSurface {
		return selenaSurfaceMaterial(res, opts)
	}
	if err := validateSelenaEnvironmentRefs(res.Layout, opts); err != nil {
		return CustomMaterial{}, err
	}
	m, err := selenaCustomMaterial(res, opts)
	if err != nil {
		return CustomMaterial{}, err
	}
	if err := validateSelenaUniformValues(res.Layout, m.Uniforms, allowMissing); err != nil {
		return CustomMaterial{}, err
	}
	m.VertexWGSL = selenaPointsWGSLRuntimeFrameLayout(m.VertexWGSL)
	m.FragmentWGSL = selenaPointsWGSLRuntimeFrameLayout(m.FragmentWGSL)
	return m, nil
}

func MaterialFromSelena(res result.Result, opts SelenaMaterialOptions) (CustomMaterial, error) {
	return adaptSelenaMaterial(res, opts, false)
}

func compileMaterialFromSelena(res result.Result, opts SelenaMaterialOptions) (CustomMaterial, error) {
	return adaptSelenaMaterial(res, opts, true)
}

func selenaPointsWGSLRuntimeFrameLayout(source string) string {
	const runtimeFrame = `struct FrameUniforms {
  viewMatrix     : mat4x4<f32>,
  projMatrix     : mat4x4<f32>,
  cameraPos      : vec3<f32>,
  lightCount     : u32,
  viewportWidth  : f32,
  viewportHeight : f32,
  toneMap        : u32,
  _pad0          : u32,
};
`
	const prefix = "struct FrameUniforms {"
	start := strings.Index(source, prefix)
	if start < 0 {
		return source
	}
	afterStart := source[start+len(prefix):]
	endRel := strings.Index(afterStart, "};")
	if endRel < 0 {
		return source
	}
	end := start + len(prefix) + endRel + len("};")
	if end < len(source) && source[end] == '\n' {
		end++
	}
	return source[:start] + runtimeFrame + source[end:]
}

func selenaLayoutMap(layout bindings.Layout) map[string]any {
	encoded, err := json.Marshal(layout)
	if err != nil {
		return nil
	}
	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil
	}
	return out
}

// SelenaTargetRequirements reads a target's host contract from a transported
// shaderLayout descriptor. A descriptor without targetRequires has no extra
// host requirements. It accepts both authored Go values and JSON-decoded maps.
func SelenaTargetRequirements(layout map[string]any, target result.Target) (bindings.Requirements, error) {
	switch target {
	case result.TargetWGSL, result.TargetGLSL, result.TargetMetal, result.TargetGLES:
	default:
		return bindings.Requirements{}, fmt.Errorf("unknown Selena target %q", target)
	}
	value, exists := layout["targetRequires"]
	if !exists {
		return bindings.Requirements{}, nil
	}
	targets, ok := value.(map[string]any)
	if !ok {
		return bindings.Requirements{}, fmt.Errorf("invalid Selena target requirements")
	}
	requirements, exists := targets[string(target)]
	if !exists {
		return bindings.Requirements{}, fmt.Errorf("missing Selena target %q requirements", target)
	}
	data, err := json.Marshal(requirements)
	if err != nil {
		return bindings.Requirements{}, err
	}
	var out bindings.Requirements
	if err := json.Unmarshal(data, &out); err != nil {
		return bindings.Requirements{}, err
	}
	return out, nil
}

func selenaTargetRequirements(layout bindings.Layout, target result.Target) bindings.Requirements {
	requires := layout.Requires
	if target != result.TargetGLSL {
		requires.GLExtensions = nil
		requires.GLSceneSizeUniform = ""
		requires.GLTexSizeUniforms = nil
	} else {
		requires.GLExtensions = append([]string(nil), requires.GLExtensions...)
		requires.GLTexSizeUniforms = append([]string(nil), requires.GLTexSizeUniforms...)
	}
	return requires
}

func selenaWebGL2Layout(layout bindings.Layout) bindings.Layout {
	layout.Requires = selenaTargetRequirements(layout, result.TargetGLES)
	return layout
}

func selenaWebGL2LayoutMap(layout bindings.Layout) map[string]any {
	out := selenaLayoutMap(selenaWebGL2Layout(layout))
	if layout.Requires.IsZero() {
		return out
	}
	out["webglTarget"] = string(result.TargetGLES)
	requires := make(map[string]any)
	for _, target := range result.AllTargets() {
		requires[string(target)] = selenaTargetRequirements(layout, target)
	}
	out["targetRequires"] = requires
	return out
}

const selenaPostWebGL2Vertex = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_position;
out vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`

func selenaMaterialTargets(opts SelenaMaterialOptions) []result.Target {
	targets := []result.Target{result.TargetWGSL, result.TargetGLES}
	for _, target := range opts.Targets {
		found := false
		for _, existing := range targets {
			found = found || existing == target
		}
		if !found {
			targets = append(targets, target)
		}
	}
	return targets
}
