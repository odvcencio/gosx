// Package ciscope derives, from the source tree, the two lists that CI gates
// must cover: the packages marked //gosx:deterministic and the Go modules
// nested below the root module. Gates take these lists from here instead of
// keeping their own, and the tests in this package fail when a gate drifts.
package ciscope

import (
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"m31labs.dev/gosx/det/lint"
)

// skipDir reports whether the walk should not enter a directory. Go tooling
// ignores testdata, vendor and names starting with "." or "_", and so does this.
func skipDir(name string) bool {
	return name == "testdata" || name == "vendor" || name == "node_modules" ||
		strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_")
}

// MarkedPackages returns the directories under root, as "./a/b" patterns in
// sorted order, whose non-test Go files carry the //gosx:deterministic
// directive before a package clause. It skips testdata (analyzer fixtures live
// there), hidden directories and nested modules, which `go list ./...` from
// root cannot reach.
func MarkedPackages(root string) ([]string, error) {
	var out []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			return nil
		}
		if path != root {
			if skipDir(d.Name()) {
				return filepath.SkipDir
			}
			if _, err := os.Stat(filepath.Join(path, "go.mod")); err == nil {
				return filepath.SkipDir
			}
		}
		entries, err := os.ReadDir(path)
		if err != nil {
			return err
		}
		for _, e := range entries {
			name := e.Name()
			if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
				continue
			}
			marked, err := fileMarked(filepath.Join(path, name))
			if err != nil {
				return err
			}
			if marked {
				rel, err := filepath.Rel(root, path)
				if err != nil {
					return err
				}
				out = append(out, "./"+filepath.ToSlash(rel))
				break
			}
		}
		return nil
	})
	sort.Strings(out)
	return out, err
}

func fileMarked(path string) (bool, error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, nil, parser.ParseComments|parser.PackageClauseOnly)
	if err != nil {
		return false, err
	}
	for _, g := range f.Comments {
		if g.Pos() >= f.Package {
			break
		}
		for _, c := range g.List {
			if strings.TrimSpace(c.Text) == lint.Directive {
				return true, nil
			}
		}
	}
	return false, nil
}

// NestedModules returns the directories under root, as "./a/b" paths in sorted
// order, that hold a go.mod below the root module's own. Testdata, vendor,
// hidden directories, node_modules and generated app outputs are skipped.
func NestedModules(root string) ([]string, error) {
	var out []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			return nil
		}
		if path == root {
			return nil
		}
		if skipDir(d.Name()) {
			return filepath.SkipDir
		}
		mod, err := os.ReadFile(filepath.Join(path, "go.mod"))
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		// cmd/gosx writes this boundary around copied app sources. A source
		// module can also be named dist, so identify the generated file.
		const output = "// Generated output boundary; this is not an application module.\nmodule gosx.invalid/build-output\n"
		if strings.HasPrefix(string(mod), output) {
			return filepath.SkipDir
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		out = append(out, "./"+filepath.ToSlash(rel))
		return nil
	})
	sort.Strings(out)
	return out, err
}
