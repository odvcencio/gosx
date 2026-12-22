package main

import (
	"bufio"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

type symbol struct {
	documented bool
	pos        string // file:line, relative to the tree

	// What apidiff does not compare. A list holds one item for each different
	// declaration, because build tags allow several.
	params     [][]string // type parameter constraints of a function or type
	iface      []string   // type set and methods of an interface type
	constraint bool       // the interface can only constrain a type parameter
	isType     bool
	alias      bool
}

type sourcePkg struct {
	ignored bool   // a command or an example: nothing can rely on importing it
	module  string // folder of the nested module that holds it, if any
	name    string
	symbols map[string]symbol
	// Exported struct fields, by "Type.Field", of unexported types too.
	tags     map[string][]string
	embedded map[string]bool     // which of those fields are embedded
	refs     map[string][]string // the types a declaration shows its callers, as "folder.Name"
	embeds   map[string][]string // those it embeds or is an alias of, so has all of
}

type sourceFile struct {
	dir, rel string
	ast      *ast.File
}

// scan reads the declarations of every package of the module at root and of its
// nested modules, from all files whatever their build tags.
func scan(root string) (map[string]*sourcePkg, error) {
	pkgs := map[string]*sourcePkg{}
	fset := token.NewFileSet()
	module, _ := modulePath(root)
	var files []sourceFile
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if d.IsDir() {
			if path == root {
				return nil
			}
			if name == "testdata" || name == "vendor" || name == "node_modules" ||
				strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") {
				return filepath.SkipDir
			}
			if _, err := os.Stat(filepath.Join(path, "go.mod")); err == nil {
				// Only a module at its import path is part of this one.
				rel, err := filepath.Rel(root, path)
				if nested, _ := modulePath(path); err != nil || nested != module+"/"+filepath.ToSlash(rel) {
					return filepath.SkipDir
				}
			}
			return nil
		}
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") ||
			strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, parser.ParseComments|parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		for _, g := range file.Comments {
			if g.Pos() < file.Package && slices.ContainsFunc(g.List, func(c *ast.Comment) bool { return strings.TrimSpace(c.Text) == "//go:build ignore" }) {
				return nil
			}
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		dir := filepath.ToSlash(filepath.Dir(rel))
		if pkgs[dir] == nil {
			pkgs[dir] = &sourcePkg{ignored: true, symbols: map[string]symbol{}, tags: map[string][]string{}, embedded: map[string]bool{}, refs: map[string][]string{}, embeds: map[string][]string{}}
		}
		// A main file beside library files is a generator or a tool; it says
		// nothing about the library.
		if file.Name.Name == "main" || dir == "examples" || strings.HasPrefix(dir, "examples/") {
			return nil
		}
		pkgs[dir].ignored = false
		pkgs[dir].name = file.Name.Name
		files = append(files, sourceFile{dir, rel, file})
		return nil
	})
	if err != nil {
		return nil, err
	}
	for dir, p := range pkgs {
		for m := dir; m != "."; m = filepath.ToSlash(filepath.Dir(m)) {
			if _, err := os.Stat(filepath.Join(root, m, "go.mod")); err == nil {
				p.module = m
				break
			}
		}
	}
	decls := newDecls(fset, module, pkgs, files)
	for _, f := range files {
		decls.file(f)
	}
	return pkgs, nil
}

// hasDoc ignores groups that hold only directives such as //go:noinline.
func hasDoc(g *ast.CommentGroup) bool {
	return g != nil && strings.TrimSpace(g.Text()) != ""
}

func receiver(e ast.Expr) string {
	switch t := e.(type) {
	case *ast.StarExpr:
		return receiver(t.X)
	case *ast.IndexExpr:
		return receiver(t.X)
	case *ast.IndexListExpr:
		return receiver(t.X)
	case *ast.Ident:
		return t.Name
	}
	return ""
}

type tierRule struct {
	prefix string
	tree   bool
	tier   string
}

// readTiers reads the `path layer tier` rows of scripts/pkgmap/layers.txt.
// pkgmap is a command, so its parser cannot be imported; `go run ./scripts/pkgmap`
// is what validates the file.
func readTiers(path string) ([]tierRule, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var rules []tierRule
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) != 3 || strings.HasPrefix(fields[0], "#") || fields[0] == "desc" {
			continue
		}
		prefix, tree := strings.CutSuffix(fields[0], "/...")
		rules = append(rules, tierRule{prefix, tree, fields[2]})
	}
	if len(rules) == 0 {
		return nil, fmt.Errorf("%s has no tier rows", path)
	}
	return rules, sc.Err()
}

// tierOf applies the longest matching row. A package with no row counts as
// stable, so a removed row cannot hide a change.
func tierOf(rules []tierRule, pkg string) string {
	tier, best := "stable", -1
	for _, r := range rules {
		if (pkg == r.prefix || r.tree && strings.HasPrefix(pkg, r.prefix+"/")) && len(r.prefix) > best {
			tier, best = r.tier, len(r.prefix)
		}
	}
	return tier
}
