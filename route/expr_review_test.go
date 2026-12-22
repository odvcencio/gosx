package route

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

type reviewUser struct {
	Name string
	Tags []string
}

func (reviewUser) Contains(name string) bool { return name == "eve" }
func (reviewUser) Len() int                  { return 42 }
func (reviewUser) Pair(a, b string) string   { return a + b }

type reviewNames []string

func (reviewNames) Contains(string) bool { return true }

func renderReview(t *testing.T, env, body string) (string, error) {
	t.Helper()
	t.Setenv("GOSX_ENV", env)
	path := filepath.Join(t.TempDir(), "page.gsx")
	source := "package app\n\nfunc Page() Node {\n\treturn <p>" + body + "</p>\n}\n"
	if err := os.WriteFile(path, []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx := &RouteContext{Data: map[string]any{
		"user":  reviewUser{Name: "bo", Tags: []string{"x", "y"}},
		"users": []map[string]any{{"Name": "bo"}},
		"names": reviewNames{},
		"bio":   "",
		"none":  []string(nil),
		"empty": []string{},
		"strs":  []string{"a", "a", "b"},
		"more":  []string{"c"},
		"rows":  []map[string]any{{"Min": 2, "Cells": []int{1, 2, 3}}},
	}}
	node, err := DefaultFileRenderer(ctx, FilePage{FilePath: path, Pattern: "/", Source: "page.gsx"})
	if err != nil {
		return "", err
	}
	return gosx.RenderHTML(node), nil
}

func TestPageExpressionValues(t *testing.T) {
	for body, want := range map[string]string{
		// Each closure level has its own parameter on a page.
		`{data.rows.map(func(r){ return r.Cells.filter(func(c){ return c > r.Min }).len() }).Join(",")}`: "1",
		// A missed find is nil.
		`<If when={data.users.find(_item.Name == "zz") != nil}>card</If>`: "",
		`{data.users.find(_item.Name == "zz") == nil ? "none" : "found"}`: "none",
		`{data.users.find(_item.Name == "zz").Name}`:                      "",
		// Slicing empty or missing text stays empty.
		`{data.bio.Slice(0, 80)}`:     "",
		`{data.missing.Slice(0, 80)}`: "",
		`{data.none.Slice(0, 3)}`:     "",
		`{data.empty}`:                "",
		// A type's own member wins whatever the case.
		`{data.user.contains("eve")}|{data.names.contains("zz")}`: "true|true",
		`{data.user.len()}`: "42",
		// length reads like len(). Read from "data" it stays a compile error.
		`<Each of={data.users} as="u">{u.Name.length}|{u.Name.len()}</Each>`: "2|2",
		`<Each of={data.strs} as="s">{s.length}</Each>`:                      "111",
		`{data.strs.filter(_item == "a").length}`:                            "2",
	} {
		got, err := renderReview(t, "development", body)
		if err != nil || got != "<p>"+want+"</p>" {
			t.Errorf("%s = %q, %v, want %q", body, got, err, want)
		}
	}
}

func TestPageReportsCallsItCannotMake(t *testing.T) {
	for body, want := range map[string]string{
		`{data.strs.Append(data.more...)}`: "call with ...",
		`{data.user.Name()}`:               "not a function or method",
		`{data.user.Pair("a")}`:            "cannot be called with these 1 arguments",
		`{data.user.Nmae}`:                 "has no field or method Nmae",
		`{data.user["Name"]}`:              "cannot be indexed",
		`{data.strs[0].Trim}`:              "call it, as in x.Trim()",
	} {
		_, err := renderReview(t, "development", body)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: error = %v, want %q", body, err, want)
		}
		if got, err := renderReview(t, "production", body); err != nil || got != "<p></p>" {
			t.Errorf("production %s = %q, %v, want a blank", body, got, err)
		}
	}
}
