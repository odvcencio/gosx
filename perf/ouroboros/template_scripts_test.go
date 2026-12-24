package ouroboros

import "testing"

// `gosx init` copies these scripts into new projects. The runtime does not
// contain them, so they stay out of the source totals.
func TestInitTemplateScriptsAreOutsideTheRuntimeBaseline(t *testing.T) {
	for _, rel := range []string{
		"cmd/gosx/templates/docs/public/runtime/watch-transport.js",
		"cmd/gosx/template-scripts/watch-transport.ts",
	} {
		excluded, ok := classifyExcluded(rel)
		if !ok || excluded.Kind != "template" {
			t.Errorf("classifyExcluded(%s) = %+v, %v; want a template exclusion", rel, excluded, ok)
		}
	}
}
