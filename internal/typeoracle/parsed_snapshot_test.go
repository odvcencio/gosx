package typeoracle

import (
	"context"
	"m31labs.dev/gosx/transpile"
	"path/filepath"
	"testing"
)

func TestLoadParsedPackageRetainsCheckedSnapshot(t *testing.T) {
	dir := newTestModule(t)
	path := filepath.Join(dir, "page.gsx")
	mustWrite(t, path, "package main\n\ntype CardProps struct { Title string }\n\ncomponent Card(props: CardProps) {\n return <div>{props.Title}</div>\n}\n")
	pkg, err := transpile.LoadParsedPackage(path)
	if err != nil {
		t.Fatal(err)
	}
	defer pkg.Release()
	mustWrite(t, path, "package broken\n\ncomponent Broken( {")
	session, err := LoadParsedPackage(context.Background(), dir, pkg, Options{GOWORK: "off"})
	if err != nil {
		t.Fatal(err)
	}
	pkg.Release()
	if len(session.Diagnostics) != 0 || len(session.Files) != 1 || session.Files[0].Program == nil {
		t.Fatalf("snapshot diagnostics: %v", session.Diagnostics)
	}
	props, ok := session.PropsType("Card")
	if !ok || props.NumFields() != 1 || props.Field(0).Name() != "Title" {
		t.Fatalf("props after tree release: %v", props)
	}
}
