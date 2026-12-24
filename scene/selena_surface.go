package scene

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"m31labs.dev/selena/bindings"
	"m31labs.dev/selena/result"
)

const (
	// SelenaSurfaceABIv1 is the baseline Selena surface hook ABI.
	SelenaSurfaceABIv1 = bindings.SurfaceABI
	// SelenaSurfaceABIv2 is the expanded Selena surface hook ABI with Wave B lobes.
	SelenaSurfaceABIv2 = "selena.surface.v2"
	// SelenaSurfaceV2Version marks v2 surface capabilities on shaderLayout.surface.
	SelenaSurfaceV2Version = 2
)

// SelenaSurfaceField describes one output field of the Selena surface ABI.
type SelenaSurfaceField struct {
	Name string
	Type string
}

var selenaSurfaceV1Fields = []SelenaSurfaceField{
	{Name: "baseColor", Type: "vec3"},
	{Name: "alpha", Type: "float"},
	{Name: "normal", Type: "vec3"},
	{Name: "roughness", Type: "float"},
	{Name: "metallic", Type: "float"},
	{Name: "occlusion", Type: "float"},
	{Name: "emissive", Type: "vec3"},
	{Name: "clearcoat", Type: "float"},
	{Name: "clearcoatRoughness", Type: "float"},
	{Name: "sheen", Type: "float"},
	{Name: "transmission", Type: "float"},
}

var selenaSurfaceV2ExtraFields = []SelenaSurfaceField{
	{Name: "sheenColor", Type: "vec3"},
	{Name: "sheenRoughness", Type: "float"},
	{Name: "iridescence", Type: "float"},
	{Name: "iridescenceIOR", Type: "float"},
	{Name: "iridescenceThickness", Type: "float"},
	{Name: "anisotropy", Type: "float"},
	{Name: "anisotropyRotation", Type: "float"},
	{Name: "dispersion", Type: "float"},
}

var selenaSurfaceV2WaveBLobeNames = []string{
	"clearcoatRoughness",
	"sheenColor",
	"sheenRoughness",
	"iridescence",
	"iridescenceIOR",
	"iridescenceThickness",
	"anisotropy",
	"anisotropyRotation",
	"dispersion",
}

// SelenaSurfaceV1Fields returns the ordered output fields of the v1 SelenaSurface record.
func SelenaSurfaceV1Fields() []SelenaSurfaceField {
	out := make([]SelenaSurfaceField, len(selenaSurfaceV1Fields))
	copy(out, selenaSurfaceV1Fields)
	return out
}

// SelenaSurfaceV2Fields returns the ordered output fields of the v2 SelenaSurface record.
func SelenaSurfaceV2Fields() []SelenaSurfaceField {
	out := make([]SelenaSurfaceField, 0, len(selenaSurfaceV1Fields)+len(selenaSurfaceV2ExtraFields))
	out = append(out, selenaSurfaceV1Fields...)
	out = append(out, selenaSurfaceV2ExtraFields...)
	return out
}

// SelenaSurfaceV2WaveBLobeNames returns the Wave B physical lobe field names exposed by Surface v2.
func SelenaSurfaceV2WaveBLobeNames() []string {
	out := make([]string, len(selenaSurfaceV2WaveBLobeNames))
	copy(out, selenaSurfaceV2WaveBLobeNames)
	return out
}

// SelenaSurfaceExpr provides per-backend shader expressions for a Surface v2 output field.
type SelenaSurfaceExpr struct {
	GLSL string
	WGSL string
}

// SelenaSurfaceFloat returns a constant scalar expression for both GLSL and WGSL.
func SelenaSurfaceFloat(v float64) *SelenaSurfaceExpr {
	lit := fmt.Sprintf("%.6g", v)
	if !strings.ContainsAny(lit, ".eE") {
		lit += ".0"
	}
	return &SelenaSurfaceExpr{GLSL: lit, WGSL: lit}
}

// SelenaSurfaceVec3 returns a constant vec3 expression for both GLSL and WGSL.
func SelenaSurfaceVec3(r, g, b float64) *SelenaSurfaceExpr {
	return &SelenaSurfaceExpr{
		GLSL: fmt.Sprintf("vec3(%.6g, %.6g, %.6g)", r, g, b),
		WGSL: fmt.Sprintf("vec3<f32>(%.6g, %.6g, %.6g)", r, g, b),
	}
}

// SelenaSurfaceParam binds a Wave B lobe output to a declared Selena `param` uniform.
func SelenaSurfaceParam(name string) *SelenaSurfaceExpr {
	trimmed := strings.TrimSpace(name)
	return &SelenaSurfaceExpr{
		GLSL: "selena_" + trimmed,
		WGSL: "selenaParams." + trimmed,
	}
}

// SelenaSurfaceCode binds a Wave B lobe output to explicit GLSL and WGSL expressions.
func SelenaSurfaceCode(glsl, wgsl string) *SelenaSurfaceExpr {
	return &SelenaSurfaceExpr{GLSL: strings.TrimSpace(glsl), WGSL: strings.TrimSpace(wgsl)}
}

// SelenaSurfaceV2Lobes configures authored Wave B physical lobes on a Selena Surface v2 material.
type SelenaSurfaceV2Lobes struct {
	ClearcoatRoughness   *SelenaSurfaceExpr
	SheenColor           *SelenaSurfaceExpr
	SheenRoughness       *SelenaSurfaceExpr
	Iridescence          *SelenaSurfaceExpr
	IridescenceIOR       *SelenaSurfaceExpr
	IridescenceThickness *SelenaSurfaceExpr
	Anisotropy           *SelenaSurfaceExpr
	AnisotropyRotation   *SelenaSurfaceExpr
	Dispersion           *SelenaSurfaceExpr
}

// SelenaVertexDisplacement defines optional vertex displacement hooks (`selenaDisplace`)
// for Selena Surface v2 materials on WebGL2 and WebGPU.
type SelenaVertexDisplacement struct {
	GLSL string
	WGSL string
}

// SelenaSurfaceV2Options configures compilation/adaptation of a Selena Surface v2 material.
type SelenaSurfaceV2Options struct {
	SelenaMaterialOptions
	Lobes    SelenaSurfaceV2Lobes
	Displace *SelenaVertexDisplacement
}

// SelenaTexture binds one texture param of a surface-kind Selena material.
// Put it in SelenaMaterialOptions.Uniforms under the param name. A plain URL
// string also works and samples as linear data.
type SelenaTexture struct {
	URL string
	// ColorSpace is TextureColorSpaceSRGB for color images (base color,
	// emissive) and TextureColorSpaceLinear (the default) for data: normal,
	// roughness, occlusion, height and mask maps.
	ColorSpace TextureColorSpace
}

// SelenaMipStream binds a surface texture to two linear BC7 KTX2 files on
// WebGPU devices with texture-compression-bc. PreviewURL holds the complete
// coarse tail. RefinementURL holds the finer levels ahead of that tail.
// Both files must carry the same GoSXMipChain metadata. Fallback supplies
// the complete linear RGBA8 KTX2 texture for other devices and failed streams.
type SelenaMipStream struct {
	Fallback      SelenaTexture
	PreviewURL    string
	RefinementURL string
}

// selenaSurfaceMaterial adapts a surface-kind Selena material. The material
// carries only fragment hooks (FragmentGLSL and FragmentWGSL); both Scene3D
// renderers splice the hook into their standard PBR fragment, so the
// returned surface is shaded by the same lights, shadows, image-based
// lighting, fog and exposure as a StandardMaterial. opts.Standard supplies the
// non-surface material state: blend mode, alpha cutoff, IOR and specular,
// rim light and wireframe.
func selenaSurfaceMaterial(res result.Result, opts SelenaMaterialOptions) (CustomMaterial, error) {
	hook := res.Layout.Surface
	if hook == nil {
		return CustomMaterial{}, fmt.Errorf("selena surface material %q has no surface hook descriptor", res.Layout.Material)
	}
	if hook.ABI != bindings.SurfaceABI && hook.ABI != SelenaSurfaceABIv2 {
		return CustomMaterial{}, fmt.Errorf("selena surface material %q uses surface ABI %q; this GoSX shades %q or %q", res.Layout.Material, hook.ABI, bindings.SurfaceABI, SelenaSurfaceABIv2)
	}
	wgsl, ok := res.Artifact(result.TargetWGSL)
	if !ok || strings.TrimSpace(wgsl.Source) == "" {
		return CustomMaterial{}, fmt.Errorf("selena surface material %q did not emit a WGSL hook", res.Layout.Material)
	}
	gles, ok := res.Artifact(result.TargetGLES)
	if !ok || strings.TrimSpace(gles.Fragment) == "" {
		return CustomMaterial{}, fmt.Errorf("selena surface material %q did not emit a GLES hook", res.Layout.Material)
	}
	if len(res.Layout.Textures) > bindings.SurfaceMaxTextures || len(hook.TextureNames) != len(res.Layout.Textures) {
		return CustomMaterial{}, fmt.Errorf("selena surface material %q declares %d textures for %d hook names (at most %d)",
			res.Layout.Material, len(res.Layout.Textures), len(hook.TextureNames), bindings.SurfaceMaxTextures)
	}
	uniforms := selenaUniforms(res.Layout, opts.Uniforms)
	if err := checkSelenaUniformNames(res.Layout, opts.Uniforms); err != nil {
		return CustomMaterial{}, err
	}
	textures := make([]map[string]any, len(res.Layout.Textures))
	for i, texture := range res.Layout.Textures {
		value := uniforms[texture.Name]
		var stream SelenaMipStream
		var streaming bool
		switch v := value.(type) {
		case SelenaMipStream:
			stream = v
			streaming = true
			value = v.Fallback
		case *SelenaMipStream:
			if v == nil {
				value = nil
			} else {
				stream = *v
				streaming = true
				value = v.Fallback
			}
		}
		binding, err := selenaSurfaceTexture(texture.Name, value)
		if err != nil {
			return CustomMaterial{}, fmt.Errorf("selena surface material %q: %w", res.Layout.Material, err)
		}
		if _, _, isElio, err := ValidateElioResourceRef(binding.URL); isElio {
			if err != nil {
				return CustomMaterial{}, fmt.Errorf("selena surface material %q: texture %s: %w", res.Layout.Material, texture.Name, err)
			}
		} else if err := validateSelenaDataTextureRef(texture, binding.URL); err != nil {
			return CustomMaterial{}, fmt.Errorf("selena surface material %q: %w", res.Layout.Material, err)
		}
		textures[i] = map[string]any{"name": texture.Name, "uri": binding.URL, "colorSpace": string(binding.ColorSpace)}
		if streaming {
			preview, refinement := strings.TrimSpace(stream.PreviewURL), strings.TrimSpace(stream.RefinementURL)
			if binding.ColorSpace != TextureColorSpaceLinear ||
				!selenaKTX2URL(binding.URL) || !selenaKTX2URL(preview) || !selenaKTX2URL(refinement) ||
				binding.URL == preview || binding.URL == refinement || preview == refinement {
				return CustomMaterial{}, fmt.Errorf("selena surface material %q: texture %s needs distinct linear KTX2 fallback, preview and refinement URLs", res.Layout.Material, texture.Name)
			}
			textures[i]["previewURI"] = preview
			textures[i]["refinementURI"] = refinement
		}
		if binding.URL == "" {
			delete(uniforms, texture.Name)
		} else {
			uniforms[texture.Name] = binding.URL
		}
	}
	wgsl.Source = selenaSurfaceStandardLobes(wgsl.Source, opts.Standard, true)
	gles.Fragment = selenaSurfaceStandardLobes(gles.Fragment, opts.Standard, false)
	layout := selenaWebGL2LayoutMap(res.Layout)
	layout["surfaceTextures"] = textures
	addSelenaPrograms(layout, res, opts)
	if surfaceMap, ok := layout["surface"].(map[string]any); ok {
		// The renderer draws the opaque scene behind a material that transmits.
		surfaceMap["transmits"] = selenaSurfaceTransmits(wgsl.Source)
	}
	if hook.ABI == SelenaSurfaceABIv2 {
		if surfaceMap, ok := layout["surface"].(map[string]any); ok {
			surfaceMap["version"] = SelenaSurfaceV2Version
			hasVertexHook := strings.TrimSpace(gles.Vertex) != "" || strings.TrimSpace(wgsl.Vertex) != "" || strings.Contains(wgsl.Source, "selenaDisplace")
			if len(hook.Outputs) > 0 {
				surfaceMap["outputs"] = slices.Clone(hook.Outputs)
			} else if hasVertexHook {
				surfaceMap["outputs"] = []string{}
			} else if _, hasOutputs := surfaceMap["outputs"]; !hasOutputs {
				surfaceMap["outputs"] = SelenaSurfaceV2WaveBLobeNames()
			}
			if hasVertexHook {
				surfaceMap["displace"] = true
			}
		}
	}
	material := CustomMaterial{
		StandardMaterial: opts.Standard,
		ShaderBackend:    "selena",
		ShaderLayout:     layout,
		VertexGLSL:       strings.TrimSpace(gles.Vertex),
		FragmentGLSL:     gles.Fragment,
		VertexWGSL:       selenaSurfaceVertexWGSL(wgsl),
		FragmentWGSL:     wgsl.Source,
		Uniforms:         uniforms,
	}
	if material.Wireframe == nil {
		material.Wireframe = Bool(false)
	}
	// A surface material samples only its own textures; standard maps on the
	// options would be ignored by the hook, so reject them instead.
	for _, slot := range [...]struct{ name, url string }{
		{"Texture", opts.Standard.Texture}, {"NormalMap", opts.Standard.NormalMap}, {"RoughnessMap", opts.Standard.RoughnessMap},
		{"MetalnessMap", opts.Standard.MetalnessMap}, {"OcclusionMap", opts.Standard.OcclusionMap},
		{"ORMMap", opts.Standard.ORMMap}, {"HeightMap", opts.Standard.HeightMap},
		{"SpecularIntensityMap", opts.Standard.SpecularIntensityMap}, {"SpecularColorMap", opts.Standard.SpecularColorMap},
		{"DiffuseTransmissionMap", opts.Standard.DiffuseTransmissionMap}, {"DiffuseTransmissionColorMap", opts.Standard.DiffuseTransmissionColorMap},
		{"NeuralBRDF", opts.Standard.NeuralBRDF},
		{"EmissiveMap", opts.Standard.EmissiveMap},
	} {
		if strings.TrimSpace(slot.url) != "" {
			return CustomMaterial{}, fmt.Errorf("selena surface material %q: Standard.%s is not sampled by a surface hook; declare a texture2d param and sample it", res.Layout.Material, slot.name)
		}
	}
	// Both scale a standard map, which a surface material does not have.
	if opts.Standard.NormalScale != nil {
		return CustomMaterial{}, fmt.Errorf("selena surface material %q: Standard.NormalScale scales no map here; scale the normal in the material's code", res.Layout.Material)
	}
	if opts.Standard.OcclusionStrength != nil {
		return CustomMaterial{}, fmt.Errorf("selena surface material %q: Standard.OcclusionStrength scales no map here; set the occlusion in the material's code", res.Layout.Material)
	}
	if opts.Standard.ParallaxScale != 0 {
		return CustomMaterial{}, fmt.Errorf("selena surface material %q: Standard.ParallaxScale is not sampled by a surface hook; declare a texture2d param and sample it", res.Layout.Material)
	}
	if err := validateSelenaSurfaceUniforms(res.Layout, selenaSurfaceValidationValues(res.Layout, uniforms)); err != nil {
		return CustomMaterial{}, fmt.Errorf("Selena material %s: %w", res.Layout.Material, err)
	}
	return material, nil
}

func validateSelenaSurfaceUniforms(layout bindings.Layout, values map[string]any) error {
	return validateSelenaLayoutUniforms(layout, values, true)
}

// selenaSurfaceStandardLobes gives each lobe the record leaves at its default the
// factor of opts.Standard, so the standard settings still apply to a surface that
// says nothing about them. It writes into the returned record, not into the
// declarations: the compiler names one declaration for every field of equal value.
func selenaSurfaceStandardLobes(source string, std StandardMaterial, wgsl bool) string {
	head, args, tail, ok := selenaSurfaceReturn(source)
	if !ok {
		return source
	}
	set := func(field, unset, value string) {
		if i := selenaSurfaceFieldIndex(field); i < len(args) && selenaSurfaceValue(source, args[i], wgsl) == unset {
			args[i] = value
		}
	}
	for _, lobe := range [...]struct {
		field, unset string
		value        float64
	}{
		{"transmission", "0.0", std.Transmission},
		{"sheen", "0.0", std.Sheen},
		{"clearcoatRoughness", "0.03", std.ClearcoatRoughness},
		{"clearcoat", "0.0", std.Clearcoat},
	} {
		if lobe.value != 0 {
			set(lobe.field, lobe.unset, selenaSurfaceFloatLiteral(lobe.value))
		}
	}
	if std.Emissive != 0 {
		vec, color := "vec3", args[0] // the base colour of the record
		if wgsl {
			vec = "vec3<f32>"
		}
		if c := std.EmissiveColor; c != nil {
			color = vec + "(" + selenaSurfaceFloatLiteral(c[0]) + ", " + selenaSurfaceFloatLiteral(c[1]) + ", " + selenaSurfaceFloatLiteral(c[2]) + ")"
		}
		set("emissive", vec+"(0.0, 0.0, 0.0)", color+" * "+selenaSurfaceFloatLiteral(std.Emissive))
	}
	return head + strings.Join(args, ", ") + tail
}

// selenaSurfaceReturn splits a compiled hook around the fields of the record it
// returns.
func selenaSurfaceReturn(source string) (head string, args []string, tail string, ok bool) {
	const marker = "return SelenaSurface("
	at := strings.LastIndex(source, marker)
	if at < 0 {
		return "", nil, "", false
	}
	at += len(marker)
	end := strings.Index(source[at:], ");")
	if end < 0 {
		return "", nil, "", false
	}
	return source[:at], splitSelenaSurfaceArgs(source[at : at+end]), source[at+end:], true
}

func selenaSurfaceFieldIndex(field string) int {
	return slices.IndexFunc(SelenaSurfaceV2Fields(), func(f SelenaSurfaceField) bool { return f.Name == field })
}

func selenaSurfaceFloatLiteral(v float64) string {
	out := strconv.FormatFloat(v, 'f', -1, 64)
	if !strings.Contains(out, ".") {
		out += ".0"
	}
	return out
}

// selenaSurfaceOutput returns the expression a compiled hook gives a record
// field.
func selenaSurfaceOutput(source, field string, wgsl bool) (string, bool) {
	_, args, _, ok := selenaSurfaceReturn(source)
	if i := selenaSurfaceFieldIndex(field); ok && i >= 0 && i < len(args) {
		return selenaSurfaceValue(source, args[i], wgsl), true
	}
	return "", false
}

// selenaSurfaceValue follows an expression through the names the compiler shares
// between equal values.
func selenaSurfaceValue(source, expr string, wgsl bool) string {
	for range 8 {
		if !strings.HasPrefix(expr, "selenaOut_") || strings.ContainsAny(expr, " *+-/(") {
			break
		}
		declaration := " " + expr + " = "
		if wgsl {
			declaration = "let " + expr + " = "
		}
		_, rest, found := strings.Cut(source, declaration)
		if !found {
			break
		}
		expr, _, _ = strings.Cut(rest, ";")
	}
	return expr
}

// selenaSurfaceTransmits reports whether the hook can return a transmission
// above zero. An unknown shape keeps the capture pass rather than lose it.
func selenaSurfaceTransmits(wgsl string) bool {
	value, ok := selenaSurfaceOutput(wgsl, "transmission", true)
	return !ok || strings.Trim(value, "0.") != ""
}

// selenaSurfaceTexture reads one texture binding from a uniform value.
func selenaSurfaceTexture(name string, value any) (SelenaTexture, error) {
	switch v := value.(type) {
	case nil:
		return SelenaTexture{ColorSpace: TextureColorSpaceLinear}, nil
	case string:
		return SelenaTexture{URL: strings.TrimSpace(v), ColorSpace: TextureColorSpaceLinear}, nil
	case SelenaTexture:
		return normalizeSelenaTexture(name, v)
	case *SelenaTexture:
		if v == nil {
			return SelenaTexture{ColorSpace: TextureColorSpaceLinear}, nil
		}
		return normalizeSelenaTexture(name, *v)
	default:
		return SelenaTexture{}, fmt.Errorf("texture %s: want a URL string, scene.SelenaTexture or scene.SelenaMipStream, got %T", name, value)
	}
}

func selenaKTX2URL(url string) bool {
	if i := strings.IndexAny(url, "?#"); i >= 0 {
		url = url[:i]
	}
	return strings.HasSuffix(strings.ToLower(url), ".ktx2")
}

func normalizeSelenaTexture(name string, t SelenaTexture) (SelenaTexture, error) {
	t.URL = strings.TrimSpace(t.URL)
	switch t.ColorSpace {
	case "":
		t.ColorSpace = TextureColorSpaceLinear
	case TextureColorSpaceLinear, TextureColorSpaceSRGB:
	default:
		return SelenaTexture{}, fmt.Errorf("texture %s: unknown color space %q (want srgb or linear)", name, t.ColorSpace)
	}
	return t, nil
}

// selenaSurfaceValidationValues adds zero placeholders for context fields so
// authored values validate without the per-frame engine inputs.
func selenaSurfaceValidationValues(layout bindings.Layout, uniforms map[string]any) map[string]any {
	out := make(map[string]any, len(uniforms)+len(layout.Context))
	//gosx:allow map-range copies each entry independently; order does not matter
	for name, value := range uniforms {
		out[name] = value
	}
	for _, field := range layout.UniformBlock.Fields {
		if _, ok := out[field.Name]; !ok && field.Class == "context" {
			out[field.Name] = selenaZeroValue(field)
		}
	}
	return out
}

func selenaSurfaceVertexWGSL(wgsl result.Artifact) string {
	if v := strings.TrimSpace(wgsl.Vertex); v != "" {
		return v
	}
	return ""
}

// SelenaSurfaceV2FromArtifact loads a compiled Selena artifact and upgrades it
// with Surface v2 Wave B lobe outputs and optional vertex displacement.
func SelenaSurfaceV2FromArtifact(file SelenaArtifact, opts SelenaSurfaceV2Options) (CustomMaterial, bindings.Layout, error) {
	mat, layout, err := MaterialFromSelenaArtifact(file, opts.SelenaMaterialOptions)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	if layout.Kind != bindings.SurfaceKindSurface {
		return CustomMaterial{}, bindings.Layout{}, fmt.Errorf("selena surface v2 material %q has kind %q, expected %q", layout.Material, layout.Kind, bindings.SurfaceKindSurface)
	}
	upgraded, err := ApplySelenaSurfaceV2(mat, opts)
	if err != nil {
		return CustomMaterial{}, bindings.Layout{}, err
	}
	return upgraded, layout, nil
}

// ApplySelenaSurfaceV2 upgrades a compiled/loaded Selena surface CustomMaterial
// to Surface v2, wiring any authored Wave B physical lobes and optional
// `selenaDisplace` vertex displacement hooks across both GLSL and WGSL.
func ApplySelenaSurfaceV2(mat CustomMaterial, opts SelenaSurfaceV2Options) (CustomMaterial, error) {
	if mat.ShaderBackend != "selena" || mat.ShaderLayout == nil || mat.ShaderLayout["kind"] != string(bindings.SurfaceKindSurface) {
		return CustomMaterial{}, fmt.Errorf("ApplySelenaSurfaceV2 requires a surface-kind Selena CustomMaterial")
	}
	surfaceRaw, ok := mat.ShaderLayout["surface"].(map[string]any)
	if !ok || surfaceRaw == nil {
		return CustomMaterial{}, fmt.Errorf("ApplySelenaSurfaceV2: missing shaderLayout.surface metadata")
	}

	layoutCopy := make(map[string]any, len(mat.ShaderLayout))
	//gosx:allow map-range shallow-copies top-level layout keys; surface sub-map is cloned below.
	for k, v := range mat.ShaderLayout {
		layoutCopy[k] = v
	}
	surfaceCopy := make(map[string]any, len(surfaceRaw)+3)
	//gosx:allow map-range copies surface hook metadata fields cleanly.
	for k, v := range surfaceRaw {
		surfaceCopy[k] = v
	}
	layoutCopy["surface"] = surfaceCopy
	mat.ShaderLayout = layoutCopy

	hasLobes := selenaSurfaceHasV2Lobes(opts.Lobes, opts.Standard)
	hasDisplace := opts.Displace != nil && (strings.TrimSpace(opts.Displace.GLSL) != "" || strings.TrimSpace(opts.Displace.WGSL) != "")
	if !hasLobes && !hasDisplace {
		return mat, nil
	}

	if hasLobes {
		authored := selenaSurfaceOutputs(surfaceRaw)
		fragGLSL, err := upgradeSelenaSurfaceFragment(mat.FragmentGLSL, opts, false, authored)
		if err != nil {
			return CustomMaterial{}, fmt.Errorf("selena surface v2 GLSL: %w", err)
		}
		fragWGSL, err := upgradeSelenaSurfaceFragment(mat.FragmentWGSL, opts, true, authored)
		if err != nil {
			return CustomMaterial{}, fmt.Errorf("selena surface v2 WGSL: %w", err)
		}
		mat.FragmentGLSL = fragGLSL
		mat.FragmentWGSL = fragWGSL
		surfaceCopy["version"] = SelenaSurfaceV2Version
		surfaceCopy["outputs"] = selenaSurfaceV2MergedOutputs(authored, selenaSurfaceV2ActiveOutputs(opts.Lobes, opts.Standard))
	}

	if hasDisplace {
		if err := applySelenaSurfaceDisplace(&mat, opts.Displace); err != nil {
			return CustomMaterial{}, err
		}
		surfaceCopy["version"] = SelenaSurfaceV2Version
		surfaceCopy["displace"] = true
	}
	return mat, nil
}

func selenaSurfaceOutputs(surface map[string]any) []string {
	if surface == nil {
		return nil
	}
	switch v := surface["outputs"].(type) {
	case []string:
		return append([]string(nil), v...)
	case []any:
		out := make([]string, 0, len(v))
		for _, e := range v {
			if s, ok := e.(string); ok && s != "" {
				out = append(out, s)
			}
		}
		return out
	case string:
		if v != "" {
			return []string{v}
		}
	}
	return nil
}

func selenaSurfaceV2MergedOutputs(existing, requested []string) []string {
	want := map[string]bool{}
	for _, n := range existing {
		want[n] = true
	}
	for _, n := range requested {
		want[n] = true
	}
	out := make([]string, 0, len(want))
	canonical := map[string]bool{}
	for _, n := range selenaSurfaceV2WaveBLobeNames {
		canonical[n] = true
		if want[n] {
			out = append(out, n)
		}
	}
	seen := map[string]bool{}
	for _, n := range append(append([]string(nil), existing...), requested...) {
		if !canonical[n] && want[n] && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	if len(out) == 0 {
		return SelenaSurfaceV2WaveBLobeNames()
	}
	return out
}

func selenaSurfaceHasV2Lobes(lobes SelenaSurfaceV2Lobes, std StandardMaterial) bool {
	if lobes.ClearcoatRoughness != nil || lobes.SheenColor != nil || lobes.SheenRoughness != nil ||
		lobes.Iridescence != nil || lobes.IridescenceIOR != nil || lobes.IridescenceThickness != nil ||
		lobes.Anisotropy != nil || lobes.AnisotropyRotation != nil || lobes.Dispersion != nil {
		return true
	}
	return std.ClearcoatRoughness != 0 || std.SheenColor != nil || std.SheenRoughness != nil ||
		std.Iridescence != 0 || std.IridescenceIOR != nil || std.IridescenceThicknessMax != nil ||
		std.Anisotropy != 0 || std.AnisotropyRotation != 0 || std.Dispersion != 0
}

func selenaSurfaceV2ActiveOutputs(lobes SelenaSurfaceV2Lobes, std StandardMaterial) []string {
	type lobeCheck struct {
		name   string
		active bool
	}
	checks := []lobeCheck{
		{"clearcoatRoughness", lobes.ClearcoatRoughness != nil || std.ClearcoatRoughness != 0},
		{"sheenColor", lobes.SheenColor != nil || std.SheenColor != nil},
		{"sheenRoughness", lobes.SheenRoughness != nil || std.SheenRoughness != nil},
		{"iridescence", lobes.Iridescence != nil || std.Iridescence != 0},
		{"iridescenceIOR", lobes.IridescenceIOR != nil || std.IridescenceIOR != nil},
		{"iridescenceThickness", lobes.IridescenceThickness != nil || std.IridescenceThicknessMax != nil},
		{"anisotropy", lobes.Anisotropy != nil || std.Anisotropy != 0},
		{"anisotropyRotation", lobes.AnisotropyRotation != nil || std.AnisotropyRotation != 0},
		{"dispersion", lobes.Dispersion != nil || std.Dispersion != 0},
	}
	out := make([]string, 0, len(checks))
	for _, c := range checks {
		if c.active {
			out = append(out, c.name)
		}
	}
	if len(out) == 0 {
		return SelenaSurfaceV2WaveBLobeNames()
	}
	return out
}

func selenaSurfaceDefaultExpr(expr *SelenaSurfaceExpr, fallback *SelenaSurfaceExpr, wgsl bool) (string, error) {
	chosen := expr
	if chosen == nil {
		chosen = fallback
	}
	if wgsl {
		if strings.TrimSpace(chosen.WGSL) == "" {
			return "", fmt.Errorf("missing WGSL expression")
		}
		return strings.TrimSpace(chosen.WGSL), nil
	}
	if strings.TrimSpace(chosen.GLSL) == "" {
		return "", fmt.Errorf("missing GLSL expression")
	}
	return strings.TrimSpace(chosen.GLSL), nil
}

func upgradeSelenaSurfaceFragment(source string, opts SelenaSurfaceV2Options, wgsl bool, authoredOutputs []string) (string, error) {
	const structMarker = "struct SelenaSurface {"
	structStart := strings.Index(source, structMarker)
	if structStart < 0 {
		return "", fmt.Errorf("missing struct SelenaSurface declaration")
	}
	structEndRel := strings.Index(source[structStart:], "};")
	if structEndRel < 0 {
		return "", fmt.Errorf("unterminated struct SelenaSurface declaration")
	}
	structEnd := structStart + structEndRel

	out := source
	if !strings.Contains(out[structStart:structEnd], "sheenColor") {
		var extraFields strings.Builder
		for _, f := range selenaSurfaceV2ExtraFields {
			if wgsl {
				t := "f32"
				if f.Type == "vec3" {
					t = "vec3<f32>"
				}
				fmt.Fprintf(&extraFields, "  %s : %s,\n", f.Name, t)
			} else {
				fmt.Fprintf(&extraFields, "  %s %s;\n", f.Type, f.Name)
			}
		}
		out = out[:structEnd] + extraFields.String() + out[structEnd:]
	}

	retMarker := "return SelenaSurface("
	retIdx := strings.LastIndex(out, retMarker)
	if retIdx < 0 {
		return "", fmt.Errorf("missing return SelenaSurface(...) statement")
	}
	retEndRel := strings.Index(out[retIdx:], ");")
	if retEndRel < 0 {
		return "", fmt.Errorf("unterminated return SelenaSurface(...) statement")
	}
	retEnd := retIdx + retEndRel
	retArgs := out[retIdx+len(retMarker) : retEnd]

	args := splitSelenaSurfaceArgs(retArgs)
	fields := SelenaSurfaceV2Fields()
	if len(args) != len(selenaSurfaceV1Fields) && len(args) != len(fields) {
		return "", fmt.Errorf("return SelenaSurface(...) has %d fields, want %d or %d", len(args), len(selenaSurfaceV1Fields), len(fields))
	}
	authored := map[string]bool{}
	for _, n := range authoredOutputs {
		authored[n] = true
	}
	var preReturn strings.Builder
	decl := func(name, typ, val string) string {
		if wgsl {
			return "  let " + name + " = " + val + ";\n"
		}
		return "  " + typ + " " + name + " = " + val + ";\n"
	}
	inject := func(idx int, f SelenaSurfaceField, expr, fallback *SelenaSurfaceExpr) error {
		if idx >= len(args) {
			return nil
		}
		name := "selenaOutV2_" + f.Name
		if args[idx] == name {
			if expr == nil {
				return nil
			}
			val, err := selenaSurfaceDefaultExpr(expr, fallback, wgsl)
			if err != nil {
				return fmt.Errorf("field %s: %w", f.Name, err)
			}
			marker := name + " = "
			if at := strings.LastIndex(out[:retIdx], marker); at >= 0 {
				start := at + len(marker)
				if rel := strings.Index(out[start:], ";"); rel >= 0 {
					out = out[:start] + val + out[start+rel:]
					retIdx = strings.LastIndex(out, retMarker)
					retEnd = retIdx + strings.Index(out[retIdx:], ");")
					return nil
				}
			}
			preReturn.WriteString(decl(name, f.Type, val))
			return nil
		}
		val, err := selenaSurfaceDefaultExpr(expr, fallback, wgsl)
		if err != nil {
			return fmt.Errorf("field %s: %w", f.Name, err)
		}
		preReturn.WriteString(decl(name, f.Type, val))
		args[idx] = name
		return nil
	}
	if len(args) == len(fields) {
		for idx, f := range fields {
			if idx != 8 && idx < len(selenaSurfaceV1Fields) {
				continue
			}
			lobe, fallback, stdActive := selenaSurfaceV2FieldExprs(f.Name, opts)
			if lobe != nil {
				if err := inject(idx, f, lobe, fallback); err != nil {
					return "", err
				}
			} else if !authored[f.Name] && stdActive && authoredOutputs != nil {
				if err := inject(idx, f, nil, fallback); err != nil {
					return "", err
				}
			}
		}
		return out[:retIdx] + preReturn.String() + retMarker + strings.Join(args, ", ") + out[retEnd:], nil
	}
	if opts.Lobes.ClearcoatRoughness != nil {
		if err := inject(8, fields[8], opts.Lobes.ClearcoatRoughness, SelenaSurfaceFloat(opts.Standard.ClearcoatRoughness)); err != nil {
			return "", err
		}
	}
	for _, f := range selenaSurfaceV2ExtraFields {
		lobe, fallback, _ := selenaSurfaceV2FieldExprs(f.Name, opts)
		val, err := selenaSurfaceDefaultExpr(lobe, fallback, wgsl)
		if err != nil {
			return "", fmt.Errorf("field %s: %w", f.Name, err)
		}
		name := "selenaOutV2_" + f.Name
		preReturn.WriteString(decl(name, f.Type, val))
		args = append(args, name)
	}
	return out[:retIdx] + preReturn.String() + retMarker + strings.Join(args, ", ") + out[retEnd:], nil
}

func splitSelenaSurfaceArgs(s string) []string {
	var out []string
	depth := 0
	start := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			depth--
		case ',':
			if depth == 0 {
				out = append(out, strings.TrimSpace(s[start:i]))
				start = i + 1
			}
		}
	}
	if tail := strings.TrimSpace(s[start:]); tail != "" || len(out) > 0 {
		out = append(out, tail)
	}
	return out
}

func selenaSurfaceV2FieldExprs(field string, opts SelenaSurfaceV2Options) (*SelenaSurfaceExpr, *SelenaSurfaceExpr, bool) {
	std, lobes := opts.Standard, opts.Lobes
	switch field {
	case "clearcoatRoughness":
		return lobes.ClearcoatRoughness, SelenaSurfaceFloat(std.ClearcoatRoughness), std.ClearcoatRoughness != 0
	case "sheenColor":
		if std.SheenColor != nil {
			return lobes.SheenColor, SelenaSurfaceVec3(std.SheenColor[0], std.SheenColor[1], std.SheenColor[2]), true
		}
		return lobes.SheenColor, SelenaSurfaceVec3(0, 0, 0), false
	case "sheenRoughness":
		if std.SheenRoughness != nil {
			return lobes.SheenRoughness, SelenaSurfaceFloat(*std.SheenRoughness), true
		}
		return lobes.SheenRoughness, SelenaSurfaceFloat(0.5), false
	case "iridescence":
		return lobes.Iridescence, SelenaSurfaceFloat(std.Iridescence), std.Iridescence != 0
	case "iridescenceIOR":
		if std.IridescenceIOR != nil {
			return lobes.IridescenceIOR, SelenaSurfaceFloat(*std.IridescenceIOR), true
		}
		return lobes.IridescenceIOR, SelenaSurfaceFloat(1.3), false
	case "iridescenceThickness":
		if std.IridescenceThicknessMax != nil {
			return lobes.IridescenceThickness, SelenaSurfaceFloat(*std.IridescenceThicknessMax), true
		}
		return lobes.IridescenceThickness, SelenaSurfaceFloat(400.0), false
	case "anisotropy":
		return lobes.Anisotropy, SelenaSurfaceFloat(std.Anisotropy), std.Anisotropy != 0
	case "anisotropyRotation":
		return lobes.AnisotropyRotation, SelenaSurfaceFloat(std.AnisotropyRotation), std.AnisotropyRotation != 0
	case "dispersion":
		return lobes.Dispersion, SelenaSurfaceFloat(std.Dispersion), std.Dispersion != 0
	}
	return nil, nil, false
}

func applySelenaSurfaceDisplace(mat *CustomMaterial, displace *SelenaVertexDisplacement) error {
	if glsl := strings.TrimSpace(displace.GLSL); glsl != "" {
		if !strings.Contains(glsl, "selenaDisplace") {
			return fmt.Errorf("selena surface v2 GLSL displacement must define selenaDisplace")
		}
		if strings.Contains(glsl, "SelenaDisplaceOut") && !strings.Contains(glsl, "struct SelenaDisplaceOut") {
			glsl = "struct SelenaDisplaceOut {\n  vec3 position;\n  vec3 normal;\n};\n" + glsl
		}
		mat.VertexGLSL = glsl
	}
	if wgsl := strings.TrimSpace(displace.WGSL); wgsl != "" {
		if !strings.Contains(wgsl, "selenaDisplace") {
			return fmt.Errorf("selena surface v2 WGSL displacement must define selenaDisplace")
		}
		if strings.Contains(wgsl, "SelenaDisplaceOut") && !strings.Contains(wgsl, "struct SelenaDisplaceOut") {
			wgsl = "struct SelenaDisplaceOut {\n  position : vec3<f32>,\n  normal : vec3<f32>,\n};\n" + wgsl
		}
		mat.VertexWGSL = wgsl
	}
	return nil
}
