package lsp

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The generated workspace has 1,000 source files: a base package and 99
// packages that import it, each with 9 .go files and 1 .gsx file.
const (
	benchPackages        = 100
	benchFilesPerPackage = 10
)

func benchWorkspace(b *testing.B) string {
	b.Helper()
	b.Setenv("GOWORK", "off")
	files := map[string]string{"go.mod": "module example.com/bench\n\ngo 1.24\n"}
	files["p000/base.go"] = "package p000\n\ntype User struct {\n\tName string\n}\n"
	for f := 1; f < benchFilesPerPackage; f++ {
		files[fmt.Sprintf("p000/f%d.go", f)] = fmt.Sprintf("package p000\n\nfunc F%d(u User) string { return u.Name }\n", f)
	}
	for p := 1; p < benchPackages; p++ {
		dir, name := fmt.Sprintf("p%03d", p), fmt.Sprintf("p%03d", p)
		for f := 0; f < benchFilesPerPackage-1; f++ {
			files[fmt.Sprintf("%s/f%d.go", dir, f)] = fmt.Sprintf("package %s\n\nimport \"example.com/bench/p000\"\n\nfunc F%d(u p000.User) string { return u.Name }\n", name, f)
		}
		files[dir+"/view.gsx"] = fmt.Sprintf("package %s\n\nimport \"example.com/bench/p000\"\n\ncomponent View(props: p000.User) {\n\treturn <div>{props.Name}</div>\n}\n", name)
	}
	root := b.TempDir()
	writeTree(b, root, files)
	return root
}

// benchQuery is a position on the field User.Name, used by every package.
func benchQuery(root string) (string, Position) {
	return filepath.Join(root, "p000", "base.go"), Position{Line: 3, Character: 1}
}

func warmIndex(b *testing.B, root string) *wsIndex {
	b.Helper()
	w := newWSIndex([]string{root})
	w.refresh(nil, false)
	path, pos := benchQuery(root)
	if got := len(w.references(path, pos, true)); got != 1000 {
		b.Fatalf("%d references, want 1000", got)
	}
	return w
}

func reportWork(b *testing.B, w *wsIndex, read, parsed, checked int) {
	n := float64(b.N)
	b.ReportMetric(float64(w.read-read)/n, "files-read/op")
	b.ReportMetric(float64(w.parsed-parsed)/n, "files-parsed/op")
	b.ReportMetric(float64(w.checked-checked)/n, "packages-checked/op")
}

func BenchmarkIndexFirst(b *testing.B) {
	root := benchWorkspace(b)
	b.ReportAllocs()
	var read, parsed, checked int
	for b.Loop() {
		w := warmIndex(b, root)
		read, parsed, checked = read+w.read, parsed+w.parsed, checked+w.checked
	}
	b.ReportMetric(float64(read)/float64(b.N), "files-read/op")
	b.ReportMetric(float64(parsed)/float64(b.N), "files-parsed/op")
	b.ReportMetric(float64(checked)/float64(b.N), "packages-checked/op")
}

func BenchmarkIndexOneFileUpdate(b *testing.B) {
	root := benchWorkspace(b)
	w := warmIndex(b, root)
	file := filepath.Join(root, "p000", "f1.go")
	original, err := os.ReadFile(file)
	if err != nil {
		b.Fatal(err)
	}
	_, pos := benchQuery(root)
	path := filepath.Join(root, "p000", "base.go")
	b.ReportAllocs()
	read, parsed, checked := w.read, w.parsed, w.checked
	edit := 0
	for b.Loop() {
		edit++
		text := strings.Replace(string(original), "return u.Name", fmt.Sprintf("return u.Name + \"%d\"", edit), 1)
		if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
			b.Fatal(err)
		}
		w.touch(file)
		w.refresh(nil, false)
		if len(w.highlights(path, pos)) == 0 {
			b.Fatal("no highlights")
		}
	}
	reportWork(b, w, read, parsed, checked)
}

func BenchmarkIndexFindReferences(b *testing.B) {
	root := benchWorkspace(b)
	w := warmIndex(b, root)
	path, pos := benchQuery(root)
	b.ReportAllocs()
	read, parsed, checked := w.read, w.parsed, w.checked
	for b.Loop() {
		w.refresh(nil, false)
		w.references(path, pos, true)
	}
	reportWork(b, w, read, parsed, checked)
}

func BenchmarkIndexRename(b *testing.B) {
	root := benchWorkspace(b)
	w := warmIndex(b, root)
	path, pos := benchQuery(root)
	b.ReportAllocs()
	read, parsed, checked := w.read, w.parsed, w.checked
	for b.Loop() {
		// As the server does: compare with the disk, then compute the edit.
		w.refresh(nil, true)
		if _, err := w.rename(path, pos, "Title"); err != nil {
			b.Fatal(err)
		}
	}
	reportWork(b, w, read, parsed, checked)
}
