package route

// Per-request cost of server page rendering. These benchmarks use only APIs
// that predate the built-in expression methods and the render-time recording,
// so the same file runs against older code.

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"m31labs.dev/gosx"
)

func benchmarkProgram(b *testing.B, body string, values map[string]any) {
	b.Helper()
	b.Setenv("GOSX_ENV", "production")
	prog, err := gosx.Compile([]byte("package main\n\nfunc Page() Node {\n\treturn " + body + "\n}\n"))
	if err != nil {
		b.Fatal(err)
	}
	env := ProgramRenderEnv{Values: values}
	b.ReportAllocs()
	for b.Loop() {
		out, err := RenderProgramComponent(prog, "Page", env)
		if err != nil {
			b.Fatal(err)
		}
		b.SetBytes(int64(len(out)))
	}
}

func benchmarkRows(n int) []map[string]any {
	rows := make([]map[string]any, n)
	for i := range rows {
		rows[i] = map[string]any{"name": "row " + strconv.Itoa(i), "score": i}
	}
	return rows
}

func BenchmarkPageExpressionMethods(b *testing.B) {
	benchmarkProgram(b, `<main title={data.name.ToUpper()}>
		<h1>{data.name.Trim()}</h1>
		<p>{data.tags.Join(", ")}</p>
		<If when={data.name.StartsWith(" a")}><p>yes</p></If>
		<ul><Each of={data.csv.Split(",")} as="part"><li>{part.ToLower()}</li></Each></ul>
		<p>{data.nums.filter(_item > 10).map(_item * 2).Join(" ")}</p>
	</main>`, map[string]any{"data": map[string]any{
		"name": " ada ",
		"tags": []string{"a", "b", "c"},
		"csv":  "X,Y,Z",
		"nums": []int{5, 10, 15, 20, 25},
	}})
}

func BenchmarkPageEach100Rows(b *testing.B) {
	benchmarkProgram(b, `<table><Each of={data.rows} as="row" index="i"><tr id={i}><td>{row.name}</td><td>{row.score}</td></tr></Each></table>`,
		map[string]any{"data": map[string]any{"rows": benchmarkRows(100)}})
}

// BenchmarkPageEach100RowsParallel shows what concurrent requests share.
func BenchmarkPageEach100RowsParallel(b *testing.B) {
	b.Setenv("GOSX_ENV", "production")
	prog, err := gosx.Compile([]byte("package main\n\nfunc Page() Node {\n\treturn <table><Each of={data.rows} as=\"row\" index=\"i\"><tr id={i}><td>{row.name}</td><td>{row.score}</td></tr></Each></table>\n}\n"))
	if err != nil {
		b.Fatal(err)
	}
	env := ProgramRenderEnv{Values: map[string]any{"data": map[string]any{"rows": benchmarkRows(100)}}}
	b.ReportAllocs()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			if _, err := RenderProgramComponent(prog, "Page", env); err != nil {
				b.Error(err)
			}
		}
	})
}

const benchmarkPage = `package main

func Page() Node {
	return <section><h1>Title</h1><Each of={[]int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}} as="n"><article class="card"><h2>Item {n}</h2><p>A short paragraph of page text that the layouts have to carry.</p></article></Each></section>
}
`

// benchmarkFileRoute serves one file-routed page inside depth nested layouts.
func benchmarkFileRoute(b *testing.B, depth int, scopedCSS bool) {
	b.Helper()
	b.Setenv("GOSX_ENV", "production")
	root := b.TempDir()
	write := func(path, source string) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			b.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(source), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	dir, url := root, ""
	for i := range depth {
		write(filepath.Join(dir, "layout.gsx"), "package main\n\nfunc Layout() Node {\n\treturn <div class=\"shell\"><header>Level "+strconv.Itoa(i)+"</header><Slot /><footer>end</footer></div>\n}\n")
		if scopedCSS {
			write(filepath.Join(dir, "layout.css"), ".shell { display: grid }")
		}
		segment := "s" + strconv.Itoa(i)
		dir, url = filepath.Join(dir, segment), url+"/"+segment
	}
	write(filepath.Join(dir, "page.gsx"), benchmarkPage)
	if scopedCSS {
		write(filepath.Join(dir, "page.css"), ".card { padding: 1rem }")
	}
	router := NewRouter()
	if err := router.AddDir(root, FileRoutesOptions{}); err != nil {
		b.Fatal(err)
	}
	handler := router.Build()
	request := httptest.NewRequest(http.MethodGet, url+"/", nil)
	if url != "" {
		request = httptest.NewRequest(http.MethodGet, url, nil)
	}
	b.ReportAllocs()
	for b.Loop() {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			body, _ := io.ReadAll(recorder.Body)
			b.Fatalf("status %d: %s", recorder.Code, body)
		}
		b.SetBytes(int64(recorder.Body.Len()))
	}
}

func BenchmarkPageNoLayout(b *testing.B)         { benchmarkFileRoute(b, 0, false) }
func BenchmarkPageNestedLayouts(b *testing.B)    { benchmarkFileRoute(b, 3, false) }
func BenchmarkPageScopedCSS(b *testing.B)        { benchmarkFileRoute(b, 0, true) }
func BenchmarkPageLayoutsScopedCSS(b *testing.B) { benchmarkFileRoute(b, 3, true) }
