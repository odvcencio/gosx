package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/markup"
)

func TestResumablePolicyAttrsRenderAllTriggersDeterministically(t *testing.T) {
	tests := []struct {
		name   string
		policy hydrate.ResumablePolicy
		want   string
	}{
		{name: "immediate", policy: hydrate.ResumablePolicy{Trigger: hydrate.TriggerImmediate}, want: `data-gosx-hydrate="immediate"`},
		{name: "visible", policy: hydrate.ResumablePolicy{Trigger: hydrate.TriggerVisible}, want: `data-gosx-hydrate="visible"`},
		{name: "idle", policy: hydrate.ResumablePolicy{Trigger: hydrate.TriggerIdle}, want: `data-gosx-hydrate="idle"`},
		{name: "interaction", policy: hydrate.ResumablePolicy{Trigger: hydrate.TriggerInteraction}, want: `data-gosx-hydrate="interaction"`},
		{
			name:   "media",
			policy: hydrate.ResumablePolicy{Trigger: hydrate.TriggerMedia, Media: "  (min-width: 40em) & (orientation: landscape)  "},
			want:   `data-gosx-hydrate="media" data-gosx-hydrate-media="(min-width: 40em) &amp; (orientation: landscape)"`,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			attrs, err := ResumablePolicyAttrs(test.policy)
			if err != nil {
				t.Fatal(err)
			}
			got := markup.RenderAttrs(attrs)
			if !strings.HasPrefix(got, " data-gosx-hydrate=") || strings.TrimSpace(got) != test.want {
				t.Fatalf("attributes = %q, want %q", got, test.want)
			}
			repeated, err := ResumablePolicyAttrs(test.policy)
			if err != nil || markup.RenderAttrs(repeated) != got {
				t.Fatalf("attribute rendering is not deterministic: %q, %v", markup.RenderAttrs(repeated), err)
			}
		})
	}
}

func TestResumablePolicyAttrsRejectInvalidPolicies(t *testing.T) {
	for _, policy := range []hydrate.ResumablePolicy{
		{Trigger: "unknown"},
		{Trigger: hydrate.TriggerVisible, Media: "(min-width: 40em)"},
		{Trigger: hydrate.TriggerMedia},
		{Trigger: hydrate.TriggerMedia, Media: " \t "},
	} {
		attrs, err := ResumablePolicyAttrs(policy)
		if err == nil {
			t.Errorf("policy %+v was accepted", policy)
		}
		if len(attrs) != 0 || strings.Contains(markup.RenderAttrs(attrs), "data-gosx-hydrate") {
			t.Errorf("invalid policy %+v emitted attributes: %q", policy, markup.RenderAttrs(attrs))
		}
	}
}
