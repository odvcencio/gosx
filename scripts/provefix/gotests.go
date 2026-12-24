package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/build/constraint"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

type testFunc struct{ name, source string }

func parseGo(src []byte) (*token.FileSet, *ast.File) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "x_test.go", src, parser.ParseComments)
	if err != nil {
		return fset, nil
	}
	return fset, file
}

func testFuncs(src []byte) []testFunc {
	fset, file := parseGo(src)
	if file == nil {
		return nil
	}
	var funcs []testFunc
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && isTestFunc(file, fn) {
			start, end := fset.Position(fn.Pos()).Offset, fset.Position(fn.End()).Offset
			funcs = append(funcs, testFunc{fn.Name.Name, string(src[start:end])})
		}
	}
	return funcs
}

var exampleOutput = regexp.MustCompile(`(?i)^//\s*(unordered )?output:`)

func isTestFunc(file *ast.File, fn *ast.FuncDecl) bool {
	name := fn.Name.Name
	if fn.Recv != nil || name == "TestMain" {
		return false
	}
	if strings.HasPrefix(name, "Example") && fn.Body != nil && fn.Type.Params.NumFields() == 0 {
		// go test runs an example only when it states its output.
		for _, group := range file.Comments {
			if group.Pos() > fn.Body.Pos() && group.End() < fn.Body.End() && exampleOutput.MatchString(group.List[0].Text) {
				return true
			}
		}
		return false
	}
	return fn.Type.Params.NumFields() == 1 && (strings.HasPrefix(name, "Test") || strings.HasPrefix(name, "Fuzz"))
}

// goPackage is one go test run: a folder for one target.
type goPackage struct {
	module, rel string // module folder and package folder, repository relative
	js          bool   // run for js/wasm
	tags        []string
	names       []string
	edited      map[string]bool
}

func (p *goPackage) browser() bool { return slices.Contains(p.tags, "e2e") }

// tinygo reports whether only TinyGo is meant to build these tests. The gate has
// only the standard compiler, so here a pass can show a fix and a failure shows nothing.
func (p *goPackage) tinygo() bool { return slices.Contains(p.tags, "tinygo") }

func (p *goPackage) label(name string) string { return testLabel(p.rel, name) }

func testLabel(dir, name string) string {
	if dir == "." {
		return name
	}
	return dir + "." + name
}

// target says how a test file builds here: natively or for js/wasm, and with
// which tags.
func target(dir, name string, preferJS bool) (js bool, tags []string, ok bool) {
	src, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return false, nil, false
	}
	tinygo := false
	for _, line := range strings.Split(string(src), "\n") {
		if !constraint.IsGoBuild(line) {
			continue
		}
		expr, err := constraint.Parse(line)
		if err != nil {
			return false, nil, false
		}
		expr.Eval(func(tag string) bool {
			switch tag {
			case "tinygo":
				tinygo = true
			case "race", "cgo", "ignore", "js", "wasm", "unix", "windows", "darwin", "linux", "amd64", "arm64":
			default:
				tags = append(tags, tag)
			}
			return false
		})
	}
	native, wasm := build.Default, build.Default
	wasm.GOOS, wasm.GOARCH, wasm.CgoEnabled = "js", "wasm", false
	sets := [][]string{nil, tags} // first without tags, as most files build
	if tinygo {
		sets = append(sets, append(slices.Clone(tags), "tinygo"))
	}
	for _, set := range sets {
		native.BuildTags, wasm.BuildTags = set, set
		onNative, _ := native.MatchFile(dir, name)
		onJS, _ := wasm.MatchFile(dir, name)
		switch {
		case onJS && (preferJS || !onNative):
			return true, set, true
		case onNative:
			return false, set, true
		}
	}
	return false, nil, false
}

// plain reports whether a file builds in a run without tags, natively or for js/wasm.
func plain(dir, name string) bool {
	native, wasm := build.Default, build.Default
	wasm.GOOS, wasm.GOARCH, wasm.CgoEnabled = "js", "wasm", false
	onNative, _ := native.MatchFile(dir, name)
	onJS, _ := wasm.MatchFile(dir, name)
	return onNative || onJS
}

func moduleOf(dir, pkg string) string {
	for d := pkg; d != "." && d != "/"; d = path.Dir(d) {
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(d), "go.mod")); err == nil {
			return d
		}
	}
	return "."
}

// goFiles lists the files of a folder whose names end with suffix.
func goFiles(root, dir, suffix string) []string {
	entries, _ := os.ReadDir(filepath.Join(root, filepath.FromSlash(dir)))
	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), suffix) {
			files = append(files, path.Join(dir, e.Name()))
		}
	}
	return files
}

// onlyJS reports whether every product Go file the change touches in a folder
// builds for js/wasm only, so that a native test run would not reach it.
func (c change) onlyJS(root, dir string) bool {
	found := false
	for _, p := range c.paths {
		if path.Dir(p) != dir || !strings.HasSuffix(p, ".go") || !product(p) {
			continue
		}
		if ok, err := build.Default.MatchFile(filepath.Join(root, filepath.FromSlash(dir)), path.Base(p)); err == nil {
			if ok {
				return false
			}
			found = true
		}
	}
	return found
}

// baseTests collects the tests the base has in a folder: name to source, and the
// file that holds each.
func (c change) baseTests(dir string) (sources, files map[string]string) {
	sources, files = map[string]string{}, map[string]string{}
	args := []string{"ls-tree", "-z", "--name-only", c.base}
	if dir != "." {
		args = append(args, "--", dir+"/")
	}
	list, err := git(c.repo, args...)
	if err != nil {
		return
	}
	for _, p := range nulList(list) {
		if strings.HasSuffix(p, "_test.go") {
			if src, ok := c.before(p); ok {
				for _, fn := range testFuncs(src) {
					sources[fn.name], files[fn.name] = fn.source, p
				}
			}
		}
	}
	return
}

// planner collects the go test runs.
type planner struct {
	c        change
	root     string // the change checkout
	packages map[string]*goPackage
	notes    []string
}

func (pl *planner) add(dir, file, name string, edited bool) {
	js, tags, ok := target(filepath.Join(pl.root, filepath.FromSlash(dir)), path.Base(file), pl.c.onlyJS(pl.root, dir))
	if !ok {
		note := fmt.Sprintf("Not run: `%s` does not build on this system (GOOS, GOARCH or another constraint).", file)
		if !slices.Contains(pl.notes, note) {
			pl.notes = append(pl.notes, note)
		}
		return
	}
	key := fmt.Sprint(dir, " ", js, " ", tags)
	p := pl.packages[key]
	if p == nil {
		p = &goPackage{module: moduleOf(pl.root, dir), rel: dir, js: js, edited: map[string]bool{}}
		pl.packages[key] = p
	}
	for _, tag := range tags {
		if !slices.Contains(p.tags, tag) {
			p.tags = append(p.tags, tag)
		}
	}
	if !slices.Contains(p.names, name) {
		p.names = append(p.names, name)
	}
	p.edited[name] = p.edited[name] || edited
}

// addFolder adds every test of a folder, as tests the change did not edit.
func (pl *planner) addFolder(dir string) {
	for _, file := range goFiles(pl.root, dir, "_test.go") {
		src, err := os.ReadFile(filepath.Join(pl.root, filepath.FromSlash(file)))
		if err != nil {
			continue
		}
		for _, fn := range testFuncs(src) {
			pl.add(dir, file, fn.name, false)
		}
	}
}

// addFile adds the tests of a changed test file. When only helpers or a table
// moved, the tests that use them count.
func (pl *planner) addFile(file string) {
	src, err := os.ReadFile(filepath.Join(pl.root, filepath.FromSlash(file)))
	if err != nil {
		return
	}
	dir := path.Dir(file)
	old, _ := pl.c.baseTests(dir)
	was := map[string]bool{} // by source, so that a test that only moved is not new
	for _, source := range old {
		was[source] = true
	}
	funcs := testFuncs(src)
	changed := false
	for _, fn := range funcs {
		if !was[fn.source] {
			pl.add(dir, file, fn.name, true)
			changed = true
		}
	}
	switch {
	case changed:
	case len(funcs) == 0:
		pl.addFolder(dir)
	default:
		for _, fn := range funcs {
			pl.add(dir, file, fn.name, false)
		}
	}
}

// list returns the runs in a fixed order.
func (pl *planner) list() []*goPackage {
	keys := make([]string, 0, len(pl.packages))
	for key, p := range pl.packages {
		sort.Strings(p.names)
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var list []*goPackage
	for _, key := range keys {
		list = append(list, pl.packages[key])
	}
	return list
}

type goRun struct {
	results map[string]result
	output  map[string]string // last lines for each test that failed
	broken  string            // what go printed when the package does not build or load
	gaveUp  bool              // the go command failed before it could build
	cut     bool              // the run reached its time limit
}

var (
	compileError = regexp.MustCompile(`(?m)^\s*(?:vet: )?(\S+?\.go):(\d+):\d+:`)
	goTimeout    = "panic: test timed out after"
)

func firstError(output string) string {
	for _, line := range strings.Split(output, "\n") {
		if compileError.MatchString(line) {
			return "`" + cell(strings.TrimSpace(line)) + "`"
		}
	}
	lines := strings.Split(strings.TrimSpace(output), "\n")
	return "`" + cell(lines[len(lines)-1]) + "`"
}

// execJS is the -exec value that runs a js/wasm test binary with Node. It passes
// a short environment, because wasm has a small limit for it.
func execJS() (string, error) {
	root, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		return "", fmt.Errorf("go env GOROOT: %w", err)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		return "", fmt.Errorf("js/wasm tests changed and need Node: %w", err)
	}
	runner := filepath.Join(strings.TrimSpace(string(root)), "lib", "wasm", "go_js_wasm_exec")
	return fmt.Sprintf("env -i 'PATH=%s:/usr/bin:/bin' 'HOME=%s' 'TMPDIR=%s' GOMAXPROCS=1 '%s'",
		filepath.Dir(node), os.Getenv("HOME"), os.TempDir(), runner), nil
}

// runGo runs the named tests of a package in one checkout.
func runGo(ctx context.Context, limit time.Duration, p *goPackage, root string, names []string, race bool) (goRun, error) {
	r := goRun{results: map[string]result{}, output: map[string]string{}}
	args := []string{"test", "-json", "-count=1", "-vet=off", "-timeout=" + limit.String(),
		"-run=^(" + strings.Join(names, "|") + ")$"}
	env := append(os.Environ(), "GOWORK=off")
	if p.js {
		runner, err := execJS()
		if err != nil {
			return r, err
		}
		args = append(args, "-exec="+runner)
		env = append(env, "GOOS=js", "GOARCH=wasm")
	}
	if race {
		args = append(args, "-race")
		env = append(env, "CGO_ENABLED=1")
	}
	if len(p.tags) > 0 {
		args = append(args, "-tags="+strings.Join(p.tags, ","))
	}
	if p.browser() {
		env = append(env, "GOSX_REQUIRE_CHROME=1") // a skip must not look like a pass
	}
	rel, err := filepath.Rel(filepath.FromSlash(p.module), filepath.FromSlash(p.rel))
	if err != nil {
		return r, err
	}
	args = append(args, "./"+filepath.ToSlash(rel))
	// The extra minutes cover the build, which -timeout does not.
	runCtx, cancel := context.WithTimeout(ctx, limit+6*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(runCtx, "go", args...)
	killGroup(cmd)
	cmd.Dir = filepath.Join(root, filepath.FromSlash(p.module))
	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	runErr := cmd.Run()
	if runCtx.Err() != nil {
		r.cut = true
		return r, nil
	}
	events := parseGoJSON(stdout.Bytes(), names)
	all := stderr.String() + events.all
	r.results = events.results
	r.cut = strings.Contains(all, goTimeout)
	if runErr == nil {
		return r, nil
	}
	if events.buildFailed || len(r.results) == 0 && (!events.started || compileError.MatchString(stderr.String())) {
		r.results = map[string]result{}
		if r.broken = all; strings.TrimSpace(all) == "" { // it was killed, for example by a full memory
			r.broken = runErr.Error()
		}
		r.gaveUp = !events.buildFailed && !compileError.MatchString(all)
		return r, nil
	}
	if len(r.results) == 0 && !r.cut { // the binary died before the first test
		for _, name := range names {
			r.results[name] = failed
		}
	}
	for name, res := range r.results {
		if res == failed {
			out := events.output[name]
			if strings.TrimSpace(out) == "" {
				out = events.output[""]
			}
			if r.cut { // the goroutine dump after a timeout says nothing
				out = "the test did not finish within " + limit.String()
			}
			r.output[name] = tail(out)
		}
	}
	return r, nil
}

type goEvents struct {
	results              map[string]result
	output               map[string]string // by top level test; "" for the package
	all                  string
	buildFailed, started bool
}

// parseGoJSON reads go test -json.
func parseGoJSON(data []byte, names []string) goEvents {
	e := goEvents{results: map[string]result{}, output: map[string]string{}}
	running := map[string]bool{}
	var all strings.Builder
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 1<<16), 1<<24)
	for scanner.Scan() {
		var ev struct{ Action, Test, Output, FailedBuild string }
		if json.Unmarshal(scanner.Bytes(), &ev) != nil {
			continue
		}
		all.WriteString(ev.Output)
		top, _, _ := strings.Cut(ev.Test, "/")
		e.output[top] += ev.Output
		e.started = e.started || ev.Action == "start"
		if ev.Action == "build-fail" || ev.FailedBuild != "" || strings.Contains(ev.Output, "[setup failed]") {
			e.buildFailed = true
		}
		if !slices.Contains(names, ev.Test) {
			continue
		}
		switch ev.Action {
		case "run":
			running[ev.Test] = true
		case "pass":
			e.results[ev.Test] = passed
		case "fail":
			e.results[ev.Test] = failed
		case "skip":
			e.results[ev.Test] = skipped
		}
	}
	for name := range running {
		if e.results[name] == "" {
			e.results[name] = failed // it started and the process died
		}
	}
	e.all = all.String()
	return e
}

// runTrimmed runs tests against base code. A new test that uses a new symbol
// stops the whole package from building, so it takes such code out of the test
// files and runs the rest: they may still show the bug.
func runTrimmed(ctx context.Context, limit time.Duration, p *goPackage, root string, names []string, race bool) (goRun, string, error) {
	total := goRun{results: map[string]result{}, output: map[string]string{}}
	note, remaining := "", slices.Clone(names)
	for len(remaining) > 0 {
		got, err := runGo(ctx, limit, p, root, remaining, race)
		if err != nil {
			return total, note, err
		}
		if got.broken == "" {
			for name, res := range got.results {
				total.results[name], total.output[name] = res, got.output[name]
			}
			total.cut = got.cut
			return total, note, nil
		}
		if note == "" {
			note = fmt.Sprintf("`%s` on the base does not build: %s", p.rel, firstError(got.broken))
		}
		gone, changed, err := trimBroken(root, p.rel, got.broken)
		if err != nil {
			return total, note, err
		}
		if !changed {
			break // the error is not in the tests
		}
		remaining = slices.DeleteFunc(remaining, func(n string) bool {
			if slices.Contains(gone, n) {
				total.results[n] = noBuild
				return true
			}
			return false
		})
	}
	for _, name := range remaining {
		total.results[name] = noBuild
	}
	return total, note, nil
}

// trimBroken takes the code that the compiler named out of a folder's test
// files, and returns the tests that went with it.
func trimBroken(root, dir, output string) (gone []string, changed bool, err error) {
	lines := map[string][]int{}
	for _, m := range compileError.FindAllStringSubmatch(output, -1) {
		line, _ := strconv.Atoi(m[2])
		if file := path.Join(dir, filepath.Base(m[1])); strings.HasSuffix(file, "_test.go") {
			lines[file] = append(lines[file], line)
		}
	}
	for file, broken := range lines {
		dest := filepath.Join(root, filepath.FromSlash(file))
		src, readErr := os.ReadFile(dest)
		if readErr != nil {
			continue
		}
		rest, names := dropDecls(src, broken)
		if rest == nil { // the whole file goes
			for _, fn := range testFuncs(src) {
				names = append(names, fn.name)
			}
			err = os.Remove(dest)
		} else {
			err = writeFile(dest, rest, 0o644)
		}
		if err != nil {
			return nil, false, err
		}
		gone, changed = append(gone, names...), true
	}
	return gone, changed, nil
}

// dropDecls blanks the declarations and imports that hold the given lines, and
// keeps every other line where it was. It returns nil when it cannot.
func dropDecls(src []byte, lines []int) ([]byte, []string) {
	fset, file := parseGo(src)
	if file == nil {
		return nil, nil
	}
	out := bytes.Clone(src)
	blank := func(node ast.Node) {
		for i := fset.Position(node.Pos()).Offset; i < fset.Position(node.End()).Offset; i++ {
			if out[i] != '\n' {
				out[i] = ' '
			}
		}
	}
	holds := func(node ast.Node, line int) bool {
		return fset.Position(node.Pos()).Line <= line && line <= fset.Position(node.End()).Line
	}
	var names []string
	done := map[ast.Node]bool{}
	for _, line := range lines {
		found := false
		for _, decl := range file.Decls {
			if !holds(decl, line) {
				continue
			}
			found = true
			var node ast.Node = decl
			if gen, ok := decl.(*ast.GenDecl); ok && gen.Tok == token.IMPORT && len(gen.Specs) > 1 {
				for _, spec := range gen.Specs {
					if holds(spec, line) {
						node = spec
					}
				}
				if node == ast.Node(decl) {
					continue
				}
			}
			if fn, ok := decl.(*ast.FuncDecl); ok && !done[node] && isTestFunc(file, fn) {
				names = append(names, fn.Name.Name)
			}
			done[node] = true
			blank(node)
		}
		if !found {
			return nil, nil
		}
	}
	if len(done) == 0 {
		return nil, nil
	}
	return out, names
}

// tail keeps the last 20 lines of a test's output.
func tail(output string) string {
	lines := strings.Split(strings.TrimRight(output, "\n"), "\n")
	if len(lines) > 20 {
		lines = lines[len(lines)-20:]
	}
	for i, line := range lines {
		if len(line) > 300 {
			lines[i] = strings.ToValidUTF8(line[:300], "") + " ..."
		}
	}
	return strings.Join(lines, "\n")
}
