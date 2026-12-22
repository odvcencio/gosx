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
)

// testsForData adds the tests of a package whose testdata changed: an edited
// golden file is a test change even when no Go file moved.
func (c change) testsForData() []string {
	var files []string
	for _, p := range c.paths {
		dir, _, ok := strings.Cut("/"+p, "/testdata/")
		if !ok {
			continue
		}
		matches, _ := filepath.Glob(filepath.Join(c.repo, filepath.FromSlash(dir), "*_test.go"))
		for _, m := range matches {
			rel, _ := filepath.Rel(c.repo, m)
			rel = filepath.ToSlash(rel)
			if !slices.Contains(c.paths, rel) && !slices.Contains(files, rel) {
				files = append(files, rel)
			}
		}
	}
	return files
}

type testFunc struct{ name, source string }

func testFuncs(src []byte) []testFunc {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "x_test.go", src, parser.ParseComments)
	if err != nil {
		return nil
	}
	var funcs []testFunc
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && isTestFunc(fn) {
			start, end := fset.Position(fn.Pos()).Offset, fset.Position(fn.End()).Offset
			funcs = append(funcs, testFunc{fn.Name.Name, string(src[start:end])})
		}
	}
	return funcs
}

func isTestFunc(fn *ast.FuncDecl) bool {
	name := fn.Name.Name
	if fn.Recv != nil || name == "TestMain" || fn.Type.Params.NumFields() != 1 {
		return false
	}
	return strings.HasPrefix(name, "Test") || strings.HasPrefix(name, "Fuzz")
}

// changedTests returns the tests of a file that the change adds or edits. When
// only helpers moved, it returns every test in the file.
func changedTests(src []byte, old map[string]bool) []string {
	var all, changed []string
	for _, fn := range testFuncs(src) {
		all = append(all, fn.name)
		if !old[fn.source] {
			changed = append(changed, fn.name)
		}
	}
	if len(changed) == 0 {
		return all
	}
	return changed
}

// oldTests collects the source of every test the base has in a directory, so a
// test that only moved between files does not count as new.
func (c change) oldTests(dir string) map[string]bool {
	old := map[string]bool{}
	list, err := git(c.repo, "ls-tree", "-z", "--name-only", c.base, "--", dir+"/")
	if dir == "." {
		list, err = git(c.repo, "ls-tree", "-z", "--name-only", c.base)
	}
	if err != nil {
		return old
	}
	for _, p := range nulList(list) {
		if strings.HasSuffix(p, "_test.go") {
			if src, ok := c.before(p); ok {
				for _, fn := range testFuncs(src) {
					old[fn.source] = true
				}
			}
		}
	}
	return old
}

// buildTags returns the tags a test file needs, or false when it cannot build on
// this system at all (for example a js/wasm test).
func buildTags(dir, name string) ([]string, bool) {
	ctx := build.Default
	if ok, err := ctx.MatchFile(dir, name); ok && err == nil {
		return nil, true
	}
	src, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return nil, false
	}
	var tags []string
	for _, line := range strings.Split(string(src), "\n") {
		if !constraint.IsGoBuild(line) {
			continue
		}
		expr, err := constraint.Parse(line)
		if err != nil {
			return nil, false
		}
		expr.Eval(func(tag string) bool {
			switch tag {
			case "race", "cgo", "ignore", "js", "wasm", "windows", "darwin", "linux", "amd64", "arm64":
			default:
				tags = append(tags, tag)
			}
			return false
		})
	}
	ctx.BuildTags = tags
	ok, err := ctx.MatchFile(dir, name)
	return tags, ok && err == nil
}

type goPackage struct {
	module, rel string // module folder and package folder, repository relative
	tags        []string
	tests       map[string][]string // test file -> test names
}

func moduleOf(dir, pkg string) string {
	for d := pkg; d != "." && d != "/"; d = path.Dir(d) {
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(d), "go.mod")); err == nil {
			return d
		}
	}
	return "."
}

func proveGo(opts options, c change, s sides, files []string, r *report) error {
	packages := map[string]*goPackage{}
	sort.Strings(files)
	for _, file := range files {
		dir := path.Dir(file)
		src, ok := c.after(file)
		if !ok {
			continue
		}
		names := changedTests(src, c.oldTests(dir))
		if !slices.Contains(c.paths, file) { // added for a testdata change
			names = changedTests(src, nil)
		}
		if len(names) == 0 {
			continue
		}
		tags, ok := buildTags(filepath.Join(s.changeDir, filepath.FromSlash(dir)), path.Base(file))
		if !ok {
			r.notes = append(r.notes, fmt.Sprintf("Not run: `%s` does not build on this system (GOOS, GOARCH or another constraint).", file))
			continue
		}
		p := packages[dir]
		if p == nil {
			p = &goPackage{module: moduleOf(s.changeDir, dir), rel: dir, tests: map[string][]string{}}
			packages[dir] = p
		}
		p.tests[file] = names
		for _, tag := range tags {
			if !slices.Contains(p.tags, tag) {
				p.tags = append(p.tags, tag)
			}
		}
	}
	dirs := make([]string, 0, len(packages))
	for dir := range packages {
		dirs = append(dirs, dir)
	}
	sort.Strings(dirs)
	for _, dir := range dirs {
		p := packages[dir]
		after, output, err := runGoTests(opts, p, s.changeDir, "", p.names())
		if err != nil {
			return err
		}
		if len(after) == 0 && output != "" {
			r.notes = append(r.notes, fmt.Sprintf("`%s` does not build with the change: %s", dir, firstError(output)))
		}
		before, err := runBase(opts, c, s, p, r)
		if err != nil {
			return err
		}
		for _, name := range p.names() {
			item := row{test: dir + "." + name, base: before[name], change: after[name]}
			if item.base == "" {
				item.base = notRun
			}
			if item.change == "" {
				item.change = notRun
				if len(after) == 0 && output != "" {
					item.change = noBuild
				}
			}
			r.rows = append(r.rows, item)
		}
	}
	return nil
}

func (p *goPackage) names() []string {
	var names []string
	for _, list := range p.tests {
		names = append(names, list...)
	}
	sort.Strings(names)
	return names
}

var compileError = regexp.MustCompile(`(?m)^\s*(?:vet: )?(\S+?\.go):(\d+):\d+:`)

func firstError(output string) string {
	for _, line := range strings.Split(output, "\n") {
		if compileError.MatchString(line) {
			return "`" + cell(strings.TrimSpace(line)) + "`"
		}
	}
	lines := strings.Split(strings.TrimSpace(output), "\n")
	return "`" + cell(lines[len(lines)-1]) + "`"
}

// runBase runs the tests against the base code. A new test that uses a new
// symbol stops the whole package from building, so it takes such tests out and
// runs the rest: they may still show the bug.
func runBase(opts options, c change, s sides, p *goPackage, r *report) (map[string]result, error) {
	results := map[string]result{}
	remaining := p.names()
	trimmed := s
	if s.overlay != nil {
		trimmed.overlay = map[string]string{}
		for k, v := range s.overlay {
			trimmed.overlay[k] = v
		}
	}
	noted := false
	for attempt := 0; attempt < 6 && len(remaining) > 0; attempt++ {
		overlay, err := trimmed.overlayFile()
		if err != nil {
			return nil, err
		}
		got, output, err := runGoTests(opts, p, s.baseDir, overlay, remaining)
		if err != nil {
			return nil, err
		}
		if len(got) > 0 || output == "" {
			for name, res := range got {
				results[name] = res
			}
			return results, nil
		}
		if !noted {
			r.notes = append(r.notes, fmt.Sprintf("`%s` on the base does not build: %s", p.rel, firstError(output)))
			noted = true
		}
		removed, err := removeBroken(c, &trimmed, p, output)
		if err != nil {
			return nil, err
		}
		if len(removed) == 0 {
			break // the error is not in a new test
		}
		for _, name := range removed {
			results[name] = noBuild
		}
		remaining = slices.DeleteFunc(remaining, func(n string) bool { return slices.Contains(removed, n) })
	}
	for _, name := range remaining {
		results[name] = noBuild
	}
	return results, nil
}

// removeBroken takes the tests that the compiler named out of the base side.
func removeBroken(c change, s *sides, p *goPackage, output string) ([]string, error) {
	lines := map[string][]int{}
	for _, m := range compileError.FindAllStringSubmatch(output, -1) {
		line, _ := strconv.Atoi(m[2])
		file := path.Join(p.rel, filepath.Base(m[1]))
		if _, ok := p.tests[file]; ok {
			lines[file] = append(lines[file], line)
		}
	}
	var removed []string
	for file, broken := range lines {
		dest := filepath.Join(s.baseDir, filepath.FromSlash(file))
		current := dest
		if s.overlay != nil && s.overlay[dest] != "" {
			current = s.overlay[dest]
		}
		src, err := os.ReadFile(current)
		if err != nil {
			return nil, err
		}
		rest, gone := dropFuncs(src, broken)
		if rest == nil { // the error is in a helper or an import: the whole file goes
			gone = p.tests[file]
		}
		for _, name := range gone {
			if slices.Contains(p.tests[file], name) {
				removed = append(removed, name)
			}
		}
		target := dest
		if s.overlay != nil {
			target = filepath.Join(s.scratch, "trimmed", file)
			if rest == nil {
				s.overlay[dest] = ""
				continue
			}
			s.overlay[dest] = target
		}
		if rest == nil {
			if err := os.Remove(dest); err != nil {
				return nil, err
			}
			continue
		}
		if err := writeFile(target, rest, 0o644); err != nil {
			return nil, err
		}
	}
	return removed, nil
}

// dropFuncs removes the test functions that hold the given lines, and then the
// imports nothing else uses. It returns nil when a line is outside any test.
func dropFuncs(src []byte, lines []int) ([]byte, []string) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "x_test.go", src, parser.ParseComments)
	if err != nil {
		return nil, nil
	}
	drop := map[*ast.FuncDecl]bool{}
	var names []string
	for _, line := range lines {
		found := false
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if ok && isTestFunc(fn) && fset.Position(fn.Pos()).Line <= line && line <= fset.Position(fn.End()).Line {
				found = true
				if !drop[fn] {
					drop[fn] = true
					names = append(names, fn.Name.Name)
				}
			}
		}
		if !found {
			return nil, nil
		}
	}
	used := map[string]bool{}
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && drop[fn] {
			continue
		}
		ast.Inspect(decl, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				if id, ok := sel.X.(*ast.Ident); ok {
					used[id.Name] = true
				}
			}
			return true
		})
	}
	out := bytes.Clone(src)
	blank := func(from, to token.Pos) { // keeps line numbers
		for i := fset.Position(from).Offset; i < fset.Position(to).Offset; i++ {
			if out[i] != '\n' {
				out[i] = ' '
			}
		}
	}
	for fn := range drop {
		blank(fn.Pos(), fn.End())
	}
	for _, imp := range file.Imports {
		importPath, _ := strconv.Unquote(imp.Path.Value)
		name := path.Base(importPath)
		if imp.Name != nil {
			name = imp.Name.Name
		} else if regexp.MustCompile(`^v\d+$`).MatchString(name) {
			name = path.Base(path.Dir(importPath))
		}
		if name != "_" && name != "." && !used[name] {
			blank(imp.Pos(), imp.End())
		}
	}
	return out, names
}

// runGoTests returns a result per test that ran. When none ran and the package
// failed, output holds what the compiler or the test binary printed.
func runGoTests(opts options, p *goPackage, root, overlay string, names []string) (map[string]result, string, error) {
	args := []string{"test", "-json", "-count=1", "-vet=off", "-timeout=" + opts.timeout.String(),
		"-run=^(" + strings.Join(names, "|") + ")$"}
	if overlay != "" {
		args = append(args, "-overlay="+overlay)
	}
	if len(p.tags) > 0 {
		args = append(args, "-tags="+strings.Join(p.tags, ","))
	}
	rel, err := filepath.Rel(filepath.FromSlash(p.module), filepath.FromSlash(p.rel))
	if err != nil {
		return nil, "", err
	}
	args = append(args, "./"+filepath.ToSlash(rel))
	// The extra minutes cover the build, which -timeout does not.
	ctx, cancel := context.WithTimeout(context.Background(), opts.timeout+6*60e9)
	defer cancel()
	cmd := exec.CommandContext(ctx, "go", args...)
	cmd.Dir = filepath.Join(root, filepath.FromSlash(p.module))
	cmd.Env = append(os.Environ(), "GOWORK=off")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	runErr := cmd.Run()
	if ctx.Err() != nil {
		return nil, "", fmt.Errorf("go test %s: no result within %s", p.rel, opts.timeout+6*60e9)
	}
	results, output, buildFailed, started := parseGoJSON(stdout.Bytes(), names)
	output = stderr.String() + output
	if runErr == nil {
		return results, "", nil
	}
	if buildFailed || (len(results) == 0 && compileError.MatchString(stderr.String())) {
		return map[string]result{}, output, nil
	}
	if len(results) == 0 {
		if !started { // the go command gave up: that is not a test result
			return nil, "", fmt.Errorf("go test %s did not run: %s", p.rel, strings.TrimSpace(output))
		}
		// The package built but died before the first test: that is a failure.
		for _, name := range names {
			results[name] = failed
		}
	}
	return results, output, nil
}

// parseGoJSON reads go test -json. ran reports that a test binary started.
func parseGoJSON(data []byte, names []string) (map[string]result, string, bool, bool) {
	results := map[string]result{}
	started := map[string]bool{}
	var output strings.Builder
	buildFailed, ran := false, false
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 1<<16), 1<<24)
	for scanner.Scan() {
		var ev struct{ Action, Test, Output, FailedBuild string }
		if json.Unmarshal(scanner.Bytes(), &ev) != nil {
			continue
		}
		output.WriteString(ev.Output)
		ran = ran || ev.Action == "start"
		if ev.Action == "build-fail" || ev.FailedBuild != "" || strings.Contains(ev.Output, "[setup failed]") {
			buildFailed = true
		}
		if !slices.Contains(names, ev.Test) {
			continue
		}
		switch ev.Action {
		case "run":
			started[ev.Test] = true
		case "pass":
			results[ev.Test] = passed
		case "fail":
			results[ev.Test] = failed
		case "skip":
			results[ev.Test] = skipped
		}
	}
	for name := range started {
		if results[name] == "" {
			results[name] = failed // it started and the process died
		}
	}
	return results, output.String(), buildFailed, ran
}
