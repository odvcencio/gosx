package repohygiene

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/evanw/esbuild/pkg/api"
)

// goStringScriptLimit is the number of lines at which JavaScript in a Go string
// must become a TypeScript file. Lines are counted after esbuild prints the
// script, so a script on one long line counts in full. Shorter snippets, such
// as an inline handler or an expression sent to a browser, may stay in Go.
const goStringScriptLimit = 60

// scriptToolFolders hold programs that drive or measure a browser, and
// examples. Their scripts are not part of the framework that pages load.
var scriptToolFolders = []string{"browsertest/", "e2e/", "examples/", "perf/", "scripts/", "visual/"}

var (
	scriptElement = regexp.MustCompile(`(?is)<script\b[^>]*>(.*?)</script>`)
	maybeScript   = regexp.MustCompile(`=>|\bfunction\b|\)\s*\{`)

	// These read a script as esbuild prints it: no comments, a space after if
	// and for, and none before the parameters of a method.
	quotedText     = regexp.MustCompile(`"(?:[^"\\\n]|\\.)*"`)
	scriptFunction = regexp.MustCompile(`=>|\bfunction\b|(?m:[\w$\]]\(.*\) \{$)`)

	// Gaps that Go fills in later.
	namedGap  = regexp.MustCompile(`@\w+@`)
	formatGap = regexp.MustCompile(`%(?:%|[-+# 0]*(?:\[\d+\]|[\d*.])*[a-zA-Z])`)
	codeGap   = regexp.MustCompile(`_0[ \t]*((?:async|class|const|export|for|function|if|import|let|return|switch|throw|try|var|while)\b)`)
	pathGap   = regexp.MustCompile(`(?m)^(\s*(?:import|export)\b[^"'\n]*\bfrom\s+|\s*import\s+)_0(\s*;?)$`)
)

func TestGoStringsHoldNoLongJavaScript(t *testing.T) {
	root := filepath.Join("..", "..")
	for _, name := range gitFiles(t, root, "--cached", "--others", "--exclude-standard", "*.go") {
		if strings.HasSuffix(name, "_test.go") || strings.Contains(name, "/testdata/") ||
			slices.ContainsFunc(scriptToolFolders, func(folder string) bool { return strings.HasPrefix(name, folder) }) {
			continue
		}
		source, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(name)))
		if os.IsNotExist(err) {
			continue
		} else if err != nil {
			t.Fatal(err)
		}
		for _, problem := range goStringScripts(t, name, source) {
			t.Error(problem)
		}
	}
}

// goStringScripts reports each string in a Go file that is a script of
// goStringScriptLimit lines or more. A string counts only if esbuild parses it
// as JavaScript and it holds a function. That leaves out shaders, styles,
// markup, JSON and prose, and also a script that has no function at all.
func goStringScripts(t *testing.T, name string, source []byte) []string {
	t.Helper()
	files := token.NewFileSet()
	file, err := parser.ParseFile(files, name, source, parser.SkipObjectResolution)
	if err != nil {
		t.Fatal(err)
	}
	var problems []string
	ast.Inspect(file, func(node ast.Node) bool {
		expression, ok := node.(ast.Expr)
		if !ok {
			return true
		}
		text, ok := goStringText(expression)
		if !ok {
			return true
		}
		scripts := []string{text}
		for _, element := range scriptElement.FindAllStringSubmatch(text, -1) {
			scripts = append(scripts, element[1])
		}
		for _, script := range scripts {
			if lines := scriptLines(script); lines >= goStringScriptLimit {
				problems = append(problems, fmt.Sprintf("%s: %d lines of JavaScript in a Go string; write TypeScript, register it in internal/runtimebundle and embed its output, as dev/inject does",
					files.Position(expression.Pos()), lines))
				return false
			}
		}
		return true // A value inside these strings can hold a script of its own.
	})
	return problems
}

// goStringText returns the text of a string literal, or of strings joined with +
// or strings.Join. A joined value that is not a literal reads as the name _0.
func goStringText(expression ast.Expr) (string, bool) {
	switch expression := expression.(type) {
	case *ast.BasicLit:
		if expression.Kind == token.STRING {
			text, err := strconv.Unquote(expression.Value)
			return text, err == nil
		}
	case *ast.ParenExpr:
		return goStringText(expression.X)
	case *ast.BinaryExpr:
		if expression.Op != token.ADD {
			return "", false
		}
		left, leftOK := goStringText(expression.X)
		right, rightOK := goStringText(expression.Y)
		if !leftOK {
			left = "_0"
		}
		if !rightOK {
			right = "_0"
		}
		return left + right, leftOK || rightOK
	case *ast.CallExpr:
		return joinedStringText(expression)
	}
	return "", false
}

// joinedStringText returns the text of strings.Join([]string{...}, separator).
func joinedStringText(call *ast.CallExpr) (string, bool) {
	function, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || function.Sel.Name != "Join" || len(call.Args) != 2 {
		return "", false
	}
	list, ok := call.Args[0].(*ast.CompositeLit)
	if pkg, isName := function.X.(*ast.Ident); !ok || !isName || pkg.Name != "strings" {
		return "", false
	}
	separator, _ := goStringText(call.Args[1])
	parts, found := make([]string, len(list.Elts)), false
	for i, element := range list.Elts {
		text, ok := goStringText(element)
		if !ok {
			text = "_0"
		}
		parts[i], found = text, found || ok
	}
	return strings.Join(parts, separator), found
}

// scriptLines returns the length of a script as esbuild prints it, or 0 for
// text that is not JavaScript or holds no function.
func scriptLines(script string) int {
	if !maybeScript.MatchString(script) {
		return 0
	}
	// %s can also be the operator % and a name, so try the text with it first.
	named := fillGaps(script, namedGap)
	for _, text := range []string{named, fillGaps(named, formatGap)} {
		for _, text := range []string{text, "(" + text + "\n)"} { // A lone function or object needs parentheses.
			printed := api.Transform(text, api.TransformOptions{Loader: api.LoaderJS, LogLevel: api.LogLevelSilent})
			if len(printed.Errors) > 0 {
				continue
			}
			if !scriptFunction.Match(quotedText.ReplaceAll(printed.Code, nil)) {
				return 0
			}
			return bytes.Count(printed.Code, []byte("\n"))
		}
	}
	return 0
}

// fillGaps puts the name _0 in each gap: as a statement of its own before a
// keyword, and as text where an import needs a path.
func fillGaps(script string, gap *regexp.Regexp) string {
	script = gap.ReplaceAllStringFunc(script, func(found string) string {
		if found == "%%" {
			return "%"
		}
		return "_0"
	})
	return pathGap.ReplaceAllString(codeGap.ReplaceAllString(script, "_0;$1"), `$1"_0"$2`)
}

func TestGoStringScriptsFindsOnlyLongJavaScript(t *testing.T) {
	const statement = "window.count = (window.count || 0) + 1;"
	lines := func(text string, count int) string { return strings.Repeat(text+"\n", count) }
	block := func(head, tail string) string {
		return head + " {\n" + lines(statement, goStringScriptLimit-2) + "}" + tail
	}
	script := block("(function ()", ")();\n")
	half := lines(statement, goStringScriptLimit/2)
	quote := func(text string) string { return "`" + text + "`" }
	for _, tc := range []struct {
		name, value string
		found       bool
	}{
		{name: "script", value: quote(script), found: true},
		{name: "script on one line", value: quote(strings.ReplaceAll(script, "\n", "")), found: true},
		{name: "function alone", value: quote(block("function (root)", "")), found: true},
		{name: "method", value: quote(block("window.meter = { start()", " };")), found: true},
		{name: "script element", value: quote("<p>Hi</p><script defer>" + script + "</script>"), found: true},
		{name: "script that names an element", value: quote("// Load it with <script src=\"/a.js\"></script>.\n" + script), found: true},
		{name: "formatted script", value: quote("var name = %[1]q, odd = Date.now() %% 2;\n%sfunction a() {}\n" + script), found: true},
		{name: "script with named gaps", value: quote("import {a} from @URL@;\n@SETUP@\n@REPORT@if (a) start();\n" + script), found: true},
		{name: "script with named gaps and a remainder", value: quote("var odd = @COUNT@ %size;\n" + script), found: true},
		{name: "added values", value: `port + ` + quote(" = 1;\n(function () {\n"+half+"var port = ") + ` + port + ` + quote(";\n"+half+"})();"), found: true},
		{name: "added parts", value: quote("(function () {\n"+half) + ` + (` + quote(half) + ` + "})();")`, found: true},
		{name: "joined lines", value: `strings.Join([]string{port, "= 1", ` + strings.Repeat(`"addOne(() => 1)", `, goStringScriptLimit) + `}, "\n")`, found: true},
		{name: "added line", value: quote(script) + ` + "start();"`, found: true},
		{name: "inside an added value", value: `"<p>" + format(` + quote(script) + `) + "</p>"`, found: true},
		{name: "one line short", value: quote(strings.Replace(script, statement, "", 1))},
		{name: "WGSL", value: quote("fn main() {\n" + lines("let a = 1.0;", goStringScriptLimit) + "}\n")},
		{name: "GLSL", value: quote("void main() {\n" + lines("const float a = 1.0;", goStringScriptLimit) + "}\n")},
		{name: "shader fragment", value: quote("// roughness => alpha, see the function (GGX)\nif (a.x > 0.0) {\n" + lines("b = b * a.y;", goStringScriptLimit) + "}\n")},
		{name: "CSS", value: quote(lines("a:not(.b) { color: red; }", goStringScriptLimit))},
		{name: "JSON", value: quote("[\n" + lines(`{"name": %q, "help": "drag => rotate"},`, goStringScriptLimit) + "{}]\n")},
		{name: "prose", value: quote(lines("Call this function (with a value).", goStringScriptLimit))},
		{name: "Go source", value: quote("package main\nfunc main() {\n" + lines("a := 1", goStringScriptLimit) + "}\n")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := goStringScripts(t, "page.go", []byte("package page\n\nvar port string\n\nvar page = "+tc.value+"\n"))
			if found := len(got) == 1; found != tc.found || len(got) > 1 {
				t.Fatalf("problems = %q, want found %v", got, tc.found)
			}
		})
	}
}
