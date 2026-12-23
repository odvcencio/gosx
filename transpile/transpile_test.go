package transpile

import (
	"errors"
	"go/parser"
	"go/token"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func TestTranspileParseErrorIncludesLocationAndSnippet(t *testing.T) {
	source := []byte(`package main

func Broken() Node {
	return <div>{</div>
}
`)

	_, err := Transpile(source, Options{SourceFile: "broken.gsx"})
	if err == nil {
		t.Fatal("expected parse error")
	}

	var parseErr *gosx.ParseError
	if !errors.As(err, &parseErr) {
		t.Fatalf("expected ParseError, got %T: %v", err, err)
	}
	if parseErr.Line == 0 || parseErr.Column == 0 {
		t.Fatalf("expected line/column, got %d:%d", parseErr.Line, parseErr.Column)
	}
	if !strings.Contains(parseErr.Snippet, `return <div>{</div>`) {
		t.Fatalf("expected source snippet, got %q", parseErr.Snippet)
	}
}

func TestTranspileLocalTypedComponentProps(t *testing.T) {
	source := []byte(`package main

type Node = gosx.Node

type ChildProps struct {
	Label string
	Disabled bool
}

func Parent(active bool) Node {
	return <Child Label="Run" Disabled={active} />
}

func Child(props ChildProps) Node {
	return <button disabled={props.Disabled}>{props.Label}</button>
}
`)

	out, err := Transpile(source, Options{SourceFile: "typed_props.gsx"})
	if err != nil {
		t.Fatalf("transpile: %v", err)
	}
	if !strings.Contains(out, `Child(ChildProps{Label: "Run", Disabled: active})`) {
		t.Fatalf("expected typed component props literal, got:\n%s", out)
	}
	if strings.Contains(out, `Child(gosx.Props`) {
		t.Fatalf("typed local component should not receive gosx.Props attr list:\n%s", out)
	}
}

func TestTranspileAttrListComponentKeepsPropsList(t *testing.T) {
	source := []byte(`package main

type Node = gosx.Node

func Parent() Node {
	return <Box class="panel" />
}

func Box(attrs gosx.AttrList) Node {
	return <div />
}
`)

	out, err := Transpile(source, Options{SourceFile: "attr_list.gsx"})
	if err != nil {
		t.Fatalf("transpile: %v", err)
	}
	if !strings.Contains(out, `Box(gosx.Props(gosx.Attr("class", "panel")))`) {
		t.Fatalf("expected attr-list component to keep gosx.Props, got:\n%s", out)
	}
}

// TestTranspileManagedFormShorthandRoundTrips covers issue #168: a .gsx
// author writes the single data-gosx-managed shorthand on a <form> instead
// of the five-attribute ManagedFormAttrs block. The .gsx grammar needs no
// change for this — a bare boolean attribute already parses, per
// emitAttrValue's nil-value branch — so this test only has to confirm the
// transpiler carries the attribute through to valid Go source unmangled;
// node_test.go / managed_form_shorthand_test.go in the root package cover
// what RenderHTML does with the emitted gosx.BoolAttr call.
func TestTranspileManagedFormShorthandRoundTrips(t *testing.T) {
	source := []byte(`package main

type Node = gosx.Node

func LoginForm(action string) Node {
	return <form method="post" action={action} data-gosx-managed>
		<button type="submit">Log in</button>
	</form>
}
`)

	out, err := Transpile(source, Options{SourceFile: "managed_form.gsx"})
	if err != nil {
		t.Fatalf("transpile: %v", err)
	}
	if !strings.Contains(out, `gosx.BoolAttr("data-gosx-managed")`) {
		t.Fatalf("expected the bare shorthand attribute to transpile to gosx.BoolAttr, got:\n%s", out)
	}
	if !strings.Contains(out, `gosx.El("form", gosx.Attrs(`) {
		t.Fatalf("expected the form element to transpile through gosx.El, got:\n%s", out)
	}

	if _, err := parser.ParseFile(token.NewFileSet(), "managed_form_out.go", out, parser.AllErrors); err != nil {
		t.Fatalf("transpiled output is not valid Go: %v\n%s", err, out)
	}
}

// TestTranspileManagedFormShorthandExplicitValueRoundTrips covers the
// data-gosx-managed="true" spelling, documented as the explicit-value form
// of the shorthand for dialects or authors that prefer not to rely on bare
// boolean attributes.
func TestTranspileManagedFormShorthandExplicitValueRoundTrips(t *testing.T) {
	source := []byte(`package main

type Node = gosx.Node

func LoginForm(action string) Node {
	return <form method="post" action={action} data-gosx-managed="true">
		<button type="submit">Log in</button>
	</form>
}
`)

	out, err := Transpile(source, Options{SourceFile: "managed_form_explicit.gsx"})
	if err != nil {
		t.Fatalf("transpile: %v", err)
	}
	if !strings.Contains(out, `gosx.Attr("data-gosx-managed", "true")`) {
		t.Fatalf(`expected data-gosx-managed="true" to transpile to gosx.Attr, got:`+"\n%s", out)
	}

	if _, err := parser.ParseFile(token.NewFileSet(), "managed_form_explicit_out.go", out, parser.AllErrors); err != nil {
		t.Fatalf("transpiled output is not valid Go: %v\n%s", err, out)
	}
}

func TestTranspileTypedComponentRejectsSpreadAttrs(t *testing.T) {
	source := []byte(`package main

type Node = gosx.Node

type ChildProps struct {
	Label string
}

func Parent(attrs map[string]any) Node {
	return <Child {...attrs} />
}

func Child(props ChildProps) Node {
	return <div />
}
`)

	_, err := Transpile(source, Options{SourceFile: "typed_spread.gsx"})
	if err == nil {
		t.Fatal("expected typed component spread attrs to fail")
	}
	if !strings.Contains(err.Error(), "spread attributes are not supported for typed component props") {
		t.Fatalf("expected typed spread attr error, got: %v", err)
	}
}

func TestTranspileMemberComponentCall(t *testing.T) {
	source := []byte(`package main

type Node = gosx.Node

func Parent() Node {
	return <Demo.ThemeSwitcher />
}
`)

	out, err := Transpile(source, Options{SourceFile: "member_component.gsx"})
	if err != nil {
		t.Fatalf("transpile: %v", err)
	}
	if !strings.Contains(out, `Demo.ThemeSwitcher()`) {
		t.Fatalf("expected dotted component call, got:\n%s", out)
	}
	if strings.Contains(out, `gosx.El("Demo.ThemeSwitcher"`) {
		t.Fatalf("dotted component should not become a literal element:\n%s", out)
	}
}

func TestTranspileInlineIslandEventFieldAfterOperatorRewrite(t *testing.T) {
	source := []byte(`package app

//gosx:island
component Toggle() {
	active := signal.New(false)
	enabled := signal.New(true)
	return <input type="checkbox" onChange={func() { active.Set(checked && enabled.Get()) }} />
}
`)
	out, err := Transpile(source, Options{SourceFile: "page.gsx"})
	if err != nil {
		t.Fatalf("Transpile: %v", err)
	}
	if !strings.Contains(out, "ExprLogical") {
		t.Fatalf("expected ordinary && rewrite in output:\n%s", out)
	}
	if !strings.Contains(out, "var checked bool;") {
		t.Fatalf("implicit event field declaration missing from inline handler:\n%s", out)
	}
}

func TestTranspileLegacyPreservesEarlyReturnAndDefaults(t *testing.T) {
	source := []byte(`package ui

import "m31labs.dev/gosx"

func InspectorRowView(show bool, label string) gosx.Node {
	if label == "" {
		label = "Untitled"
	}
	if !show {
		return <p>Hidden</p>
	}
	return <p>{label}</p>
}
`)
	out, err := Transpile(source, Options{SourceFile: "inspector.gsx"})
	if err != nil {
		t.Fatalf("Transpile: %v", err)
	}
	for _, want := range []string{
		`if label == ""`,
		`label = "Untitled"`,
		`if !show`,
		`return gosx.El("p", gosx.Text("Hidden"))`,
		`return gosx.El("p", gosx.Expr(label))`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in:\n%s", want, out)
		}
	}
	if _, err := parser.ParseFile(token.NewFileSet(), "inspector_out.go", out, parser.AllErrors); err != nil {
		t.Fatalf("transpiled output is not valid Go: %v\n%s", err, out)
	}
}
