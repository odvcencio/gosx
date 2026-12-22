package route

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func renderHole(t *testing.T, env, hole string) (string, error) {
	t.Helper()
	t.Setenv("GOSX_ENV", env)
	path := filepath.Join(t.TempDir(), "page.gsx")
	source := "package app\n\nfunc Page() Node {\n\treturn <p>{" + hole + "}</p>\n}\n"
	if err := os.WriteFile(path, []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx := &RouteContext{Data: map[string]any{"name": "ada", "items": []string{"a", "b"}, "none": []string(nil)}}
	node, err := DefaultFileRenderer(ctx, FilePage{FilePath: path, Pattern: "/", Source: "page.gsx"})
	if err != nil {
		return "", err
	}
	return gosx.RenderHTML(node), nil
}

func TestPageReportsExpressionsItCannotRun(t *testing.T) {
	for hole, want := range map[string]string{
		`fmt.Sprintf("%s!", data.name)`:  "fmt is not bound",
		`strings.ToUpper(data.name)`:     "strings is not bound",
		`helper(data.name)`:              "helper() is not bound",
		`string(data.name)`:              "x.ToString()",
		`func() string { return "x" }()`: "func literal",
		`data.items[0:1]`:                "x.Slice(a, b)",
		`map[string]int{"a": 1}["a"]`:    "map literal",
		`data.name.ToUpper("x")`:         "takes 0 arguments",
	} {
		_, err := renderHole(t, "development", hole)
		if err == nil || !strings.Contains(err.Error(), want) || !strings.Contains(err.Error(), "page.gsx:4:") {
			t.Errorf("development {%s}: error = %v, want %q with its position", hole, err, want)
		}
		got, err := renderHole(t, "production", hole)
		if err != nil || got != "<p></p>" {
			t.Errorf("production {%s} = %q, %v, want a blank", hole, got, err)
		}
	}
}

func TestPageKeepsMissingDataBlank(t *testing.T) {
	for hole, want := range map[string]string{
		`data.missing.deep`:        "<p></p>",
		`data.missing.Trim()`:      "<p></p>",
		`data.missing.deeper.Up()`: "<p></p>",
		`data.items[9]`:            "<p></p>",
		`data.none`:                "<p></p>",
		`data.items`:               "<p>[a, b]</p>",
		`"n " + (data.name == "ada" ? "on" : "off")`:            "<p>n on</p>",
		`data.name.Replace((data.name != "" ? "a" : "d"), "o")`: "<p>odo</p>",
	} {
		got, err := renderHole(t, "development", hole)
		if err != nil || got != want {
			t.Errorf("{%s} = %q, %v, want %q", hole, got, err, want)
		}
	}
}

// "type" is a Go keyword. In an attribute, where the compiler accepts it, a
// page used to render nothing.
func TestPageReadsKeywordSelector(t *testing.T) {
	t.Setenv("GOSX_ENV", "development")
	path := filepath.Join(t.TempDir(), "page.gsx")
	source := "package app\n\nfunc Page() Node {\n\treturn <p title={data.row.type}>x</p>\n}\n"
	if err := os.WriteFile(path, []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx := &RouteContext{Data: map[string]any{"row": map[string]any{"type": "select"}}}
	node, err := DefaultFileRenderer(ctx, FilePage{FilePath: path, Pattern: "/", Source: "page.gsx"})
	if err != nil {
		t.Fatal(err)
	}
	if got := gosx.RenderHTML(node); got != `<p title="select">x</p>` {
		t.Fatalf("got %q", got)
	}
}
