package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
)

const repeats = 3 // more runs of a test that went from fail to pass

var browserBudget = 5 * time.Minute // a variable so that its test can shorten it

// job is one proof in progress.
type job struct {
	opts    options
	c       change
	co      checkouts
	scratch string
	r       *report
}

func prove(opts options) (report, error) {
	// A git hook sets GIT_DIR and more, and git then ignores the folder it is given.
	if vars, err := exec.Command("git", "rev-parse", "--local-env-vars").Output(); err == nil {
		for _, name := range strings.Fields(string(vars)) {
			os.Unsetenv(name)
		}
	}
	c, err := loadChange(opts)
	if err != nil {
		return report{}, err
	}
	r := report{base: c.base, head: c.head, limit: opts.timeout}
	if !c.changesProduct() {
		r.nothing = "no product code changed (only documentation, CI files, tools or tests), so there is nothing to prove."
		if slices.ContainsFunc(c.paths, func(p string) bool { return path.Base(p) == "go.mod" || path.Base(p) == "go.sum" }) {
			r.nothing = "no product code changed; the dependencies check judges go.mod and go.sum."
		}
		return r, nil
	}
	scratch, err := os.MkdirTemp("", "provefix-")
	if err != nil {
		return r, err
	}
	defer os.RemoveAll(scratch)
	// Node and git report real paths.
	if scratch, err = filepath.EvalSymlinks(scratch); err != nil {
		return r, err
	}
	co, err := c.checkout(scratch)
	if err != nil {
		return r, err
	}
	j := job{opts: opts, c: c, co: co, scratch: scratch, r: &r}
	return r, j.run()
}

func (j *job) run() error {
	pl := &planner{c: j.c, root: j.co.change, packages: map[string]*goPackage{}}
	var nodeFiles, goneNode []string
	testChanged := false
	for _, p := range j.c.paths {
		_, statErr := os.Stat(filepath.Join(j.co.change, filepath.FromSlash(p)))
		present := statErr == nil
		if dir, _, ok := strings.Cut(p, "/testdata/"); ok { // an edited golden file is a test change
			testChanged = true
			pl.addFolder(dir)
		}
		switch {
		case strings.HasSuffix(p, "_test.go"):
			testChanged = true
			if present {
				pl.addFile(p)
			}
		case isNodeTest(p) && !nodeRunnable(p):
			if present {
				j.r.notes = append(j.r.notes, fmt.Sprintf("Not run: `%s` is outside the folders CI runs Node tests in.", p))
			}
		case isNodeTest(p):
			testChanged = true
			goneNode = append(goneNode, p)
			if present {
				nodeFiles = append(nodeFiles, p)
			}
		}
	}
	if !testChanged {
		j.r.existing = true
		return j.existing()
	}
	var goRuns, browserRuns []*goPackage
	for _, p := range pl.list() {
		if p.browser() {
			browserRuns = append(browserRuns, p)
		} else {
			goRuns = append(goRuns, p)
		}
	}
	j.r.notes = append(j.r.notes, pl.notes...)
	sort.Strings(nodeFiles)

	// The change side first.
	after := map[*goPackage]goRun{}
	for _, p := range goRuns {
		got, err := runGo(context.Background(), j.opts.timeout, p, j.co.change, p.names, false)
		if err != nil {
			return err
		}
		if got.broken != "" {
			if got.gaveUp {
				return fmt.Errorf("go test %s did not run: %s", p.rel, tail(got.broken))
			}
			j.r.notes = append(j.r.notes, fmt.Sprintf("`%s` does not build with the change: %s", p.rel, firstError(got.broken)))
		}
		after[p] = got
	}
	var changeNode, baseNode nodeSide
	nodeAfter := map[string]*nodeFile{}
	if len(nodeFiles) > 0 {
		var err error
		if changeNode, err = newNodeSide(j.c.repo, j.co.change, j.scratch, j.opts.timeout); err != nil {
			return fmt.Errorf("change side: %w", err)
		}
		if nodeAfter, err = changeNode.run(nodeFiles); err != nil {
			return err
		}
	}
	if len(goneNode) > 0 { // also when the change only deletes a test file
		var err error
		// Built now, before the base checkout gets the new test files.
		if baseNode, err = newNodeSide(j.c.repo, j.co.base, j.scratch, j.opts.timeout); err != nil {
			j.r.notes = append(j.r.notes, "The browser bundles do not build on the base: "+firstError(err.Error()))
			baseNode = nodeSide{}
		}
	}

	// Tests the change removes or now skips, on the untouched base.
	if err := j.gone(after); err != nil {
		return err
	}
	if baseNode.dir != "" {
		if err := j.goneNode(baseNode, goneNode, nodeAfter); err != nil {
			return err
		}
	}
	if err := j.c.addTests(j.co); err != nil {
		return err
	}

	// The base side.
	for _, p := range goRuns {
		before, note, err := runTrimmed(context.Background(), j.opts.timeout, p, j.co.base, p.names, false)
		if err != nil {
			return err
		}
		if note != "" {
			j.r.notes = append(j.r.notes, note)
			if err := j.checkTrimmed(p, before); err != nil {
				return err
			}
		}
		j.goRows(p, before, after[p])
	}
	if len(nodeFiles) > 0 {
		if err := j.node(baseNode, changeNode, nodeFiles, nodeAfter); err != nil {
			return err
		}
	}
	if err := j.repeatGo(context.Background(), goRuns, false); err != nil {
		return err
	}
	if err := j.unsteady(goRuns, changeNode); err != nil {
		return err
	}
	// A red test that the change repairs proves it too, beside any edited test.
	if !j.r.proven() {
		if err := j.existing(); err != nil {
			return err
		}
	}
	if !j.r.proven() {
		if err := j.race(goRuns); err != nil {
			return err
		}
	}
	if !j.r.proven() && len(browserRuns) > 0 {
		return j.browser(browserRuns)
	}
	if len(browserRuns) > 0 {
		j.r.notes = append(j.r.notes, "Browser tests were not needed for the proof and did not run here.")
	}
	return nil
}

// checkTrimmed runs the tests that failed on the base with the same shortened
// test files on the change. One that fails there too needs the code that went,
// for example init or TestMain, so its failure on the base says nothing.
func (j *job) checkTrimmed(p *goPackage, before goRun) error {
	red := slices.DeleteFunc(slices.Clone(p.names), func(n string) bool { return before.results[n] != failed })
	if len(red) == 0 {
		return nil
	}
	for _, file := range goFiles(j.co.change, p.rel, "_test.go") {
		if err := copyPath(j.co.base, j.co.change, file); err != nil {
			return err
		}
	}
	got, err := runGo(context.Background(), j.opts.timeout, p, j.co.change, red, false)
	if err != nil {
		return err
	}
	for _, name := range red {
		if got.results[name] != passed {
			before.results[name] = noBuild
		}
	}
	_, err = git(j.co.change, "checkout", "--quiet", "HEAD", "--", p.rel)
	return err
}

// goRows adds a row for each test of a run. Tests the change did not edit show
// only when their result says something.
func (j *job) goRows(p *goPackage, before, after goRun) {
	for _, name := range p.names {
		item := row{test: p.label(name), base: before.results[name], change: after.results[name], edited: p.edited[name],
			output: after.output[name], baseOutput: before.output[name], pkg: p, name: name, cut: before.cut}
		if item.base == "" {
			item.base = notRun
		}
		if item.change == "" {
			item.change = notRun
			if after.broken != "" {
				item.change = noBuild
			}
		}
		if p.tinygo() && item.base != passed && item.change != passed {
			j.r.notes = append(j.r.notes, fmt.Sprintf("Not judged: `%s` needs TinyGo, which this gate does not have.", cell(item.test)))
			continue
		}
		if item.edited || item.base != item.change || item.change != passed && item.change != skipped {
			j.r.rows = append(j.r.rows, item)
		}
	}
}

// gone finds the tests of the base that the change removes or now skips, and
// runs them on the base to see whether one of them was red.
func (j *job) gone(after map[*goPackage]goRun) error {
	moved := map[string]bool{} // the source of every test in a changed file
	dirs := map[string]bool{}
	helpers := map[string]bool{} // folders where the change edits what tests share: a file without tests, or testdata
	for _, p := range j.c.paths {
		if dir, _, ok := strings.Cut(p, "/testdata/"); ok {
			if _, had := j.c.before(p); had {
				helpers[dir] = true
			}
		}
		if !strings.HasSuffix(p, "_test.go") {
			continue
		}
		dirs[path.Dir(p)] = true
		if old, ok := j.c.before(p); ok && len(testFuncs(old)) == 0 {
			helpers[path.Dir(p)] = true
		}
		if src, err := os.ReadFile(filepath.Join(j.co.change, filepath.FromSlash(p))); err == nil {
			if !plain(filepath.Join(j.co.change, filepath.FromSlash(path.Dir(p))), path.Base(p)) {
				continue
			}
			for _, fn := range testFuncs(src) {
				moved[fn.source] = true
			}
		}
	}
	suspects := &planner{c: j.c, root: j.co.base, packages: map[string]*goPackage{}}
	removed := map[string]bool{}
	rewritten := &planner{c: j.c, root: j.co.base, packages: map[string]*goPackage{}}
	for dir := range dirs {
		sources, files := j.c.baseTests(dir)
		kept := map[string]bool{}
		for _, file := range goFiles(j.co.change, dir, "_test.go") {
			src, err := os.ReadFile(filepath.Join(j.co.change, filepath.FromSlash(file)))
			if err != nil {
				continue
			}
			runs := plain(filepath.Join(j.co.change, filepath.FromSlash(dir)), path.Base(file))
			for _, fn := range testFuncs(src) {
				// A new build constraint or file name can take a test out of every run.
				if runs || files[fn.name] == "" || !plain(filepath.Join(j.co.base, filepath.FromSlash(dir)), path.Base(files[fn.name])) {
					kept[fn.name] = true
				}
			}
		}
		for name, source := range sources {
			edited := slices.Contains(j.c.paths, files[name]) && !j.holds(files[name], source)
			if kept[name] && !moved[source] && (edited || helpers[dir]) {
				rewritten.add(dir, files[name], name, false)
			}
			if !kept[name] && !moved[source] {
				removed[testLabel(dir, name)] = true
				suspects.add(dir, files[name], name, false)
			}
		}
		for p, got := range after {
			for name, res := range got.results {
				if p.rel == dir && res == skipped && sources[name] != "" {
					suspects.add(dir, files[name], name, false)
				}
			}
		}
	}
	for _, p := range suspects.list() {
		if p.tinygo() {
			continue
		}
		var before goRun
		if !p.browser() {
			var err error
			if before, err = runGo(context.Background(), j.opts.timeout, p, j.co.base, p.names, false); err != nil {
				return err
			}
		}
		for _, name := range p.names {
			label := p.label(name)
			how := "now skips"
			if removed[label] {
				how = "removes"
			} else if before.results[name] == skipped {
				continue
			}
			j.r.gone = append(j.r.gone, goneTest{test: label, how: how, red: before.results[name] == failed, output: before.output[name]})
		}
	}
	sort.Slice(j.r.gone, func(a, b int) bool { return j.r.gone[a].test < j.r.gone[b].test })
	for _, p := range rewritten.list() {
		if p.browser() || p.tinygo() {
			continue
		}
		before, err := runGo(context.Background(), j.opts.timeout, p, j.co.base, p.names, false)
		if err != nil {
			return err
		}
		for _, name := range p.names {
			if before.results[name] == failed {
				j.r.notes = append(j.r.notes, fmt.Sprintf("Check the edit of `%s`, which fails on the base before this change edits it.", p.label(name)))
			}
		}
	}
	return nil
}

// holds reports whether a file of the change still has a test as it was.
func (j *job) holds(file, source string) bool {
	src, err := os.ReadFile(filepath.Join(j.co.change, filepath.FromSlash(file)))
	return err == nil && slices.ContainsFunc(testFuncs(src), func(fn testFunc) bool { return fn.source == source })
}

func (j *job) goneNode(base nodeSide, files []string, after map[string]*nodeFile) error {
	suspects := map[string][]string{} // file -> test names
	removed := map[string]bool{}
	moved := map[string]bool{} // name and source of every test in a changed file
	for _, file := range files {
		current, _ := os.ReadFile(filepath.Join(j.co.change, filepath.FromSlash(file)))
		for name, source := range nodeBlocks(current) {
			moved[name+"\x00"+source] = true
		}
	}
	for _, file := range files {
		old, ok := j.c.before(file)
		if !ok {
			continue
		}
		current, _ := os.ReadFile(filepath.Join(j.co.change, filepath.FromSlash(file)))
		now := nodeBlocks(current)
		for name, source := range nodeBlocks(old) {
			_, kept := now[name]
			kept = kept || moved[name+"\x00"+source]
			skips := after[file] != nil && after[file].results[name] == skipped
			if !kept || skips {
				suspects[file] = append(suspects[file], name)
				removed[file+": "+name] = !kept
			}
		}
	}
	if len(suspects) == 0 {
		return nil
	}
	names := make([]string, 0, len(suspects))
	for file := range suspects {
		names = append(names, file)
	}
	sort.Strings(names)
	before, err := base.run(names)
	if err != nil {
		return err
	}
	for _, file := range names {
		for _, name := range suspects[file] {
			var res result
			var output string
			if before[file] != nil {
				res, output = before[file].results[name], before[file].output[name]
			}
			how := "now skips"
			if removed[file+": "+name] {
				how = "removes"
			} else if res == skipped {
				continue
			}
			j.r.gone = append(j.r.gone, goneTest{test: file + ": " + name, how: how, red: res == failed, output: output})
		}
	}
	return nil
}

func (j *job) node(base, changed nodeSide, files []string, after map[string]*nodeFile) error {
	before := map[string]*nodeFile{}
	if base.dir != "" {
		var err error
		if before, err = base.run(files); err != nil {
			return err
		}
	}
	silent := 0
	var candidates []string
	for _, file := range files {
		a, b := after[file], before[file]
		if a == nil {
			continue
		}
		if b == nil {
			b = &nodeFile{}
		}
		if !b.loaded {
			j.r.notes = append(j.r.notes, fmt.Sprintf("`%s` does not load on the base.", file))
		}
		old, _ := j.c.before(file)
		current, _ := os.ReadFile(filepath.Join(j.co.change, filepath.FromSlash(file)))
		rows := nodeRows(file, old, current, b, a)
		if len(rows) == 0 {
			silent++
		}
		for i := range rows {
			rows[i].file, rows[i].cut = file, b.cut
			if rows[i].fixes() && !b.cut {
				candidates = append(candidates, file)
			}
		}
		j.r.rows = append(j.r.rows, rows...)
	}
	if silent > 0 {
		j.r.notes = append(j.r.notes, fmt.Sprintf("%d test file(s) ran and no result changed.", silent))
	}
	candidates = slices.Compact(candidates)
	for range repeats {
		if len(candidates) == 0 {
			break
		}
		b, err := base.run(candidates)
		if err != nil {
			return err
		}
		a, err := changed.run(candidates)
		if err != nil {
			return err
		}
		for i := range j.r.rows {
			item := &j.r.rows[i]
			if item.file == "" || item.cut || !item.fixes() || b[item.file] == nil || a[item.file] == nil {
				continue
			}
			name := strings.TrimPrefix(item.test, item.file+": ")
			item.confirm(b[item.file].results[name], a[item.file].results[name], a[item.file].output[name])
		}
	}
	return nil
}

// unsteady runs a test that the change did not edit, and that failed with it,
// a few more times. One that then passes is flaky, and does not block.
func (j *job) unsteady(runs []*goPackage, changed nodeSide) error {
	suspect := func(r row) bool { return !r.edited && r.change == failed }
	passes := map[string]bool{}
	for range repeats {
		for _, p := range runs {
			var names []string
			for _, item := range j.r.rows {
				if item.pkg == p && suspect(item) && !passes[item.test] {
					names = append(names, item.name)
				}
			}
			if len(names) == 0 {
				continue
			}
			got, err := runGo(context.Background(), j.opts.timeout, p, j.co.change, names, false)
			if err != nil {
				return err
			}
			for _, name := range names {
				passes[p.label(name)] = got.results[name] == passed
			}
		}
		for _, item := range j.r.rows {
			if item.file == "" || !suspect(item) || passes[item.test] {
				continue
			}
			got, err := changed.run([]string{item.file})
			if err != nil {
				return err
			}
			if f := got[item.file]; f != nil {
				passes[item.test] = f.results[strings.TrimPrefix(item.test, item.file+": ")] == passed
			}
		}
	}
	j.r.rows = slices.DeleteFunc(j.r.rows, func(item row) bool {
		if !suspect(item) || !passes[item.test] {
			return false
		}
		j.r.notes = append(j.r.notes, fmt.Sprintf("`%s` is flaky: it failed once and passed on another run. This change does not edit it.", cell(item.test)))
		return true
	})
	return nil
}

// repeatGo runs each test that went from fail to pass again, on both sides.
func (j *job) repeatGo(ctx context.Context, runs []*goPackage, race bool) error {
	for _, p := range runs {
		for range repeats {
			var names []string
			for _, item := range j.r.rows {
				if item.pkg == p && item.race == race && item.fixes() && !item.cut {
					names = append(names, item.name)
				}
			}
			if len(names) == 0 {
				break
			}
			before, err := runGo(ctx, j.opts.timeout, p, j.co.base, names, race)
			if err != nil {
				return err
			}
			after, err := runGo(ctx, j.opts.timeout, p, j.co.change, names, race)
			if err != nil {
				return err
			}
			if ctx.Err() != nil { // only browser tests have one limit for all runs
				j.r.notes = append(j.r.notes, "The time for browser tests ran out, so their result was not repeated as often as others.")
				return nil
			}
			for i := range j.r.rows {
				item := &j.r.rows[i]
				if item.pkg != p || !slices.Contains(names, item.name) || item.race != race {
					continue
				}
				item.confirm(before.results[item.name], after.results[item.name], after.output[item.name])
			}
		}
	}
	return nil
}

// race runs the tests that passed on both sides once more with the race
// detector: a fix for a data race shows only there.
func (j *job) race(runs []*goPackage) error {
	for _, p := range runs {
		var names []string
		for _, item := range j.r.rows {
			if item.pkg == p && item.edited && item.base == passed && item.change == passed {
				names = append(names, item.name)
			}
		}
		if p.js || len(names) == 0 {
			continue
		}
		before, err := runGo(context.Background(), j.opts.timeout, p, j.co.base, names, true)
		if err != nil {
			return err
		}
		if before.broken != "" {
			j.r.notes = append(j.r.notes, fmt.Sprintf("The race detector did not run for `%s`: %s", p.rel, firstError(before.broken)))
			continue
		}
		names = slices.DeleteFunc(names, func(n string) bool { return before.results[n] != failed })
		if len(names) == 0 {
			continue
		}
		after, err := runGo(context.Background(), j.opts.timeout, p, j.co.change, names, true)
		if err != nil {
			return err
		}
		for i := range j.r.rows {
			item := &j.r.rows[i]
			if item.pkg == p && slices.Contains(names, item.name) && after.results[item.name] == passed {
				item.race, item.base, item.baseOutput = true, failed, before.output[item.name]
			}
		}
	}
	return j.repeatGo(context.Background(), runs, true)
}

func chromeFound() bool {
	for _, env := range []string{"GOSX_E2E_CHROME", "PLAYWRIGHT_CHROMIUM_EXECUTABLE", "CHROME_PATH"} {
		if os.Getenv(env) != "" {
			return true
		}
	}
	for _, name := range []string{"chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome", "microsoft-edge"} {
		if _, err := exec.LookPath(name); err == nil {
			return true
		}
	}
	return false
}

// browser tries the browser tests, within one budget, when nothing else proves
// the change.
func (j *job) browser(runs []*goPackage) error {
	if !chromeFound() {
		for _, p := range runs {
			j.r.browserLeft = append(j.r.browserLeft, fmt.Sprintf("`go test -tags %s ./%s -run '^(%s)$' -count=1`",
				strings.Join(p.tags, ","), p.rel, strings.Join(p.names, "|")))
		}
		j.r.notes = append(j.r.notes, "Not run: browser tests, because no Chrome was found. Run them locally: "+strings.Join(j.r.browserLeft, ", ")+".")
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), browserBudget)
	defer cancel()
	for _, p := range runs {
		before, note, err := runTrimmed(ctx, browserBudget, p, j.co.base, p.names, false)
		if err != nil {
			return err
		}
		if note != "" {
			j.r.notes = append(j.r.notes, note)
		}
		red := slices.DeleteFunc(slices.Clone(p.names), func(n string) bool { return before.results[n] != failed })
		after := goRun{results: map[string]result{}, output: map[string]string{}}
		if len(red) > 0 {
			if after, err = runGo(ctx, browserBudget, p, j.co.change, red, false); err != nil {
				return err
			}
		}
		for _, name := range p.names {
			item := row{test: p.label(name), base: before.results[name], change: after.results[name], edited: p.edited[name],
				output: after.output[name], baseOutput: before.output[name], pkg: p, name: name}
			switch {
			case ctx.Err() != nil && (item.base == "" || item.base == failed && item.change == ""):
				j.r.browserLate = append(j.r.browserLate, item.test)
			case item.base == failed && item.change == failed:
				j.r.notes = append(j.r.notes, fmt.Sprintf("`%s` fails here on both sides, so it cannot show the fix here; the browser job judges it.", item.test))
			case item.base == failed || item.base == noBuild && item.edited:
				if item.change == "" {
					item.change = notRun
				}
				j.r.rows = append(j.r.rows, item)
			}
		}
	}
	return j.repeatGo(ctx, runs, false)
}

// existing runs the tests the changed packages already have, for a change that
// edits no test: one that goes from red to green is the proof.
func (j *job) existing() error {
	pl := &planner{c: j.c, root: j.co.change, packages: map[string]*goPackage{}}
	var dirs []string
	for _, p := range j.c.paths {
		if !product(p) {
			continue
		}
		dir := path.Dir(p)
		for dir != "." && len(goFiles(j.co.change, dir, ".go")) == 0 {
			dir = path.Dir(dir)
		}
		if !slices.Contains(dirs, dir) && len(goFiles(j.co.change, dir, "_test.go")) > 0 {
			dirs = append(dirs, dir)
			pl.addFolder(dir)
		}
	}
	runs := slices.DeleteFunc(pl.list(), (*goPackage).browser)
	for _, p := range runs {
		j.r.checked = append(j.r.checked, p.rel)
		if _, err := os.Stat(filepath.Join(j.co.base, filepath.FromSlash(p.rel))); err != nil {
			continue
		}
		before, err := runGo(context.Background(), j.opts.timeout, p, j.co.base, p.names, false)
		if err != nil {
			return err
		}
		red := slices.DeleteFunc(slices.Clone(p.names), func(n string) bool {
			return before.results[n] != failed || slices.ContainsFunc(j.r.rows, func(r row) bool { return r.test == p.label(n) })
		})
		if len(red) == 0 {
			continue
		}
		after, err := runGo(context.Background(), j.opts.timeout, p, j.co.change, red, false)
		if err != nil {
			return err
		}
		for _, name := range red {
			if after.results[name] == passed {
				j.r.rows = append(j.r.rows, row{test: p.label(name), base: failed, change: passed, baseOutput: before.output[name], pkg: p, name: name})
			}
		}
	}
	return j.repeatGo(context.Background(), runs, false)
}
