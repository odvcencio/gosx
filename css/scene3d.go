package css

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"unicode"
)

const (
	// Scene3DUniformCamera targets WebGPU camera uniforms (position, rotation, fov, near, far, target).
	Scene3DUniformCamera = "camera"
	// Scene3DUniformLighting targets WebGPU environment and light uniforms.
	Scene3DUniformLighting = "lighting"
	// Scene3DUniformShader targets custom Selena/WGSL shader uniforms.
	Scene3DUniformShader = "shader"
	// Scene3DUniformPostFX targets post-processing uniforms and scene-filter passes.
	Scene3DUniformPostFX = "postfx"
	// Scene3DUniformObject targets per-object material and transform properties.
	Scene3DUniformObject = "object"
)

// Scene3DUniformBinding is a compiled WebGPU uniform binding derived from a
// @scene3d rule or mirrored CSS custom property.
type Scene3DUniformBinding struct {
	Selector     string    `json:"selector"`
	BaseSelector string    `json:"baseSelector,omitempty"`
	Media        string    `json:"media,omitempty"`
	Conditions   []string  `json:"conditions,omitempty"`
	States       []string  `json:"states,omitempty"`
	Hover        bool      `json:"hover,omitempty"`
	Scroll       bool      `json:"scroll,omitempty"`
	Property     string    `json:"property"`
	CSSVar       string    `json:"cssVar,omitempty"`
	Target       string    `json:"target"`
	Uniform      string    `json:"uniform"`
	Value        string    `json:"value"`
	Numeric      float64   `json:"numeric,omitempty"`
	HasNumeric   bool      `json:"hasNumeric,omitempty"`
	Vector       []float64 `json:"vector,omitempty"`
}

// Scene3DStylesheet is the compiler-owned CSS subset extracted from @scene3d.
// Browser CSS never sees these rules; route lowering applies them to Scene3D
// props before the runtime manifest is emitted.
type Scene3DStylesheet struct {
	Rules       []Scene3DStyleRule
	Diagnostics []Scene3DDiagnostic
}

// Merge appends stylesheet rules while preserving cascade order.
func (s Scene3DStylesheet) Merge(next Scene3DStylesheet) Scene3DStylesheet {
	if len(next.Rules) == 0 && len(next.Diagnostics) == 0 {
		return s
	}
	out := Scene3DStylesheet{
		Rules:       make([]Scene3DStyleRule, 0, len(s.Rules)+len(next.Rules)),
		Diagnostics: make([]Scene3DDiagnostic, 0, len(s.Diagnostics)+len(next.Diagnostics)),
	}
	out.Rules = append(out.Rules, s.Rules...)
	out.Rules = append(out.Rules, next.Rules...)
	out.Diagnostics = append(out.Diagnostics, s.Diagnostics...)
	out.Diagnostics = append(out.Diagnostics, next.Diagnostics...)
	return out
}

// UniformBindings returns the compiled WebGPU camera, lighting, and custom
// shader uniform bindings declared across all @scene3d rules.
func (s Scene3DStylesheet) UniformBindings() []Scene3DUniformBinding {
	if len(s.Rules) == 0 {
		return nil
	}
	bindings := make([]Scene3DUniformBinding, 0, len(s.Rules)*2)
	for _, rule := range s.Rules {
		baseSelector, states, hover := parseScene3DSelectorStates(rule.Selector)
		for _, decl := range rule.Declarations {
			if binding, ok := compileScene3DUniformBinding(rule, baseSelector, states, hover, decl); ok {
				bindings = append(bindings, binding)
			}
		}
	}
	return bindings
}

// MarshalBindingsJSON encodes the compiled uniform bindings as JSON for
// embedding into Scene3D runtime props.
func (s Scene3DStylesheet) MarshalBindingsJSON() (json.RawMessage, error) {
	bindings := s.UniformBindings()
	if len(bindings) == 0 {
		return json.RawMessage("[]"), nil
	}
	return json.Marshal(bindings)
}

// Scene3DStyleRule is one selector/declaration block inside @scene3d.
type Scene3DStyleRule struct {
	Selector     string
	BaseSelector string
	Media        string
	Conditions   []string
	States       []string
	Declarations []Scene3DDeclaration
}

// Scene3DDiagnostic reports an unsupported or malformed @scene3d construct.
// Start and End are byte offsets into the original CSS source (End exclusive).
type Scene3DDiagnostic struct {
	Message string
	Start   int
	End     int
}

// Scene3DDeclaration is one property/value pair inside a Scene3D style rule.
type Scene3DDeclaration struct {
	Name  string
	Value string
}

// ExtractScene3DStyles removes @scene3d blocks from browser CSS and returns the
// parsed Scene3D stylesheet. The parser intentionally accepts a small CSS-like
// subset: selector blocks with declarations, plus nested grouping at-rules whose
// children are flattened for the compiler while preserving @media conditions.
func ExtractScene3DStyles(source string) (string, Scene3DStylesheet) {
	var out strings.Builder
	var sheet Scene3DStylesheet
	for pos := 0; pos < len(source); {
		idx := findScene3DAtRule(source, pos)
		if idx < 0 {
			out.WriteString(source[pos:])
			break
		}
		brace := skipScene3DSpaces(source, idx+len("@scene3d"))
		if brace >= len(source) || source[brace] != '{' {
			sheet.Diagnostics = append(sheet.Diagnostics, Scene3DDiagnostic{
				Message: "malformed @scene3d block: expected '{'",
				Start:   idx,
				End:     idx + len("@scene3d"),
			})
			out.WriteString(source[pos : idx+len("@scene3d")])
			pos = idx + len("@scene3d")
			continue
		}
		end := findScene3DMatchingBrace(source, brace)
		if end < 0 {
			sheet.Diagnostics = append(sheet.Diagnostics, Scene3DDiagnostic{
				Message: "malformed @scene3d block: missing closing '}'",
				Start:   idx,
				End:     len(source),
			})
			out.WriteString(source[pos:])
			break
		}
		out.WriteString(source[pos:idx])
		sheet.Rules = append(sheet.Rules, parseScene3DRulesWithContext(source[brace+1:end], "", nil, brace+1, &sheet.Diagnostics)...)
		pos = end + 1
	}
	return MirrorScene3DNativeProperties(out.String()), sheet
}

// ExtractScene3DUniformBindings removes @scene3d blocks, mirrors native v2
// properties for browser CSS, and returns both the stylesheet and its compiled
// WebGPU uniform bindings.
func ExtractScene3DUniformBindings(source string) (string, Scene3DStylesheet, []Scene3DUniformBinding) {
	cssText, sheet := ExtractScene3DStyles(source)
	return cssText, sheet, sheet.UniformBindings()
}

var mirroredScene3DProperties = []string{
	"scene-filter",
	"scene-cam-x",
	"scene-cam-y",
	"scene-cam-z",
	"scene-cam-fov",
	"scene-cam-near",
	"scene-cam-far",
	"scene-cam-rot-x",
	"scene-cam-rot-y",
	"scene-cam-rot-z",
	"scene-cam-target-x",
	"scene-cam-target-y",
	"scene-cam-target-z",
	"scene-exposure",
	"scene-ambient-color",
	"scene-ambient-intensity",
	"scene-sky-color",
	"scene-sky-intensity",
	"scene-ground-color",
	"scene-ground-intensity",
	"scene-fog-color",
	"scene-fog-density",
	"scene-sun-dir",
	"scene-sun-color",
	"scene-sun-intensity",
	"scene-light-color",
	"scene-light-intensity",
	"scene-scroll",
}

// MirrorScene3DNativeProperties keeps author-facing Scene3D CSS property names
// usable in browser CSS by lowering them to custom properties the runtime can
// read through getComputedStyle. Unknown non-custom properties are otherwise
// dropped by the browser cascade.
func MirrorScene3DNativeProperties(source string) string {
	var out strings.Builder
	for pos := 0; pos < len(source); {
		if strings.HasPrefix(source[pos:], "/*") {
			end := findScene3DCommentEnd(source, pos)
			out.WriteString(source[pos:end])
			pos = end
			continue
		}
		if source[pos] == '"' || source[pos] == '\'' {
			end := findScene3DStringEnd(source, pos)
			out.WriteString(source[pos:end])
			pos = end
			continue
		}
		matched := ""
		for _, name := range mirroredScene3DProperties {
			if scene3DPropertyAt(source, pos, name) {
				matched = name
				break
			}
		}
		if matched != "" {
			out.WriteString("--")
			out.WriteString(strings.ToLower(matched))
			pos += len(matched)
			continue
		}
		out.WriteByte(source[pos])
		pos++
	}
	return out.String()
}

func scene3DPropertyAt(source string, pos int, name string) bool {
	if pos+len(name) > len(source) || !strings.EqualFold(source[pos:pos+len(name)], name) {
		return false
	}
	if pos > 0 {
		prev := pos - 1
		for {
			for prev >= 0 && isScene3DSpace(rune(source[prev])) {
				prev--
			}
			if prev >= 1 && source[prev] == '/' && source[prev-1] == '*' {
				start := strings.LastIndex(source[:prev-1], "/*")
				if start < 0 {
					return false
				}
				prev = start - 1
				continue
			}
			break
		}
		if prev >= 0 && source[prev] != '{' && source[prev] != ';' {
			return false
		}
	}
	next := skipScene3DTrivia(source, pos+len(name))
	return next < len(source) && source[next] == ':'
}

func findScene3DAtRule(source string, start int) int {
	for pos := start; pos < len(source); pos++ {
		if strings.HasPrefix(source[pos:], "/*") {
			pos = findScene3DCommentEnd(source, pos) - 1
			continue
		}
		if source[pos] == '"' || source[pos] == '\'' {
			pos = findScene3DStringEnd(source, pos) - 1
			continue
		}
		if source[pos] != '@' || pos+len("@scene3d") > len(source) {
			continue
		}
		if !strings.EqualFold(source[pos:pos+len("@scene3d")], "@scene3d") {
			continue
		}
		next := pos + len("@scene3d")
		if next >= len(source) || source[next] == '{' || isScene3DSpace(rune(source[next])) {
			return pos
		}
	}
	return -1
}

func parseScene3DRules(body string) []Scene3DStyleRule {
	return parseScene3DRulesWithMedia(body, "")
}

func parseScene3DRulesWithMedia(body, media string) []Scene3DStyleRule {
	return parseScene3DRulesWithContext(body, media, nil, 0, nil)
}

func parseScene3DRulesWithContext(body, media string, conditions []string, sourceOffset int, diagnostics *[]Scene3DDiagnostic) []Scene3DStyleRule {
	rules := []Scene3DStyleRule{}
	for pos := 0; pos < len(body); {
		pos = skipScene3DTrivia(body, pos)
		if pos >= len(body) {
			break
		}
		boundary := findScene3DBlockBoundary(body, pos)
		if boundary < 0 {
			if strings.TrimSpace(stripScene3DComments(body[pos:])) != "" {
				appendScene3DDiagnostic(diagnostics, Scene3DDiagnostic{
					Message: "malformed @scene3d rule: expected a block",
					Start:   sourceOffset + pos,
					End:     sourceOffset + len(body),
				})
			}
			break
		}
		if body[boundary] == ';' {
			pos = boundary + 1
			continue
		}
		end := findScene3DMatchingBrace(body, boundary)
		if end < 0 {
			appendScene3DDiagnostic(diagnostics, Scene3DDiagnostic{
				Message: "malformed @scene3d rule: missing closing '}'",
				Start:   sourceOffset + pos,
				End:     sourceOffset + len(body),
			})
			break
		}
		selector := strings.TrimSpace(body[pos:boundary])
		block := body[boundary+1 : end]
		if strings.HasPrefix(selector, "@") {
			if len(strings.Fields(selector)) == 0 {
				appendScene3DDiagnostic(diagnostics, Scene3DDiagnostic{
					Message: "malformed @scene3d grouping rule",
					Start:   sourceOffset + pos,
					End:     sourceOffset + boundary,
				})
				pos = end + 1
				continue
			}
			if strings.HasPrefix(strings.ToLower(selector), "@media") && (len(selector) == len("@media") || isScene3DSpace(rune(selector[len("@media")]))) {
				nestedMedia := extractScene3DMediaQuery(selector)
				if nestedMedia == "" {
					appendScene3DDiagnostic(diagnostics, Scene3DDiagnostic{
						Message: "malformed @scene3d @media condition",
						Start:   sourceOffset + pos,
						End:     sourceOffset + boundary,
					})
				}
				combinedMedia := joinScene3DMediaQueries(media, nestedMedia)
				rules = append(rules, parseScene3DRulesWithContext(block, combinedMedia, conditions, sourceOffset+boundary+1, diagnostics)...)
			} else {
				// Keep grouping headers verbatim so supports/container conditions
				// survive flattening into compiler-owned rules and runtime bindings.
				nestedConditions := append(append([]string(nil), conditions...), selector)
				rules = append(rules, parseScene3DRulesWithContext(block, media, nestedConditions, sourceOffset+boundary+1, diagnostics)...)
			}
		} else if declarations := parseScene3DDeclarationsWithDiagnostics(block, sourceOffset+boundary+1, diagnostics); selector != "" && len(declarations) > 0 {
			baseSelector, states, _ := parseScene3DSelectorStates(selector)
			rules = append(rules, Scene3DStyleRule{
				Selector:     selector,
				BaseSelector: baseSelector,
				Media:        media,
				Conditions:   append([]string(nil), conditions...),
				States:       states,
				Declarations: declarations,
			})
		} else if selector == "" {
			appendScene3DDiagnostic(diagnostics, Scene3DDiagnostic{
				Message: "malformed @scene3d rule: missing selector",
				Start:   sourceOffset + pos,
				End:     sourceOffset + boundary,
			})
		}
		pos = end + 1
	}
	return rules
}

func appendScene3DDiagnostic(target *[]Scene3DDiagnostic, diagnostic Scene3DDiagnostic) {
	if target != nil {
		*target = append(*target, diagnostic)
	}
}

func extractScene3DMediaQuery(atRuleHeader string) string {
	trimmed := strings.TrimSpace(atRuleHeader)
	if len(trimmed) < len("@media") || !strings.EqualFold(trimmed[:len("@media")], "@media") {
		return ""
	}
	return strings.TrimSpace(trimmed[len("@media"):])
}

func joinScene3DMediaQueries(outer, inner string) string {
	switch {
	case outer == "":
		return inner
	case inner == "":
		return outer
	default:
		return outer + " and " + inner
	}
}

func parseScene3DSelectorStates(selector string) (base string, states []string, hover bool) {
	trimmed := strings.TrimSpace(selector)
	base = trimmed
	for _, state := range []string{"hover", "focus-within", "focus-visible", "focus", "active"} {
		token := ":" + state
		if strings.Contains(trimmed, token) {
			states = append(states, state)
			if state == "hover" {
				hover = true
			}
			base = strings.ReplaceAll(base, token, "")
		}
	}
	base = strings.TrimSpace(base)
	return base, states, hover
}

func compileScene3DUniformBinding(rule Scene3DStyleRule, baseSelector string, states []string, hover bool, decl Scene3DDeclaration) (Scene3DUniformBinding, bool) {
	target, uniform, cssVar := classifyScene3DDeclaration(decl.Name)
	if target == "" || uniform == "" {
		return Scene3DUniformBinding{}, false
	}
	scroll := strings.Contains(strings.ToLower(decl.Value), "scroll(") ||
		strings.Contains(strings.ToLower(decl.Value), "--scene-scroll") ||
		decl.Name == "scene-scroll" || decl.Name == "--scene-scroll"
	bindingStates := append([]string(nil), states...)
	if scroll {
		bindingStates = append(bindingStates, "scroll")
	}
	num, hasNum, vec := parseScene3DBindingValue(decl.Value)
	return Scene3DUniformBinding{
		Selector:     rule.Selector,
		BaseSelector: baseSelector,
		Media:        rule.Media,
		Conditions:   append([]string(nil), rule.Conditions...),
		States:       bindingStates,
		Hover:        hover,
		Scroll:       scroll,
		Property:     decl.Name,
		CSSVar:       cssVar,
		Target:       target,
		Uniform:      uniform,
		Value:        decl.Value,
		Numeric:      num,
		HasNumeric:   hasNum,
		Vector:       vec,
	}, true
}

func classifyScene3DDeclaration(name string) (target, uniform, cssVar string) {
	prop := strings.ToLower(strings.TrimSpace(name))
	if prop == "" {
		return "", "", ""
	}
	if strings.HasPrefix(prop, "--") {
		cssVar = prop
	}
	switch prop {
	case "camera-x", "--scene-cam-x", "--scene-camera-x":
		return Scene3DUniformCamera, "x", firstNonEmptyString(cssVar, "--scene-cam-x")
	case "camera-y", "--scene-cam-y", "--scene-camera-y":
		return Scene3DUniformCamera, "y", firstNonEmptyString(cssVar, "--scene-cam-y")
	case "camera-z", "--scene-cam-z", "--scene-camera-z":
		return Scene3DUniformCamera, "z", firstNonEmptyString(cssVar, "--scene-cam-z")
	case "camera-fov", "--scene-cam-fov", "--scene-camera-fov":
		return Scene3DUniformCamera, "fov", firstNonEmptyString(cssVar, "--scene-cam-fov")
	case "camera-near", "--scene-cam-near", "--scene-camera-near":
		return Scene3DUniformCamera, "near", firstNonEmptyString(cssVar, "--scene-cam-near")
	case "camera-far", "--scene-cam-far", "--scene-camera-far":
		return Scene3DUniformCamera, "far", firstNonEmptyString(cssVar, "--scene-cam-far")
	case "camera-rot-x", "camera-rotation-x", "--scene-cam-rot-x":
		return Scene3DUniformCamera, "rotationX", firstNonEmptyString(cssVar, "--scene-cam-rot-x")
	case "camera-rot-y", "camera-rotation-y", "--scene-cam-rot-y":
		return Scene3DUniformCamera, "rotationY", firstNonEmptyString(cssVar, "--scene-cam-rot-y")
	case "camera-rot-z", "camera-rotation-z", "--scene-cam-rot-z":
		return Scene3DUniformCamera, "rotationZ", firstNonEmptyString(cssVar, "--scene-cam-rot-z")
	case "camera-target-x", "--scene-cam-target-x":
		return Scene3DUniformCamera, "targetX", firstNonEmptyString(cssVar, "--scene-cam-target-x")
	case "camera-target-y", "--scene-cam-target-y":
		return Scene3DUniformCamera, "targetY", firstNonEmptyString(cssVar, "--scene-cam-target-y")
	case "camera-target-z", "--scene-cam-target-z":
		return Scene3DUniformCamera, "targetZ", firstNonEmptyString(cssVar, "--scene-cam-target-z")
	case "environment-ambient-color", "scene-ambient-color", "--scene-ambient-color":
		return Scene3DUniformLighting, "ambientColor", firstNonEmptyString(cssVar, "--scene-ambient-color")
	case "environment-ambient-intensity", "scene-ambient-intensity", "--scene-ambient-intensity":
		return Scene3DUniformLighting, "ambientIntensity", firstNonEmptyString(cssVar, "--scene-ambient-intensity")
	case "environment-sky-color", "--scene-sky-color":
		return Scene3DUniformLighting, "skyColor", firstNonEmptyString(cssVar, "--scene-sky-color")
	case "environment-sky-intensity", "--scene-sky-intensity":
		return Scene3DUniformLighting, "skyIntensity", firstNonEmptyString(cssVar, "--scene-sky-intensity")
	case "environment-ground-color", "--scene-ground-color":
		return Scene3DUniformLighting, "groundColor", firstNonEmptyString(cssVar, "--scene-ground-color")
	case "environment-ground-intensity", "--scene-ground-intensity":
		return Scene3DUniformLighting, "groundIntensity", firstNonEmptyString(cssVar, "--scene-ground-intensity")
	case "environment-fog-color", "scene-fog-color", "--scene-fog-color":
		return Scene3DUniformLighting, "fogColor", firstNonEmptyString(cssVar, "--scene-fog-color")
	case "environment-fog-density", "scene-fog-density", "--scene-fog-density":
		return Scene3DUniformLighting, "fogDensity", firstNonEmptyString(cssVar, "--scene-fog-density")
	case "environment-exposure", "scene-exposure", "--scene-exposure":
		return Scene3DUniformLighting, "exposure", firstNonEmptyString(cssVar, "--scene-exposure")
	case "sun-color", "scene-sun-color", "--sun-color", "--scene-sun-color":
		return Scene3DUniformLighting, "sunColor", firstNonEmptyString(cssVar, "--scene-sun-color")
	case "sun-intensity", "scene-sun-intensity", "--sun-intensity", "--scene-sun-intensity":
		return Scene3DUniformLighting, "sunIntensity", firstNonEmptyString(cssVar, "--scene-sun-intensity")
	case "sun-dir", "sun-direction", "--scene-sun-dir":
		return Scene3DUniformLighting, "sunDirection", firstNonEmptyString(cssVar, "--scene-sun-dir")
	case "light-color", "--light-color", "--scene-light-color":
		return Scene3DUniformLighting, "lightColor", firstNonEmptyString(cssVar, "--scene-light-color")
	case "light-intensity", "--light-intensity", "--scene-light-intensity":
		return Scene3DUniformLighting, "lightIntensity", firstNonEmptyString(cssVar, "--scene-light-intensity")
	case "scene-filter", "--scene-filter":
		return Scene3DUniformPostFX, "sceneFilter", "--scene-filter"
	case "scene-scroll", "--scene-scroll":
		return Scene3DUniformShader, "scroll", "--scene-scroll"
	}
	if strings.HasPrefix(prop, "postfx-") {
		return Scene3DUniformPostFX, kebabToCamel(prop), ""
	}
	for _, prefix := range []string{"shader-uniform-", "uniform-", "--scene-uniform-", "--scene-shader-"} {
		if strings.HasPrefix(prop, prefix) {
			rawName := strings.TrimPrefix(prop, prefix)
			if rawName == "" {
				return "", "", ""
			}
			varName := cssVar
			if varName == "" {
				varName = "--scene-uniform-" + rawName
			}
			return Scene3DUniformShader, kebabToCamel(rawName), varName
		}
	}
	if strings.HasPrefix(prop, "--") {
		return Scene3DUniformShader, kebabToCamel(strings.TrimPrefix(prop, "--")), prop
	}
	return Scene3DUniformObject, kebabToCamel(prop), ""
}

func firstNonEmptyString(primary, fallback string) string {
	if primary != "" {
		return primary
	}
	return fallback
}

func kebabToCamel(raw string) string {
	parts := strings.Split(strings.Trim(raw, "-"), "-")
	var b strings.Builder
	for i, part := range parts {
		if part == "" {
			continue
		}
		if b.Len() == 0 {
			b.WriteString(strings.ToLower(part))
			continue
		}
		runes := []rune(strings.ToLower(part))
		runes[0] = unicode.ToUpper(runes[0])
		b.WriteString(string(runes))
		_ = i
	}
	return b.String()
}

func parseScene3DBindingValue(raw string) (float64, bool, []float64) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false, nil
	}
	if vec, ok := parseScene3DHexColor(trimmed); ok {
		return 0, false, vec
	}
	if num, ok := parseScene3DNumberLiteral(trimmed); ok {
		return num, true, nil
	}
	cleaned := strings.NewReplacer(",", " ", "(", " ", ")", " ").Replace(trimmed)
	fields := strings.Fields(cleaned)
	if len(fields) >= 2 && len(fields) <= 4 {
		vec := make([]float64, 0, len(fields))
		for _, field := range fields {
			num, ok := parseScene3DNumberLiteral(field)
			if !ok {
				return 0, false, nil
			}
			vec = append(vec, num)
		}
		return 0, false, vec
	}
	return 0, false, nil
}

func parseScene3DNumberLiteral(raw string) (float64, bool) {
	trimmed := strings.TrimSpace(strings.ToLower(raw))
	scale := 1.0
	switch {
	case strings.HasSuffix(trimmed, "deg"):
		trimmed = strings.TrimSuffix(trimmed, "deg")
	case strings.HasSuffix(trimmed, "rad"):
		trimmed = strings.TrimSuffix(trimmed, "rad")
	case strings.HasSuffix(trimmed, "px"):
		trimmed = strings.TrimSuffix(trimmed, "px")
	case strings.HasSuffix(trimmed, "%"):
		trimmed = strings.TrimSuffix(trimmed, "%")
		scale = 0.01
	}
	num, err := strconv.ParseFloat(strings.TrimSpace(trimmed), 64)
	if err != nil || math.IsNaN(num) || math.IsInf(num, 0) {
		return 0, false
	}
	return num * scale, true
}

func parseScene3DHexColor(raw string) ([]float64, bool) {
	if !strings.HasPrefix(raw, "#") {
		return nil, false
	}
	hex := raw[1:]
	switch len(hex) {
	case 3:
		r, err1 := strconv.ParseUint(strings.Repeat(hex[0:1], 2), 16, 8)
		g, err2 := strconv.ParseUint(strings.Repeat(hex[1:2], 2), 16, 8)
		b, err3 := strconv.ParseUint(strings.Repeat(hex[2:3], 2), 16, 8)
		if err1 == nil && err2 == nil && err3 == nil {
			return []float64{float64(r) / 255.0, float64(g) / 255.0, float64(b) / 255.0}, true
		}
	case 6:
		r, err1 := strconv.ParseUint(hex[0:2], 16, 8)
		g, err2 := strconv.ParseUint(hex[2:4], 16, 8)
		b, err3 := strconv.ParseUint(hex[4:6], 16, 8)
		if err1 == nil && err2 == nil && err3 == nil {
			return []float64{float64(r) / 255.0, float64(g) / 255.0, float64(b) / 255.0}, true
		}
	case 8:
		r, err1 := strconv.ParseUint(hex[0:2], 16, 8)
		g, err2 := strconv.ParseUint(hex[2:4], 16, 8)
		b, err3 := strconv.ParseUint(hex[4:6], 16, 8)
		a, err4 := strconv.ParseUint(hex[6:8], 16, 8)
		if err1 == nil && err2 == nil && err3 == nil && err4 == nil {
			return []float64{float64(r) / 255.0, float64(g) / 255.0, float64(b) / 255.0, float64(a) / 255.0}, true
		}
	}
	return nil, false
}

func parseScene3DDeclarations(block string) []Scene3DDeclaration {
	return parseScene3DDeclarationsWithDiagnostics(block, 0, nil)
}

func parseScene3DDeclarationsWithDiagnostics(block string, sourceOffset int, diagnostics *[]Scene3DDiagnostic) []Scene3DDeclaration {
	out := []Scene3DDeclaration{}
	start := 0
	for pos := 0; pos <= len(block); pos++ {
		if pos < len(block) {
			if strings.HasPrefix(block[pos:], "/*") {
				pos = findScene3DCommentEnd(block, pos) - 1
				continue
			}
			if block[pos] == '"' || block[pos] == '\'' {
				pos = findScene3DStringEnd(block, pos) - 1
				continue
			}
			if block[pos] != ';' {
				continue
			}
		}
		raw := block[start:pos]
		clean := strings.TrimSpace(stripScene3DComments(raw))
		if clean != "" {
			leading := len(raw) - len(strings.TrimLeft(raw, " \t\r\n"))
			trailing := len(raw) - len(strings.TrimRight(raw, " \t\r\n"))
			span := Scene3DDiagnostic{Start: sourceOffset + start + leading, End: sourceOffset + pos - trailing}
			declaration, ok := parseScene3DDeclaration(raw)
			if !ok {
				span.Message = "malformed @scene3d declaration"
				appendScene3DDiagnostic(diagnostics, span)
			} else if !validScene3DPropertyName(declaration.Name) {
				span.Message = "malformed @scene3d property name " + declaration.Name
				appendScene3DDiagnostic(diagnostics, span)
			} else {
				if !strings.HasPrefix(declaration.Name, "--") && !knownScene3DProperty(declaration.Name) {
					span.Message = "unknown @scene3d property " + declaration.Name
					appendScene3DDiagnostic(diagnostics, span)
				}
				out = append(out, declaration)
			}
		}
		start = pos + 1
	}
	return out
}

func validScene3DPropertyName(name string) bool {
	if name == "" || name == "--" {
		return false
	}
	for i, r := range name {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '-' || r == '_' {
			if i == 0 && unicode.IsDigit(r) {
				return false
			}
			continue
		}
		return false
	}
	return true
}

func knownScene3DProperty(name string) bool {
	for _, exact := range []string{"color", "opacity", "visible", "visibility", "blend-mode", "wireframe", "cast-shadow", "receive-shadow"} {
		if name == exact {
			return true
		}
	}
	for _, prefix := range []string{
		"camera-", "environment-", "scene-", "postfx-", "shader-uniform-", "uniform-",
		"material-", "point-", "mesh-", "model-", "light-", "sun-", "fog-", "spin-",
		"transform-", "translate-", "rotate-", "rotation-", "position-", "scale-",
		"texture-", "shadow-", "geometry-", "vertex-", "fragment-", "normal-",
	} {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func parseScene3DDeclaration(source string) (Scene3DDeclaration, bool) {
	colon := findScene3DDeclarationColon(source)
	if colon < 0 {
		return Scene3DDeclaration{}, false
	}
	name := strings.ToLower(strings.TrimSpace(stripScene3DComments(source[:colon])))
	value := strings.TrimSpace(stripScene3DComments(source[colon+1:]))
	if strings.HasSuffix(strings.ToLower(value), "!important") {
		value = strings.TrimSpace(value[:len(value)-len("!important")])
	}
	if name == "" || value == "" {
		return Scene3DDeclaration{}, false
	}
	return Scene3DDeclaration{Name: name, Value: value}, true
}

// stripScene3DComments removes CSS comments (declaration trivia) while
// leaving quoted strings untouched.
func stripScene3DComments(source string) string {
	var out strings.Builder
	out.Grow(len(source))
	for pos := 0; pos < len(source); {
		if strings.HasPrefix(source[pos:], "/*") {
			pos = findScene3DCommentEnd(source, pos)
			continue
		}
		if source[pos] == '"' || source[pos] == '\'' {
			end := findScene3DStringEnd(source, pos)
			out.WriteString(source[pos:end])
			pos = end
			continue
		}
		out.WriteByte(source[pos])
		pos++
	}
	return out.String()
}

func findScene3DDeclarationColon(source string) int {
	for pos := 0; pos < len(source); pos++ {
		if strings.HasPrefix(source[pos:], "/*") {
			pos = findScene3DCommentEnd(source, pos) - 1
			continue
		}
		if source[pos] == '"' || source[pos] == '\'' {
			pos = findScene3DStringEnd(source, pos) - 1
			continue
		}
		if source[pos] == ':' {
			return pos
		}
	}
	return -1
}

func findScene3DBlockBoundary(source string, start int) int {
	for pos := start; pos < len(source); pos++ {
		if strings.HasPrefix(source[pos:], "/*") {
			pos = findScene3DCommentEnd(source, pos) - 1
			continue
		}
		if source[pos] == '"' || source[pos] == '\'' {
			pos = findScene3DStringEnd(source, pos) - 1
			continue
		}
		if source[pos] == '{' || source[pos] == ';' {
			return pos
		}
	}
	return -1
}

func findScene3DMatchingBrace(source string, open int) int {
	if open < 0 || open >= len(source) || source[open] != '{' {
		return -1
	}
	depth := 0
	for pos := open; pos < len(source); pos++ {
		if strings.HasPrefix(source[pos:], "/*") {
			pos = findScene3DCommentEnd(source, pos) - 1
			continue
		}
		if source[pos] == '"' || source[pos] == '\'' {
			pos = findScene3DStringEnd(source, pos) - 1
			continue
		}
		switch source[pos] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return pos
			}
		}
	}
	return -1
}

func skipScene3DTrivia(source string, pos int) int {
	for pos < len(source) {
		if isScene3DSpace(rune(source[pos])) {
			pos++
			continue
		}
		if strings.HasPrefix(source[pos:], "/*") {
			pos = findScene3DCommentEnd(source, pos)
			continue
		}
		return pos
	}
	return pos
}

func skipScene3DSpaces(source string, pos int) int {
	for pos < len(source) && isScene3DSpace(rune(source[pos])) {
		pos++
	}
	return pos
}

func isScene3DSpace(r rune) bool {
	return unicode.IsSpace(r)
}

func findScene3DCommentEnd(source string, start int) int {
	if end := strings.Index(source[start+2:], "*/"); end >= 0 {
		return start + 2 + end + 2
	}
	return len(source)
}

func findScene3DStringEnd(source string, start int) int {
	quote := source[start]
	for pos := start + 1; pos < len(source); pos++ {
		if source[pos] == '\\' {
			pos++
			continue
		}
		if source[pos] == quote {
			return pos + 1
		}
	}
	return len(source)
}
