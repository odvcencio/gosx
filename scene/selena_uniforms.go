package scene

import (
	"fmt"
	"maps"
	"math"
	"reflect"
	"slices"
	"strings"

	"m31labs.dev/selena/bindings"
)

// Read-only identity matrices used as reserved-transform placeholders during
// layout validation. They are shared across calls and must never be mutated;
// normalization clones numeric slices before packing.
var selenaIdentityMat4 = []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
var selenaIdentityMat3 = []float64{1, 0, 0, 0, 1, 0, 0, 0, 1}

// SelenaUniforms converts a tagged Go struct or map into Selena host uniform
// overrides. Struct fields use `selena:"name"` when present, then `json:"name"`,
// then a lower-camel version of the exported Go field name. Slices and arrays
// are converted to cloned slices so vector/color uniforms are safe to reuse.
func SelenaUniforms(values any) (map[string]any, error) {
	if values == nil {
		return nil, nil
	}
	if m, ok := values.(map[string]any); ok {
		out := make(map[string]any, len(m))
		//gosx:allow map-range normalizes each entry independently; order does not matter
		for name, value := range m {
			name = strings.TrimSpace(name)
			if name == "" {
				continue
			}
			converted, err := selenaUniformReflectValue(reflect.ValueOf(value))
			if err != nil {
				return nil, fmt.Errorf("uniform %s: %w", name, err)
			}
			out[name] = converted
		}
		return out, nil
	}
	v := reflect.ValueOf(values)
	for v.Kind() == reflect.Pointer || v.Kind() == reflect.Interface {
		if v.IsNil() {
			return nil, nil
		}
		v = v.Elem()
	}
	switch v.Kind() {
	case reflect.Map:
		if v.Type().Key().Kind() != reflect.String {
			return nil, fmt.Errorf("selena uniforms map key must be string, got %s", v.Type().Key())
		}
		out := make(map[string]any, v.Len())
		iter := v.MapRange()
		for iter.Next() {
			name := strings.TrimSpace(iter.Key().String())
			if name == "" {
				continue
			}
			value, err := selenaUniformReflectValue(iter.Value())
			if err != nil {
				return nil, fmt.Errorf("uniform %s: %w", name, err)
			}
			out[name] = value
		}
		return out, nil
	case reflect.Struct:
		out := make(map[string]any, v.NumField())
		t := v.Type()
		for i := 0; i < v.NumField(); i++ {
			field := t.Field(i)
			if !field.IsExported() {
				continue
			}
			name := selenaUniformFieldName(field)
			if name == "" {
				continue
			}
			value, err := selenaUniformReflectValue(v.Field(i))
			if err != nil {
				return nil, fmt.Errorf("uniform %s: %w", name, err)
			}
			out[name] = value
		}
		return out, nil
	default:
		return nil, fmt.Errorf("selena uniforms must be a struct or map, got %s", v.Kind())
	}
}

func selenaUniforms(layout bindings.Layout, overrides map[string]any) map[string]any {
	out := selenaDefaultUniforms(layout)
	if len(overrides) == 0 {
		return out
	}
	if out == nil {
		out = make(map[string]any, len(overrides))
	}
	fields := selenaLayoutFieldMap(layout)
	//gosx:allow map-range copies each entry independently; order does not matter
	for name, value := range overrides {
		if strings.TrimSpace(name) == "" {
			continue
		}
		// Normalize vec3/vec4 values (Vector3/Euler pointers and hex color
		// strings) to numeric slices locally so selena v0.9.0 packing works
		// identically to newer local selena. On error keep the cloned
		// original; layout validation surfaces the clear error.
		var (
			normalized any
			err        error
		)
		if field, ok := fields[name]; ok {
			normalized, err = normalizeSelenaUniformValueForField(field, value)
		} else {
			normalized, err = normalizeSelenaUnknownUniformValue(value)
		}
		if err == nil {
			out[name] = normalized
		} else {
			out[name] = cloneSelenaUniformValue(value)
		}
	}
	return out
}

func selenaDefaultUniforms(layout bindings.Layout) map[string]any {
	if len(layout.UniformBlock.Defaults) == 0 {
		return nil
	}
	out := make(map[string]any, len(layout.UniformBlock.Defaults))
	for _, d := range layout.UniformBlock.Defaults {
		if len(d.Values) == 1 {
			out[d.Name] = d.Values[0]
			continue
		}
		out[d.Name] = append([]float32(nil), d.Values...)
	}
	return out
}

func cloneSelenaUniformValue(value any) any {
	switch v := value.(type) {
	case []float32:
		return append([]float32(nil), v...)
	case []float64:
		return append([]float64(nil), v...)
	case []int:
		return append([]int(nil), v...)
	case []string:
		return append([]string(nil), v...)
	case []any:
		out := make([]any, len(v))
		for i, e := range v {
			out[i] = cloneSelenaUniformValue(e)
		}
		return out
	default:
		return value
	}
}

// selenaZeroValue returns zeros sized for field: its component count times its
// array length.
func selenaZeroValue(field bindings.Field) []float64 {
	components := 1
	switch field.Type {
	case "vec2":
		components = 2
	case "vec3":
		components = 3
	case "vec4":
		components = 4
	case "mat3":
		components = 9
	case "mat4":
		components = 16
	}
	if field.Count > 1 {
		components *= field.Count
	}
	return make([]float64, components)
}

// --- Universal Selena uniform normalization (all kinds) ---
// These helpers run locally, before bindings.PackUniformsWithDefaults /
// PackUniformBlockWithDefaults, so behaviour is identical on selena v0.9.0
// and on newer local selena. No new selena exports are called.

func selenaLayoutFieldMap(layout bindings.Layout) map[string]bindings.Field {
	out := make(map[string]bindings.Field, len(layout.UniformBlock.Fields))
	for _, f := range layout.UniformBlock.Fields {
		out[f.Name] = f
	}
	return out
}

func normalizeSelenaUniformForLayout(layout bindings.Layout, name string, value any) (any, error) {
	if field, ok := selenaLayoutFieldMap(layout)[name]; ok {
		n, err := normalizeSelenaUniformValueForField(field, value)
		if err != nil {
			return nil, fmt.Errorf("uniform %s: %w", name, err)
		}
		return n, nil
	}
	return normalizeSelenaUnknownUniformValue(value)
}

func normalizeSelenaUniformsForLayout(layout bindings.Layout, values map[string]any) (map[string]any, error) {
	fields := selenaLayoutFieldMap(layout)
	out := make(map[string]any, len(values))
	//gosx:allow map-range normalizes each entry independently; order does not matter
	for name, value := range values {
		if field, ok := fields[name]; ok {
			n, err := normalizeSelenaUniformValueForField(field, value)
			if err != nil {
				return nil, fmt.Errorf("uniform %s: %w", name, err)
			}
			out[name] = n
			continue
		}
		n, err := normalizeSelenaUnknownUniformValue(value)
		if err != nil {
			return nil, fmt.Errorf("uniform %s: %w", name, err)
		}
		out[name] = n
	}
	return out, nil
}

func normalizeSelenaUnknownUniformValue(value any) (any, error) {
	switch v := value.(type) {
	case *Vector3:
		if v == nil {
			return nil, fmt.Errorf("vector3 pointer is nil")
		}
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case Vector3:
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case *Euler:
		if v == nil {
			return nil, fmt.Errorf("euler pointer is nil")
		}
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case Euler:
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case []any:
		out := make([]any, len(v))
		changed := false
		for i, e := range v {
			n, err := normalizeSelenaUnknownUniformValue(e)
			if err != nil {
				return nil, err
			}
			out[i] = n
			if !reflect.DeepEqual(n, e) {
				changed = true
			}
		}
		if changed {
			return out, nil
		}
		return cloneSelenaUniformValue(v), nil
	}
	rv := reflect.ValueOf(value)
	if rv.IsValid() && (rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array) && rv.Type().Elem().Kind() != reflect.Uint8 {
		changed := false
		out := make([]any, rv.Len())
		for i := 0; i < rv.Len(); i++ {
			elem := rv.Index(i).Interface()
			n, err := normalizeSelenaUnknownUniformValue(elem)
			if err != nil {
				return nil, err
			}
			out[i] = n
			if !reflect.DeepEqual(n, elem) {
				changed = true
			}
		}
		if changed {
			return out, nil
		}
	}
	return cloneSelenaUniformValue(value), nil
}

func normalizeSelenaUniformValueForField(field bindings.Field, value any) (any, error) {
	if isSelenaIntLikeField(field.Type) {
		if err := rejectSelenaHexOrVector(field, value); err != nil {
			return nil, err
		}
		if err := validateSelenaIntLikeValue(field, value); err != nil {
			return nil, err
		}
		return cloneSelenaUniformValue(value), nil
	}
	if field.Type == "vec3" || field.Type == "vec4" {
		return normalizeSelenaVecField(field, value)
	}
	// float, vec2, mat3, mat4 and any other numeric field. Preserve the
	// caller's numeric scalar/slice representation as-is (selena packing
	// accepts int/float32/float64 numerics on both versions); only reject
	// hex colors and Vector3/Euler, which have no numeric-pack meaning here.
	if err := rejectSelenaHexOrVector(field, value); err != nil {
		return nil, err
	}
	return cloneSelenaUniformValue(value), nil
}

func rejectSelenaHexOrVector(field bindings.Field, value any) error {
	switch v := value.(type) {
	case string:
		if isSelenaHexColorString(v) {
			return fmt.Errorf("hex color %q is only valid for vec3/vec4 fields, not %s", v, field.Type)
		}
	case *Vector3:
		if v == nil {
			return fmt.Errorf("vector3 pointer is nil")
		}
		return fmt.Errorf("Vector3 is only valid for vec3 fields, not %s", field.Type)
	case Vector3:
		return fmt.Errorf("Vector3 is only valid for vec3 fields, not %s", field.Type)
	case *Euler:
		if v == nil {
			return fmt.Errorf("euler pointer is nil")
		}
		return fmt.Errorf("Euler is only valid for vec3 fields, not %s", field.Type)
	case Euler:
		return fmt.Errorf("Euler is only valid for vec3 fields, not %s", field.Type)
	}
	rv := reflect.ValueOf(value)
	if rv.IsValid() && (rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array) && rv.Type().Elem().Kind() != reflect.Uint8 {
		for i := 0; i < rv.Len(); i++ {
			if err := rejectSelenaHexOrVector(field, rv.Index(i).Interface()); err != nil {
				return err
			}
		}
	}
	return nil
}

func isSelenaHexColorString(s string) bool {
	return strings.HasPrefix(strings.TrimSpace(s), "#")
}

func selenaHexDigit(c byte) (int, bool) {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0'), true
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10, true
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10, true
	}
	return 0, false
}

// parseSelenaHexColor parses #rgb, #rgba, #rrggbb, #rrggbbaa (case-insensitive)
// into 3 or 4 channels in [0,1].
func parseSelenaHexColor(s string) ([]float64, error) {
	t := strings.TrimSpace(s)
	if !strings.HasPrefix(t, "#") {
		return nil, fmt.Errorf("invalid hex color %q: want #rgb, #rgba, #rrggbb or #rrggbbaa", s)
	}
	hexPart := t[1:]
	switch len(hexPart) {
	case 3, 4, 6, 8:
	default:
		return nil, fmt.Errorf("invalid hex color %q: want #rgb, #rgba, #rrggbb or #rrggbbaa", s)
	}
	if len(hexPart) <= 4 {
		out := make([]float64, len(hexPart))
		for i := 0; i < len(hexPart); i++ {
			d, ok := selenaHexDigit(hexPart[i])
			if !ok {
				return nil, fmt.Errorf("invalid hex color %q: want #rgb, #rgba, #rrggbb or #rrggbbaa", s)
			}
			out[i] = float64(d*17) / 255.0
		}
		return out, nil
	}
	out := make([]float64, len(hexPart)/2)
	for i := range out {
		hi, ok1 := selenaHexDigit(hexPart[2*i])
		lo, ok2 := selenaHexDigit(hexPart[2*i+1])
		if !ok1 || !ok2 {
			return nil, fmt.Errorf("invalid hex color %q: want #rgb, #rgba, #rrggbb or #rrggbbaa", s)
		}
		out[i] = float64(hi*16+lo) / 255.0
	}
	return out, nil
}

func selenaNumericFloat64(value any) (float64, bool) {
	if value == nil {
		return 0, false
	}
	rv := reflect.ValueOf(value)
	switch rv.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return float64(rv.Int()), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return float64(rv.Uint()), true
	case reflect.Float32, reflect.Float64:
		return rv.Float(), true
	}
	return 0, false
}

func selenaFlatNumericSlice(value any) ([]float32, bool) {
	rv := reflect.ValueOf(value)
	if !rv.IsValid() || (rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array) || rv.Type().Elem().Kind() == reflect.Uint8 {
		return nil, false
	}
	out := make([]float32, rv.Len())
	for i := 0; i < rv.Len(); i++ {
		n, ok := selenaNumericFloat64(rv.Index(i).Interface())
		if !ok {
			return nil, false
		}
		out[i] = float32(n)
	}
	return out, true
}

func normalizeSelenaSingleVec(field bindings.Field, value any) ([]float32, error) {
	comps := 3
	if field.Type == "vec4" {
		comps = 4
	}
	switch v := value.(type) {
	case *Vector3:
		if v == nil {
			return nil, fmt.Errorf("vector3 pointer is nil")
		}
		if comps != 3 {
			return nil, fmt.Errorf("Vector3 is only valid for vec3 fields, not %s", field.Type)
		}
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case Vector3:
		if comps != 3 {
			return nil, fmt.Errorf("Vector3 is only valid for vec3 fields, not %s", field.Type)
		}
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case *Euler:
		if v == nil {
			return nil, fmt.Errorf("euler pointer is nil")
		}
		if comps != 3 {
			return nil, fmt.Errorf("Euler is only valid for vec3 fields, not %s", field.Type)
		}
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case Euler:
		if comps != 3 {
			return nil, fmt.Errorf("Euler is only valid for vec3 fields, not %s", field.Type)
		}
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case string:
		parsed, err := parseSelenaHexColor(v)
		if err != nil {
			return nil, err
		}
		if comps == 3 {
			if len(parsed) != 3 {
				return nil, fmt.Errorf("invalid hex color %q for vec3 field %s: alpha-bearing forms (#rgba/#rrggbbaa) are not allowed on vec3", v, field.Name)
			}
			return []float32{float32(parsed[0]), float32(parsed[1]), float32(parsed[2])}, nil
		}
		out := []float32{1, 1, 1, 1}
		for i, c := range parsed {
			out[i] = float32(c)
		}
		return out, nil
	}
	rv := reflect.ValueOf(value)
	if rv.IsValid() && (rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array) && rv.Type().Elem().Kind() != reflect.Uint8 {
		if rv.Len() != comps {
			return nil, fmt.Errorf("want %d %s components, got %d elements (%T)", comps, field.Type, rv.Len(), value)
		}
		out := make([]float32, comps)
		for i := 0; i < comps; i++ {
			n, ok := selenaNumericFloat64(rv.Index(i).Interface())
			if !ok {
				return nil, fmt.Errorf("want %s value, got %v (%T)", field.Type, value, value)
			}
			out[i] = float32(n)
		}
		return out, nil
	}
	if _, isStr := value.(string); isStr {
		return nil, fmt.Errorf("want %s value (numeric vector, Vector3/Euler or hex color), got %q", field.Type, value)
	}
	return nil, fmt.Errorf("want %s value (numeric vector, Vector3/Euler or hex color), got %v (%T)", field.Type, value, value)
}

func normalizeSelenaVecField(field bindings.Field, value any) (any, error) {
	comps := 3
	if field.Type == "vec4" {
		comps = 4
	}
	count := field.Count
	if count < 1 {
		count = 1
	}
	if count == 1 {
		// Preserve an already-numeric vector slice/array as supplied;
		// only Vector3/Euler/hex inputs are synthesized as []float32.
		switch value.(type) {
		case Vector3, *Vector3, Euler, *Euler, string:
		default:
			if flat, ok := selenaFlatNumericSlice(value); ok && len(flat) == comps {
				return cloneSelenaUniformValue(value), nil
			}
		}
		out, err := normalizeSelenaSingleVec(field, value)
		if err != nil {
			return nil, err
		}
		return out, nil
	}
	// Array of vec3/vec4.
	switch value.(type) {
	case string, Vector3, *Vector3, Euler, *Euler:
		return nil, fmt.Errorf("uniform %s: want %d %s elements, got single %T", field.Name, count, field.Type, value)
	}
	rv := reflect.ValueOf(value)
	if !rv.IsValid() || (rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array) || rv.Type().Elem().Kind() == reflect.Uint8 {
		return nil, fmt.Errorf("uniform %s: want %d %s elements, got %T", field.Name, count, field.Type, value)
	}
	if flat, ok := selenaFlatNumericSlice(value); ok {
		if len(flat) != comps*count {
			return nil, fmt.Errorf("uniform %s: want %d %s elements (%d components), got %d components", field.Name, count, field.Type, comps*count, len(flat))
		}
		return cloneSelenaUniformValue(value), nil
	}
	if rv.Len() != count {
		return nil, fmt.Errorf("uniform %s: want %d %s elements, got %d elements", field.Name, count, field.Type, rv.Len())
	}
	out := make([]float32, 0, comps*count)
	for i := 0; i < rv.Len(); i++ {
		elem, err := normalizeSelenaSingleVec(field, rv.Index(i).Interface())
		if err != nil {
			return nil, fmt.Errorf("uniform %s: element %d: %w", field.Name, i, err)
		}
		out = append(out, elem...)
	}
	return out, nil
}

func selenaUniformFieldName(field reflect.StructField) string {
	if tag, ok := field.Tag.Lookup("selena"); ok {
		name := strings.TrimSpace(strings.Split(tag, ",")[0])
		if name == "-" {
			return ""
		}
		if name != "" {
			return name
		}
	}
	if tag, ok := field.Tag.Lookup("json"); ok {
		name := strings.TrimSpace(strings.Split(tag, ",")[0])
		if name == "-" {
			return ""
		}
		if name != "" {
			return name
		}
	}
	return lowerFirstASCII(field.Name)
}

func selenaUniformReflectValue(value reflect.Value) (any, error) {
	if !value.IsValid() {
		return nil, nil
	}
	for value.Kind() == reflect.Interface {
		if value.IsNil() {
			return nil, nil
		}
		value = value.Elem()
	}
	switch value.Type() {
	case reflect.TypeOf(Vector3{}):
		v := value.Interface().(Vector3)
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case reflect.TypeOf((*Vector3)(nil)):
		if value.IsNil() {
			return nil, fmt.Errorf("vector3 pointer is nil")
		}
		v := value.Elem().Interface().(Vector3)
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case reflect.TypeOf(Euler{}):
		v := value.Interface().(Euler)
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	case reflect.TypeOf((*Euler)(nil)):
		if value.IsNil() {
			return nil, fmt.Errorf("euler pointer is nil")
		}
		v := value.Elem().Interface().(Euler)
		return []float32{float32(v.X), float32(v.Y), float32(v.Z)}, nil
	}
	for value.Kind() == reflect.Pointer {
		if value.IsNil() {
			return nil, nil
		}
		value = value.Elem()
	}
	switch value.Kind() {
	case reflect.Bool, reflect.String,
		reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
		reflect.Float32, reflect.Float64:
		return value.Interface(), nil
	case reflect.Slice, reflect.Array:
		return selenaUniformSequence(value)
	default:
		return nil, fmt.Errorf("unsupported uniform value kind %s", value.Kind())
	}
}

func selenaUniformSequence(value reflect.Value) (any, error) {
	if value.Kind() == reflect.Slice && value.IsNil() {
		return nil, nil
	}
	elem := value.Type().Elem()
	switch elem.Kind() {
	case reflect.Float32:
		out := make([]float32, value.Len())
		for i := range out {
			out[i] = float32(value.Index(i).Convert(elem).Float())
		}
		return out, nil
	case reflect.Float64:
		out := make([]float64, value.Len())
		for i := range out {
			out[i] = value.Index(i).Convert(elem).Float()
		}
		return out, nil
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		out := make([]int, value.Len())
		for i := range out {
			out[i] = int(value.Index(i).Convert(elem).Int())
		}
		return out, nil
	case reflect.String:
		out := make([]string, value.Len())
		for i := range out {
			out[i] = value.Index(i).Convert(elem).String()
		}
		return out, nil
	default:
		out := make([]any, value.Len())
		for i := range out {
			item, err := selenaUniformReflectValue(value.Index(i))
			if err != nil {
				return nil, err
			}
			out[i] = item
		}
		return out, nil
	}
}

func lowerFirstASCII(value string) string {
	if value == "" {
		return ""
	}
	b := []byte(value)
	if b[0] >= 'A' && b[0] <= 'Z' {
		b[0] += 'a' - 'A'
	}
	return string(b)
}

func isSelenaIntLikeField(typ string) bool {
	return typ == "int" || typ == "uint" || typ == "bool"
}

func validateSelenaIntLikeValue(f bindings.Field, value any) error {
	if f.Count > 1 {
		rv := reflect.ValueOf(value)
		if !rv.IsValid() || (rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array) || rv.Len() != f.Count {
			return fmt.Errorf("uniform %s: want %d %s elements, got %T", f.Name, f.Count, f.Type, value)
		}
		for i := 0; i < rv.Len(); i++ {
			if err := validateSelenaIntLikeElem(f, rv.Index(i).Interface()); err != nil {
				return err
			}
		}
		return nil
	}
	// scalar: allow 1-elem slice/array
	rv := reflect.ValueOf(value)
	if rv.IsValid() && (rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array) {
		if rv.Len() != 1 {
			return fmt.Errorf("uniform %s: want scalar %s, got %d elements", f.Name, f.Type, rv.Len())
		}
		value = rv.Index(0).Interface()
	}
	return validateSelenaIntLikeElem(f, value)
}

func validateSelenaIntLikeElem(f bindings.Field, value any) error {
	switch f.Type {
	case "bool":
		if _, isBool := value.(bool); isBool {
			return nil
		}
		if n, ok := selenaAsFloat(value); ok && (n == 0 || n == 1) {
			return nil
		}
	case "int":
		if n, ok := selenaAsFloat(value); ok && isIntegralInRange(n, math.MinInt32, math.MaxInt32) {
			return nil
		}
	case "uint":
		if n, ok := selenaAsFloat(value); ok && isIntegralInRange(n, 0, math.MaxUint32) {
			return nil
		}
	}
	return fmt.Errorf("uniform %s: want %s value, got %v (%T)", f.Name, f.Type, value, value)
}

func isIntegralInRange(n, lo, hi float64) bool {
	return !math.IsNaN(n) && !math.IsInf(n, 0) && n == math.Trunc(n) && n >= lo && n <= hi
}

func selenaAsFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case int:
		return float64(x), true
	case int8:
		return float64(x), true
	case int16:
		return float64(x), true
	case int32:
		return float64(x), true
	case int64:
		return float64(x), true
	case uint:
		return float64(x), true
	case uint8:
		return float64(x), true
	case uint16:
		return float64(x), true
	case uint32:
		return float64(x), true
	case uint64:
		return float64(x), true
	case float32:
		return float64(x), true
	case float64:
		return x, true
	}
	return 0, false
}

// validateSelenaLayoutUniforms is the single shared layout-validation loop for
// both material-kind and surface-kind Selena uniforms: it normalizes values
// for the layout, packs the uniform block, and (when skipIntPack is set)
// validates int/uint/bool fields locally instead of packing them.
//
// skipIntPack must be set on selena v0.9.0, whose packing does not accept
// int-like fields; local selena accepts the same filtered pack, so behaviour
// is identical on both. When skipIntPack is false the whole block (including
// int-like fields) is packed in one go and no local int-like pass runs.
func validateSelenaLayoutUniforms(layout bindings.Layout, values map[string]any, skipIntPack bool) error {
	normalized, err := normalizeSelenaUniformsForLayout(layout, values)
	if err != nil {
		return err
	}
	defaultVals := make(map[string]bindings.DefaultValue, len(layout.UniformBlock.Defaults))
	for _, d := range layout.UniformBlock.Defaults {
		defaultVals[d.Name] = d
	}
	var packBlock bindings.UniformBlock
	packBlock.Size = layout.UniformBlock.Size
	intLike := make(map[string]bindings.Field)
	for _, field := range layout.UniformBlock.Fields {
		if skipIntPack && isSelenaIntLikeField(field.Type) {
			intLike[field.Name] = field
		} else {
			packBlock.Fields = append(packBlock.Fields, field)
		}
	}
	for _, d := range layout.UniformBlock.Defaults {
		if _, isInt := intLike[d.Name]; !isInt {
			dCopy := d
			dCopy.Values = append([]float32(nil), d.Values...)
			packBlock.Defaults = append(packBlock.Defaults, dCopy)
		}
	}
	for _, ff := range packBlock.Fields {
		if end := ff.Offset + ff.Size; end > packBlock.Size {
			packBlock.Size = end
		}
	}
	for _, name := range slices.Sorted(maps.Keys(intLike)) {
		f := intLike[name]
		value, ok := normalized[name]
		if !ok {
			d, has := defaultVals[name]
			if !has {
				return fmt.Errorf("uniform %s: missing value for %s field", f.Name, f.Type)
			}
			if f.Count > 1 {
				v := make([]any, len(d.Values))
				for i, x := range d.Values {
					v[i] = x
				}
				value = v
			} else if len(d.Values) > 0 {
				value = d.Values[0]
			} else {
				return fmt.Errorf("uniform %s: missing value for %s field", f.Name, f.Type)
			}
		}
		if err := validateSelenaIntLikeValue(f, value); err != nil {
			return err
		}
		delete(normalized, name)
	}
	if len(packBlock.Fields) == 0 {
		return nil
	}
	plan, err := bindings.NewBlockPackPlan(packBlock)
	if err != nil {
		return err
	}
	if err := plan.Validate(normalized, true); err != nil {
		return err
	}
	return nil
}
