package route

import (
	"html"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/companion/scan"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/markup"
)

// referenceScope is the CSS scope rewrite of finished HTML as it was before
// scopes were written during rendering. It is the definition of correct bytes.
func referenceScope(fragment, scopeID string) string {
	if fragment == "" || scopeID == "" {
		return fragment
	}
	var out strings.Builder
	depth := 0
	for i := 0; i < len(fragment); {
		if fragment[i] != '<' {
			next := strings.IndexByte(fragment[i:], '<')
			if next < 0 {
				out.WriteString(fragment[i:])
				break
			}
			out.WriteString(fragment[i : i+next])
			i += next
			continue
		}
		switch {
		case strings.HasPrefix(fragment[i:], "<!--"):
			end := strings.Index(fragment[i+4:], "-->")
			if end < 0 {
				out.WriteString(fragment[i:])
				return out.String()
			}
			end += i + 7
			out.WriteString(fragment[i:end])
			i = end
			continue
		case strings.HasPrefix(fragment[i:], "</"):
			end := findHTMLTagEnd(fragment, i+2)
			if depth > 0 {
				depth--
			}
			out.WriteString(fragment[i:end])
			i = end
			continue
		case strings.HasPrefix(fragment[i:], "<!") || strings.HasPrefix(fragment[i:], "<?"):
			end := findHTMLTagEnd(fragment, i+1)
			out.WriteString(fragment[i:end])
			i = end
			continue
		}
		end := findHTMLTagEnd(fragment, i+1)
		tag := fragment[i:end]
		name := htmlTagName(tag)
		if name == "" {
			out.WriteString(tag)
			i = end
			continue
		}
		if depth == 0 && !strings.Contains(tag, "data-gosx-s=") {
			at := len(tag) - 1
			if at > 0 && tag[at-1] == '/' {
				at--
			}
			tag = tag[:at] + ` data-gosx-s="` + html.EscapeString(scopeID) + `"` + tag[at:]
		}
		out.WriteString(tag)
		if !htmlTagSelfClosing(tag) && !ir.VoidElements[strings.ToLower(name)] {
			depth++
		}
		i = end
	}
	return out.String()
}

// recordCases are page bodies that exercise every way HTML reaches the output.
var recordCases = []string{
	`<main><p>{data.name}</p></main>`,
	`<><h1>a</h1><br /><p>b</p><input value={data.name} /></>`,
	`<><Each of={data.items} as="v"><li data-gosx-countdown={v}>{v}</li></Each></>`,
	`<ol data-gosx-reorder><li data-gosx-transfer="true">x</li></ol>`,
	`<ul data-gosx-reorder="false"><li DATA-GOSX-TRANSFER="FALSE">x</li></ul>`,
	`<><span data-gosx-watch-effect="class:visible, cue:beep">x</span><button data-gosx-cue-toggle></button></>`,
	`<template><div data-gosx-countdown></div></template>`,
	`<><template><p>a</p></template><p data-gosx-countdown-cue="10s:beep">b</p></>`,
	`<textarea><b data-gosx-reorder>x</b></textarea>`,
	`<><data.raw /><p>after</p></>`,
	`<>{data.raw}<p>after</p></>`,
	`<>{data.open}<div data-gosx-transfer>inside</div>{data.close}<p>after</p></>`,
	`<>{data.template}<div data-gosx-reorder>inert</div>{data.endTemplate}</>`,
	`<>{data.comment}<p data-gosx-reorder>hidden</p>{data.endComment}<p>after</p></>`,
	`<>{data.broken}<p>after</p></>`,
	`<>{data.stray}<p>after</p></>`,
	`<p title={data.backslash}><b>x</b></p>`,
	`<div>{data.node}</div>`,
	`<>{data.node}</>`,
	`<br><b>void with a child</b></br>`,
	`<><Link href="/a">a</Link><Form action="/b"><input name="q" /></Form></>`,
	`<Motion preset="fade"><p data-gosx-countdown={data.name}>m</p></Motion>`,
	`<Widget data-gosx-reorder="yes"><p data-gosx-transfer>w</p></Widget>`,
	`<p>{data.name}<If when={true}><i data-gosx-countdown={"1"}>t</i></If></p>`,
}

func recordData() map[string]any {
	return map[string]any{
		"name":        "ada",
		"items":       []string{"1", "2"},
		"raw":         gosx.RawHTML(`<section data-gosx-reorder><i>r</i></section>`),
		"open":        gosx.RawHTML(`<section>`),
		"close":       gosx.RawHTML(`</section>`),
		"template":    gosx.RawHTML(`<template>`),
		"endTemplate": gosx.RawHTML(`</template>`),
		"comment":     gosx.RawHTML(`<!--`),
		"endComment":  gosx.RawHTML(`-->`),
		"broken":      gosx.RawHTML(`<a href="`),
		"stray":       gosx.RawHTML(`</div></div><em>e</em>`),
		"backslash":   `C:\`,
		"node":        gosx.El("article", gosx.Attrs(gosx.Attr("data-gosx-countdown", "x")), gosx.Text("n")),
	}
}

func compileRecordPage(t *testing.T, body string) *ir.Program {
	t.Helper()
	prog, err := gosx.Compile([]byte("package main\n\nfunc Page() Node {\n\treturn " + body + "\n}\n"))
	if err != nil {
		t.Fatalf("compile %s: %v", body, err)
	}
	return prog
}

func checkRecordedMarks(t *testing.T, label string, node gosx.Node) {
	t.Helper()
	out := gosx.RenderHTML(node)
	marks, exact := markup.CompanionMarks(node, scan.Fragment)
	if exact && marks != scan.Document(out) {
		t.Errorf("%s: recorded %04b, scanned %04b in %s", label, marks, scan.Document(out), out)
	}
}

func TestRecordedPageMatchesRewrittenPage(t *testing.T) {
	for _, body := range recordCases {
		prog := compileRecordPage(t, body)
		opts := func(scope string) fileRenderOptions {
			return fileRenderOptions{ScopeID: scope, EvalEnv: fileRenderEnv{values: map[string]any{"data": recordData()}}}
		}
		plain, _, err := renderFileProgram(prog, "Page", opts(""))
		if err != nil {
			t.Fatalf("%s: %v", body, err)
		}
		checkRecordedMarks(t, body, plain)
		scoped, _, err := renderFileProgram(prog, "Page", opts("s1"))
		if err != nil {
			t.Fatalf("%s: %v", body, err)
		}
		checkRecordedMarks(t, body+" (scoped)", scoped)
		if got, want := gosx.RenderHTML(scoped), referenceScope(gosx.RenderHTML(plain), "s1"); got != want {
			t.Errorf("%s:\n got %s\nwant %s", body, got, want)
		}
		if got, want := scopeHTMLFragmentRoots(gosx.RenderHTML(plain), "s1"), referenceScope(gosx.RenderHTML(plain), "s1"); got != want {
			t.Errorf("rewrite %s:\n got %s\nwant %s", body, got, want)
		}
	}
}

// A layout places the page without copying it, and still produces the bytes of
// text substitution followed by the scope rewrite.
func TestLayoutSlotMatchesTextSubstitution(t *testing.T) {
	gsxLayouts := []string{
		`<main><Slot /></main>`,
		`<><header>h</header><Slot /><footer>f</footer></>`,
		`<div data-gosx-countdown={"1"}><Slot /><Slot /></div>`,
		`<template><Slot /></template>`,
		`<div><template><Slot /></template></div>`,
	}
	htmlLayouts := []string{
		`<main>{{slot}}</main>`,
		`<!-- gosx:slot --><p>{{outlet}}</p>`,
		`<!-- {{slot}} --><p data-gosx-reorder></p>`,
	}
	pages := []string{`<p data-gosx-transfer>page</p>`, `<><i>a</i><i>b</i></>`, `<>{data.open}<p>x</p></>`, `<>{data.template}<p data-gosx-reorder></p></>`}
	dir := t.TempDir()
	write := func(name, source string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(source), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	var layouts []string
	for i, body := range gsxLayouts {
		layouts = append(layouts, write("l"+string(rune('a'+i))+".gsx", "package main\n\nfunc Layout() Node {\n\treturn "+body+"\n}\n"))
	}
	for i, source := range htmlLayouts {
		layouts = append(layouts, write("h"+string(rune('a'+i))+".html", source))
	}
	for _, scoped := range []bool{false, true} {
		for _, layout := range layouts {
			css := strings.TrimSuffix(layout, filepath.Ext(layout)) + ".css"
			scopeID := ""
			if scoped {
				write(filepath.Base(css), "p{}")
				scopeID = fileCSSScopeID(sidecarCSSFile(layout).path)
			}
			for _, body := range pages {
				page, _, err := renderFileProgram(compileRecordPage(t, body), "Page", fileRenderOptions{
					EvalEnv: fileRenderEnv{values: map[string]any{"data": recordData()}},
				})
				if err != nil {
					t.Fatal(err)
				}
				render := func(content gosx.Node) gosx.Node {
					node, err := renderFileLayout(layout, nil, content, FilePage{}, FileModule{}, FileLayoutOptions{})
					if err != nil {
						t.Fatalf("%s: %v", layout, err)
					}
					return node
				}
				// Reference: the layout around a marker, then plain text work.
				const marker = "<!--page-->"
				os.Remove(css)
				frame := gosx.RenderHTML(render(gosx.RawHTML(marker)))
				if scoped {
					write(filepath.Base(css), "p{}")
				}
				want := referenceScope(strings.ReplaceAll(frame, marker, gosx.RenderHTML(page)), scopeID)
				got := render(page)
				label := filepath.Base(layout) + " around " + body
				if gosx.RenderHTML(got) != want {
					t.Errorf("scoped=%v %s:\n got %s\nwant %s", scoped, label, gosx.RenderHTML(got), want)
				}
				checkRecordedMarks(t, label, got)
				// Nested layouts stack the same way.
				checkRecordedMarks(t, label+" nested", render(got))
			}
		}
	}
}
