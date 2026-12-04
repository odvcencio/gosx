package toolscript

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestEmbeddedScriptsCompileToJavaScript(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	for _, name := range []string{
		"perf/instrument.ts",
		"e2e/testdata/scene3d-hiz-reference.ts",
		"e2e/testdata/scene3d-taa-history.ts",
		"e2e/testdata/scene3d-taa-upscale.ts",
		"scripts/scene3d-temporal-reference/capture.ts",
		"scripts/scene3d-temporal-reference/resolve.ts",
		"game/audio/speech/voicerender/boothui/booth.ts",
		"game/audio/speech/voicerender/boothui/recorder-worklet.ts",
		"examples/gosx-docs/app/demos/scene3d-bench/buildasset/bake-detail.ts",
	} {
		t.Run(name, func(t *testing.T) {
			source, err := os.ReadFile(filepath.Join("..", "..", name))
			if err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(node, "--check")
			cmd.Stdin = strings.NewReader(Compile(string(source), name))
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("compiled JavaScript: %v: %s", err, out)
			}
		})
	}
}

func TestCompileRunsStandaloneScript(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	source := `interface Sample { value: number }
	(() => { const sample: Sample = {value: 42}; console.log(sample.value); })();`
	code := Compile(source, "sample.ts")
	out, err := exec.Command(node, "--eval", code).CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) != "42" {
		t.Fatalf("compiled script: %v: %s", err, out)
	}
}

func TestCompileRejectsInvalidSource(t *testing.T) {
	defer func() {
		if failure := recover(); failure == nil || !strings.Contains(failure.(string), "broken.ts") {
			t.Fatalf("compile diagnostic = %v, want source filename", failure)
		}
	}()
	Compile("const = ;", "broken.ts")
}
