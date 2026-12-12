package main

import (
	"go/format"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A project's modules/modules.go is a tracked file, so what the generator
// writes must already be gofmt output: a repository that checks formatting
// must not have to skip it.
func TestRenderModulesPackageIsFormatted(t *testing.T) {
	for name, imports := range map[string][]string{
		"no imports":  nil,
		"two imports": {"example.com/app", "example.com/app/stack"},
	} {
		got := renderModulesPackage(imports)
		want, err := format.Source([]byte(got))
		if err != nil {
			t.Fatalf("%s: generated source does not parse: %v\n%s", name, err, got)
		}
		if got != string(want) {
			t.Errorf("%s: generated source is not gofmt output:\n got %q\nwant %q", name, got, want)
		}
	}
}

func TestSyncModulesPackageReadsModuleDirectiveVariants(t *testing.T) {
	for name, moduleLine := range map[string]string{
		"trailing comment": "module example.org/demo // application",
		"tab separator":    "module\texample.org/demo",
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			mustWriteFile(t, filepath.Join(dir, "go.mod"), moduleLine+"\n\ngo 1.24\n")
			mustWriteFile(t, filepath.Join(dir, "app", "home", "page.server.go"), "package home\n")
			if err := syncModulesPackage(dir); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(filepath.Join(dir, "modules", "modules.go"))
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(got), `_ "example.org/demo/app/home"`) {
				t.Fatalf("generated import missing/wrong:\n%s", got)
			}
		})
	}
}
