package pagegen_test

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"m31labs.dev/gosx/route"
)

// hostileSeeds are values that stress escaping, URL filtering and the
// renderer's own reading of the HTML it writes.
var hostileSeeds = []string{
	"",
	"plain",
	`"double" 'single' & <angle>`,
	"&amp;amp; &#34; &nope",
	"nul\x00byte",
	"bad utf8 \xff\xfe\xc3( \xed\xa0\x80",
	"line\nbreak\r\nand\ttab\u2028\u2029",
	"javascript:alert(1)",
	" \tJaVaScRiPt:alert(1)",
	"java\nscript:alert(1)",
	"vbscript:msgbox",
	"data:text/html,<script>alert(1)</script>",
	"https://example.com/a?b=1&c=<2>#d",
	"</script><script>alert(1)</script>",
	"</style></textarea></template></main>",
	"<!-- open comment",
	"<template data-gosx-island>",
	`back\slash\" trailing\`,
	`x" onmouseover="alert(1)`,
	"a b=c",
	"color: red; background: url(javascript:alert(1))",
	strings.Repeat(`a<"&'>`, 1<<14),
}

func FuzzCompiledPagesMatchInterpretedPages(f *testing.F) {
	for _, seed := range hostileSeeds {
		f.Add(seed)
	}
	handler := fixtureHandler(f)
	f.Fuzz(func(t *testing.T, value string) {
		hostileValue = value
		for _, path := range []string{"/hostile", "/hostiletyped"} {
			serve := func(mode string) (int, string) {
				if err := os.Setenv("GOSX_COMPILED_PAGES", mode); err != nil {
					t.Fatal(err)
				}
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
				return w.Code, w.Body.String()
			}
			wantCode, want := serve("off")
			before := route.CompiledPageRenders()
			gotCode, got := serve("")
			if route.CompiledPageRenders() == before {
				t.Fatalf("%s: the generated path was not used", path)
			}
			if gotCode != wantCode || got != want {
				at := 0
				for at < len(got) && at < len(want) && got[at] == want[at] {
					at++
				}
				from := max(at-120, 0)
				t.Fatalf("%s with %q: status %d/%d, differ at byte %d\ncompiled:    %q\ninterpreted: %q",
					path, value, gotCode, wantCode, at, got[from:min(at+120, len(got))], want[from:min(at+120, len(want))])
			}
		}
	})
}
