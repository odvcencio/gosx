package runtimebundle

import (
	"path/filepath"
	"strings"
	"testing"
)

// The committed page scripts must be exactly what their TypeScript produces.
func TestPageScriptsMatchTheirSources(t *testing.T) {
	if len(pageScripts) == 0 || len(devScripts) == 0 {
		t.Fatal("no page or dev scripts are registered")
	}
	if err := generatePageScripts(filepath.Join("..", "..", "client", "js"), true); err != nil {
		t.Fatal(err)
	}
}

func TestPageScriptsStayReadableClassicScripts(t *testing.T) {
	code, err := TranspileScript("fixture.ts", []byte(`interface Options { value: number }
(function () { var named = (p: Options): number => p.value; window.addEventListener("x", function () { named({ value: 1 }); }); })();
`))
	if err != nil {
		t.Fatal(err)
	}
	got := string(code)
	if strings.Contains(got, "interface") || strings.Contains(got, "export") || !strings.Contains(got, "var named = (p) => p.value;") {
		t.Fatalf("transpiled script = %s", got)
	}
}

// Dev scripts lose whitespace and types, and nothing else.
func TestDevScriptsKeepTheirNames(t *testing.T) {
	code, err := transpileScript("fixture.ts", []byte(`interface Options { value: number }
(function () { function showValue(options: Options) { return options.value !== 0; } showValue({ value: 1 }); })();
`), true)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := string(code), "(function(){function showValue(options){return options.value!==0}showValue({value:1})})();\n"; got != want {
		t.Fatalf("dev script = %q, want %q", got, want)
	}
}
