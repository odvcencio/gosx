package runtimebundle

import (
	"strings"
	"testing"
)

func TestDropDeadFunctionsKeepsEveryNamedOne(t *testing.T) {
	source := strings.Join([]string{
		"(function() {",
		"  // unused() is described here.",
		"  function unused(value) {",
		"    return chained(value);",
		"  }",
		"  function chained(value) { return value; }",
		"  async function called() {",
		"    return 1;",
		"  }",
		"  function byName() { return 2; }",
		"  function recursive() { return recursive(); }",
		"  window.api = { called, run: \"byName\" };",
		"})();",
	}, "\n")
	got := dropDeadFunctions(source)
	for _, gone := range []string{"function unused", "function chained", "function recursive"} {
		if strings.Contains(got, gone) {
			t.Errorf("%q still ships", gone)
		}
	}
	for _, kept := range []string{"async function called", "function byName", "window.api"} {
		if !strings.Contains(got, kept) {
			t.Errorf("%q was removed", kept)
		}
	}
	if strings.Count(got, "\n") != strings.Count(source, "\n") {
		t.Error("line numbers moved")
	}
}
