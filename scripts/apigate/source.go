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
	"strings"
)

type symbol struct {
	documented bool
	pos        string // file:line, relative to the tree
}

type sourcePkg struct {
	ignored bool // a command or an example: nothing can rely on importing it
	symbols map[string]symbol
}

// scan reads the exported declarations of every package of the module at root,
// from all files whatever their build tags.
func scan(root string) (map[string]*sourcePkg, error) {
	pkgs := map[string]*sourcePkg{}
	fset := token.NewFileSet()
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if d.IsDir() {
			if path == root {
				return nil
			}
			if name == "internal" || name == "testdata" || name == "vendor" || name == "node_modules" ||
				strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") {
				return filepath.SkipDir
			}
			if _, err := os.Stat(filepath.Join(path, "go.mod")); err == nil {
				return filepath.SkipDir // another module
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
			if g.Pos() < file.Package && strings.Contains("\n"+rawText(g), "\n//go:build ignore") {
				return nil
			}
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		dir := filepath.ToSlash(filepath.Dir(rel))
		p := pkgs[dir]
		if p == nil {
			p = &sourcePkg{symbols: map[string]symbol{}}
			pkgs[dir] = p
		}
		if file.Name.Name == "main" || dir == "examples" || strings.HasPrefix(dir, "examples/") {
			p.ignored = true
			return nil
		}
		add := func(name string, at token.Pos, documented bool) {
			s, ok := p.symbols[name]
			if !ok {
				s.pos = fmt.Sprintf("%s:%d", filepath.ToSlash(rel), fset.Position(at).Line)
			}
			s.documented = s.documented || documented
			p.symbols[name] = s
		}
		for _, decl := range file.Decls {
			declare(decl, add)
		}
		return nil
	})
	return pkgs, err
}

func rawText(g *ast.CommentGroup) string {
	var b strings.Builder
	for _, c := range g.List {
		b.WriteString(c.Text + "\n")
	}
	return b.String()
}

func declare(decl ast.Decl, add func(string, token.Pos, bool)) {
	switch d := decl.(type) {
	case *ast.FuncDecl:
		if !d.Name.IsExported() {
			return
		}
		name := d.Name.Name
		if d.Recv != nil && len(d.Recv.List) == 1 {
			recv := receiver(d.Recv.List[0].Type)
			if !ast.IsExported(recv) {
				return
			}
			name = recv + "." + name
		}
		add(name, d.Pos(), hasDoc(d.Doc))
	case *ast.GenDecl:
		for _, spec := range d.Specs {
			switch s := spec.(type) {
			case *ast.TypeSpec:
				if s.Name.IsExported() {
					add(s.Name.Name, s.Pos(), hasDoc(s.Doc) || hasDoc(d.Doc))
				}
			case *ast.ValueSpec:
				for _, n := range s.Names {
					if n.IsExported() {
						add(n.Name, n.Pos(), hasDoc(s.Doc) || hasDoc(d.Doc) || hasDoc(s.Comment))
					}
				}
			}
		}
	}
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
