package island

import (
	"strings"

	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/markup"
)

// ResumablePolicyAttrs converts a hydration policy into the deterministic HTML
// attributes consumed by the island runtime. Media is emitted only for media
// policies, after the trigger attribute. Invalid policies produce no attributes.
func ResumablePolicyAttrs(policy hydrate.ResumablePolicy) (markup.AttrList, error) {
	if err := hydrate.ValidateResumablePolicy(policy); err != nil {
		return nil, err
	}
	attrs := markup.AttrList{
		markup.Attr("data-gosx-hydrate", string(policy.Trigger)),
	}
	if policy.Trigger == hydrate.TriggerMedia {
		attrs = append(attrs, markup.Attr("data-gosx-hydrate-media", strings.TrimSpace(policy.Media)))
	}
	return attrs, nil
}

// HydrationAttrs is a concise alias for [ResumablePolicyAttrs].
func HydrationAttrs(policy hydrate.ResumablePolicy) (markup.AttrList, error) {
	return ResumablePolicyAttrs(policy)
}

// ResumableAttrs is an alias for [ResumablePolicyAttrs].
func ResumableAttrs(policy hydrate.ResumablePolicy) (markup.AttrList, error) {
	return ResumablePolicyAttrs(policy)
}
