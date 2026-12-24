// Package shadergraph provides deterministic ABI v3 structured shader
// composition markers, hook composition, and WGSL override constant
// specialization metadata shared between Scene3D materials and asset tooling.
package shadergraph

import (
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
)

const (
	// SurfaceABIv1 is the baseline Selena surface hook ABI.
	SurfaceABIv1 = "selena.surface.v1"
	// SurfaceABIv2 is the Wave B lobe-extended Selena surface hook ABI.
	SurfaceABIv2 = "selena.surface.v2"
	// SurfaceABIv3 introduces structured composition markers/hooks and WGSL
	// override specialization metadata.
	SurfaceABIv3 = "selena.surface.v3"
	// SurfaceV3Version marks v3 surface capabilities on shaderLayout.surface.
	SurfaceV3Version = 3
)

// Structured ABI v3 composition markers for WGSL and GLSL templates.
const (
	MarkerFragOverrides       = "/* @selena:frag:overrides */"
	MarkerFragDecls           = "/* @selena:frag:decls */"
	MarkerFragDerivatives     = "/* @selena:frag:derivatives */"
	MarkerFragMaterialBegin   = "/* @selena:frag:material:begin */"
	MarkerFragMaterialEnd     = "/* @selena:frag:material:end */"
	MarkerFragNormalBegin     = "/* @selena:frag:normal:begin */"
	MarkerFragNormalEnd       = "/* @selena:frag:normal:end */"
	MarkerFragSurfaceOverride = "/* @selena:frag:surface-override */"

	MarkerVertOverrides     = "/* @selena:vert:overrides */"
	MarkerVertDecls         = "/* @selena:vert:decls */"
	MarkerVertDisplace      = "/* @selena:vert:displace */"
	MarkerVertDisplaceBegin = "/* @selena:vert:displace:begin */"
	MarkerVertDisplaceEnd   = "/* @selena:vert:displace:end */"
)

// OverrideType names the WGSL scalar type of an override constant.
type OverrideType string

const (
	OverrideBool OverrideType = "bool"
	OverrideU32  OverrideType = "u32"
	OverrideI32  OverrideType = "i32"
	OverrideF32  OverrideType = "f32"
)

// OverrideStage names which programmable shader stage consumes an override constant.
type OverrideStage string

const (
	StageFragment OverrideStage = "fragment"
	StageVertex   OverrideStage = "vertex"
	StageBoth     OverrideStage = "both"
	StageCompute  OverrideStage = "compute"
)

// OverrideSpec declares one WGSL pipeline-overridable constant (`override`)
// and its optional specialization value for GPUProgrammableStage.constants.
type OverrideSpec struct {
	Name    string        `json:"name"`
	Type    OverrideType  `json:"type"`
	Default float64       `json:"default"`
	Value   *float64      `json:"value,omitempty"`
	Stage   OverrideStage `json:"stage,omitempty"`
	ID      *uint32       `json:"id,omitempty"`
}

// BoolOverride creates a bool WGSL override constant specification.
func BoolOverride(name string, defaultVal bool, stage OverrideStage) OverrideSpec {
	d := 0.0
	if defaultVal {
		d = 1.0
	}
	return OverrideSpec{Name: name, Type: OverrideBool, Default: d, Stage: stage}
}

// U32Override creates a u32 WGSL override constant specification.
func U32Override(name string, defaultVal uint32, stage OverrideStage) OverrideSpec {
	return OverrideSpec{Name: name, Type: OverrideU32, Default: float64(defaultVal), Stage: stage}
}

// I32Override creates an i32 WGSL override constant specification.
func I32Override(name string, defaultVal int32, stage OverrideStage) OverrideSpec {
	return OverrideSpec{Name: name, Type: OverrideI32, Default: float64(defaultVal), Stage: stage}
}

// F32Override creates an f32 WGSL override constant specification.
func F32Override(name string, defaultVal float64, stage OverrideStage) OverrideSpec {
	return OverrideSpec{Name: name, Type: OverrideF32, Default: defaultVal, Stage: stage}
}

// WithValue returns a copy of the spec with an explicit specialized value.
func (s OverrideSpec) WithValue(v float64) OverrideSpec {
	s.Value = &v
	return s
}

// WithID returns a copy of the spec with an explicit numeric WGSL @id(n).
func (s OverrideSpec) WithID(id uint32) OverrideSpec {
	s.ID = &id
	return s
}

// ValidateOverrideSpecs checks that override names, types, stages, defaults,
// values, and optional @id attributes are valid and conflict-free.
func ValidateOverrideSpecs(specs []OverrideSpec) error {
	seenNames := make(map[string]struct{}, len(specs))
	seenIDs := make(map[uint32]string, len(specs))
	for _, spec := range specs {
		name := strings.TrimSpace(spec.Name)
		if !isWGSLIdent(name) {
			return fmt.Errorf("shadergraph: invalid override identifier %q", spec.Name)
		}
		if _, dup := seenNames[name]; dup {
			return fmt.Errorf("shadergraph: duplicate override constant %q", name)
		}
		seenNames[name] = struct{}{}
		switch spec.Type {
		case "", OverrideBool, OverrideU32, OverrideI32, OverrideF32:
		default:
			return fmt.Errorf("shadergraph: override %q has unsupported type %q", name, spec.Type)
		}
		switch spec.Stage {
		case "", StageFragment, StageVertex, StageBoth, StageCompute:
		default:
			return fmt.Errorf("shadergraph: override %q has unsupported stage %q", name, spec.Stage)
		}
		if err := validateOverrideNumber(name, spec.Type, spec.Default); err != nil {
			return err
		}
		if spec.Value != nil {
			if err := validateOverrideNumber(name, spec.Type, *spec.Value); err != nil {
				return err
			}
		}
		if spec.ID != nil {
			if prev, dup := seenIDs[*spec.ID]; dup {
				return fmt.Errorf("shadergraph: duplicate override @id(%d) on %q and %q", *spec.ID, prev, name)
			}
			seenIDs[*spec.ID] = name
		}
	}
	return nil
}

// wgslReservedIdents are WGSL keywords, reserved words, and predeclared
// type names that cannot be declared as override constants.
var wgslReservedIdents = map[string]bool{
	"alias": true, "array": true, "atomic": true, "bool": true,
	"break": true, "const": true, "const_assert": true, "continue": true,
	"continuing": true, "diagnostic": true, "discard": true, "do": true,
	"else": true, "f32": true, "false": true, "final": true, "fn": true,
	"for": true, "i32": true, "if": true, "implements": true,
	"instance": true, "interface": true, "let": true, "loop": true,
	"mat2x2": true, "mat2x3": true, "mat2x4": true,
	"mat3x2": true, "mat3x3": true, "mat3x4": true,
	"mat4x2": true, "mat4x3": true, "mat4x4": true,
	"namespace": true, "override": true, "ptr": true, "requires": true,
	"return": true, "struct": true, "switch": true, "true": true,
	"u32": true, "var": true, "vec2": true, "vec3": true, "vec4": true,
	"while": true, "with": true,
}

// validateOverrideNumber reports whether v is representable as typ.
func validateOverrideNumber(name string, typ OverrideType, v float64) error {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return fmt.Errorf("shadergraph: override %q value must be finite", name)
	}
	switch normalizedType(typ) {
	case OverrideBool:
		if v != 0 && v != 1 {
			return fmt.Errorf("shadergraph: override %q bool value %v must be 0 or 1", name, v)
		}
	case OverrideU32:
		if v < 0 || v > 4294967295 || math.Trunc(v) != v {
			return fmt.Errorf("shadergraph: override %q u32 value %v out of range", name, v)
		}
	case OverrideI32:
		if v < -2147483648 || v > 2147483647 || math.Trunc(v) != v {
			return fmt.Errorf("shadergraph: override %q i32 value %v out of range", name, v)
		}
	default:
		if math.Abs(v) > math.MaxFloat32 {
			return fmt.Errorf("shadergraph: override %q f32 value %v out of range", name, v)
		}
	}
	return nil
}

func isWGSLIdent(s string) bool {
	if s == "" || wgslReservedIdents[s] {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isAlpha {
			return false
		}
		if !isAlpha && !isDigit {
			return false
		}
	}
	return true
}

func normalizedStage(stage OverrideStage) OverrideStage {
	if stage == "" {
		return StageFragment
	}
	return stage
}

func normalizedType(typ OverrideType) OverrideType {
	if typ == "" {
		return OverrideF32
	}
	return typ
}

func stageMatches(specStage, targetStage OverrideStage) bool {
	s := normalizedStage(specStage)
	t := normalizedStage(targetStage)
	if s == StageBoth && (t == StageFragment || t == StageVertex) {
		return true
	}
	return s == t
}

func normalizeOverrideNumber(typ OverrideType, v float64) float64 {
	switch normalizedType(typ) {
	case OverrideBool:
		if v != 0 {
			return 1
		}
		return 0
	case OverrideU32:
		if v < 0 {
			return 0
		}
		return math.Trunc(v)
	case OverrideI32:
		return math.Trunc(v)
	default:
		return v
	}
}

func formatWGSLOverrideLiteral(typ OverrideType, v float64) string {
	n := normalizeOverrideNumber(typ, v)
	switch normalizedType(typ) {
	case OverrideBool:
		if n != 0 {
			return "true"
		}
		return "false"
	case OverrideU32:
		return strconv.FormatUint(uint64(n), 10) + "u"
	case OverrideI32:
		return strconv.FormatInt(int64(n), 10)
	default:
		lit := strconv.FormatFloat(n, 'g', -1, 64)
		if !strings.ContainsAny(lit, ".eE") {
			lit += ".0"
		}
		return lit
	}
}

// EmitWGSLOverrides deterministically renders WGSL `override` declarations
// for every spec targeting stage (sorted by identifier name).
func EmitWGSLOverrides(specs []OverrideSpec, stage OverrideStage) (string, error) {
	if err := ValidateOverrideSpecs(specs); err != nil {
		return "", err
	}
	matching := make([]OverrideSpec, 0, len(specs))
	for _, spec := range specs {
		if stageMatches(spec.Stage, stage) {
			matching = append(matching, spec)
		}
	}
	if len(matching) == 0 {
		return "", nil
	}
	slices.SortFunc(matching, func(a, b OverrideSpec) int {
		return strings.Compare(strings.TrimSpace(a.Name), strings.TrimSpace(b.Name))
	})
	var b strings.Builder
	for _, spec := range matching {
		name := strings.TrimSpace(spec.Name)
		typ := normalizedType(spec.Type)
		if spec.ID != nil {
			fmt.Fprintf(&b, "@id(%d) ", *spec.ID)
		}
		fmt.Fprintf(&b, "override %s: %s = %s;\n", name, typ, formatWGSLOverrideLiteral(typ, spec.Default))
	}
	return b.String(), nil
}

// StageConstants resolves a WebGPU GPUProgrammableStage.constants map for the
// given stage by combining OverrideSpec defaults/values with optional overrides.
func StageConstants(specs []OverrideSpec, stage OverrideStage, values map[string]any) (map[string]float64, error) {
	if err := ValidateOverrideSpecs(specs); err != nil {
		return nil, err
	}
	out := make(map[string]float64)
	for _, spec := range specs {
		if !stageMatches(spec.Stage, stage) {
			continue
		}
		name := strings.TrimSpace(spec.Name)
		val := spec.Default
		if spec.Value != nil {
			val = *spec.Value
		}
		if raw, exists := values[name]; exists {
			parsed, err := coerceConstantValue(name, raw)
			if err != nil {
				return nil, err
			}
			if err := validateOverrideNumber(name, spec.Type, parsed); err != nil {
				return nil, err
			}
			val = parsed
		}
		key := name
		if spec.ID != nil {
			key = strconv.FormatUint(uint64(*spec.ID), 10)
		}
		out[key] = normalizeOverrideNumber(spec.Type, val)
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

func coerceConstantValue(name string, raw any) (float64, error) {
	switch v := raw.(type) {
	case bool:
		if v {
			return 1, nil
		}
		return 0, nil
	case int:
		return float64(v), nil
	case int32:
		return float64(v), nil
	case int64:
		return float64(v), nil
	case uint:
		return float64(v), nil
	case uint32:
		return float64(v), nil
	case uint64:
		return float64(v), nil
	case float32:
		f := float64(v)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, fmt.Errorf("shadergraph: override %q constant must be finite", name)
		}
		return f, nil
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return 0, fmt.Errorf("shadergraph: override %q constant must be finite", name)
		}
		return v, nil
	default:
		return 0, fmt.Errorf("shadergraph: override %q has unsupported constant type %T", name, raw)
	}
}

// ReplaceRegion replaces the exact slice bounded by [beginMarker, endMarker]
// (inclusive of both markers). It avoids multi-line regex backtracking.
func ReplaceRegion(source, beginMarker, endMarker, replacement string) (string, bool, error) {
	beginIdx := strings.Index(source, beginMarker)
	endIdx := strings.Index(source, endMarker)
	if beginIdx < 0 && endIdx < 0 {
		return source, false, nil
	}
	if beginIdx < 0 || endIdx < 0 || endIdx < beginIdx {
		return "", false, fmt.Errorf("shadergraph: malformed markers %q .. %q", beginMarker, endMarker)
	}
	endStop := endIdx + len(endMarker)
	return source[:beginIdx] + replacement + source[endStop:], true, nil
}

// ReplaceAnchorBounds replaces the exact slice starting at the line containing
// startAnchor up to the start of endAnchor (excluding endAnchor).
func ReplaceAnchorBounds(source, startAnchor, endAnchor, replacement string) (string, bool) {
	startIdx := strings.Index(source, startAnchor)
	if startIdx < 0 {
		return source, false
	}
	lineStart := strings.LastIndex(source[:startIdx], "\n")
	if lineStart < 0 {
		lineStart = 0
	} else {
		lineStart++
	}
	endIdx := strings.Index(source[startIdx:], endAnchor)
	if endIdx < 0 {
		return source, false
	}
	endAbs := startIdx + endIdx
	endLineStart := strings.LastIndex(source[:endAbs], "\n")
	if endLineStart < 0 {
		endLineStart = endAbs
	} else {
		endLineStart++
	}
	if endLineStart < lineStart {
		endLineStart = endAbs
	}
	return source[:lineStart] + replacement + source[endLineStart:], true
}

// InsertAtHook replaces marker with snippet, returning the updated source and
// whether the marker existed.
func InsertAtHook(source, marker, snippet string) (string, bool) {
	idx := strings.Index(source, marker)
	if idx < 0 {
		return source, false
	}
	return source[:idx] + snippet + source[idx+len(marker):], true
}

// HookComposition describes structured code insertions for ABI v3 shaders.
type HookComposition struct {
	Overrides       string
	Decls           string
	Derivatives     string
	MaterialBlock   string
	NormalBlock     string
	SurfaceOverride string
	DisplaceDecls   string
	DisplaceBlock   string
}

// ComposeWGSLFragment composes a WGSL PBR fragment template with structured
// ABI v3 hooks, falling back to exact bounded legacy anchors when markers are
// absent.
func ComposeWGSLFragment(template string, comp HookComposition) (string, error) {
	out := template
	if comp.Overrides != "" {
		if next, ok := InsertAtHook(out, MarkerFragOverrides, comp.Overrides); ok {
			out = next
		} else if idx := strings.Index(out, "fn gosxPBRColor(in: VertexOutput) -> vec4f {"); idx >= 0 {
			out = out[:idx] + ensureTrailingNewline(comp.Overrides) + out[idx:]
		}
	}
	if comp.Decls != "" {
		if next, ok := InsertAtHook(out, MarkerFragDecls, comp.Decls); ok {
			out = next
		} else if idx := strings.Index(out, "fn gosxPBRColor(in: VertexOutput) -> vec4f {"); idx >= 0 {
			out = out[:idx] + ensureTrailingNewline(comp.Decls) + out[idx:]
		} else {
			return "", fmt.Errorf("shadergraph: WGSL fragment missing decls anchor")
		}
	}
	if comp.Derivatives != "" {
		if next, ok := InsertAtHook(out, MarkerFragDerivatives, comp.Derivatives); ok {
			out = next
		} else {
			const fnAnchor = "fn gosxPBRColor(in: VertexOutput) -> vec4f {"
			idx := strings.Index(out, fnAnchor)
			if idx < 0 {
				return "", fmt.Errorf("shadergraph: WGSL fragment missing derivatives anchor")
			}
			pos := idx + len(fnAnchor)
			out = out[:pos] + "\n" + strings.TrimRight(comp.Derivatives, "\n") + out[pos:]
		}
	}
	if comp.MaterialBlock != "" {
		next, ok, err := ReplaceRegion(out, MarkerFragMaterialBegin, MarkerFragMaterialEnd, comp.MaterialBlock)
		if err != nil {
			return "", err
		}
		if ok {
			out = next
		} else {
			var replaced bool
			out, replaced = ReplaceAnchorBounds(out, "var albedo = material.albedo;", "if (material.unlit != 0u) {", ensureTrailingNewline(comp.MaterialBlock))
			if !replaced {
				return "", fmt.Errorf("shadergraph: WGSL fragment missing material anchor")
			}
		}
	}
	if comp.NormalBlock != "" {
		next, ok, err := ReplaceRegion(out, MarkerFragNormalBegin, MarkerFragNormalEnd, comp.NormalBlock)
		if err != nil {
			return "", err
		}
		if ok {
			out = next
		} else {
			var replaced bool
			out, replaced = ReplaceAnchorBounds(out, "var N = normalize(in.normal);", "let V = normalize(frame.cameraPos - in.worldPos);", ensureTrailingNewline(comp.NormalBlock))
			if !replaced {
				return "", fmt.Errorf("shadergraph: WGSL fragment missing normal anchor")
			}
		}
	}
	if comp.SurfaceOverride != "" {
		if next, ok := InsertAtHook(out, MarkerFragSurfaceOverride, comp.SurfaceOverride); ok {
			out = next
		} else {
			const vAnchor = "    let V = normalize(frame.cameraPos - in.worldPos);"
			idx := strings.Index(out, vAnchor)
			if idx < 0 {
				return "", fmt.Errorf("shadergraph: WGSL fragment missing surface-override anchor")
			}
			out = out[:idx] + ensureTrailingNewline(comp.SurfaceOverride) + out[idx:]
		}
	}
	return out, nil
}

// ComposeGLSLFragment composes a GLSL ES 3.00 PBR fragment template with
// structured ABI v3 hooks, falling back to exact bounded legacy anchors.
func ComposeGLSLFragment(template string, comp HookComposition) (string, error) {
	if comp.Derivatives != "" {
		return "", fmt.Errorf("shadergraph: GLSL fragment derivatives hook is unsupported")
	}
	if comp.SurfaceOverride != "" {
		return "", fmt.Errorf("shadergraph: GLSL fragment surface-override hook is unsupported")
	}
	out := template
	if comp.Decls != "" {
		if next, ok := InsertAtHook(out, MarkerFragDecls, comp.Decls); ok {
			out = next
		} else if idx := strings.Index(out, "void main() {"); idx >= 0 {
			out = out[:idx] + ensureTrailingNewline(comp.Decls) + out[idx:]
		} else {
			return "", fmt.Errorf("shadergraph: GLSL fragment missing decls anchor")
		}
	}
	if comp.MaterialBlock != "" {
		next, ok, err := ReplaceRegion(out, MarkerFragMaterialBegin, MarkerFragMaterialEnd, comp.MaterialBlock)
		if err != nil {
			return "", err
		}
		if ok {
			out = next
		} else {
			var replaced bool
			out, replaced = ReplaceAnchorBounds(out, "vec3 albedo = u_albedo;", "if (u_unlit) {", ensureTrailingNewline(comp.MaterialBlock))
			if !replaced {
				return "", fmt.Errorf("shadergraph: GLSL fragment missing material anchor")
			}
		}
	}
	if comp.NormalBlock != "" {
		next, ok, err := ReplaceRegion(out, MarkerFragNormalBegin, MarkerFragNormalEnd, comp.NormalBlock)
		if err != nil {
			return "", err
		}
		if ok {
			out = next
		} else {
			var replaced bool
			out, replaced = ReplaceAnchorBounds(out, "vec3 N = normalize(v_normal);", "vec3 V = normalize(u_cameraPosition - v_worldPosition);", ensureTrailingNewline(comp.NormalBlock))
			if !replaced {
				return "", fmt.Errorf("shadergraph: GLSL fragment missing normal anchor")
			}
		}
	}
	return out, nil
}

func ensureTrailingNewline(s string) string {
	if s == "" || strings.HasSuffix(s, "\n") {
		return s
	}
	return s + "\n"
}

// SurfaceHookMetadata constructs deterministic ABI v3 metadata for
// shaderLayout.surface.
func SurfaceHookMetadata(base map[string]any, outputs []string, displace bool, overrides []OverrideSpec, stageConstants map[string]map[string]float64, hooks map[string]string) map[string]any {
	out := make(map[string]any, len(base)+6)
	if len(base) > 0 {
		keys := make([]string, 0, len(base))
		//gosx:allow map-range keys are sorted on the next line
		for k := range base {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			out[k] = base[k]
		}
	}
	out["abi"] = SurfaceABIv3
	out["version"] = SurfaceV3Version
	// Always a list: without one a renderer takes the record to have every lobe.
	out["outputs"] = append([]string{}, outputs...)
	if displace {
		out["displace"] = true
	}
	if len(overrides) > 0 {
		out["overrides"] = slices.Clone(overrides)
	}
	if len(stageConstants) > 0 {
		out["stageConstants"] = stageConstants
	}
	if len(hooks) > 0 {
		copied := make(map[string]string, len(hooks))
		keys := make([]string, 0, len(hooks))
		//gosx:allow map-range keys are sorted on the next line
		for k := range hooks {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			copied[k] = hooks[k]
		}
		out["hooks"] = copied
	}
	return out
}
