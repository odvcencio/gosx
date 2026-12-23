package strictcheck

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckRejectsExpressionsAPageCannotRun(t *testing.T) {
	check := func(name, hole string) error {
		dir := t.TempDir()
		source := "package app\n\nfunc Page() Node {\n\treturn <p>{" + hole + "}</p>\n}\n"
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(source), 0o644); err != nil {
			t.Fatal(err)
		}
		return CheckFileWithOptions(context.Background(), path, Options{})
	}
	err := check("page.gsx", `data.items[0:1]`)
	if err == nil || !strings.Contains(err.Error(), "x.Slice(a, b)") || !strings.Contains(err.Error(), "page.gsx:4:") {
		t.Fatalf("slice in a page: %v, want the advice with file, line and column", err)
	}
	for _, hole := range []string{`data.name.ToUpper()`, `"a" + (data.on ? "b" : "c")`, `helper(data.name)`} {
		if err := check("page.gsx", hole); err != nil {
			t.Errorf("{%s}: %v", hole, err)
		}
	}
}
