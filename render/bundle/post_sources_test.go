package bundle

import (
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/selena"
	"m31labs.dev/selena/parse"
)

// Compile the authored passes through Selena before the runtime artifacts are
// generated. Their descriptors are the binding contract for both renderers.
func TestPostSourcesCompile(t *testing.T) {
	for _, tc := range []struct {
		name     string
		uniforms int
		textures int
	}{
		{"bloom-bright", 16, 0},
		{"compose-present", 48, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source, err := os.ReadFile(filepath.Join("..", "..", "client", "runtime", "scene3d", "post", tc.name+".sel"))
			if err != nil {
				t.Fatal(err)
			}
			program, err := parse.Program(source)
			if err != nil {
				t.Fatal(err)
			}
			for i := range program.Funcs {
				program.Funcs[i].BindLocals = true
			}
			result, err := selena.CompileProgram(program, selena.CompileOptions{Targets: []selena.Target{selena.TargetWGSL}})
			if err != nil {
				t.Fatal(err)
			}
			if result.Layout.Kind != "post" || result.Layout.UniformBlock.Size != tc.uniforms || len(result.Layout.Textures) != tc.textures {
				t.Fatalf("unexpected post layout: %+v", result.Layout)
			}
			if result.Layout.WGSL.Group != 0 || result.Layout.WGSL.Binding != 4 {
				t.Fatalf("unexpected uniform binding: %+v", result.Layout.WGSL)
			}
		})
	}
}
