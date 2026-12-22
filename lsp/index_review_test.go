package lsp

import (
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

const reviewMod = "module example.com/ws\n\ngo 1.24\n"

// reviewTree writes files, with a go.mod unless they bring one.
func reviewTree(t *testing.T, files map[string]string) string {
	t.Helper()
	t.Setenv("GOWORK", "off")
	root := filepath.Join(t.TempDir(), "ws")
	if _, ok := files["go.mod"]; !ok {
		writeTree(t, root, map[string]string{"go.mod": reviewMod})
	}
	writeTree(t, root, files)
	return root
}

// renameIn renames at the "|" of marker in root/file and writes the result.
// It returns the changed files, relative to root.
func renameIn(t *testing.T, root, open, file, marker, newName string) (map[string]string, error) {
	t.Helper()
	w := newWSIndex([]string{open})
	w.refresh(nil, true)
	path := filepath.Join(root, file)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	before, after, _ := strings.Cut(marker, "|")
	at := strings.Index(string(data), before+after)
	if at < 0 {
		t.Fatalf("%s: no %q", file, marker)
	}
	edit, err := w.rename(path, positionForOffset(string(data), at+len(before)), newName)
	if err != nil {
		return nil, err
	}
	changed := map[string]string{}
	for uri, edits := range edit.Changes {
		name, _ := filepath.Rel(root, URIToPath(uri))
		source, _ := os.ReadFile(URIToPath(uri))
		text := string(source)
		sort.Slice(edits, func(i, j int) bool { return comparePosition(edits[i].Range.Start, edits[j].Range.Start) > 0 })
		for _, e := range edits {
			text = text[:positionOffset(text, e.Range.Start)] + e.NewText + text[positionOffset(text, e.Range.End):]
		}
		changed[name] = text
	}
	writeTree(t, root, changed)
	return changed, nil
}

// reviewRename renames in a fresh workspace and checks that an accepted rename
// still builds and compiles.
func reviewRename(t *testing.T, files map[string]string, file, marker, newName string) (map[string]string, error) {
	t.Helper()
	root := reviewTree(t, files)
	changed, err := renameIn(t, root, root, file, marker, newName)
	if err == nil {
		mustBuild(t, root, changed)
	}
	return changed, err
}

func mustBuild(t *testing.T, root string, changed map[string]string) {
	t.Helper()
	cmd := exec.Command("go", "build", "./...")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "GOWORK=off", "GOFLAGS=-mod=mod")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Errorf("the renamed workspace does not build: %s", out)
	}
	for name, text := range changed {
		if strings.HasSuffix(name, ".gsx") {
			if _, err := gosx.Compile([]byte(text)); err != nil {
				t.Errorf("%s does not compile: %v", name, err)
			}
		}
	}
}

func mustRefuse(t *testing.T, err error, part string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), part) {
		t.Errorf("want a refusal containing %q, got %v", part, err)
	}
}

func mustEdit(t *testing.T, changed map[string]string, err error, file, part string) {
	t.Helper()
	if err != nil {
		t.Errorf("rename refused: %v", err)
	} else if !strings.Contains(changed[file], part) {
		t.Errorf("%s does not contain %q:\n%s", file, part, changed[file])
	}
}

// Finding 1.
func TestRenameCoversDynamicRoutesAndSkipsBuildOutput(t *testing.T) {
	for _, dir := range []string{"_slug", "__path"} {
		changed, err := reviewRename(t, map[string]string{
			"ui/props.go":                  "package ui\n\ntype CardProps struct {\n\tTitle string\n}\n",
			"app/blog/" + dir + "/page.go": "package blog\n\nimport \"example.com/ws/ui\"\n\nvar Card = ui.CardProps{Title: \"x\"}\n",
			"dist/go.mod":                  "module gosx.invalid/build-output\n\ngo 1.24\n",
			"dist/app/app.go":              "package app\n\nimport \"example.com/ws/ui\"\n\nvar C = ui.CardProps{Title: \"x\"}\n",
		}, "ui/props.go", "|Title string", "Heading")
		mustEdit(t, changed, err, "app/blog/"+dir+"/page.go", "Heading:")
		if _, edited := changed["dist/app/app.go"]; edited {
			t.Error("build output was edited")
		}
	}
	// A watch event must not bring build output in either.
	root := reviewTree(t, map[string]string{"dist/go.mod": "module gosx.invalid/build-output\n", "dist/a.go": "package a\n", "node_modules/b/b.go": "package b\n"})
	w := newWSIndex([]string{root})
	w.refresh(nil, true)
	w.touch(filepath.Join(root, "dist/a.go"))
	w.touch(filepath.Join(root, "node_modules/b/b.go"))
	w.refresh(map[string]string{filepath.Join(root, "dist/a.go"): "package a\n"}, false)
	if len(w.files) != 0 {
		t.Errorf("indexed %d skipped files", len(w.files))
	}
}

// Finding 2.
func TestRenamePageKeySeesEveryLayoutAbove(t *testing.T) {
	stub := filepath.Join(t.TempDir(), "stub")
	writeTree(t, stub, gosxStubFiles)
	writeTree(t, stub, map[string]string{"route/route.go": stubRoute})
	mod := reviewMod + "\nrequire m31labs.dev/gosx v0.0.0\n\nreplace m31labs.dev/gosx => " + stub + "\n"
	server := "package blog\n\nimport \"m31labs.dev/gosx/route\"\n\nfunc init() {\n\troute.RegisterFileModuleHere(route.FileModuleOptions{\n\t\tLoad: func(*route.RouteContext, route.FilePage) (any, error) {\n\t\t\treturn map[string]any{\"headline\": \"Hello\"}, nil\n\t\t},\n\t})\n}\n"
	files := func(layout, page string) map[string]string {
		return map[string]string{
			"go.mod":                   mod,
			"shop/layout.gsx":          "package shop\n\nfunc Layout() Node {\n\treturn <body>" + layout + "<Slot /></body>\n}\n",
			"shop/blog/page.gsx":       "package blog\n\nfunc Page() Node {\n\treturn " + page + "\n}\n",
			"shop/blog/page.server.go": server,
		}
	}
	for _, read := range []string{"{data.headline}", "{data[\"headline\"]}"} {
		changed, err := reviewRename(t, files("<h1>"+read+"</h1>", "<p>{data.headline}</p>"), "shop/blog/page.gsx", "data.|headline", "title")
		if err == nil {
			mustEdit(t, changed, err, "shop/layout.gsx", "title")
		} else {
			mustRefuse(t, err, "layout.gsx")
		}
	}
	_, err := reviewRename(t, files("", "<p title={data[\"headline\"]}>{data.headline}</p>"), "shop/blog/page.gsx", ">{data.|headline", "title")
	mustRefuse(t, err, "page.gsx")
}

const reviewStrictCard = "package app\n\ntype CardProps struct {\n\tTitle string\n}\n\ncomponent Card(props: CardProps) {\n\treturn <h1>{props.Title}</h1>\n}\n\n"

// Finding 3.
func TestRenameRefusesOrFixesNamesThatBreakGSX(t *testing.T) {
	strict := map[string]string{"app/page.gsx": reviewStrictCard + "component Page() {\n\treturn <main><Card title=\"Hi\"></Card></main>\n}\n"}
	changed, err := reviewRename(t, strict, "app/page.gsx", "<Card |title", "heading")
	mustEdit(t, changed, err, "app/page.gsx", "Heading string")
	mustEdit(t, changed, err, "app/page.gsx", "<Card heading=")
	_, err = reviewRename(t, strict, "app/page.gsx", "CardProps struct {\n\t|Title", "heading")
	mustRefuse(t, err, "upper-case")
	_, err = reviewRename(t, strict, "app/page.gsx", "Card(|props", "p")
	mustRefuse(t, err, "props")
	_, err = reviewRename(t, map[string]string{"app/page.gsx": "package app\n\ntype CardProps struct {\n\tTitle string\n}\n\nfunc Card(props CardProps) Node {\n\treturn <h1>{props.Title}</h1>\n}\n"}, "app/page.gsx", "Card(|props", "p")
	mustRefuse(t, err, "props")

	routed := map[string]string{
		"app/page.gsx":   "package app\n\nfunc Hero() Node {\n\treturn <h1>hero</h1>\n}\n\nfunc Page() Node {\n\treturn <main><Hero></Hero></main>\n}\n",
		"app/layout.gsx": "package app\n\nfunc Nav() Node {\n\treturn <nav>nav</nav>\n}\n\nfunc Layout() Node {\n\treturn <body><Nav></Nav><Slot /></body>\n}\n",
	}
	_, err = reviewRename(t, routed, "app/page.gsx", "func |Page", "Home")
	mustRefuse(t, err, "route")
	_, err = reviewRename(t, routed, "app/layout.gsx", "func |Layout", "Shell")
	mustRefuse(t, err, "route")
	_, err = reviewRename(t, routed, "app/layout.gsx", "func |Nav", "Page")
	mustRefuse(t, err, "route")

	builtin := map[string]string{"app/card.gsx": "package app\n\nfunc Photo() Node {\n\treturn <b>mine</b>\n}\n\nfunc Board() Node {\n\treturn <main><Photo></Photo></main>\n}\n"}
	for _, name := range []string{"Image", "Link", "Slot"} {
		_, err = reviewRename(t, builtin, "app/card.gsx", "func |Photo", name)
		mustRefuse(t, err, "built-in")
	}

	spread := map[string]string{"app/page.gsx": reviewStrictCard + "type WrapperProps struct {\n\tTitle string\n}\n\nfunc Wrapper(props WrapperProps) Node {\n\treturn <div><Card {...props}></Card></div>\n}\n"}
	_, err = reviewRename(t, spread, "app/page.gsx", "CardProps struct {\n\t|Title", "Heading")
	mustRefuse(t, err, "compile")
}

// Finding 4.
func TestRenameReachesEveryUseOrRefuses(t *testing.T) {
	model := "package model\n\ntype User struct {\n\tName string\n}\n"
	ui := "package ui\n\nimport \"example.com/ws/model\"\n\ntype Row struct {\n\tmodel.User\n\tIndex int\n}\n"
	for _, app := range []string{
		"package app\n\nimport \"example.com/ws/ui\"\n\nfunc Name(r ui.Row) string { return r.User.Name }\n",
		"package app\n\nimport (\n\t\"example.com/ws/model\"\n\t\"example.com/ws/ui\"\n)\n\nvar Zero model.User\n\nfunc Name(r ui.Row) string { return r.User.Name }\n",
	} {
		changed, err := reviewRename(t, map[string]string{"model/model.go": model, "ui/ui.go": ui, "app/app.go": app}, "model/model.go", "type |User", "Member")
		mustEdit(t, changed, err, "app/app.go", "r.Member.Name")
	}

	use := "package app\n\nimport \"example.com/ws/conf\"\n\nfunc Listen() string { return conf.Config.Addr }\n"
	for _, decl := range []string{
		"var Config struct {\n\tAddr string\n}\n",
		"type Options = struct {\n\tAddr string\n}\n\nvar Config Options\n",
		"func load() (c struct {\n\tAddr string\n}) {\n\treturn\n}\n\nvar Config = load()\n",
	} {
		files := map[string]string{"conf/conf.go": "package conf\n\n" + decl, "app/app.go": use}
		changed, err := reviewRename(t, files, "conf/conf.go", "|Addr string", "Address")
		mustEdit(t, changed, err, "app/app.go", "Config.Address")
		changed, err = reviewRename(t, files, "app/app.go", "Config.|Addr", "Address")
		mustEdit(t, changed, err, "conf/conf.go", "Address string")
	}

	// A subfolder of the module is opened.
	root := reviewTree(t, map[string]string{
		"internal/ui/ui.go": "package ui\n\nfunc Label() string { return \"x\" }\n",
		"app/app.go":        "package app\n\nimport \"example.com/ws/internal/ui\"\n\nvar L = ui.Label()\n",
	})
	sub := filepath.Join(root, "internal")
	s := &server{}
	s.initializeWorkspace([]byte(`{"rootUri":` + strconv.Quote(pathToURI(sub)) + `}`))
	changed, err := renameIn(t, root, s.index.roots[0], "internal/ui/ui.go", "func |Label", "Caption")
	mustEdit(t, changed, err, "app/app.go", "ui.Caption()")

	// The opened folder is a symlink.
	root = reviewTree(t, map[string]string{
		"ui/ui.go":   "package ui\n\nfunc Label() string { return \"x\" }\n",
		"app/app.go": "package app\n\nimport \"example.com/ws/ui\"\n\nvar L = ui.Label()\n",
	})
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	changed, err = renameIn(t, link, link, "ui/ui.go", "func |Label", "Caption")
	mustEdit(t, changed, err, "app/app.go", "ui.Caption()")

	// A page whose package name differs from its folder's.
	_, err = reviewRename(t, map[string]string{
		"theme/theme.go": "package theme\n\nfunc Accent() string { return \"red\" }\n",
		"app/main.go":    "package main\n\nimport \"example.com/ws/theme\"\n\nfunc main() { println(theme.Accent(), extra) }\n",
		"app/extra.go":   "package main\n\nconst extra = 1\n",
		"app/board.gsx":  "package board\n\nimport \"example.com/ws/theme\"\n\nfunc Board() Node {\n\treturn <p>{theme.Accent()}</p>\n}\n",
	}, "theme/theme.go", "func |Accent", "Highlight")
	mustRefuse(t, err, "board.gsx")
}

// Finding 5.
func TestRenameSeesMultiLineAndEachAttributes(t *testing.T) {
	for _, value := range []string{"{\n\t\tprops.Note\n\t}", "{\n\t\tprops.Note}", "{props.Note // why\n}", "{props.Note /* why */\n}"} {
		changed, err := reviewRename(t, map[string]string{"app/page.gsx": "package app\n\ntype CardProps struct {\n\tNote string\n}\n\nfunc Card(props CardProps) Node {\n\treturn <div title=" + value + "></div>\n}\n"}, "app/page.gsx", "|Note string", "Remark")
		mustEdit(t, changed, err, "app/page.gsx", "props.Remark")
	}
	list := func(attr string) map[string]string {
		return map[string]string{"app/list.gsx": "package app\n\ntype Item struct {\n\tName string\n}\n\ntype ListProps struct {\n\tItems []Item\n\tEmpty string\n}\n\nfunc List(props ListProps) Node {\n\treturn <ul><Each of={props.Items} as=\"item\" " + attr + "={props.Empty}><li>{item.Name}</li></Each></ul>\n}\n"}
	}
	for _, attr := range []string{"fallback", "empty"} {
		changed, err := reviewRename(t, list(attr), "app/list.gsx", "|Empty string", "EmptyText")
		mustEdit(t, changed, err, "app/list.gsx", attr+"={props.EmptyText}")
	}
	_, err := reviewRename(t, map[string]string{"app/list.gsx": "package app\n\ntype ListProps struct {\n\tItems map[string]string\n}\n\nfunc List(props ListProps) Node {\n\treturn <ul><Each of={props.Items} as=\"item\"><li>{itemKey}: {item}</li></Each></ul>\n}\n"}, "app/list.gsx", "as=\"|item", "row")
	mustRefuse(t, err, "itemKey")
}

// Finding 6.
func TestRenameAcceptsNamesThatDoNotCollide(t *testing.T) {
	src := "package a\n\nfunc helper() int { return 1 }\n\nfunc Kind(v any) string {\n\tswitch x := v.(type) {\n\tcase string:\n\t\treturn x\n\t}\n\treturn \"\"\n}\n\nvar N = helper()\n"
	for _, name := range []string{"compute", "h"} {
		changed, err := reviewRename(t, map[string]string{"a/a.go": src}, "a/a.go", "func |helper", name)
		mustEdit(t, changed, err, "a/a.go", "var N = "+name+"()")
	}
	changed, err := reviewRename(t, map[string]string{"a/a.go": "package a\n\ntype Base struct{ ID int }\n\ntype Button struct{ Base }\n\nfunc New() Button { return Button{Base: Base{ID: 1}} }\n"}, "a/a.go", "type |Base", "Core")
	mustEdit(t, changed, err, "a/a.go", "Button{Core: Core{ID: 1}}")

	tagged := map[string]string{
		"a/a.go":             "package a\n\ntype T struct{ last int }\n\nfunc (t T) Last() int { return t.last }\n",
		"b/b.go":             "package b\n\nimport \"example.com/ws/a\"\n\nvar T a.T\n",
		"b/b_tagged_test.go": "//go:build e2e\n\npackage b\n\nfunc size() (last int) { return last }\n",
	}
	changed, err = reviewRename(t, tagged, "a/a.go", "|last int", "final")
	mustEdit(t, changed, err, "a/a.go", "t.final")
}

// Finding 7.
func TestWorkspaceSymbolsKeepTheExactMatch(t *testing.T) {
	var many strings.Builder
	many.WriteString("package a\n")
	for i := 0; i < workspaceSymbolLimit+10; i++ {
		many.WriteString("func MeshHelper" + strconv.Itoa(i) + "() {}\n")
	}
	root := reviewTree(t, map[string]string{"a/a.go": many.String(), "z/z.go": "package z\n\ntype Mesh struct{}\n"})
	w := newWSIndex([]string{root})
	w.refresh(nil, true)
	got := w.workspaceSymbols("mesh")
	if len(got) != workspaceSymbolLimit || got[0].Name != "Mesh" {
		t.Fatalf("%d results, first %q", len(got), got[0].Name)
	}
}

// Finding 8.
func TestIndexForgetsReplacedPackages(t *testing.T) {
	root := reviewTree(t, map[string]string{
		"model/model.go": "package model\n\ntype User struct{ Name string }\n",
		"app/app.go":     "package app\n\nimport \"example.com/ws/model\"\n\nfunc Name(u model.User) string { return u.Name }\n",
	})
	w := newWSIndex([]string{root})
	w.refresh(nil, true)
	model := filepath.Join(root, "model/model.go")
	sizes := []int{}
	for i := 0; i < 6; i++ {
		// Each edit changes what importers see.
		w.setText(model, "package model\n\ntype User struct{ Name string }\n\nconst V"+strconv.Itoa(i)+" = 1\n", false)
		w.checkAll(w.scope(symKey{pkg: "example.com/ws/model", name: "User.Name"}))
		sizes = append(sizes, len(w.owned)+len(w.owners))
	}
	if sizes[5] > sizes[1] {
		t.Errorf("the index grows with every edit: %v", sizes)
	}
}

// Finding 9.
func TestForcedRefreshKeepsGoModEvents(t *testing.T) {
	root := reviewTree(t, map[string]string{"a/a.go": "package a\n"})
	w := newWSIndex([]string{root})
	w.refresh(nil, true)
	writeTree(t, root, map[string]string{"go.mod": "module example.com/other\n\ngo 1.24\n"})
	w.touch(filepath.Join(root, "go.mod"))
	w.refresh(nil, true)
	if got := w.files[filepath.Join(root, "a/a.go")].pkgPath; got != "example.com/other/a" {
		t.Errorf("package path is %s", got)
	}
}

// Finding 10.
func TestFileURIs(t *testing.T) {
	// VS Code escapes + and @; the server does not.
	client := "file:///w/a%2Bb/%40c.go"
	if !documentChanged(map[string]int{client: 2}, map[string]int{client: 1}, pathToURI("/w/a+b/@c.go")) {
		t.Error("a change made during a rename is not seen")
	}
	if got := slashURI("C:/w/a.go"); got != "file:///C:/w/a.go" {
		t.Errorf("Windows path became %s", got)
	}
}

// Finding 11.
func TestRenameSeesNamesInBuildTaggedFiles(t *testing.T) {
	_, err := reviewRename(t, map[string]string{
		"a/a.go":   "package a\n\nfunc helper() int { return 1 }\n\nvar N = helper()\n",
		"a/e2e.go": "//go:build e2e\n\npackage a\n\nfunc compute() int { return 2 }\n",
	}, "a/a.go", "func |helper", "compute")
	mustRefuse(t, err, "e2e.go")
	_, err = reviewRename(t, map[string]string{
		"a/a.go":   "package a\n\ntype T struct{ last int }\n",
		"a/e2e.go": "//go:build e2e\n\npackage a\n\nfunc (T) size() int { return 2 }\n",
	}, "a/a.go", "|last int", "size")
	mustRefuse(t, err, "e2e.go")
}
