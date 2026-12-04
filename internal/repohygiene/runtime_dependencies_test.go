package repohygiene

import (
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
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
		if strings.Contains(dependency, "/internal/runtimebundle") || strings.Contains(dependency, "/runtimetest") || strings.HasPrefix(dependency, "github.com/evanw/esbuild/") || strings.HasPrefix(dependency, "github.com/tdewolff/") {
			t.Errorf("server links build-tool dependency %s; see MODULES.md", dependency)
		}
	}
}

func TestRuntimeTestHelperIsTestOnly(t *testing.T) {
	err := filepath.WalkDir("../..", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if path != "../.." && (strings.HasPrefix(entry.Name(), ".") || entry.Name() == "node_modules" || entry.Name() == "vendor") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		rel, _ := filepath.Rel("../..", path)
		rel = filepath.ToSlash(rel)
		if strings.HasPrefix(rel, "runtimetest/") || strings.HasPrefix(rel, "internal/runtimetestroot/") {
			return nil
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, imp := range file.Imports {
			name, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				return err
			}
			if name == "m31labs.dev/gosx/runtimetest" || name == "m31labs.dev/gosx/internal/runtimetestroot" {
				t.Errorf("%s imports test-only runtime helper %s from non-test code", rel, name)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
