package scene

import (
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
)

// PostEffectPatch changes the numbers of one built-in post effect in a running
// scene. Kind is the effect's wire kind and Params maps a parameter's wire name
// to its new value. The patch applies to every effect of that kind.
type PostEffectPatch struct {
	Kind   string             `json:"kind"`
	Params map[string]float64 `json:"params"`
}

type postParamBound int

const (
	strictPositive postParamBound = iota
	nonNegative
)

// postEffectPatchable: per-kind wire parameters with bounds. Parameters omitted
// would change shader text or a render target size.
var postEffectPatchable = map[string]map[string]postParamBound{
	PostEffectKindDOF:            {"aperture": strictPositive, "focusDistance": strictPositive, "maxBlur": strictPositive},
	PostEffectKindTonemap:        {"exposure": strictPositive},
	PostEffectKindBloom:          {"threshold": nonNegative, "intensity": nonNegative, "radius": strictPositive},
	PostEffectKindVignette:       {"intensity": nonNegative},
	PostEffectKindColorGrade:     {"exposure": strictPositive, "contrast": nonNegative, "saturation": nonNegative},
	PostEffectKindSSAO:           {"radius": strictPositive, "intensity": nonNegative, "bias": nonNegative},
	PostEffectKindSharpen:        {"strength": nonNegative, "clamp": strictPositive},
	PostEffectKindContactShadows: {"distance": strictPositive, "thickness": strictPositive, "bias": nonNegative, "intensity": nonNegative},
}

// PatchablePostEffectParams returns, for each built-in effect kind, the sorted
// canonical wire parameters SetPostEffectParamsCommand accepts.
func PatchablePostEffectParams() map[string][]string {
	out := make(map[string][]string, len(postEffectPatchable))
	for _, kind := range slices.Sorted(maps.Keys(postEffectPatchable)) {
		out[kind] = slices.Sorted(maps.Keys(postEffectPatchable[kind]))
	}
	return out
}

func SetPostEffectParamsCommand(patches []PostEffectPatch) (Command, error) {
	out := make([]PostEffectPatch, 0, len(patches))
	for _, p := range patches {
		if strings.TrimSpace(p.Kind) == "" {
			return Command{}, fmt.Errorf("scene: post effect patch has no kind")
		}
		spec, ok := postEffectPatchable[p.Kind]
		if !ok {
			return Command{}, fmt.Errorf("scene: post effect kind %q has no patchable parameters (patchable kinds: %s)", p.Kind, patchableKinds())
		}
		params := make(map[string]float64, len(p.Params))
		for _, k := range slices.Sorted(maps.Keys(p.Params)) {
			params[k] = p.Params[k]
		}
		// Bloom strength is an alias for canonical wire key intensity.
		if p.Kind == PostEffectKindBloom {
			if strength, has := params["strength"]; has {
				if intensity, hasI := params["intensity"]; hasI && intensity != strength {
					return Command{}, fmt.Errorf("scene: post effect %q parameters \"strength\" and \"intensity\" disagree (%v != %v)", p.Kind, strength, intensity)
				}
				params["intensity"] = strength
				delete(params, "strength")
			}
		}
		accepted := slices.Sorted(maps.Keys(spec))
		if p.Kind == PostEffectKindBloom {
			accepted = append(accepted, "strength")
			slices.Sort(accepted)
		}
		for _, key := range slices.Sorted(maps.Keys(params)) {
			value := params[key]
			bound, ok := spec[key]
			if !ok {
				return Command{}, fmt.Errorf("scene: post effect %q parameter %q is not patchable: it is unknown or would change shader text (patchable: %s)", p.Kind, key, strings.Join(accepted, ", "))
			}
			if math.IsNaN(value) || math.IsInf(value, 0) {
				return Command{}, fmt.Errorf("scene: post effect %q parameter %q = %v: want a finite number", p.Kind, key, value)
			}
			if bound == strictPositive && value <= 0 {
				return Command{}, fmt.Errorf("scene: post effect %q parameter %q = %v: want a finite number above zero", p.Kind, key, value)
			}
			if bound == nonNegative && value < 0 {
				return Command{}, fmt.Errorf("scene: post effect %q parameter %q = %v: want a finite number at or above zero", p.Kind, key, value)
			}
		}
		if len(params) == 0 {
			continue
		}
		out = append(out, PostEffectPatch{Kind: p.Kind, Params: params})
	}
	return Command{Kind: CommandSetPostEffectParams, Data: map[string]any{"effects": out}}, nil
}

func patchableKinds() string {
	return strings.Join(slices.Sorted(maps.Keys(postEffectPatchable)), ", ")
}
