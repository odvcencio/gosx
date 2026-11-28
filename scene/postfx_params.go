package scene

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// PostEffectPatch changes the numbers of one built-in post effect in a running
// scene. Kind is the effect's wire kind (PostEffectKindDOF, PostEffectKindTonemap)
// and Params maps a parameter's wire name to its new value. The patch applies to
// every effect of that kind the chain holds.
type PostEffectPatch struct {
	Kind   string             `json:"kind"`
	Params map[string]float64 `json:"params"`
}

// postEffectPatchable is the data behind SetPostEffectParamsCommand: for each
// effect kind, the parameters a patch may change. Each is a number the renderers
// read from the effect on every frame. A parameter left out would change the
// shader's text (the tone mapper's mode and contrast are compiled into it) or a
// render target's size, which a patch cannot do without building a pipeline.
// Each parameter is positive: zero means "use the default" in the effect's own
// constructor, so a patch of zero would be ambiguous.
var postEffectPatchable = map[string][]string{
	PostEffectKindDOF:     {"aperture", "focusDistance", "maxBlur"},
	PostEffectKindTonemap: {"exposure"},
}

// PatchablePostEffectParams returns, for each built-in effect kind, the sorted
// parameters SetPostEffectParamsCommand accepts.
func PatchablePostEffectParams() map[string][]string {
	out := make(map[string][]string, len(postEffectPatchable))
	for kind, keys := range postEffectPatchable {
		out[kind] = append([]string(nil), keys...)
		sort.Strings(out[kind])
	}
	return out
}

// SetPostEffectParamsCommand changes built-in post effects' numbers without
// replacing the chain: depth of field's focusDistance (yards, positive),
// aperture and maxBlur (positive), and the tone mapper's exposure (positive).
// The browser merges the numbers into the effects it already runs, so no
// pipeline, shader module or render target is built, and the next frame draws
// with them. It rides the same diff protocol as SetPostUniformsCommand and can
// be sent in one batch with other commands.
//
// The whole batch is refused, with an error that names the kind and the
// parameter, when a kind is not patchable, a parameter would change shader text
// or is unknown, or a value is not a finite positive number. (The effects' own
// constructors do not clamp: a zero is replaced by the default, so a patch of
// zero or less is refused instead of turning into something else.) A patch for a
// kind the running chain does not hold is counted by the browser as a miss
// (data-gosx-scene3d-post-effect-patch-misses) and reported in its console.
func SetPostEffectParamsCommand(patches []PostEffectPatch) (Command, error) {
	out := make([]PostEffectPatch, 0, len(patches))
	for _, p := range patches {
		if strings.TrimSpace(p.Kind) == "" {
			return Command{}, fmt.Errorf("scene: post effect patch has no kind")
		}
		keys, ok := postEffectPatchable[p.Kind]
		if !ok {
			return Command{}, fmt.Errorf("scene: post effect kind %q has no patchable parameters (patchable kinds: %s)", p.Kind, patchableKinds())
		}
		for key, value := range p.Params {
			if !containsString(keys, key) {
				return Command{}, fmt.Errorf("scene: post effect %q parameter %q is not patchable: it is unknown or would change shader text (patchable: %s)", p.Kind, key, strings.Join(sortedCopy(keys), ", "))
			}
			if math.IsNaN(value) || math.IsInf(value, 0) || value <= 0 {
				return Command{}, fmt.Errorf("scene: post effect %q parameter %q = %v: want a finite number above zero", p.Kind, key, value)
			}
		}
		if len(p.Params) == 0 {
			continue
		}
		out = append(out, p)
	}
	return Command{Kind: CommandSetPostEffectParams, Data: map[string]any{"effects": out}}, nil
}

func patchableKinds() string {
	kinds := make([]string, 0, len(postEffectPatchable))
	for kind := range postEffectPatchable {
		kinds = append(kinds, kind)
	}
	sort.Strings(kinds)
	return strings.Join(kinds, ", ")
}

func sortedCopy(in []string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

func containsString(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
