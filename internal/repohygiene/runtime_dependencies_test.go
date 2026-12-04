package repohygiene

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestServerDoesNotLinkRuntimeBundler(t *testing.T) {
	cmd := exec.Command("go", "list", "-deps", "./server")
	cmd.Dir = "../.."
	cmd.Env = append(os.Environ(), "GOWORK=off")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("list server dependencies: %v\n%s", err, out)
	}
	for _, dependency := range strings.Fields(string(out)) {
		if strings.Contains(dependency, "/internal/runtimebundle") || strings.HasPrefix(dependency, "github.com/evanw/esbuild/") || strings.HasPrefix(dependency, "github.com/tdewolff/") {
			t.Errorf("server links build-tool dependency %s; see MODULES.md", dependency)
		}
	}
}
