package pageexpr

import (
	"go/ast"
	"go/token"
	"path/filepath"
	"strings"

	"m31labs.dev/gosx/internal/gsxexpr"
	"m31labs.dev/gosx/ir"
)

// Builtin reports whether the page renderer has a component called tag.
func Builtin(tag string) bool {
	switch tag {
	case "If", "Show", "When", "Each", "For", "Link", "Form", "ActionForm",
		"Image", "Motion", "Video", "TextBlock", "Stylesheet",
		"Surface", "Worker", "Scene3D":
		return true
	}
	return false
}

// EntryNames lists the names that make a component of the file at path its page
// or layout, the preferred one first. Without any of them the first component is.
func EntryNames(path string) []string {
	base := filepath.Base(path)
	switch strings.ToLower(strings.TrimSuffix(base, filepath.Ext(base))) {
	case "layout":
		return []string{"Layout", "Page"}
	case "not-found":
		return []string{"Page", "NotFound", "NotFoundPage"}
	case "error":
		return []string{"Page", "Error", "ErrorPage"}
	}
	return []string{"Page"}
}

// NameKind says what a name of the file's Go code stands for.
type NameKind uint8

const (
	// GuessedImport may be the name of an imported package. Only the path hints
	// at it, so it counts only where an exported member follows it.
	GuessedImport NameKind = iota + 1
	// Import is an import's alias, or the name that its path ends with.
	Import
	// Declared is a func, const or var of the file.
	Declared
)

// GoNames returns what the file declares or imports in Go. A page can neither
// call nor read these names unless a binding provides them. A dot import adds
// ".", because any exported name may then come from that package.
func GoNames(prog *ir.Program) map[string]NameKind {
	names := make(map[string]NameKind, len(prog.GoDecls)+len(prog.Imports))
	for _, imp := range prog.Imports {
		for _, name := range importNames(imp) {
			names[name] = max(names[name], GuessedImport)
		}
		if name := gsxexpr.ImportName(imp.Alias, imp.Path); token.IsIdentifier(name) || name == "." {
			names[name] = Import
		}
	}
	for _, name := range prog.GoDecls {
		names[name] = Declared
	}
	delete(names, "_")
	return names
}

// importNames lists more names that imp may have in the file when its path
// holds a dash: "user", "cart", "usercart" and "user_cart" for x/user-cart.
func importNames(imp ir.Import) []string {
	parts := strings.Split(gsxexpr.ImportName(imp.Alias, imp.Path), "-")
	if imp.Alias != "" || len(parts) == 1 {
		return nil
	}
	return append(parts, strings.Join(parts, ""), strings.Join(parts, "_"))
}

// Root is the name an access chain such as a.b[0].c starts from and the member
// it reads first: "a" and "b". Either may be "".
func Root(expr ast.Expr) (name, member string) {
	switch node := expr.(type) {
	case *ast.Ident:
		if node.Name == "nil" || node.Name == "true" || node.Name == "false" {
			return "", ""
		}
		return node.Name, ""
	case *ast.SelectorExpr:
		name, member = Root(node.X)
		if _, first := ast.Unparen(node.X).(*ast.Ident); first {
			member = node.Sel.Name
		}
		return name, member
	case *ast.IndexExpr:
		return Root(node.X)
	case *ast.ParenExpr:
		return Root(node.X)
	case *ast.CallExpr:
		return Root(node.Fun)
	}
	return "", ""
}
