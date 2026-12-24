package lsp

import (
	"context"
	"go/token"
	"os"
	"path/filepath"
	"testing"
)

// One package with a type error must not cost the editor the types of the
// others. Go 1.28 exits with status 1 for it and still lists them all.
func TestExternalImporterSkipsOnlyTheBrokenPackage(t *testing.T) {
	dir := t.TempDir()
	for name, body := range map[string]string{
		"go.mod":           "module example.com/ws\n\ngo 1.26.0\n",
		"good/good.go":     "package good\n\ntype User struct{ Name string }\n",
		"broken/broken.go": "package broken\n\nconst Limit int = \"oops\"\n",
	} {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	external := newExternalImporter(token.NewFileSet())
	external.load(context.Background(), dir, []string{"example.com/ws/good", "example.com/ws/broken"})
	pkg, err := external.Import("example.com/ws/good")
	if err != nil {
		t.Fatalf("the healthy package has no types: %v", err)
	}
	if pkg.Scope().Lookup("User") == nil {
		t.Fatal("the healthy package lost its type User")
	}
	if _, err := external.Import("example.com/ws/broken"); err == nil {
		t.Fatal("the broken package must not import")
	}
}
