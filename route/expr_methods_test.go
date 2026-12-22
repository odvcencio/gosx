package route

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

type methodUser struct {
	Name string
}

// Upper is a real Go method, so it must win over the built-in of any case.
func (methodUser) ToUpper() string { return "from-go" }

func renderMethodPage(t *testing.T, body string, data any) (string, error) {
	t.Helper()
	prog, err := gosx.Compile([]byte("package main\n\nfunc Page() Node {\n\treturn " + body + "\n}\n"))
	if err != nil {
		t.Fatalf("compile %s: %v", body, err)
	}
	return RenderProgramComponent(prog, "Page", ProgramRenderEnv{Values: map[string]any{"data": data}})
}

func TestExpressionMethodsOnOrdinaryPages(t *testing.T) {
	data := map[string]any{
		"name":  "ada",
		"tags":  []string{"a", "b", "c"},
		"nums":  []int{10, 20, 30},
		"csv":   "x,y",
		"user":  methodUser{Name: "bo"},
		"users": []methodUser{{Name: "bo"}, {Name: "cy"}},
		"m":     map[string]any{"map": "key-wins"},
	}
	for _, tt := range []struct{ body, want string }{
		{`<p>{data.name.ToUpper()}</p>`, `<p>ADA</p>`},
		{`<p>{data.name.toUpper()}</p>`, `<p>ADA</p>`},
		{`<p title={data.name.ToUpper()}>x</p>`, `<p title="ADA">x</p>`},
		{`<div><If when={data.name.StartsWith("a")}>yes</If></div>`, `<div>yes</div>`},
		{`<ul><Each of={data.csv.Split(",")} as="p"><li>{p.ToUpper()}</li></Each></ul>`, `<ul><li>X</li><li>Y</li></ul>`},
		{`<p>{data.tags.Join("-")}</p>`, `<p>a-b-c</p>`},
		{`<p>{data.nums.map(_item * 2).Join(",")}</p>`, `<p>20,40,60</p>`},
		{`<p>{data.nums.map(_item + _index).Join(",")}</p>`, `<p>10,21,32</p>`},
		{`<p>{data.nums.filter(func(n) { return n > 15 }).Join(",")}</p>`, `<p>20,30</p>`},
		{`<p>{data.nums.find(func(n int) bool { return n > 15 })}</p>`, `<p>20</p>`},
		{`<p>{data.users.find(_item.Name == "cy").Name}</p>`, `<p>cy</p>`},
		{`<p>{data.name.ToUpper() == "ADA" ? "y" : "n"}</p>`, `<p>y</p>`},
		{`<p>{data.name.len()}{len(data.tags.Slice(1, 3))}</p>`, `<p>32</p>`},
		{`<p>{data.user.ToUpper()}</p>`, `<p>from-go</p>`},
		{`<p>{data.m.map}</p>`, `<p>key-wins</p>`},
		{`<p>{data.missing.ToUpper()}</p>`, `<p></p>`},
	} {
		got, err := renderMethodPage(t, tt.body, data)
		if err != nil {
			t.Errorf("%s: %v", tt.body, err)
		} else if got != tt.want {
			t.Errorf("%s = %s, want %s", tt.body, got, tt.want)
		}
	}
}

func TestUnknownMethodIsReportedInDevelopment(t *testing.T) {
	t.Setenv("GOSX_ENV", "development")
	data := map[string]any{"name": "ada"}
	for _, body := range []string{
		`<p>{data.name.Shout()}</p>`,
		`<p title={data.name.Shout()}>x</p>`,
		`<p>{data.name.ToUpper(1)}</p>`,
	} {
		_, err := renderMethodPage(t, body, data)
		if err == nil {
			t.Errorf("%s: no error", body)
			continue
		}
		var located *RenderError
		if !asRenderError(err, &located) || located.Span.StartLine != 4 {
			t.Errorf("%s: error has no line 4: %v", body, err)
		}
		if !strings.Contains(err.Error(), "Shout") && !strings.Contains(err.Error(), "ToUpper") {
			t.Errorf("%s: error does not name the method: %v", body, err)
		}
	}
	// A nil receiver proves nothing about its methods.
	if _, err := renderMethodPage(t, `<p>{data.missing.Shout()}</p>`, data); err != nil {
		t.Errorf("nil receiver: %v", err)
	}
}

func TestUnknownMethodStaysBlankAndLogsOnceInProduction(t *testing.T) {
	t.Setenv("GOSX_ENV", "production")
	t.Setenv("GOSX_DEV", "")
	logs := captureLog(t)
	for range 3 {
		got, err := renderMethodPage(t, `<p>{data.name.Whisper()}</p>`, map[string]any{"name": "ada"})
		if err != nil || got != `<p></p>` {
			t.Fatalf("got %q, %v", got, err)
		}
	}
	if n := strings.Count(logs.String(), "Whisper"+"()"); n < 1 || strings.Count(logs.String(), "\n") != 1 {
		t.Fatalf("want one log line, got %q", logs.String())
	}
}
