package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"
)

func readCodenames(t *testing.T) []string {
	t.Helper()
	data, err := os.ReadFile("codenames.txt")
	if err != nil {
		t.Fatal(err)
	}
	var words []string
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(strings.SplitN(line, "#", 2)[0])
		if line != "" {
			words = append(words, strings.ToLower(line))
		}
	}
	if len(words) == 0 {
		t.Fatal("codename list is empty")
	}
	return words
}

var publicBrowserName = regexp.MustCompile(`(?i)(?:data-gosx-|__gosx_)[a-z0-9_$-]+`)
var publicBuildTag = regexp.MustCompile(`(?i)\bgosx_[a-z0-9_]+\b`)
var migrationReplacement = regexp.MustCompile("replace `[^`]+` with `[^`]+`")

// codenameViolations checks syntax rather than banning ordinary words in data.
// Release history stays intact; Unreleased permits old names only on the left
// of an explicit replacement instruction so breaking changes remain actionable.
func codenameViolations(path string, data []byte, words []string) []string {
	var found []string
	check := func(kind, value string) {
		for _, word := range words {
			if strings.Contains(strings.ToLower(value), word) {
				found = append(found, fmt.Sprintf("%s: %s contains %q: %s", path, kind, word, value))
			}
		}
	}
	check("file or package path", path)
	if !utf8.Valid(data) {
		return found
	}
	source := string(data)
	if strings.HasSuffix(path, ".go") {
		f, err := parser.ParseFile(token.NewFileSet(), path, data, parser.ParseComments)
		if err != nil {
			return append(found, fmt.Sprintf("%s: parse Go source: %v", path, err))
		}
		check("package name", f.Name.Name)
		ast.Inspect(f, func(n ast.Node) bool {
			if id, ok := n.(*ast.Ident); ok && id.IsExported() {
				check("exported Go identifier", id.Name)
			}
			return true
		})
		for _, imp := range f.Imports {
			value, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				return append(found, fmt.Sprintf("%s: parse import: %v", path, err))
			}
			check("import path", value)
		}
	}
	for _, line := range strings.Split(source, "\n") {
		if strings.HasPrefix(line, "//go:build ") || strings.HasPrefix(line, "// +build ") {
			check("build tag", line)
		}
	}
	if path != "CHANGELOG.md" {
		for _, tag := range publicBuildTag.FindAllString(source, -1) {
			check("build tag", tag)
		}
		for _, name := range publicBrowserName.FindAllString(source, -1) {
			check("browser name", name)
		}
	}
	if strings.HasSuffix(path, ".md") && (strings.HasPrefix(path, "docs/") || path == "README.md") {
		check("documentation", source)
	}
	if path == "CHANGELOG.md" {
		inUnreleased := false
		inBreaking := false
		for _, line := range strings.Split(source, "\n") {
			if strings.HasPrefix(line, "## ") {
				inUnreleased = strings.TrimSpace(line) == "## Unreleased"
			}
			if strings.HasPrefix(line, "### ") {
				inBreaking = line == "### Breaking"
			}
			if inUnreleased {
				if inBreaking {
					line = migrationReplacement.ReplaceAllStringFunc(line, func(s string) string {
						return s[strings.Index(s, " with ")+6:]
					})
				}
				check("Unreleased changelog", line)
			}
		}
	}
	return found
}

func TestPublicSurfaceHasNoCodenames(t *testing.T) {
	words := readCodenames(t)
	root := filepath.Join("..", "..")
	files, err := publicFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, rel := range files {
		if rel == "scripts/pkgmap/codenames.txt" || rel == "scripts/pkgmap/codenames_test.go" {
			continue
		}
		path := filepath.Join(root, filepath.FromSlash(rel))
		// Skip symlinks and other non-regular entries: a lane's node_modules link
		// would otherwise be read as a file. A tracked file may also be deleted.
		if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
			continue
		}
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, violation := range codenameViolations(rel, data, words) {
			t.Error(violation)
		}
	}
}

// publicFiles lists the files git tracks and the new ones it does not ignore,
// as slash paths. Build output and other checkouts inside the tree stay out. A
// source archive has no git metadata, so there it walks the tree.
func publicFiles(root string) ([]string, error) {
	if out, err := gitOutput(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"); err == nil {
		files := strings.Split(strings.TrimRight(out, "\x00"), "\x00")
		if slices.Contains(files, "go.mod") {
			return files, nil
		}
	}
	var files []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", ".canopy", "node_modules", "build", "dist", ".gosx", ".cache":
				return fs.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(root, path)
		files = append(files, filepath.ToSlash(rel))
		return err
	})
	return files, err
}

func TestPublicFilesLeavesOutIgnoredCheckouts(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"go.mod", "new.go", ".gitignore", "other/copy.go"} {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("other/\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	files, err := publicFiles(root)
	if want := []string{".gitignore", "go.mod", "new.go", "other/copy.go"}; err != nil || !slices.Equal(files, want) {
		t.Fatalf("source archive: %v, %v; want %v", files, err, want)
	}
	if _, err := gitOutput(root, "init", "--quiet"); err != nil {
		t.Skip("git unavailable")
	}
	files, err = publicFiles(root)
	if want := []string{".gitignore", "go.mod", "new.go"}; err != nil || !slices.Equal(files, want) {
		t.Fatalf("checkout: %v, %v; want %v", files, err, want)
	}
}

func TestCodenameGuardRejectsPlantedNames(t *testing.T) {
	words := readCodenames(t)
	for _, word := range words {
		name := strings.ToUpper(word[:1]) + word[1:]
		for _, tc := range []struct{ path, source string }{
			{"scene/example.go", "package scene\nfunc " + name + "Feature() {}"},
			{"scene/example.go", "package " + word},
			{"scene/example.go", "package scene\nimport _ \"example.com/" + word + "\""},
			{"scene/" + strings.ToUpper(word) + ".go", "package scene"},
			{"scene/example.go", "//go:build gosx_" + word + "\n\npackage scene"},
			{"scene/example.go", "// +build gosx_" + word + "\n\npackage scene"},
			{"Makefile", "go build -tags gosx_" + word + " ./..."},
			{".github/workflows/build.yml", "tags: gosx_" + word},
			{"client/example.ts", "el.dataset = 'data-gosx-" + word + "-url'"},
			{"client/example.ts", "window.__gosx_" + word + " = {}"},
			{"docs/guide.md", "Use the " + name + " feature."},
			{"CHANGELOG.md", "## Unreleased\nUse " + name + ".\n## v0.61.0"},
			{"CHANGELOG.md", "## Unreleased\n### Breaking\nreplace `Old` with `" + name + "`"},
		} {
			t.Run(word+"/"+tc.path+"/"+tc.source, func(t *testing.T) {
				if got := codenameViolations(tc.path, []byte(tc.source), words); len(got) == 0 {
					t.Fatal("planted public codename escaped the guard")
				}
			})
		}
		for _, tc := range []struct{ path, source string }{
			{"scene/example.go", "package scene\n// Former " + word + " implementation.\nfunc LazyFeature() {}"},
			{"CHANGELOG.md", "## Unreleased\nDescriptive names.\n## v0.61.0\n" + name},
			{"CHANGELOG.md", "## Unreleased\n### Breaking\n- replace `" + name + "` with `LazyFeature`.\n## v0.61.0"},
		} {
			if got := codenameViolations(tc.path, []byte(tc.source), words); len(got) != 0 {
				t.Errorf("allowed content rejected: %v", got)
			}
		}
	}
}
