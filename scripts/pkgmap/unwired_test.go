package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestUnwiredLedgerEntriesExist(t *testing.T) {
	data, err := os.ReadFile("unwired.txt")
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	release := regexp.MustCompile(`^v[0-9]+\.[0-9]+\.[0-9]+$`)
	for i, line := range strings.Split(string(data), "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 3 || !release.MatchString(fields[1]) || strings.TrimSpace(fields[2]) == "" || seen[fields[0]] {
			t.Fatalf("unwired.txt:%d: expected unique package[.Symbol], entered-release and reason", i+1)
		}
		seen[fields[0]] = true
		if err := ledgerEntryExists(filepath.Join("..", ".."), fields[0]); err != nil {
			t.Errorf("unwired.txt:%d: %v; update or remove the ledger entry", i+1, err)
		}
	}
}

// Inspect all source platforms, including nested modules, without compiling or
// importing them. Test-only declarations cannot keep a removed API on the ledger.
func ledgerEntryExists(root, entry string) error {
	pkg, symbol := entry, ""
	if i := strings.LastIndex(entry, "."); i >= 0 {
		pkg, symbol = entry[:i], entry[i+1:]
		if !token.IsExported(symbol) {
			return fmt.Errorf("%q must name an exported symbol", entry)
		}
	}
	if !filepath.IsLocal(pkg) {
		return fmt.Errorf("%q must name a repository-relative package", entry)
	}
	dir := filepath.Join(root, filepath.FromSlash(pkg))
	files, err := os.ReadDir(dir)
	if err != nil {
		return fmt.Errorf("%s: %w", entry, err)
	}
	hasPackage := false
	for _, file := range files {
		if file.IsDir() || !strings.HasSuffix(file.Name(), ".go") || strings.HasSuffix(file.Name(), "_test.go") {
			continue
		}
		f, err := parser.ParseFile(token.NewFileSet(), filepath.Join(dir, file.Name()), nil, 0)
		if err != nil {
			return err
		}
		if f.Name.Name == "main" {
			continue
		}
		hasPackage = true
		if symbol == "" {
			return nil
		}
		for _, decl := range f.Decls {
			switch d := decl.(type) {
			case *ast.FuncDecl:
				if d.Recv == nil && d.Name.Name == symbol {
					return nil
				}
			case *ast.GenDecl:
				for _, spec := range d.Specs {
					switch s := spec.(type) {
					case *ast.TypeSpec:
						if s.Name.Name == symbol {
							return nil
						}
					case *ast.ValueSpec:
						for _, name := range s.Names {
							if name.Name == symbol {
								return nil
							}
						}
					}
				}
			}
		}
	}
	return fmt.Errorf("%s no longer exists (package present: %v)", entry, hasPackage)
}

func TestLedgerEntryRejectsMissingOrTestOnlySymbols(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "sample"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, source := range map[string]string{
		"api_js.go":   "package sample; func Exported() {}; type Type struct{}; const Value = 1; var Variable int; func private() {}",
		"api_test.go": "package sample; func OnlyInTests() {}",
	} {
		if err := os.WriteFile(filepath.Join(root, "sample", name), []byte(source), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, entry := range []string{"sample", "sample.Exported", "sample.Type", "sample.Value", "sample.Variable"} {
		if err := ledgerEntryExists(root, entry); err != nil {
			t.Errorf("existing entry: %v", err)
		}
	}
	for _, entry := range []string{"gone", "sample.Removed", "sample.OnlyInTests", "sample.private", "../sample"} {
		if err := ledgerEntryExists(root, entry); err == nil {
			t.Errorf("accepted missing or invalid entry %s", entry)
		}
	}
}
