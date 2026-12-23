package pagegen_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/pagegen"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/route"
)

// gapPage writes files into a new folder and registers render, written the way a
// generated function is, as the compiled form of component in the first file. It
// returns that file's path.
func gapPage(t *testing.T, component string, files map[string]string, render func(*route.PageWriter, func(string) ir.NodeID)) string {
	t.Helper()
	dir := t.TempDir()
	writeFiles(t, dir, files)
	path := filepath.Join(dir, strings.ToLower(component)+".gsx")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	prog, _, err := route.CompilePageSource(path, data)
	if err != nil {
		t.Fatal(err)
	}
	// node finds a tag, or the expression with this text.
	node := func(name string) ir.NodeID {
		for i := range prog.Nodes {
			if prog.Nodes[i].Tag == name || prog.Nodes[i].Kind == ir.NodeExpr && prog.Nodes[i].Text == name {
				return ir.NodeID(i)
			}
		}
		t.Fatalf("no node %q", name)
		return 0
	}
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: route.CompiledSourceHash(data),
		IRDigest:   route.CompiledProgramDigest(prog),
		Component:  component,
		Source:     filepath.ToSlash(path),
		Render:     func(w *route.PageWriter) { render(w, node) },
	})
	return path
}

// interpretedThenCompiled renders twice and checks which path served each.
func interpretedThenCompiled(t *testing.T, render func() string) (want, got string) {
	t.Helper()
	t.Setenv("GOSX_COMPILED_PAGES", "off")
	want = render()
	t.Setenv("GOSX_COMPILED_PAGES", "")
	before := route.CompiledPageRenders()
	got = render()
	if route.CompiledPageRenders() == before {
		t.Fatal("the generated path was not used")
	}
	return want, got
}

func renderGapPage(path string, data any) string {
	node, err := route.DefaultFileRenderer(&route.RouteContext{Data: data}, route.FilePage{FilePath: path})
	if err != nil {
		return "error: " + err.Error()
	}
	return gosx.RenderHTML(node)
}

// In production a value that is only shown stays blank when the page cannot read
// it, and a loop's names end with the loop. Compiled pages do the same.
func TestCompiledShownValuesAndLoopScopeMatchInterpreted(t *testing.T) {
	data := map[string]any{"box": struct{}{}, "off": false, "none": []string{}, "list": []string{"a", "b"}}
	wrap := func(body string) string {
		return "package app\n\nfunc Page() Node {\n\treturn <main>" + body + "</main>\n}\n"
	}
	main := func(body func(*route.PageWriter, func(string) ir.NodeID)) func(*route.PageWriter, func(string) ir.NodeID) {
		return func(w *route.PageWriter, node func(string) ir.NodeID) {
			w.Start("<main")
			w.OpenTag("main", ">")
			body(w, node)
			w.CloseTag("main")
		}
	}
	tag := func(w *route.PageWriter, name string, children func(*route.PageWriter)) {
		w.Start("<" + name)
		w.OpenTag(name, ">")
		if children != nil {
			children(w)
		}
		w.CloseTag(name)
	}
	for name, tc := range map[string]struct {
		body, want string
		render     func(*route.PageWriter, func(string) ir.NodeID)
	}{
		"member": {`{data.box.nope}`, "<main></main>", func(w *route.PageWriter, node func(string) ir.NodeID) {
			w.At(node("data.box.nope"))
			w.Value(w.Select(w.Select(w.Ident("data"), "box"), "nope"))
		}},
		"fallback of If": {`<If when={data.off} fallback={data.box.nope}><i></i></If>`, "<main></main>", func(w *route.PageWriter, node func(string) ir.NodeID) {
			w.If(node("If"), func(w *route.PageWriter) { tag(w, "i", nil) })
		}},
		"collection of Each": {`<Each of={data.box.nope}><i></i></Each>`, "<main></main>", func(w *route.PageWriter, node func(string) ir.NodeID) {
			w.Each(node("Each"), func(w *route.PageWriter) { tag(w, "i", nil) })
		}},
		"fallback of Each": {`<Each of={data.none} empty={data.box.nope}><i></i></Each>`, "<main></main>", func(w *route.PageWriter, node func(string) ir.NodeID) {
			w.Each(node("Each"), func(w *route.PageWriter) { tag(w, "i", nil) })
		}},
		"name after a loop": {`<Each of={data.list} as="row"><i>{row}</i></Each><p>{row}</p>`, "<main><i>a</i><i>b</i><p></p></main>", func(w *route.PageWriter, node func(string) ir.NodeID) {
			w.Each(node("Each"), func(w *route.PageWriter) {
				tag(w, "i", func(w *route.PageWriter) { w.Value(w.Ident("row")) })
			})
			tag(w, "p", func(w *route.PageWriter) { w.Value(w.Ident("row")) })
		}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("GOSX_ENV", "production")
			path := gapPage(t, "Page", map[string]string{"page.gsx": wrap(tc.body)}, main(tc.render))
			want, got := interpretedThenCompiled(t, func() string { return renderGapPage(path, data) })
			if want != tc.want || got != want {
				t.Fatalf("want %q\ncompiled:    %q\ninterpreted: %q", tc.want, got, want)
			}
		})
	}
}

// The layout's slot takes the place of the tag, whatever its name and even when
// the file declares a func of that name.
func TestCompiledLayoutSlotShowsThePage(t *testing.T) {
	for name, tc := range map[string]struct {
		source  string
		options route.FileLayoutOptions
		render  func(*route.PageWriter, func(string) ir.NodeID)
	}{
		"declared Slot": {
			"package app\n\nfunc Slot() Node {\n\treturn <aside>own</aside>\n}\n\nfunc Layout() Node {\n\treturn <div><Slot /></div>\n}\n",
			route.FileLayoutOptions{},
			func(w *route.PageWriter, node func(string) ir.NodeID) {
				w.Call(node("Slot"), func(w *route.PageWriter) { w.Raw("<aside>own</aside>") }, nil)
			},
		},
		"slot named like a built-in": {
			"package app\n\nfunc Layout() Node {\n\treturn <div><Link /></div>\n}\n",
			route.FileLayoutOptions{SlotComponents: []string{"Link"}},
			func(w *route.PageWriter, node func(string) ir.NodeID) {
				id := node("Link")
				w.Unreplaced(id, func(w *route.PageWriter) {
					w.Open(id)
					w.CloseTag("a")
				})
			},
		},
	} {
		t.Run(name, func(t *testing.T) {
			path := gapPage(t, "Layout", map[string]string{"layout.gsx": tc.source}, func(w *route.PageWriter, node func(string) ir.NodeID) {
				w.Start("<div")
				w.OpenTag("div", ">")
				tc.render(w, node)
				w.CloseTag("div")
			})
			layout, err := route.FileLayoutWithOptions(path, tc.options)
			if err != nil {
				t.Fatal(err)
			}
			want, got := interpretedThenCompiled(t, func() string {
				return gosx.RenderHTML(layout(&route.RouteContext{}, gosx.Text("the page")))
			})
			if want != "<div>the page</div>" || got != want {
				t.Fatalf("compiled:    %q\ninterpreted: %q", got, want)
			}
		})
	}
}

// A built-in tag that another file of the package declares, or may declare, is
// not the built-in on a compiled page either.
func TestCompiledTagsAskTheOtherFilesFirst(t *testing.T) {
	const page = "package app\n\nfunc Page() Node {\n\treturn <Link href=\"/x\">kept</Link>\n}\n"
	for name, sibling := range map[string]func(t *testing.T, path string){
		"declared by a neighbour": func(t *testing.T, path string) {
			writeFiles(t, filepath.Dir(path), map[string]string{"nav.gsx": "package app\n\nfunc Link(props any) Node {\n\treturn <b>{children}</b>\n}\n"})
		},
		"neighbour that cannot be read": func(t *testing.T, path string) {
			if err := os.Symlink(t.TempDir(), filepath.Join(filepath.Dir(path), "nav.gsx")); err != nil {
				t.Skip(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("GOSX_ENV", "development")
			path := gapPage(t, "Page", map[string]string{"page.gsx": page}, func(w *route.PageWriter, node func(string) ir.NodeID) {
				id := node("Link")
				w.Unreplaced(id, func(w *route.PageWriter) {
					w.Open(id)
					w.Raw("kept")
					w.CloseTag("a")
				})
			})
			sibling(t, path)
			want, got := interpretedThenCompiled(t, func() string { return renderGapPage(path, nil) })
			if !strings.HasPrefix(want, "error: ") || got != want {
				t.Fatalf("compiled:    %q\ninterpreted: %q", got, want)
			}
		})
	}
}

// A tag that the file declares is generated the way the interpreter runs it: an
// island is left to the interpreter, an engine is not inlined, and a strict
// component inside itself is not the built-in of its name.
func TestDeclaredTagsAreGeneratedAsTheInterpreterRunsThem(t *testing.T) {
	generate := func(t *testing.T, source string) (string, pagegen.Report) {
		t.Helper()
		files, reports, err := pagegen.Generate("p", []pagegen.Source{{Path: filepath.Join(t.TempDir(), "page.gsx"), Name: "page.gsx", Data: []byte(source)}})
		if err != nil {
			t.Fatal(err)
		}
		var code strings.Builder
		for _, data := range files {
			code.Write(data)
		}
		if code.Len() == 0 {
			t.Fatalf("nothing was generated: %+v", reports)
		}
		return code.String(), reports[0]
	}
	t.Run("island", func(t *testing.T) {
		code, report := generate(t, "package app\n\n//gosx:island\nfunc Counter() Node {\n\treturn <b>0</b>\n}\n\nfunc Page() Node {\n\treturn <main><Counter /></main>\n}\n")
		if report.Interpreted["Counter"] != 1 || !strings.Contains(code, "w.Node(") || strings.Contains(code, "w.Call(") {
			t.Fatalf("report %+v\n%s", report, code)
		}
	})
	t.Run("engine", func(t *testing.T) {
		code, _ := generate(t, "package app\n\n//gosx:engine surface\nfunc Board() Node {\n\treturn <canvas></canvas>\n}\n\nfunc Page() Node {\n\treturn <main><Board /></main>\n}\n")
		if strings.Contains(code, "w.Call(") {
			t.Fatal(code)
		}
	})
	t.Run("strict component of a built-in name", func(t *testing.T) {
		code, _ := generate(t, "package app\n\ncomponent Link() {\n\treturn <span><Link /></span>\n}\n\ncomponent Page() {\n\treturn <main><Link /></main>\n}\n")
		if strings.Contains(code, "w.Open(") || strings.Count(code, "w.Call(") != 2 {
			t.Fatal(code)
		}
	})
}
