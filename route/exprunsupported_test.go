package route

import (
	"errors"
	"go/parser"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

// An expression the file router cannot evaluate must fail the render with the
// file, line and column of the hole. It used to render empty text.
func TestUnsupportedExpressionReportsPosition(t *testing.T) {
	cases := []struct {
		name, expr, want string
	}{
		{"composite literal", `len([]int{2, 4, 6})`, "composite literal"},
		{"append builtin", `len(append(items, 7))`, "append builtin"},
		{"island method", `name.ToUpper()`, "island-only method"},
		{"island closure method", `items.filter(_item > 1)`, "island-only method"},
		{"slice expression", `items[1:2]`, "slice expression"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			src := "package main\n\nfunc Page() Node {\n\treturn <div>\n\t\t<p>{" + tc.expr + "}</p>\n\t</div>\n}\n"
			prog, err := gosx.Compile([]byte(src))
			if err != nil {
				t.Fatalf("compile: %v", err)
			}
			html, err := RenderProgramComponent(prog, "Page", ProgramRenderEnv{
				Values: map[string]any{"name": "ada", "items": []int{1, 2, 3}},
			})
			if err == nil {
				t.Fatalf("rendered %q with no error", html)
			}
			var located *RenderError
			if !errors.As(err, &located) {
				t.Fatalf("error is not a *RenderError: %T %v", err, err)
			}
			if located.Span.StartLine != 5 || located.Span.StartCol == 0 {
				t.Fatalf("position = %d:%d, want line 5 and a column", located.Span.StartLine, located.Span.StartCol)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q lacks %q", err, tc.want)
			}
			if html != "" {
				t.Fatalf("partial output %q returned with the error", html)
			}
		})
	}
}

// A registered function named like a builtin, and a Go method named like an
// island method, still resolve. Only an unresolved call is an error.
func TestUnresolvedCallStillResolvesRegisteredTargets(t *testing.T) {
	src := "package main\n\nfunc Page() Node {\n\treturn <div>{append(1)}|{box.Join(\"-\")}</div>\n}\n"
	prog, err := gosx.Compile([]byte(src))
	if err != nil {
		t.Fatalf("compile: %v", err)
	}
	html, err := RenderProgramComponent(prog, "Page", ProgramRenderEnv{
		Values: map[string]any{"box": joinBox{}},
		Funcs:  map[string]any{"append": func(n int) int { return n + 1 }},
	})
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if html != "<div>2|a-b</div>" {
		t.Fatalf("html = %q", html)
	}
}

type joinBox struct{}

func (joinBox) Join(sep string) string { return "a" + sep + "b" }

// A function literal has no meaning in a file expression. Lowering must not
// answer nil for it.
func TestLoweredFuncLiteralPanicsUnsupported(t *testing.T) {
	parsed, err := parser.ParseExpr(`func() {}`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		var unsupported *fileExprUnsupportedError
		recovered, _ := recover().(error)
		if !errors.As(recovered, &unsupported) {
			t.Fatalf("recovered %v, want *fileExprUnsupportedError", recovered)
		}
	}()
	lowerFileExpr(parsed)(fileRenderEnv{})
	t.Fatal("lowered func literal returned a value")
}
