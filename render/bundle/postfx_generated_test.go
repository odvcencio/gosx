package bundle

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestGeneratedPostShadersMatchBrowser(t *testing.T) {
	for _, post := range []struct{ file, name, embedded string }{
		{"webgpu-compose-present-shader.ts", "SCENE_SELENA_COMPOSE_PRESENT_WGSL", composePresentWGSL},
		{"webgpu-bloom-bright-shader.ts", "SCENE_SELENA_BLOOM_BRIGHT_WGSL", brightPassWGSL},
	} {
		t.Run(post.name, func(t *testing.T) {
			source, err := os.ReadFile(filepath.Join("../../client/runtime/scene3d", post.file))
			if err != nil {
				t.Fatal(err)
			}
			_, literal, found := strings.Cut(string(source), "const "+post.name+" = ")
			if !found {
				t.Fatal("missing generated WGSL export")
			}
			literal, found = strings.CutSuffix(literal, ";\n")
			if !found {
				t.Fatal("incomplete generated WGSL module")
			}
			browser, err := strconv.Unquote(literal)
			if err != nil {
				t.Fatal(err)
			}
			if post.embedded == "" || post.embedded != browser {
				t.Fatal("native and browser WGSL differ; regenerate with cmd/buildbootstrap")
			}
		})
	}
}

func TestToneMapModeCode(t *testing.T) {
	for name, want := range map[string]float32{"linear": 0, "none": 0, "aces": 1, "reinhard": 2, "filmic": 3, "gt": 5, "agx": 6, "pbr_neutral": 7, "": 1, "unknown": 1, " ReInHaRd ": 2} {
		if got := toneMapModeCode(name); got != want {
			t.Errorf("mode %q = %g; want %g", name, got, want)
		}
	}
}
