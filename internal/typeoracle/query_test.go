package typeoracle

import (
	"context"
	"path/filepath"
	"testing"
)

// TestSessionPropsFieldTypeFromSiblingGoFile covers fixture (a): a strict
// component's props struct declares a field whose own type is declared
// only in a sibling .go file, not the .gsx file. ir.Lower's same-file rule
// (this package's own doc comment, "Role" section) only rejects a props
// FIELD that the component body actually reads through a nested path — a
// field the body never dereferences passes ir.Lower untouched, and this is
// exactly the case Session exists to serve: strictcheck's own go/ast
// pattern matching (strictcheck/servergo.go) cannot tell you Meta's field
// set at all, because it never parses the sibling .go file as real Go
// types. Session, backed by go/types, can.
func TestSessionPropsFieldTypeFromSiblingGoFile(t *testing.T) {
	dir := newTestModule(t)
	mustWrite(t, filepath.Join(dir, "page.gsx"), `package main

type CardProps struct {
	Title string
	Meta  Meta
}

component Card(props: CardProps) {
	return <div>{props.Title}</div>
}

component Page() {
	return <Card title="hi" />
}
`)
	mustWrite(t, filepath.Join(dir, "meta.go"), `package main

type Meta struct {
	Label string
	Count int
}
`)
	session := loadTestSession(t, dir)
	if len(session.Diagnostics) != 0 {
		t.Fatalf("Diagnostics = %#v, want none", session.Diagnostics)
	}

	structType, ok := session.PropsType("Card")
	if !ok {
		t.Fatal("PropsType(Card) = not ok, want the CardProps struct")
	}
	if structType.NumFields() != 2 {
		t.Fatalf("CardProps has %d fields, want 2", structType.NumFields())
	}

	metaType, ok := session.FieldType("CardProps", "Meta")
	if !ok {
		t.Fatal("FieldType(CardProps, Meta) = not ok")
	}
	if got := metaType.String(); got != "main.Meta" {
		t.Fatalf("FieldType(CardProps, Meta) = %s, want main.Meta", got)
	}

	fields, ok := session.FieldSet("Meta")
	if !ok {
		t.Fatal("FieldSet(Meta) = not ok, want Meta's field set resolved through the sibling .go file")
	}
	want := map[string]string{"Label": "string", "Count": "int"}
	if len(fields) != len(want) {
		t.Fatalf("FieldSet(Meta) = %#v, want %d fields", fields, len(want))
	}
	for _, f := range fields {
		if got, ok := want[f.Name]; !ok || f.Type.String() != got {
			t.Fatalf("field %s has type %s, want %s", f.Name, f.Type, want[f.Name])
		}
	}
}

// TestSessionAliasedImportResolvesFieldType covers fixture (c): a .gsx
// import with an explicit alias, used as a props struct field's type.
// Session must resolve the field's real type (time.Duration) through the
// alias, proving the projection's import rewriting (transpile.go's
// emitImportDeclaration) and this package's sibling go/types check agree
// on what the alias means.
func TestSessionAliasedImportResolvesFieldType(t *testing.T) {
	dir := newTestModule(t)
	mustWrite(t, filepath.Join(dir, "page.gsx"), `package main

import dur "time"

type EventProps struct {
	Name string
	When dur.Duration
}

component Event(props: EventProps) {
	return <div>{props.Name}</div>
}

component Page() {
	return <Event name="party" />
}
`)
	session := loadTestSession(t, dir)
	if len(session.Diagnostics) != 0 {
		t.Fatalf("Diagnostics = %#v, want none", session.Diagnostics)
	}
	whenType, ok := session.FieldType("EventProps", "When")
	if !ok {
		t.Fatal("FieldType(EventProps, When) = not ok")
	}
	if got := whenType.String(); got != "time.Duration" {
		t.Fatalf("FieldType(EventProps, When) = %s, want time.Duration (resolved through the dur alias)", got)
	}
}

// TestSessionAssignableToField exercises the query API's assignability
// answer end to end: a props field's declared type (int) accepts an
// int-typed expression and rejects a string-typed one, using only
// package-scope facts EvalExpr can see (a literal here; see EvalExpr's own
// doc comment for why a local variable is out of scope for this query).
func TestSessionAssignableToField(t *testing.T) {
	dir := newTestModule(t)
	mustWrite(t, filepath.Join(dir, "page.gsx"), `package main

type CardProps struct {
	Count int
}

component Card(props: CardProps) {
	return <div>hi</div>
}

component Page() {
	return <Card />
}
`)
	session := loadTestSession(t, dir)
	if len(session.Diagnostics) != 0 {
		t.Fatalf("Diagnostics = %#v, want none", session.Diagnostics)
	}

	ok, err := session.AssignableToField("42", "CardProps", "Count")
	if err != nil {
		t.Fatalf("AssignableToField(42, CardProps, Count): %v", err)
	}
	if !ok {
		t.Fatal("AssignableToField(42, CardProps, Count) = false, want true")
	}

	ok, err = session.AssignableToField(`"forty-two"`, "CardProps", "Count")
	if err != nil {
		t.Fatalf("AssignableToField(\"forty-two\", CardProps, Count): %v", err)
	}
	if ok {
		t.Fatal("AssignableToField(\"forty-two\", CardProps, Count) = true, want false")
	}

	if _, err := session.AssignableToField("42", "CardProps", "Missing"); err == nil {
		t.Fatal("AssignableToField against an unknown field = nil error, want one naming it")
	}
}

// TestSessionAssignableToFieldRejectsOverflowingConstant covers untyped
// constants whose type is assignable but whose value is not
// representable in the field type: go/types alone would accept 256 and
// -1 for a uint8 field, yet neither assignment compiles.
func TestSessionAssignableToFieldRejectsOverflowingConstant(t *testing.T) {
	dir := newTestModule(t)
	mustWrite(t, filepath.Join(dir, "page.gsx"), `package main

type CardProps struct {
	Count uint8
}

component Card(props: CardProps) {
	return <div>hi</div>
}

component Page() {
	return <Card />
}
`)
	session := loadTestSession(t, dir)
	for expr, want := range map[string]bool{"255": true, "256": false, "-1": false, "0": true} {
		ok, err := session.AssignableToField(expr, "CardProps", "Count")
		if err != nil {
			t.Fatalf("AssignableToField(%s, CardProps, Count): %v", expr, err)
		}
		if ok != want {
			t.Fatalf("AssignableToField(%s, CardProps, Count) = %v, want %v", expr, ok, want)
		}
	}
}

// TestSessionSiblingSelectionHonorsBuildTags: a props type defined in
// sibling files guarded by build tags must resolve to the variant the
// configured `go list` (GOFLAGS=-tags=preview) selects, not the
// untagged default.
func TestSessionSiblingSelectionHonorsBuildTags(t *testing.T) {
	dir := newTestModule(t)
	mustWrite(t, filepath.Join(dir, "page.gsx"), `package main

component Card(props: CardProps) {
	return <div>{props.Title}</div>
}

component Page() {
	return <Card title="hi" />
}
`)
	mustWrite(t, filepath.Join(dir, "props_preview.go"), "//go:build preview\n\npackage main\n\ntype CardProps struct {\n\tTitle string\n\tPreview bool\n}\n")
	mustWrite(t, filepath.Join(dir, "props_default.go"), "//go:build !preview\n\npackage main\n\ntype CardProps struct {\n\tTitle string\n}\n")

	load := func(goflags string) *Session {
		t.Helper()
		session, err := LoadWithOptions(context.Background(), dir, Options{GOWORK: "off", GOFLAGS: goflags})
		if err != nil {
			t.Fatalf("LoadWithOptions(GOFLAGS=%q): %v", goflags, err)
		}
		if len(session.Diagnostics) != 0 {
			t.Fatalf("GOFLAGS=%q Diagnostics = %#v, want none", goflags, session.Diagnostics)
		}
		return session
	}
	hasField := func(session *Session, field string) bool {
		fields, ok := session.FieldSet("CardProps")
		if !ok {
			t.Fatal("CardProps FieldSet not ok")
		}
		for _, f := range fields {
			if f.Name == field {
				return true
			}
		}
		return false
	}
	if !hasField(load("-tags=preview"), "Preview") {
		t.Fatal("with -tags=preview, CardProps is missing the Preview field from the tagged sibling")
	}
	if hasField(load(""), "Preview") {
		t.Fatal("without the preview tag, CardProps wrongly gained the Preview field")
	}
}
