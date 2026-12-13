package scene

import (
	"fmt"
	"maps"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
)

// --- interpolation ----------------------------------------------------------

// vlParseHexColor parses "#rgb", "#rgba", "#rrggbb" and "#rrggbbaa"
// colours (case-insensitive; a leading "#" is optional, as before).
// Short-form nibbles are duplicated, so "#abc" is "#aabbcc" and "#abcd"
// is "#aabbccdd". The opaque forms report alpha 255.
func vlParseHexColor(s string) ([4]int, bool) {
	h := strings.TrimSpace(s)
	h = strings.TrimPrefix(h, "#")
	var rgba [4]int
	switch len(h) {
	case 3, 4:
		rgba[3] = 255
		for i := 0; i < len(h); i++ {
			v, err := strconv.ParseInt(h[i:i+1], 16, 32)
			if err != nil {
				return [4]int{}, false
			}
			rgba[i] = int(v) * 17
		}
		return rgba, true
	case 6, 8:
		rgba[3] = 255
		for i := 0; i < len(h)/2; i++ {
			v, err := strconv.ParseInt(h[i*2:i*2+2], 16, 32)
			if err != nil {
				return [4]int{}, false
			}
			rgba[i] = int(v)
		}
		return rgba, true
	default:
		return [4]int{}, false
	}
}

func vlHexColorHasAlpha(s string) bool {
	h := strings.TrimSpace(s)
	h = strings.TrimPrefix(h, "#")
	return len(h) == 4 || len(h) == 8
}

// vlLerpHexColor lerps each channel (including alpha, when present)
// linearly, rounded and clamped to [0,255]. The result is "#rrggbb" when
// neither input carries alpha (both "#rgb"/"#rrggbb", preserving the
// historical six-digit output), and "#rrggbbaa" when either input is
// "#rgba" or "#rrggbbaa".
func vlLerpHexColor(a, b string, t float64) (string, bool) {
	ca, okA := vlParseHexColor(a)
	cb, okB := vlParseHexColor(b)
	if !okA || !okB {
		return "", false
	}
	var rgba [4]int
	for i := 0; i < 4; i++ {
		rgba[i] = int(math.Round(lerp(float64(ca[i]), float64(cb[i]), t)))
		if rgba[i] < 0 {
			rgba[i] = 0
		}
		if rgba[i] > 255 {
			rgba[i] = 255
		}
	}
	if vlHexColorHasAlpha(a) || vlHexColorHasAlpha(b) {
		return fmt.Sprintf("#%02x%02x%02x%02x", rgba[0], rgba[1], rgba[2], rgba[3]), true
	}
	return fmt.Sprintf("#%02x%02x%02x", rgba[0], rgba[1], rgba[2]), true
}

func vlInterpolateString(a, b string, t float64) string {
	if s, ok := vlLerpHexColor(a, b, t); ok {
		return s
	}
	if t < 0.5 {
		return a
	}
	return b
}

func vlInterpolateAny(a, b any, t float64) any {
	switch av := a.(type) {
	case float64:
		if bv, ok := b.(float64); ok {
			return lerp(av, bv, t)
		}
	case float32:
		if bv, ok := b.(float32); ok {
			return float32(lerp(float64(av), float64(bv), t))
		}
	case int:
		if bv, ok := b.(int); ok {
			return int(math.Round(lerp(float64(av), float64(bv), t)))
		}
	case int64:
		if bv, ok := b.(int64); ok {
			return int64(math.Round(lerp(float64(av), float64(bv), t)))
		}
	case int32:
		if bv, ok := b.(int32); ok {
			return int32(math.Round(lerp(float64(av), float64(bv), t)))
		}
	case string:
		if bv, ok := b.(string); ok {
			return vlInterpolateString(av, bv, t)
		}
	case []float64:
		if bv, ok := b.([]float64); ok && len(av) == len(bv) {
			out := make([]float64, len(av))
			for i := range av {
				out[i] = lerp(av[i], bv[i], t)
			}
			return out
		}
	case []float32:
		if bv, ok := b.([]float32); ok && len(av) == len(bv) {
			out := make([]float32, len(av))
			for i := range av {
				out[i] = float32(lerp(float64(av[i]), float64(bv[i]), t))
			}
			return out
		}
	case []any:
		if bv, ok := b.([]any); ok && len(av) == len(bv) {
			out := make([]any, len(av))
			for i := range av {
				out[i] = vlInterpolateAny(av[i], bv[i], t)
			}
			return out
		}
	case [3]float64:
		if bv, ok := b.([3]float64); ok {
			return [3]float64{lerp(av[0], bv[0], t), lerp(av[1], bv[1], t), lerp(av[2], bv[2], t)}
		}
	case [4]float64:
		if bv, ok := b.([4]float64); ok {
			return [4]float64{lerp(av[0], bv[0], t), lerp(av[1], bv[1], t), lerp(av[2], bv[2], t), lerp(av[3], bv[3], t)}
		}
	case Vector3:
		if bv, ok := b.(Vector3); ok {
			return Vector3{X: lerp(av.X, bv.X, t), Y: lerp(av.Y, bv.Y, t), Z: lerp(av.Z, bv.Z, t)}
		}
	case map[string]any:
		if bv, ok := b.(map[string]any); ok {
			return vlInterpolateAnyMaps(av, bv, t)
		}
	case map[string]float64:
		if bv, ok := b.(map[string]float64); ok {
			return vlInterpolateFloatMaps(av, bv, t)
		}
	}
	if t < 0.5 {
		return vlCloneAny(a)
	}
	return vlCloneAny(b)
}

func vlInterpolateAnyMaps(a, b map[string]any, t float64) map[string]any {
	out := make(map[string]any)
	keys := map[string]bool{}
	for _, k := range slices.Sorted(maps.Keys(a)) {
		keys[k] = true
	}
	for _, k := range slices.Sorted(maps.Keys(b)) {
		keys[k] = true
	}
	all := make([]string, 0, len(keys))
	for _, k := range slices.Sorted(maps.Keys(keys)) {
		all = append(all, k)
	}
	slices.Sort(all)
	for _, k := range all {
		av, inA := a[k]
		bv, inB := b[k]
		switch {
		case inA && inB:
			out[k] = vlInterpolateAny(av, bv, t)
		case inA:
			out[k] = vlCloneAny(av)
		default:
			out[k] = vlCloneAny(bv)
		}
	}
	return out
}

func vlInterpolateFloatMaps(a, b map[string]float64, t float64) map[string]float64 {
	out := make(map[string]float64)
	keys := map[string]bool{}
	for _, k := range slices.Sorted(maps.Keys(a)) {
		keys[k] = true
	}
	for _, k := range slices.Sorted(maps.Keys(b)) {
		keys[k] = true
	}
	all := make([]string, 0, len(keys))
	for _, k := range slices.Sorted(maps.Keys(keys)) {
		all = append(all, k)
	}
	slices.Sort(all)
	for _, k := range all {
		av, inA := a[k]
		bv, inB := b[k]
		switch {
		case inA && inB:
			out[k] = lerp(av, bv, t)
		case inA:
			out[k] = av
		default:
			out[k] = bv
		}
	}
	return out
}

func vlInterpolateReflectValue(a, b reflect.Value, t float64) reflect.Value {
	if !a.IsValid() {
		return b
	}
	if !b.IsValid() || a.Type() != b.Type() {
		if t < 0.5 {
			return a
		}
		return b
	}
	switch a.Kind() {
	case reflect.Float32, reflect.Float64:
		out := reflect.New(a.Type()).Elem()
		out.SetFloat(lerp(a.Float(), b.Float(), t))
		return out
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		out := reflect.New(a.Type()).Elem()
		out.SetInt(int64(math.Round(lerp(float64(a.Int()), float64(b.Int()), t))))
		return out
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		out := reflect.New(a.Type()).Elem()
		out.SetUint(uint64(math.Round(lerp(float64(a.Uint()), float64(b.Uint()), t))))
		return out
	case reflect.String:
		out := reflect.New(a.Type()).Elem()
		out.SetString(vlInterpolateString(a.String(), b.String(), t))
		return out
	case reflect.Struct:
		out := reflect.New(a.Type()).Elem()
		out.Set(a)
		typ := a.Type()
		for i := 0; i < typ.NumField(); i++ {
			if !out.Field(i).CanSet() {
				continue
			}
			out.Field(i).Set(vlInterpolateReflectValue(a.Field(i), b.Field(i), t))
		}
		return out
	case reflect.Array:
		out := reflect.New(a.Type()).Elem()
		out.Set(a)
		for i := 0; i < a.Len(); i++ {
			out.Index(i).Set(vlInterpolateReflectValue(a.Index(i), b.Index(i), t))
		}
		return out
	default:
		if t < 0.5 {
			return a
		}
		return b
	}
}

func vlInterpolateEnvironment(a, b *Environment, t float64) *Environment {
	if a == nil && b == nil {
		return nil
	}
	if a == nil {
		return vlCloneEnvironment(b)
	}
	if b == nil {
		return vlCloneEnvironment(a)
	}
	out := vlInterpolateReflectValue(reflect.ValueOf(*a), reflect.ValueOf(*b), t)
	env, ok := out.Interface().(Environment)
	if !ok {
		return vlCloneEnvironment(b)
	}
	return &env
}

func vlInterpolateLight(a, b LightLook, t float64) LightLook {
	out := LightLook{}
	switch {
	case a.Color == "" && b.Color == "":
		out.Color = ""
	case a.Color == "":
		out.Color = b.Color
	case b.Color == "":
		out.Color = a.Color
	default:
		out.Color = vlInterpolateString(a.Color, b.Color, t)
	}
	switch {
	case a.GroundColor == "" && b.GroundColor == "":
		out.GroundColor = ""
	case a.GroundColor == "":
		out.GroundColor = b.GroundColor
	case b.GroundColor == "":
		out.GroundColor = a.GroundColor
	default:
		out.GroundColor = vlInterpolateString(a.GroundColor, b.GroundColor, t)
	}
	if a.Intensity != nil && b.Intensity != nil {
		v := lerp(*a.Intensity, *b.Intensity, t)
		out.Intensity = &v
	} else if a.Intensity != nil {
		out.Intensity = vlCloneFloat64(a.Intensity)
	} else {
		out.Intensity = vlCloneFloat64(b.Intensity)
	}
	if a.Position != nil && b.Position != nil {
		out.Position = &Vector3{
			X: lerp(a.Position.X, b.Position.X, t),
			Y: lerp(a.Position.Y, b.Position.Y, t),
			Z: lerp(a.Position.Z, b.Position.Z, t),
		}
	} else if a.Position != nil {
		out.Position = vlCloneVector3(a.Position)
	} else {
		out.Position = vlCloneVector3(b.Position)
	}
	if a.Direction != nil && b.Direction != nil {
		out.Direction = &Vector3{
			X: lerp(a.Direction.X, b.Direction.X, t),
			Y: lerp(a.Direction.Y, b.Direction.Y, t),
			Z: lerp(a.Direction.Z, b.Direction.Z, t),
		}
	} else if a.Direction != nil {
		out.Direction = vlCloneVector3(a.Direction)
	} else {
		out.Direction = vlCloneVector3(b.Direction)
	}
	if a.Range != nil && b.Range != nil {
		v := lerp(*a.Range, *b.Range, t)
		out.Range = &v
	} else if a.Range != nil {
		out.Range = vlCloneFloat64(a.Range)
	} else {
		out.Range = vlCloneFloat64(b.Range)
	}
	return out
}

func vlInterpolateUniformSets(a, b map[string]map[string]any, t float64) map[string]map[string]any {
	if a == nil && b == nil {
		return nil
	}
	out := make(map[string]map[string]any)
	keys := map[string]bool{}
	for _, k := range slices.Sorted(maps.Keys(a)) {
		keys[k] = true
	}
	for _, k := range slices.Sorted(maps.Keys(b)) {
		keys[k] = true
	}
	all := make([]string, 0, len(keys))
	for _, k := range slices.Sorted(maps.Keys(keys)) {
		all = append(all, k)
	}
	slices.Sort(all)
	for _, k := range all {
		av, inA := a[k]
		bv, inB := b[k]
		switch {
		case inA && inB:
			out[k] = vlInterpolateAnyMaps(av, bv, t)
		case inA:
			out[k] = vlCloneAnyMap(av)
		default:
			out[k] = vlCloneAnyMap(bv)
		}
	}
	return out
}

// InterpolateVisualLook blends a toward b by t (clamped to [0,1]). At the
// endpoints it returns an exact deep copy of a (t<=0) or b (t>=1). Numeric
// fields lerp, "#rgb"/"#rgba"/"#rrggbb"/"#rrggbbaa" colours lerp per channel,
// numeric slices lerp element-wise, missing keys take the present side's
// value, and everything
// else (preset names, booleans, mismatched shapes) steps at t=0.5.
func InterpolateVisualLook(a, b VisualLook, t float64) VisualLook {
	t = clamp01(t)
	if t <= 0 {
		return vlCloneVisualLook(a)
	}
	if t >= 1 {
		return vlCloneVisualLook(b)
	}
	out := VisualLook{
		Environment:      vlInterpolateEnvironment(a.Environment, b.Environment, t),
		PostUniforms:     vlInterpolateUniformSets(a.PostUniforms, b.PostUniforms, t),
		MaterialUniforms: vlInterpolateUniformSets(a.MaterialUniforms, b.MaterialUniforms, t),
		ObjectUniforms:   vlInterpolateUniformSets(a.ObjectUniforms, b.ObjectUniforms, t),
	}
	// Lights: union of IDs.
	lightKeys := map[string]bool{}
	for _, k := range slices.Sorted(maps.Keys(a.Lights)) {
		lightKeys[k] = true
	}
	for _, k := range slices.Sorted(maps.Keys(b.Lights)) {
		lightKeys[k] = true
	}
	if len(lightKeys) > 0 {
		out.Lights = make(map[string]LightLook, len(lightKeys))
		all := make([]string, 0, len(lightKeys))
		for _, k := range slices.Sorted(maps.Keys(lightKeys)) {
			all = append(all, k)
		}
		slices.Sort(all)
		for _, k := range all {
			av, inA := a.Lights[k]
			bv, inB := b.Lights[k]
			switch {
			case inA && inB:
				out.Lights[k] = vlInterpolateLight(av, bv, t)
			case inA:
				out.Lights[k] = vlCloneLightLook(av)
			default:
				out.Lights[k] = vlCloneLightLook(bv)
			}
		}
	}
	// PostParams: union of kinds, then union of parameter names.
	postKeys := map[string]bool{}
	for _, k := range slices.Sorted(maps.Keys(a.PostParams)) {
		postKeys[k] = true
	}
	for _, k := range slices.Sorted(maps.Keys(b.PostParams)) {
		postKeys[k] = true
	}
	if len(postKeys) > 0 {
		out.PostParams = make(map[string]map[string]float64, len(postKeys))
		all := make([]string, 0, len(postKeys))
		for _, k := range slices.Sorted(maps.Keys(postKeys)) {
			all = append(all, k)
		}
		slices.Sort(all)
		for _, kind := range all {
			out.PostParams[kind] = vlInterpolateFloatMaps(a.PostParams[kind], b.PostParams[kind], t)
		}
	}
	return out
}

// Lerp blends look toward to by t; it is InterpolateVisualLook as a method.
func (look VisualLook) Lerp(to VisualLook, t float64) VisualLook {
	return InterpolateVisualLook(look, to, t)
}

// --- TransitionCommands -----------------------------------------------------

// TransitionCommands renders the look as scene commands in a deterministic
// order: environment, lights (sorted by ID), a single coalesced patch-uniforms
// command (object uniforms sorted by ID, then material uniforms sorted by
// ID), built-in post params (sorted by kind), then custom post uniforms
// (sorted by name). Validation errors from the underlying command
// constructors are propagated.
func (look VisualLook) TransitionCommands() ([]Command, error) {
	var cmds []Command

	if look.Environment != nil {
		envIR := (Props{Environment: *look.Environment}).SceneIR().Environment
		cmds = append(cmds, SetSceneEnvironmentCommand(envIR))
	}

	for _, id := range slices.Sorted(maps.Keys(look.Lights)) {
		if id == "" {
			return nil, fmt.Errorf("scene: visual look light ID must not be empty")
		}
		l := look.Lights[id]
		patch := map[string]any{}
		if l.Color != "" {
			patch["color"] = l.Color
		}
		if l.GroundColor != "" {
			patch["groundColor"] = l.GroundColor
		}
		if l.Intensity != nil {
			patch["intensity"] = *l.Intensity
		}
		if l.Position != nil {
			patch["x"] = l.Position.X
			patch["y"] = l.Position.Y
			patch["z"] = l.Position.Z
		}
		if l.Direction != nil {
			patch["directionX"] = l.Direction.X
			patch["directionY"] = l.Direction.Y
			patch["directionZ"] = l.Direction.Z
		}
		if l.Range != nil {
			patch["range"] = *l.Range
		}
		if len(patch) == 0 {
			continue
		}
		cmds = append(cmds, Command{Kind: CommandSetLight, ObjectID: id, Data: patch})
	}

	uniformPatches := func(sets map[string]map[string]any, target UniformTargetKind, what string) ([]UniformPatch, error) {
		var patches []UniformPatch
		for _, id := range slices.Sorted(maps.Keys(sets)) {
			if id == "" {
				return nil, fmt.Errorf("scene: visual look %s ID must not be empty", what)
			}
			if len(sets[id]) == 0 {
				continue
			}
			patches = append(patches, UniformPatch{Target: target, ID: id, Uniforms: vlCloneAnyMap(sets[id])})
		}
		return patches, nil
	}

	// Coalesce object- and material-uniform patches into a single
	// PatchUniforms command: two separate CommandPatchUniforms commands
	// share Kind and ObjectID (""), so transitionCommandMap would key both
	// as "19:" and drop one. Object patches (sorted by ID) come first,
	// then material patches (sorted by ID).
	var allUniformPatches []UniformPatch
	if len(look.ObjectUniforms) > 0 {
		patches, err := uniformPatches(look.ObjectUniforms, UniformTargetObject, "object uniform")
		if err != nil {
			return nil, err
		}
		allUniformPatches = append(allUniformPatches, patches...)
	}
	if len(look.MaterialUniforms) > 0 {
		patches, err := uniformPatches(look.MaterialUniforms, UniformTargetMaterial, "material uniform")
		if err != nil {
			return nil, err
		}
		allUniformPatches = append(allUniformPatches, patches...)
	}
	if len(allUniformPatches) > 0 {
		cmd, err := PatchUniformsCommand(allUniformPatches)
		if err != nil {
			return nil, err
		}
		cmds = append(cmds, cmd)
	}

	if len(look.PostParams) > 0 {
		var patches []PostEffectPatch
		for _, kind := range slices.Sorted(maps.Keys(look.PostParams)) {
			if !vlKnownPostParamKinds[kind] {
				return nil, fmt.Errorf("scene: visual look post params kind %q is not a built-in post effect", kind)
			}
			if len(look.PostParams[kind]) == 0 {
				continue
			}
			patches = append(patches, PostEffectPatch{Kind: kind, Params: vlCloneFloatMap(look.PostParams[kind])})
		}
		if len(patches) > 0 {
			cmd, err := SetPostEffectParamsCommand(patches)
			if err != nil {
				return nil, err
			}
			cmds = append(cmds, cmd)
		}
	}

	if len(look.PostUniforms) > 0 {
		var patches []PostUniformPatch
		for _, name := range slices.Sorted(maps.Keys(look.PostUniforms)) {
			if name == "" {
				return nil, fmt.Errorf("scene: visual look post uniform name must not be empty")
			}
			if len(look.PostUniforms[name]) == 0 {
				continue
			}
			patches = append(patches, PostUniformPatch{Name: name, Uniforms: vlCloneAnyMap(look.PostUniforms[name])})
		}
		if len(patches) > 0 {
			cmds = append(cmds, SetPostUniformsCommand(patches))
		}
	}
	return cmds, nil
}

// CommandTransition builds a CommandTransition from this look to to by
// rendering both looks as commands via TransitionCommands. Prepare the
// result (CommandTransition.Prepare) to sample intermediate poses.
func (look VisualLook) CommandTransition(to VisualLook) (CommandTransition, error) {
	fromCmds, err := look.TransitionCommands()
	if err != nil {
		return CommandTransition{}, err
	}
	toCmds, err := to.TransitionCommands()
	if err != nil {
		return CommandTransition{}, err
	}
	return CommandTransition{From: fromCmds, To: toCmds}, nil
}
