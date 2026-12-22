package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

// benchmarkNavigationPage serves a 100-row page with managed navigation on,
// which is when the server decides which companion scripts the page needs.
func benchmarkNavigationPage(b *testing.B, markers, raw bool) {
	b.Setenv("GOSX_ENV", "production")
	attrs := ""
	rows := make([]any, 100)
	html := ""
	for i := range rows {
		list := gosx.Attrs(gosx.Attr("id", "row-"+strconv.Itoa(i)), gosx.Attr("data-gosx-link", "true"))
		attrs = `<li id="row-` + strconv.Itoa(i) + `" data-gosx-link="true"`
		if markers && i%10 == 0 {
			list = append(list, gosx.Attr("data-gosx-countdown", "2030-01-01T00:00:00Z"))
			attrs += ` data-gosx-countdown="2030-01-01T00:00:00Z"`
		}
		rows[i] = gosx.El("li", list, gosx.Text("A row of page text"))
		html += attrs + ">A row of page text</li>"
	}
	body := gosx.El("ul", rows...)
	if raw {
		body = gosx.RawHTML("<ul>" + html + "</ul>")
	}
	// Navigation is emitted only when a runtime build exists.
	root := b.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "build"), 0o755); err != nil {
		b.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build", "bootstrap.js"), nil, 0o644); err != nil {
		b.Fatal(err)
	}
	app := New()
	app.SetRuntimeRoot(root)
	app.EnableNavigation()
	app.Page("GET /bench", func(*Context) gosx.Node { return body })
	handler := app.Build()
	request := httptest.NewRequest(http.MethodGet, "/bench", nil)
	probe := httptest.NewRecorder()
	handler.ServeHTTP(probe, request)
	if got := strings.Contains(probe.Body.String(), "data-gosx-navigation-companion="); got != markers {
		b.Fatalf("companion script present = %v, want %v", got, markers)
	}
	b.ReportAllocs()
	for b.Loop() {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			b.Fatalf("status %d", recorder.Code)
		}
		b.SetBytes(int64(recorder.Body.Len()))
	}
}

func BenchmarkPageNavigationPlain(b *testing.B)      { benchmarkNavigationPage(b, false, false) }
func BenchmarkPageNavigationMarkers(b *testing.B)    { benchmarkNavigationPage(b, true, false) }
func BenchmarkPageNavigationRawPlain(b *testing.B)   { benchmarkNavigationPage(b, false, true) }
func BenchmarkPageNavigationRawMarkers(b *testing.B) { benchmarkNavigationPage(b, true, true) }
