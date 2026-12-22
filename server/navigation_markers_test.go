package server

import (
	"testing"

	"m31labs.dev/gosx"
)

func TestRecordedCompanionMarkersMatchDocumentScan(t *testing.T) {
	attr := func(name, value string) gosx.AttrList { return gosx.Attrs(gosx.Attr(name, value)) }
	cases := []gosx.Node{
		gosx.Text("data-gosx-reorder"),
		gosx.RawHTML(`<ol data-gosx-reorder></ol><section data-gosx-transfer="true"></section><span data-gosx-countdown="2026-12-03T00:00:00Z"></span><span data-gosx-watch-effect="class:visible, cue:beep"></span>`),
		gosx.RawHTML(`<a href="/">Back</a><button data-gosx-cue-toggle></button><ul data-gosx-reorder="false"></ul><template><div data-gosx-countdown></div></template>`),
		gosx.El("ol", gosx.Attrs(gosx.BoolAttr("data-gosx-reorder"))),
		gosx.El("ol", attr("data-gosx-reorder", " False ")),
		gosx.El("div", gosx.El("span", attr("data-gosx-countdown-cue", "beep"))),
		gosx.El("template", attr("data-gosx-reorder", ""), gosx.El("i", attr("data-gosx-transfer", ""))),
		gosx.El("textarea", gosx.El("i", attr("data-gosx-transfer", ""))),
		gosx.El("textarea", gosx.RawHTML(`</textarea><i data-gosx-countdown></i>`)),
		gosx.Fragment(gosx.RawHTML(`<template>`), gosx.El("i", attr("data-gosx-transfer", "")), gosx.RawHTML(`</template>`)),
		gosx.Fragment(gosx.RawHTML(`<!--`), gosx.El("i", attr("data-gosx-reorder", "")), gosx.RawHTML(`-->`)),
		gosx.Fragment(gosx.RawHTML(`<i data-gosx-`), gosx.RawHTML(`reorder></i>`)),
		gosx.RawHTML(`<script>"<i data-gosx-countdown>"</script><I DATA-GOSX-TRANSFER></I>`),
	}
	for _, body := range cases {
		rendered := gosx.RenderHTML(body)
		for _, bodyAttrs := range []string{"", ` data-gosx-countdown="1"`} {
			want := navigationCompanionScripts("<body"+bodyAttrs+">"+rendered, "n")
			if got := documentCompanionScripts(bodyAttrs, body, rendered, "n"); got != want {
				t.Errorf("%s%s:\n got %s\nwant %s", bodyAttrs, rendered, got, want)
			}
			if got := documentCompanionScripts(bodyAttrs, recordedBody(body, rendered), rendered, "n"); got != want {
				t.Errorf("recorded %s%s:\n got %s\nwant %s", bodyAttrs, rendered, got, want)
			}
		}
	}
}
