package transpile

import (
	"go/parser"
	"go/token"
	"strings"
	"testing"
)

func TestTranspileTernaryAndShortCircuitJSX(t *testing.T) {
	source := `package demo

type User struct {
	Name   string
	Active bool
}

type BadgeProps struct {
	Label string
}

func Badge(label string) Node {
	return <span class="badge">{label}</span>
}

func Page(u *User, show bool, dark bool) Node {
	return <section class={dark ? "theme-dark" : "theme-light"} aria-current={show ? "page" : nil} data-label={show ? "online" : "offline"}>
		{Badge(show ? "online" : "offline")}
		{show ? <strong class="yes">ON</strong> : <em class="no">OFF</em>}
		{u != nil ? <span>{u.Name}</span> : nil}
		{u != nil && u.Active && <div class="active">{u.Name}</div>}
		<span>{dark ? "D" : "L"}</span>
	</section>
}
`
	out, err := Transpile([]byte(source), Options{SourceFile: "page.gsx"})
	if err != nil {
		t.Fatalf("Transpile failed: %v", err)
	}
	if _, err := parser.ParseFile(token.NewFileSet(), "page.go", out, parser.AllErrors); err != nil {
		t.Fatalf("transpiled Go has parse error: %v\n%s", err, out)
	}
	if strings.Contains(out, "?") {
		t.Fatalf("raw ternary operator leaked into transpiled Go:\n%s", out)
	}
	for _, want := range []string{
		`func() string { if show { return "online" }; return "offline" }()`,
		`func() any { if show { return "page" }; return nil }()`,
		`func() gosx.Node { if show { return gosx.El("strong"`,
		`func() gosx.Node { if u != nil && u.Active { return gosx.El("div"`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing expected Go lowering %q in:\n%s", want, out)
		}
	}
}
