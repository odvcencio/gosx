package pagegen_test

import (
	"bytes"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/route"
)

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var out bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&out)
	t.Cleanup(func() { log.SetOutput(previous) })
	return &out
}

// editedCopy writes a fixture under its own name with one change.
func editedCopy(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "app", filepath.FromSlash(name)))
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	path := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(data, "\n// edited\n"...), 0o644); err != nil {
		t.Fatal(err)
	}
	return root
}

// A page that will not be used is named when the router is built, once.
func TestStaleCompiledPageIsLoggedAtStartup(t *testing.T) {
	root := editedCopy(t, "rows/page.gsx")
	out := captureLog(t)
	for range 2 {
		if err := route.NewRouter().AddDir(root, route.FileRoutesOptions{Modules: route.NewFileModuleRegistry()}); err != nil {
			t.Fatal(err)
		}
	}
	const want = "compiled page rows/page.gsx is not used: the source file differs"
	if got := strings.Count(out.String(), want); got != 1 {
		t.Fatalf("logged %d times, want once: %q", got, out.String())
	}
}

func TestDifferentLoweringIsLoggedAndReported(t *testing.T) {
	const name = "lowering/page.gsx"
	source := []byte("package app\n\nfunc Page() Node {\n\treturn <p>lowering</p>\n}\n")
	root := t.TempDir()
	path := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, source, 0o644); err != nil {
		t.Fatal(err)
	}
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: route.CompiledSourceHash(source), IRDigest: "another gosx", Component: "Page", Source: name,
		Render: func(w *route.PageWriter) { w.Raw("generated") },
	})
	out := captureLog(t)
	node, err := route.DefaultFileRenderer(&route.RouteContext{}, route.FilePage{FilePath: path})
	if err != nil {
		t.Fatal(err)
	}
	if html := gosx.RenderHTML(node); html != "<p>lowering</p>" {
		t.Fatalf("served %q, want the interpreted page", html)
	}
	for _, text := range []string{out.String(), strings.Join(route.VerifyCompiledPages(root), "\n")} {
		if !strings.Contains(text, name) || !strings.Contains(text, "lowers the source differently") {
			t.Errorf("reason missing: %q", text)
		}
	}
}
