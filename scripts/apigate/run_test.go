package main

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestRunAgainstATag drives git, apidiff and the checks on a tiny module. It
// downloads the pinned apidiff on first use.
func TestRunAgainstATag(t *testing.T) {
	if testing.Short() {
		t.Skip("builds apidiff")
	}
	root := t.TempDir()
	write := func(name, body string) {
		t.Helper()
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"}, args...)...)
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	write("go.mod", "module example.com/m\n\ngo 1.26\n")
	write("scripts/pkgmap/layers.txt", ". scene stable\nweb web stable\n")
	write(".github/api-breaks.txt", "# Baseline: v0.1.0\n")
	write("CHANGELOG.md", "## Unreleased\n\n## v0.1.0\n")
	write("m.go", "// Package m is a test.\npackage m\n")
	write("web/web.go", "// Package web is a test.\npackage web\n\n// Kept stays.\nfunc Kept() {}\n")
	write("web/web_js.go", "//go:build js\n\npackage web\n\n// Gone is wasm only.\nfunc Gone() {}\n")
	git("init", "-q")
	git("add", "-A")
	git("commit", "-qm", "one")
	git("tag", "v0.1.0")

	res, err := run(root, root, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Failures) != 0 {
		t.Fatalf("unchanged tree fails:\n%s", res)
	}

	write("web/web_js.go", "//go:build js\n\npackage web\n")
	res, err = run(root, root, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if got := res.String(); !strings.Contains(got, "- ./web.Gone: removed") {
		t.Fatalf("a removal in a js/wasm file is not reported:\n%s", got)
	}
}
