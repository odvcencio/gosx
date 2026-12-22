package lsp

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/typeoracle"
)

var indexFixture = map[string]string{
	"go.mod": "module example.com/ws\n\ngo 1.24\n\nrequire m31labs.dev/gosx v0.0.0\n\nreplace m31labs.dev/gosx => STUB\n",
	"model/model.go": `package model

type User struct {
	Name string
	Age  int
}

type Team struct {
	Name string
}
`,
	"ui/types.go": `package ui

import "example.com/ws/model"

type CardProps struct {
	Title string
	Owner model.User
}

type RowProps struct {
	Title string
}
`,
	"ui/card.gsx": `package ui

component Card(props: CardProps) {
	return <div><h1>{props.Title}</h1><p>{props.Owner.Name}</p></div>
}

component Row(props: RowProps) {
	return <li>{props.Title}</li>
}
`,
	"ui/page.gsx": `package ui

import "m31labs.dev/gosx/signal"

//gosx:island
component Page(props: CardProps) {
	count := signal.New(0)
	bump := func() { count.Set(count.Get() + 1) }
	return <div>
		<Card title={"héllo 😀 " + props.Title} Owner={props.Owner}></Card>
		<Row Title={props.Owner.Name} />
		<button onClick={bump}>{Label("é😀", count.Get())}</button>
	</div>
}
`,
	"ui/label.go": `package ui

import "strconv"

func Label(prefix string, n int) string { return prefix + strconv.Itoa(n) }

func Describe(p CardProps) string { return p.Title + p.Owner.Name }
`,
	"app/app.go": `package app

import (
	"example.com/ws/model"
	"example.com/ws/ui"
)

func Props() ui.CardProps { return ui.CardProps{Title: "a", Owner: model.User{Name: "b"}} }

func TeamName(t model.Team) string { return t.Name }
`,
}

var gosxStubFiles = map[string]string{
	"go.mod": "module m31labs.dev/gosx\n\ngo 1.24\n",
	"gosx.go": `package gosx

type Node struct{}
type AttrValue struct{}
type AttrList []AttrValue

func El(string, ...any) Node                   { return Node{} }
func Text(string) Node                         { return Node{} }
func Expr(any) Node                            { return Node{} }
func RawHTML(string) Node                      { return Node{} }
func Fragment(...Node) Node                    { return Node{} }
func Attr(string, any) AttrValue               { return AttrValue{} }
func Attrs(...AttrValue) any                   { return nil }
func Props(...AttrValue) AttrList              { return nil }
func Spread(any) AttrValue                     { return AttrValue{} }
func If(bool, Node) Node                       { return Node{} }
func Map[T any]([]T, func(T, int) Node) Node   { return Node{} }
`,
	"signal/signal.go": `package signal

type Signal[T any] struct{}

func New[T any](v T) Signal[T]             { return Signal[T]{} }
func (s Signal[T]) Get() T                 { var z T; return z }
func (s Signal[T]) Set(v T)                {}
func (s Signal[T]) Update(fn func(T) T)    {}
`,
}

func writeTree(t testing.TB, root string, files map[string]string) {
	t.Helper()
	for name, text := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

type lspClient struct {
	t      *testing.T
	root   string
	in     *io.PipeWriter
	out    *bufio.Reader
	nextID int
}

// startLSP serves the fixture over pipes, the way an editor does.
func startLSP(t *testing.T) *lspClient {
	t.Helper()
	t.Setenv("GOWORK", "off")
	base := t.TempDir()
	stub, root := filepath.Join(base, "stub"), filepath.Join(base, "ws")
	writeTree(t, stub, gosxStubFiles)
	files := map[string]string{}
	for name, text := range indexFixture {
		files[name] = strings.ReplaceAll(text, "STUB", stub)
	}
	writeTree(t, root, files)

	inRead, inWrite := io.Pipe()
	outRead, outWrite := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- Serve(inRead, outWrite)
		outWrite.Close()
	}()
	c := &lspClient{t: t, root: root, in: inWrite, out: bufio.NewReader(outRead)}
	t.Cleanup(func() {
		inWrite.Close()
		go io.Copy(io.Discard, outRead)
		if err := <-done; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})
	c.request("initialize", map[string]any{"rootUri": pathToURI(root)})
	c.notify("initialized", map[string]any{})
	return c
}

func (c *lspClient) notify(method string, params any) {
	c.t.Helper()
	if err := writeMessage(c.in, map[string]any{"jsonrpc": "2.0", "method": method, "params": params}); err != nil {
		c.t.Fatal(err)
	}
}

func (c *lspClient) request(method string, params any) (json.RawMessage, string) {
	c.t.Helper()
	c.nextID++
	id := strconv.Itoa(c.nextID)
	go writeMessage(c.in, map[string]any{"jsonrpc": "2.0", "id": c.nextID, "method": method, "params": params})
	for {
		payload, err := readMessage(c.out)
		if err != nil {
			c.t.Fatalf("%s: %v", method, err)
		}
		var message struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Result json.RawMessage `json:"result"`
			Error  *responseError  `json:"error"`
		}
		if err := json.Unmarshal(payload, &message); err != nil {
			c.t.Fatal(err)
		}
		if message.Method != "" || string(message.ID) != id {
			continue
		}
		if message.Error != nil {
			return nil, message.Error.Message
		}
		return message.Result, ""
	}
}

func (c *lspClient) path(name string) string { return filepath.Join(c.root, name) }

func (c *lspClient) read(name string) string {
	c.t.Helper()
	data, err := os.ReadFile(c.path(name))
	if err != nil {
		c.t.Fatal(err)
	}
	return string(data)
}

func (c *lspClient) open(name, text string) {
	c.t.Helper()
	c.notify("textDocument/didOpen", map[string]any{"textDocument": map[string]any{"uri": pathToURI(c.path(name)), "version": 1, "text": text}})
}

// at is a position params object for the first byte of marker's "|".
func (c *lspClient) at(name, text, marker string) map[string]any {
	c.t.Helper()
	before, after, _ := strings.Cut(marker, "|")
	i := strings.Index(text, before+after)
	if i < 0 {
		c.t.Fatalf("%s: no %q", name, marker)
	}
	return map[string]any{
		"textDocument": map[string]any{"uri": pathToURI(c.path(name))},
		"position":     positionForOffset(text, i+len(before)),
	}
}

// lines renders locations as "file: line with [match]".
func (c *lspClient) lines(locations []Location, texts map[string]string) []string {
	c.t.Helper()
	var out []string
	for _, loc := range locations {
		name, _ := filepath.Rel(c.root, URIToPath(loc.URI))
		text, ok := texts[name]
		if !ok {
			text = c.read(name)
		}
		start, end := positionOffset(text, loc.Range.Start), positionOffset(text, loc.Range.End)
		lineStart := strings.LastIndexByte(text[:start], '\n') + 1
		lineEnd := end + strings.IndexByte(text[end:]+"\n", '\n')
		out = append(out, name+": "+strings.TrimSpace(text[lineStart:start]+"["+text[start:end]+"]"+text[end:lineEnd]))
	}
	sort.Strings(out)
	return out
}

func (c *lspClient) references(name, marker string, texts map[string]string) []string {
	c.t.Helper()
	text, ok := texts[name]
	if !ok {
		text = c.read(name)
	}
	params := c.at(name, text, marker)
	params["context"] = map[string]any{"includeDeclaration": true}
	raw, message := c.request("textDocument/references", params)
	if message != "" {
		c.t.Fatal(message)
	}
	var locations []Location
	if err := json.Unmarshal(raw, &locations); err != nil {
		c.t.Fatal(err)
	}
	return c.lines(locations, texts)
}

// rename returns the edited text of every changed file.
func (c *lspClient) rename(name, marker, newName string, texts map[string]string) (map[string]string, string) {
	c.t.Helper()
	text, ok := texts[name]
	if !ok {
		text = c.read(name)
	}
	params := c.at(name, text, marker)
	params["newName"] = newName
	raw, message := c.request("textDocument/rename", params)
	if message != "" {
		return nil, message
	}
	var edit workspaceEdit
	if err := json.Unmarshal(raw, &edit); err != nil {
		c.t.Fatal(err)
	}
	out := map[string]string{}
	for uri, edits := range edit.Changes {
		file, _ := filepath.Rel(c.root, URIToPath(uri))
		source, ok := texts[file]
		if !ok {
			source = c.read(file)
		}
		sort.Slice(edits, func(i, j int) bool { return comparePosition(edits[i].Range.Start, edits[j].Range.Start) > 0 })
		for _, e := range edits {
			source = source[:positionOffset(source, e.Range.Start)] + e.NewText + source[positionOffset(source, e.Range.End):]
		}
		out[file] = source
	}
	return out, ""
}

func expectLines(t *testing.T, got []string, want ...string) {
	t.Helper()
	sort.Strings(want)
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

func changedFiles(files map[string]string) string {
	var names []string
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	return strings.Join(names, " ")
}

func TestReferencesKeepEqualNamesOnTwoTypesApart(t *testing.T) {
	c := startLSP(t)
	expectLines(t, c.references("model/model.go", "User struct {\n\t|Name", nil),
		"model/model.go: [Name] string",
		"ui/card.gsx: return <div><h1>{props.Title}</h1><p>{props.Owner.[Name]}</p></div>",
		"ui/page.gsx: <Row Title={props.Owner.[Name]} />",
		"ui/label.go: func Describe(p CardProps) string { return p.Title + p.Owner.[Name] }",
		`app/app.go: func Props() ui.CardProps { return ui.CardProps{Title: "a", Owner: model.User{[Name]: "b"}} }`,
	)
	expectLines(t, c.references("app/app.go", "return t.|Name", nil),
		"model/model.go: [Name] string",
		"app/app.go: func TeamName(t model.Team) string { return t.[Name] }",
	)
}

func TestReferencesCoverTagsPropsLocalsAndImports(t *testing.T) {
	c := startLSP(t)
	expectLines(t, c.references("ui/page.gsx", "<|Card ", nil),
		"ui/card.gsx: component [Card](props: CardProps) {",
		`ui/page.gsx: <[Card] title={"héllo 😀 " + props.Title} Owner={props.Owner}></Card>`,
		`ui/page.gsx: <Card title={"héllo 😀 " + props.Title} Owner={props.Owner}></[Card]>`,
	)
	expectLines(t, c.references("ui/types.go", "CardProps struct {\n\t|Title", nil),
		"ui/types.go: [Title] string",
		"ui/card.gsx: return <div><h1>{props.[Title]}</h1><p>{props.Owner.Name}</p></div>",
		`ui/page.gsx: <Card [title]={"héllo 😀 " + props.Title} Owner={props.Owner}></Card>`,
		`ui/page.gsx: <Card title={"héllo 😀 " + props.[Title]} Owner={props.Owner}></Card>`,
		"ui/label.go: func Describe(p CardProps) string { return p.[Title] + p.Owner.Name }",
		`app/app.go: func Props() ui.CardProps { return ui.CardProps{[Title]: "a", Owner: model.User{Name: "b"}} }`,
	)
	expectLines(t, c.references("ui/page.gsx", "|count := ", nil),
		"ui/page.gsx: [count] := signal.New(0)",
		"ui/page.gsx: bump := func() { [count].Set(count.Get() + 1) }",
		"ui/page.gsx: bump := func() { count.Set([count].Get() + 1) }",
		`ui/page.gsx: <button onClick={bump}>{Label("é😀", [count].Get())}</button>`,
	)
	// A Go function used from .gsx, after non-ASCII text on the line.
	expectLines(t, c.references("ui/page.gsx", `{|Label(`, nil),
		"ui/label.go: func [Label](prefix string, n int) string { return prefix + strconv.Itoa(n) }",
		`ui/page.gsx: <button onClick={bump}>{[Label]("é😀", count.Get())}</button>`,
	)
}

func TestRenameAcrossGSXAndGoTypeChecks(t *testing.T) {
	c := startLSP(t)
	changed, message := c.rename("ui/card.gsx", "props.|Title}</h1>", "Heading", nil)
	if message != "" {
		t.Fatal(message)
	}
	if got := changedFiles(changed); got != "app/app.go ui/card.gsx ui/label.go ui/page.gsx ui/types.go" {
		t.Fatalf("changed %s", got)
	}
	if page := changed["ui/page.gsx"]; !strings.Contains(page, `<Card heading={"héllo 😀 " + props.Heading}`) || !strings.Contains(page, "<Row Title={") {
		t.Fatalf("page.gsx:\n%s", page)
	}
	if !strings.Contains(changed["ui/types.go"], "type RowProps struct {\n\tTitle string") {
		t.Fatalf("RowProps.Title was renamed too:\n%s", changed["ui/types.go"])
	}
	writeTree(t, c.root, changed)
	// The Go files build, and every package including .gsx type checks.
	build := exec.Command("go", "build", "./...")
	build.Dir = c.root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build after rename: %v\n%s", err, out)
	}
	w := newWSIndex([]string{c.root})
	w.refresh(nil, false)
	for pkgPath := range w.packages() {
		if res := w.check(pkgPath, true, checkRun{}); res == nil || len(res.errors) != 0 {
			t.Fatalf("%s does not type check after rename: %+v", pkgPath, res)
		}
	}
}

// The same through the repository's own .gsx type oracle.
func TestRenamePassesTheTypeOracle(t *testing.T) {
	c := startLSP(t)
	writeTree(t, c.root, map[string]string{
		"note/types.go": "package note\n\ntype NoteProps struct {\n\tBody string\n}\n\nfunc Text(p NoteProps) string { return p.Body }\n",
		"note/note.gsx": "package note\n\ncomponent Note(props: NoteProps) {\n\treturn <p>{props.Body}</p>\n}\n",
	})
	changed, message := c.rename("note/types.go", "p.|Body", "Summary", nil)
	if message != "" || changedFiles(changed) != "note/note.gsx note/types.go" {
		t.Fatalf("rename: %q %v", message, changed)
	}
	writeTree(t, c.root, changed)
	session, err := typeoracle.LoadFileWithOptions(context.Background(), c.path("note/note.gsx"), typeoracle.Options{GOWORK: "off"})
	if err != nil || session.Package == nil || len(session.Diagnostics) != 0 {
		t.Fatalf("type check after rename: %v %+v", err, session)
	}
}

// An exported change also re-checks the packages that import it, still without
// reading their files again.
func TestExportedChangeRechecksImporters(t *testing.T) {
	c := startLSP(t)
	w := newWSIndex([]string{c.root})
	w.refresh(nil, false)
	w.checkAll(w.importers("example.com/ws/model"))
	read, checked := w.read, w.checked
	model := c.path("model/model.go")
	writeTree(t, c.root, map[string]string{"model/model.go": c.read("model/model.go") + "\ntype Extra struct{}\n"})
	w.touch(model)
	w.refresh(nil, false)
	w.checkAll(w.importers("example.com/ws/model"))
	// model, ui (imports it) and app (imports both).
	if w.read-read != 1 || w.checked-checked != 3 {
		t.Fatalf("read %d, checked %d; want 1 and 3", w.read-read, w.checked-checked)
	}
}

func TestRenameComponentEditsBothTagsAndSkipsGeneratedFiles(t *testing.T) {
	c := startLSP(t)
	writeTree(t, c.root, map[string]string{"ui/card.gsx.go": "// Code generated by gosx. DO NOT EDIT.\npackage ui\n\nfunc Card() {}\n"})
	changed, message := c.rename("ui/card.gsx", "component |Card", "Panel", nil)
	if message != "" {
		t.Fatal(message)
	}
	if got := changedFiles(changed); got != "ui/card.gsx ui/page.gsx" {
		t.Fatalf("changed %s", got)
	}
	if page := changed["ui/page.gsx"]; !strings.Contains(page, "<Panel title=") || !strings.Contains(page, "></Panel>") {
		t.Fatalf("page.gsx:\n%s", page)
	}
}

func TestRenameRefusals(t *testing.T) {
	c := startLSP(t)
	for _, test := range []struct{ file, marker, newName, want string }{
		{"ui/card.gsx", "component |Card", "not valid", "not a valid name"},
		{"ui/card.gsx", "component |Card", "func", "not a valid name"},
		{"ui/card.gsx", "component |Card", "card", "upper-case"},
		{"ui/card.gsx", "component |Card", "Row", "already declared"},
		{"ui/types.go", "CardProps struct {\n\t|Title", "Owner", "already has a field or method Owner"},
		{"ui/page.gsx", "signal.|New(0)", "Make", "outside the workspace"},
		{"ui/page.gsx", "|count := ", "bump", "cannot rename count to bump"},
		// Compiles, but the parameter would capture the package function call.
		{"ui/label.go", "Label(|prefix", "strconv", "label.go:5:"},
	} {
		_, message := c.rename(test.file, test.marker, test.newName, nil)
		if !strings.Contains(message, test.want) {
			t.Errorf("rename %q to %q: got %q, want %q", test.marker, test.newName, message, test.want)
		}
	}
	raw, message := c.request("textDocument/prepareRename", c.at("ui/page.gsx", c.read("ui/page.gsx"), "{props.Ow|ner.Name}"))
	var prepared prepareRenameResult
	if message != "" || json.Unmarshal(raw, &prepared) != nil || prepared.Placeholder != "Owner" {
		t.Fatalf("prepareRename: %s %q", raw, message)
	}
}

func TestIndexSeesUnsavedAndWatchedChanges(t *testing.T) {
	c := startLSP(t)
	disk := c.read("ui/label.go")
	unsaved := disk + "\n// 😀 é\nfunc Again() string { return /* 😀 */ Label(\"x\", 1) }\n"
	c.open("ui/label.go", unsaved)
	texts := map[string]string{"ui/label.go": unsaved}
	want := []string{
		"ui/label.go: func [Label](prefix string, n int) string { return prefix + strconv.Itoa(n) }",
		`ui/label.go: func Again() string { return /* 😀 */ [Label]("x", 1) }`,
		`ui/page.gsx: <button onClick={bump}>{[Label]("é😀", count.Get())}</button>`,
	}
	expectLines(t, c.references("ui/label.go", "func |Label", texts), append([]string(nil), want...)...)

	changed, message := c.rename("ui/label.go", `/* 😀 */ |Label`, "Caption", texts)
	if message != "" || !strings.Contains(changed["ui/label.go"], `/* 😀 */ Caption("x", 1)`) {
		t.Fatalf("rename in unsaved buffer: %q %s", message, changed["ui/label.go"])
	}

	// A file created outside the editor, reported by the watcher.
	writeTree(t, c.root, map[string]string{"ui/more.go": "package ui\n\nvar More = Label(\"m\", 2)\n"})
	c.notify("workspace/didChangeWatchedFiles", map[string]any{"changes": []any{map[string]any{"uri": pathToURI(c.path("ui/more.go")), "type": 1}}})
	expectLines(t, c.references("ui/label.go", "func |Label", texts), append(want, `ui/more.go: var More = [Label]("m", 2)`)...)

	// Closing the buffer goes back to the disk.
	c.notify("textDocument/didClose", map[string]any{"textDocument": map[string]any{"uri": pathToURI(c.path("ui/label.go"))}})
	if got := c.references("ui/label.go", "func |Label", nil); len(got) != 3 || strings.Contains(strings.Join(got, ""), "Again") {
		t.Fatalf("after close: %v", got)
	}
}

func TestDocumentHighlightWorkspaceSymbolsAndSignatureHelp(t *testing.T) {
	c := startLSP(t)
	page := c.read("ui/page.gsx")
	raw, message := c.request("textDocument/documentHighlight", c.at("ui/page.gsx", page, "|count := "))
	var highlights []documentHighlight
	if message != "" || json.Unmarshal(raw, &highlights) != nil || len(highlights) != 4 || highlights[0].Kind != 3 || highlights[1].Kind != 2 {
		t.Fatalf("highlights: %s %q", raw, message)
	}

	raw, message = c.request("workspace/symbol", map[string]any{"query": "crd"})
	var symbols []workspaceSymbol
	if message != "" || json.Unmarshal(raw, &symbols) != nil {
		t.Fatalf("symbols: %s %q", raw, message)
	}
	var names []string
	for _, s := range symbols {
		names = append(names, s.Name)
	}
	sort.Strings(names)
	if got := strings.Join(names, " "); got != "Card CardProps" {
		t.Fatalf("symbols: %q", got)
	}

	// Finished and half-typed calls.
	for _, text := range []string{page, strings.Replace(page, `Label("é😀", count.Get())}`, `Label("é😀", }`, 1)} {
		c.open("ui/page.gsx", text)
		marker := `"é😀", |`
		raw, message = c.request("textDocument/signatureHelp", c.at("ui/page.gsx", text, marker))
		var help signatureHelp
		if message != "" || json.Unmarshal(raw, &help) != nil || len(help.Signatures) != 1 ||
			help.Signatures[0].Label != "Label(prefix string, n int) string" || help.ActiveParameter != 1 {
			t.Fatalf("signature help: %s %q", raw, message)
		}
	}
}

func TestCodeActionsFixDiagnosticsWithOneFix(t *testing.T) {
	for _, test := range []struct{ source, want string }{
		{"package p\n\nfunc A() Node {\n\treturn <div title=\"é😀\" data-gosx-hearbeat=\"5s\">x</div>\n}\n", "data-gosx-heartbeat=\"5s\""},
		{"package p\n\n// gosx:island\nfunc A() Node {\n\treturn <div>x</div>\n}\n", "\n//gosx:island\n"},
	} {
		uri := pathToURI(filepath.Join(t.TempDir(), "a.gsx"))
		diagnostics := Analyze(URIToPath(uri), []byte(test.source))
		actions := codeActions(uri, test.source, diagnostics)
		if len(actions) != 1 {
			t.Fatalf("%d actions for %+v", len(actions), diagnostics)
		}
		edit := actions[0].Edit.Changes[uri][0]
		fixed := test.source[:positionOffset(test.source, edit.Range.Start)] + edit.NewText + test.source[positionOffset(test.source, edit.Range.End):]
		if !strings.Contains(fixed, test.want) || len(Analyze(URIToPath(uri), []byte(fixed))) != 0 {
			t.Fatalf("fixed:\n%s", fixed)
		}
	}
}

// A body edit must re-read one file and re-check only its package.
func TestOneFileChangeStaysLocal(t *testing.T) {
	c := startLSP(t)
	w := newWSIndex([]string{c.root})
	label := c.path("ui/label.go")
	symbol := func() {
		offset := strings.Index(c.read("ui/label.go"), "Label(prefix")
		at, ok := w.symbolAt(label, offset)
		if !ok {
			t.Fatal("no symbol")
		}
		w.checkAll(w.scope(at.key))
	}
	w.refresh(nil, false)
	symbol()
	read, parsed, checked := w.read, w.parsed, w.checked
	writeTree(t, c.root, map[string]string{"ui/label.go": strings.Replace(c.read("ui/label.go"), "prefix + ", "prefix + \"-\" + ", 1)})
	w.touch(label)
	w.refresh(nil, false)
	symbol()
	if w.read-read != 1 || w.parsed-parsed != 1 || w.checked-checked != 1 {
		t.Fatalf("read %d, parsed %d, checked %d; want 1 each", w.read-read, w.parsed-parsed, w.checked-checked)
	}
}

func TestRenameThroughEachTernariesAndSharedImports(t *testing.T) {
	c := startLSP(t)
	writeTree(t, c.root, map[string]string{"app/list.gsx": `package app

import ui "../ui"
import "example.com/ws/model"

component List(props: ListProps) {
	return <ul title={props.Heading != "" ? props.Heading : "none"}>
		<Each of={props.Users} as="user" index="i">
			<li key={i}>{user.Name}{user.Age > 1 ? user.Name : ""}</li>
		</Each>
		<ui.Card title={props.Heading}></ui.Card>
	</ul>
}
`, "app/listprops.go": "package app\n\nimport \"example.com/ws/model\"\n\ntype ListProps struct {\n\tHeading string\n\tUsers   []model.User\n}\n"})

	changed, message := c.rename("app/list.gsx", "{user.|Name}", "Handle", nil)
	if message != "" || strings.Count(changed["app/list.gsx"], "user.Handle") != 2 {
		t.Fatalf("field through Each: %q %s", message, changed["app/list.gsx"])
	}
	changed, message = c.rename("app/list.gsx", `as="|user"`, "member", nil)
	if message != "" || !strings.Contains(changed["app/list.gsx"], `as="member"`) || strings.Count(changed["app/list.gsx"], "member.") != 3 {
		t.Fatalf("loop variable: %q %s", message, changed["app/list.gsx"])
	}
	changed, message = c.rename("app/list.gsx", "<ui.|Card ", "Panel", nil)
	if message != "" || !strings.Contains(changed["app/list.gsx"], "<ui.Panel title={props.Heading}></ui.Panel>") || !strings.Contains(changed["ui/card.gsx"], "component Panel(") {
		t.Fatalf("shared component: %q %v", message, changed)
	}
	changed, message = c.rename("app/list.gsx", "props.|Heading !=", "Caption", nil)
	if message != "" || strings.Count(changed["app/list.gsx"], "props.Caption") != 3 || !strings.Contains(changed["app/list.gsx"], "<ui.Card title={") {
		t.Fatalf("ternary attribute: %q %s", message, changed["app/list.gsx"])
	}
}
