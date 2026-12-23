package pagegen_test

import (
	"testing"

	"m31labs.dev/gosx/route"
)

// BenchmarkPages renders the same pages with the same data through both paths.
// Each operation is one request, layout and document included.
func BenchmarkPages(b *testing.B) {
	pages := []struct{ name, path string }{
		{"static", "/static"},
		{"rows100", "/rows"},
		{"typedProps", "/typed"},
		{"untypedData", "/untyped"},
	}
	for _, page := range pages {
		b.Run(page.name, func(b *testing.B) {
			for _, mode := range []struct{ name, env string }{{"interpreted", "off"}, {"generated", ""}} {
				b.Run(mode.name, func(b *testing.B) {
					b.Setenv("GOSX_COMPILED_PAGES", mode.env)
					handler := fixtureHandler(b)
					b.SetBytes(int64(len(get(b, handler, page.path))))
					before := route.CompiledPageRenders()
					b.ReportAllocs()
					for b.Loop() {
						get(b, handler, page.path)
					}
					if compiled := route.CompiledPageRenders() > before; compiled != (mode.env == "") {
						b.Fatalf("generated path used = %t in %s mode", compiled, mode.name)
					}
				})
			}
		})
	}
}
