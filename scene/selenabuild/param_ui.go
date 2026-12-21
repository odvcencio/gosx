package selenabuild

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// ParamUIControl describes one Selena material parameter that can be edited
// from the development UI. Values are defaults from the source when they can
// be represented as JSON values.
type ParamUIControl struct {
	Material string  `json:"material"`
	Name     string  `json:"name"`
	Type     string  `json:"type"`
	Label    string  `json:"label,omitempty"`
	Group    string  `json:"group,omitempty"`
	Min      float64 `json:"min,omitempty"`
	Max      float64 `json:"max,omitempty"`
	Range    bool    `json:"range,omitempty"`
	Step     float64 `json:"step,omitempty"`
	Color    bool    `json:"color,omitempty"`
	Default  any     `json:"default,omitempty"`
}

func (c ParamUIControl) MarshalJSON() ([]byte, error) {
	type controlJSON struct {
		Material string   `json:"material"`
		Name     string   `json:"name"`
		Type     string   `json:"type"`
		Label    string   `json:"label,omitempty"`
		Group    string   `json:"group,omitempty"`
		Min      *float64 `json:"min,omitempty"`
		Max      *float64 `json:"max,omitempty"`
		Range    bool     `json:"range,omitempty"`
		Step     float64  `json:"step,omitempty"`
		Color    bool     `json:"color,omitempty"`
		Default  any      `json:"default,omitempty"`
	}
	wire := controlJSON{Material: c.Material, Name: c.Name, Type: c.Type, Label: c.Label, Group: c.Group, Range: c.Range, Step: c.Step, Color: c.Color, Default: c.Default}
	if c.Range {
		wire.Min, wire.Max = &c.Min, &c.Max
	}
	return json.Marshal(wire)
}

// ParamUIPreset groups explicit values from one @preset annotation.
type ParamUIPreset struct {
	Material string         `json:"material"`
	Name     string         `json:"name"`
	Values   map[string]any `json:"values"`
}

// ParamUISchema contains the UI controls and presets declared in a Selena
// source. Controls and Presets are always non-nil, including for empty input.
type ParamUISchema struct {
	Controls []ParamUIControl `json:"controls"`
	Presets  []ParamUIPreset  `json:"presets"`
}

var (
	paramUIDeclRE = regexp.MustCompile(`^\s*param\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)`)
	paramUIMatRE  = regexp.MustCompile(`^\s*material\s+([A-Za-z_][A-Za-z0-9_]*)\b`)
	paramUIIdent  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

type paramUIAnnotation struct {
	name string
	args string
}

// ParseParamUI extracts the @range, @step, @color, @group, @label and @preset
// annotations from Selena parameter comments. Annotations can follow a param
// on the same line or occur in comments immediately before it.
func ParseParamUI(source []byte) (ParamUISchema, error) {
	schema := ParamUISchema{Controls: []ParamUIControl{}, Presets: []ParamUIPreset{}}
	presetIndex := make(map[string]int)
	material := ""
	var pending []paramUIAnnotation
	lines := strings.Split(string(source), "\n")
	for lineNumber, line := range lines {
		code, comment := splitParamUIComment(line)
		annotations, err := parseParamUIAnnotations(comment)
		if err != nil {
			return ParamUISchema{}, fmt.Errorf("line %d: %w", lineNumber+1, err)
		}
		// Also accept annotations written directly after a declaration by tools
		// which preserve Selena metadata as source annotations rather than comments.
		if strings.Contains(code, "@") {
			codeAnnotations, parseErr := parseParamUIAnnotations(code)
			if parseErr != nil {
				return ParamUISchema{}, fmt.Errorf("line %d: %w", lineNumber+1, parseErr)
			}
			annotations = append(annotations, codeAnnotations...)
			code = code[:strings.Index(code, "@")]
		}
		for _, annotation := range annotations {
			if annotation.name == "preset" {
				if err := addParamUIPreset(&schema, presetIndex, material, annotation.args); err != nil {
					return ParamUISchema{}, fmt.Errorf("line %d: %w", lineNumber+1, err)
				}
			} else {
				pending = append(pending, annotation)
			}
		}

		if match := paramUIMatRE.FindStringSubmatch(code); match != nil {
			material = match[1]
			pending = nil
			continue
		}
		if match := paramUIDeclRE.FindStringSubmatch(code); match != nil {
			control := ParamUIControl{Material: material, Name: match[1], Type: strings.ToLower(match[2])}
			control.Default = parseParamUIDefault(code, control.Type)
			control.Color = control.Type == "color"
			for _, annotation := range pending {
				if err := applyParamUIAnnotation(&control, annotation); err != nil {
					return ParamUISchema{}, fmt.Errorf("line %d param %s: %w", lineNumber+1, control.Name, err)
				}
			}
			pending = nil
			schema.Controls = append(schema.Controls, control)
			continue
		}
		trimmed := strings.TrimSpace(code)
		if trimmed != "" && !strings.HasPrefix(trimmed, "//") {
			pending = nil
		}
		if trimmed == "}" {
			material = ""
			pending = nil
		}
	}
	return schema, nil
}

func splitParamUIComment(line string) (code, comment string) {
	quote := rune(0)
	escaped := false
	for i, r := range line {
		if quote != 0 {
			if escaped {
				escaped = false
			} else if r == '\\' {
				escaped = true
			} else if r == quote {
				quote = 0
			}
			continue
		}
		if r == '"' || r == '\'' {
			quote = r
			continue
		}
		if r == '/' && i+1 < len(line) && line[i+1] == '/' {
			return line[:i], line[i+2:]
		}
		if r == '/' && i+1 < len(line) && line[i+1] == '*' {
			if end := strings.Index(line[i+2:], "*/"); end >= 0 {
				return line[:i], line[i+2 : i+2+end]
			}
			return line[:i], line[i+2:]
		}
	}
	return line, ""
}

func parseParamUIAnnotations(text string) ([]paramUIAnnotation, error) {
	var annotations []paramUIAnnotation
	for i := 0; i < len(text); {
		at := strings.IndexByte(text[i:], '@')
		if at < 0 {
			break
		}
		i += at + 1
		start := i
		for i < len(text) && (text[i] >= 'a' && text[i] <= 'z' || text[i] >= 'A' && text[i] <= 'Z') {
			i++
		}
		if start == i {
			continue
		}
		name := strings.ToLower(text[start:i])
		for i < len(text) && (text[i] == ' ' || text[i] == '\t') {
			i++
		}
		if i >= len(text) || text[i] != '(' {
			continue
		}
		open := i
		depth, quote, escaped := 0, byte(0), false
		for ; i < len(text); i++ {
			c := text[i]
			if quote != 0 {
				if escaped {
					escaped = false
				} else if c == '\\' {
					escaped = true
				} else if c == quote {
					quote = 0
				}
				continue
			}
			if c == '"' || c == '\'' {
				quote = c
				continue
			}
			if c == '(' {
				depth++
			} else if c == ')' {
				depth--
				if depth == 0 {
					annotations = append(annotations, paramUIAnnotation{name: name, args: text[open+1 : i]})
					i++
					break
				}
			}
		}
		if depth != 0 {
			return nil, fmt.Errorf("unterminated @%s annotation", name)
		}
	}
	return annotations, nil
}

func splitParamUITopLevel(text string, sep byte) []string {
	var parts []string
	start, depth := 0, 0
	var quote byte
	escaped := false
	for i := 0; i < len(text); i++ {
		c := text[i]
		if quote != 0 {
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == quote {
				quote = 0
			}
			continue
		}
		if c == '"' || c == '\'' {
			quote = c
		} else if c == '(' || c == '[' || c == '{' {
			depth++
		} else if c == ')' || c == ']' || c == '}' {
			depth--
		} else if c == sep && depth == 0 {
			parts = append(parts, strings.TrimSpace(text[start:i]))
			start = i + 1
		}
	}
	parts = append(parts, strings.TrimSpace(text[start:]))
	return parts
}

func applyParamUIAnnotation(control *ParamUIControl, annotation paramUIAnnotation) error {
	args := splitParamUITopLevel(annotation.args, ',')
	switch annotation.name {
	case "range":
		if len(args) != 2 {
			return fmt.Errorf("@range requires min and max")
		}
		min, err := strconv.ParseFloat(args[0], 64)
		if err != nil {
			return fmt.Errorf("invalid @range minimum %q", args[0])
		}
		max, err := strconv.ParseFloat(args[1], 64)
		if err != nil || min > max {
			return fmt.Errorf("invalid @range maximum %q", args[1])
		}
		control.Min, control.Max = min, max
		control.Range = true
	case "step":
		if len(args) != 1 {
			return fmt.Errorf("@step requires one number")
		}
		step, err := strconv.ParseFloat(args[0], 64)
		if err != nil || step <= 0 {
			return fmt.Errorf("invalid @step %q", args[0])
		}
		control.Step = step
	case "color":
		control.Color = true
	case "group", "label":
		if len(args) != 1 {
			return fmt.Errorf("@%s requires one quoted string", annotation.name)
		}
		value, err := parseParamUIString(args[0])
		if err != nil {
			return fmt.Errorf("invalid @%s: %w", annotation.name, err)
		}
		if annotation.name == "group" {
			control.Group = value
		} else {
			control.Label = value
		}
	}
	return nil
}

func parseParamUIString(text string) (string, error) {
	text = strings.TrimSpace(text)
	value, err := strconv.Unquote(text)
	if err != nil {
		return "", fmt.Errorf("expected quoted string")
	}
	return value, nil
}

func addParamUIPreset(schema *ParamUISchema, indexes map[string]int, material, argsText string) error {
	args := splitParamUITopLevel(argsText, ',')
	if len(args) == 0 || args[0] == "" {
		return fmt.Errorf("@preset requires a name")
	}
	name, err := parseParamUIString(args[0])
	if err != nil || strings.TrimSpace(name) == "" {
		return fmt.Errorf("@preset requires a non-empty quoted name")
	}
	key := material + "\x00" + name
	idx, ok := indexes[key]
	if !ok {
		schema.Presets = append(schema.Presets, ParamUIPreset{Material: material, Name: name, Values: map[string]any{}})
		idx = len(schema.Presets) - 1
		indexes[key] = idx
	}
	for _, assignment := range args[1:] {
		if assignment == "" {
			continue
		}
		pair := splitParamUITopLevel(assignment, '=')
		if len(pair) < 2 || !paramUIIdent.MatchString(pair[0]) {
			return fmt.Errorf("invalid @preset assignment %q", assignment)
		}
		value, err := parseParamUIValue(strings.TrimSpace(strings.TrimPrefix(assignment, pair[0]+"=")))
		if err != nil {
			return fmt.Errorf("invalid @preset value for %s: %w", pair[0], err)
		}
		schema.Presets[idx].Values[pair[0]] = value
	}
	return nil
}

func parseParamUIValue(text string) (any, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, fmt.Errorf("empty value")
	}
	if strings.HasPrefix(text, "\"") {
		return strconv.Unquote(text)
	}
	if text == "true" || text == "false" {
		return text == "true", nil
	}
	if text == "null" {
		return nil, nil
	}
	if number, err := strconv.ParseFloat(text, 64); err == nil {
		return number, nil
	}
	if strings.HasPrefix(text, "[") || strings.HasPrefix(text, "{") {
		var value any
		if err := json.Unmarshal([]byte(text), &value); err != nil {
			return nil, fmt.Errorf("invalid JSON value")
		}
		return value, nil
	}
	if strings.HasPrefix(strings.ToLower(text), "rgb(") {
		if hex := rgbToHex(text); hex != "" {
			return hex, nil
		}
	}
	return text, nil
}

func parseParamUIDefault(code, typ string) any {
	at := strings.IndexByte(code, '=')
	if at < 0 {
		return nil
	}
	value := strings.TrimSpace(code[at+1:])
	if value == "" {
		return nil
	}
	if typ == "color" {
		if hex := rgbToHex(value); hex != "" {
			return hex
		}
	}
	parsed, err := parseParamUIValue(value)
	if err != nil {
		return value
	}
	return parsed
}

func rgbToHex(expr string) string {
	start := strings.IndexByte(expr, '(')
	end := strings.LastIndexByte(expr, ')')
	if start < 0 || end <= start {
		return ""
	}
	parts := splitParamUITopLevel(expr[start+1:end], ',')
	if len(parts) != 3 {
		return ""
	}
	channels := make([]int, 3)
	for i, part := range parts {
		value, err := strconv.ParseFloat(strings.TrimSpace(part), 64)
		if err != nil {
			return ""
		}
		if value <= 1 {
			value *= 255
		}
		if value < 0 {
			value = 0
		} else if value > 255 {
			value = 255
		}
		channels[i] = int(value + 0.5)
	}
	return fmt.Sprintf("#%02X%02X%02X", channels[0], channels[1], channels[2])
}

func selectorForSchema(schema ParamUISchema, material string) ParamUISchema {
	out := ParamUISchema{Controls: []ParamUIControl{}, Presets: []ParamUIPreset{}}
	for _, control := range schema.Controls {
		if control.Material == material {
			out.Controls = append(out.Controls, control)
		}
	}
	for _, preset := range schema.Presets {
		if preset.Material == material {
			out.Presets = append(out.Presets, preset)
		}
	}
	return out
}

// FormatPresetAsSelena returns a Selena material snippet with the values in
// deterministic name order. It is intended as an exportable starting point.
func FormatPresetAsSelena(material string, values map[string]any) string {
	materialName := safeParamUIIdentifier(material, "Material") + "Preset"
	var b strings.Builder
	fmt.Fprintf(&b, "// Preset values for %s\nmaterial %s {\n", material, materialName)
	for _, name := range sortedParamUIKeys(values) {
		typ, value := selenaParamUIValue(values[name])
		fmt.Fprintf(&b, "    param %s : %s = %s\n", safeParamUIIdentifier(name, "value"), typ, value)
	}
	b.WriteString("}\n")
	return b.String()
}

// FormatPresetAsGo returns deterministic Go source for a preset values map.
func FormatPresetAsGo(material string, values map[string]any) string {
	var b strings.Builder
	fmt.Fprintf(&b, "// Preset values for %s\npreset := map[string]any{\n", material)
	for _, name := range sortedParamUIKeys(values) {
		fmt.Fprintf(&b, "\t%q: %s,\n", name, goParamUIValue(values[name]))
	}
	b.WriteString("}\n")
	return b.String()
}

func sortedParamUIKeys(values map[string]any) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func safeParamUIIdentifier(value, fallback string) string {
	var b strings.Builder
	for i, r := range value {
		valid := r == '_' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || i > 0 && r >= '0' && r <= '9'
		if valid {
			b.WriteRune(r)
		} else if i > 0 {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return fallback
	}
	return b.String()
}

func selenaParamUIValue(value any) (string, string) {
	switch v := value.(type) {
	case bool:
		return "bool", strconv.FormatBool(v)
	case float32:
		return "float", strconv.FormatFloat(float64(v), 'g', -1, 32)
	case float64:
		return "float", strconv.FormatFloat(v, 'g', -1, 64)
	case int:
		return "float", strconv.Itoa(v)
	case int64:
		return "float", strconv.FormatInt(v, 10)
	case string:
		if color := normalizeParamUIColor(v); color != "" {
			r, _ := strconv.ParseUint(color[1:3], 16, 8)
			g, _ := strconv.ParseUint(color[3:5], 16, 8)
			bl, _ := strconv.ParseUint(color[5:7], 16, 8)
			return "color", fmt.Sprintf("rgb(%.4g, %.4g, %.4g)", float64(r)/255, float64(g)/255, float64(bl)/255)
		}
		encoded, _ := json.Marshal(v)
		return "string", string(encoded)
	case []any:
		if len(v) >= 2 && len(v) <= 4 {
			parts := make([]string, len(v))
			for i := range v {
				_, parts[i] = selenaParamUIValue(v[i])
			}
			return fmt.Sprintf("vec%d", len(v)), "vec" + fmt.Sprint(len(v)) + "(" + strings.Join(parts, ", ") + ")"
		}
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		encoded, _ = json.Marshal(fmt.Sprint(value))
	}
	return "string", string(encoded)
}

func normalizeParamUIColor(value string) string {
	value = strings.TrimSpace(value)
	if len(value) == 4 && value[0] == '#' {
		return "#" + strings.ToUpper(string([]byte{value[1], value[1], value[2], value[2], value[3], value[3]}))
	}
	if len(value) == 7 && value[0] == '#' {
		if _, err := strconv.ParseUint(value[1:], 16, 32); err == nil {
			return strings.ToUpper(value)
		}
	}
	return ""
}

func goParamUIValue(value any) string {
	switch v := value.(type) {
	case nil:
		return "nil"
	case string:
		return strconv.Quote(v)
	case bool:
		return strconv.FormatBool(v)
	case float32:
		return strconv.FormatFloat(float64(v), 'g', -1, 32)
	case float64:
		return strconv.FormatFloat(v, 'g', -1, 64)
	case int:
		return strconv.Itoa(v)
	case int64:
		return strconv.FormatInt(v, 10)
	case []any:
		parts := make([]string, len(v))
		for i := range v {
			parts[i] = goParamUIValue(v[i])
		}
		return "[]any{" + strings.Join(parts, ", ") + "}"
	case map[string]any:
		keys := sortedParamUIKeys(v)
		parts := make([]string, len(keys))
		for i, key := range keys {
			parts[i] = strconv.Quote(key) + ": " + goParamUIValue(v[key])
		}
		return "map[string]any{" + strings.Join(parts, ", ") + "}"
	default:
		return strconv.Quote(fmt.Sprint(value))
	}
}
