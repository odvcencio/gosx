// Command staticgate runs a pinned staticcheck over every module in the
// repository and compares the findings with baseline.txt. A finding that is not
// in the baseline fails, and so does a baseline entry that no longer matches, so
// the list of accepted findings can only shrink. It also refuses the three ways
// to hide every finding in a file: //lint:file-ignore, and a "Code generated"
// line or a //line comment in a file that generated.txt does not list.
//
// Usage, from the repository root:
//
//	go run ./scripts/staticgate [-base commit]   check
//	go run ./scripts/staticgate -update          drop entries that are fixed, move renamed ones
//	go run ./scripts/staticgate -rewrite         accept every finding (tool upgrades)
//
// -update sees a folder rename that is already committed only with -base, so
// `make test-static-update` passes it.
package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	version      = "v0.8.2" // staticcheck 2026.2.2
	checks       = "SA*,S1*,U1000"
	baselinePath = "scripts/staticgate/baseline.txt"
)

// target is one build configuration. Every target but the first analyzes only
// the packages that have files the first one does not compile.
//
// The browser runtime targets build only ./client/wasm, so other packages need
// not type-check with their tags: these targets analyze only the packages that
// command imports. A TinyGo target analyzes those with files that no earlier
// target compiled, and loads tests only where a test file is new.
type target struct {
	name, goos, goarch, tags string
	runtime                  bool
}

var targets = []target{
	{name: "default", goos: "linux", goarch: "amd64"},
	{name: "e2e", goos: "linux", goarch: "amd64", tags: "e2e"},
	{name: "wasm", goos: "js", goarch: "wasm"},
	{name: "windows", goos: "windows", goarch: "amd64"},
	{name: "darwin", goos: "darwin", goarch: "arm64"},
	// Opt-in tags of tests and browser code.
	{name: "browser", goos: "linux", goarch: "amd64", tags: "browser"},
	{name: "opt-in wasm", goos: "js", goarch: "wasm", tags: "gosx_padtest gosx_native_render gosx_native_gpu_e2e gosx_capture gosx_selena_compiler"},
	// The tag sets of the browser runtimes that cmd/gosx/build.go builds, with
	// the standard compiler and with TinyGo.
	{name: "core", goos: "js", goarch: "wasm", tags: "gosx_tiny_runtime gosx_runtime_core", runtime: true},
	{name: "engine", goos: "js", goarch: "wasm", tags: "gosx_tiny_runtime gosx_runtime_engine", runtime: true},
	{name: "collab", goos: "js", goarch: "wasm", tags: "gosx_runtime_collab", runtime: true},
	{name: "islands", goos: "js", goarch: "wasm", tags: "gosx_tiny_runtime gosx_tiny_islands_only", runtime: true},
	{name: "tinygo", goos: "js", goarch: "wasm", tags: "tinygo", runtime: true},
	{name: "tinygo core", goos: "js", goarch: "wasm", tags: "tinygo gosx_tiny_runtime gosx_runtime_core", runtime: true},
	{name: "tinygo engine", goos: "js", goarch: "wasm", tags: "tinygo gosx_tiny_runtime gosx_runtime_engine", runtime: true},
	{name: "tinygo islands", goos: "js", goarch: "wasm", tags: "tinygo gosx_tiny_islands_only", runtime: true},
}

func main() {
	base := flag.String("base", "", "commit whose baseline this change may not add to")
	update := flag.Bool("update", false, "remove baseline entries that no longer match")
	rewrite := flag.Bool("rewrite", false, "write every current finding to the baseline")
	flag.Parse()
	if err := run(os.Stdout, *base, *update, *rewrite); err != nil {
		fmt.Fprintln(os.Stderr, "staticgate:", err)
		os.Exit(1)
	}
}

var errFailed = errors.New("failed")

func run(w io.Writer, base string, update, rewrite bool) error {
	root, err := os.Getwd()
	if err != nil {
		return err
	}
	if root, err = filepath.EvalSymlinks(root); err != nil {
		return err
	}
	if err := checkSources(root); err != nil {
		return err
	}
	old, err := os.ReadFile(baselinePath)
	if err != nil && !(rewrite && errors.Is(err, fs.ErrNotExist)) {
		return err
	}
	known, err := parseBaseline(old)
	if err != nil {
		return err
	}
	if !rewrite && known.version != version {
		return fmt.Errorf("%s was written with staticcheck %s, but the gate runs %s. "+
			"If you upgraded staticcheck, run `go run ./scripts/staticgate -rewrite` and commit the result.",
			baselinePath, known.version, version)
	}
	found, err := analyze(root)
	if err != nil {
		return err
	}
	var unread []string
	for _, f := range found {
		if f.check == "compile" {
			at := ""
			// A type error carries its position in the message instead.
			if f.file != "" {
				at = fmt.Sprintf("%s:%d:%d: ", f.file, f.line, f.column)
			}
			unread = append(unread, "  "+at+f.message)
		}
	}
	if len(unread) > 0 {
		return fmt.Errorf("staticcheck could not read this code, fix this first:\n%s\n"+
			"The gate builds for Linux, Windows, macOS and js/wasm, so the error may come from a system you do not use. "+
			"If a file is not meant for one of them, give it a //go:build line.", strings.Join(unread, "\n"))
	}
	if rewrite {
		return os.WriteFile(baselinePath, formatBaseline(accept(found), known.notes), 0o644)
	}

	added, stale, kept := compare(found, known.entries)
	var moves map[[2]string]bool
	if len(added)+len(stale) > 0 || base != "" {
		if moves, err = movedSince(cmp.Or(base, "HEAD")); err != nil {
			return err
		}
	}
	// A finding that moved with its file is not new, but the baseline must name
	// its new folder, or the next change fails.
	moved, _ := follow(stale, accept(added), moves)
	for _, m := range moved {
		i := slices.IndexFunc(added, func(f finding) bool { return f.entry == m.to })
		added = slices.Delete(added, i, i+1)
		stale = slices.Delete(stale, slices.Index(stale, m.from), slices.Index(stale, m.from)+1)
		if note := known.notes[m.from]; note != "" {
			known.notes[m.to] = note
		}
	}
	if update {
		for _, m := range moved {
			kept = append(kept, m.to)
		}
		if err := os.WriteFile(baselinePath, formatBaseline(kept, known.notes), 0o644); err != nil {
			return err
		}
		fmt.Fprintf(w, "removed %d fixed entries from %s, moved %d\n", len(stale), baselinePath, len(moved))
		stale, moved, known.entries = nil, nil, kept
	}
	var grown []entry
	if base != "" {
		if grown, err = growth(w, base, known.entries, found, moves); err != nil {
			return err
		}
	}
	report(w, added, stale, grown)
	reportMoves(w, moved)
	if len(added)+len(stale)+len(grown)+len(moved) > 0 {
		return errFailed
	}
	fmt.Fprintf(w, "staticgate: ok, %d accepted findings remain in %s\n", len(known.entries), baselinePath)
	return nil
}

func reportMoves(w io.Writer, moved []move) {
	if len(moved) == 0 {
		return
	}
	fmt.Fprintf(w, "%d accepted findings moved with their files. Change the folder in %s, or run `make test-static-update`:\n",
		len(moved), baselinePath)
	for _, m := range moved {
		fmt.Fprintf(w, "  %s -> %s: %s (%s)\n", m.from.dir, m.to.dir, m.to.message, m.to.check)
	}
}

// movedSince returns the folders that files moved between since the commit.
func movedSince(commit string) (map[[2]string]bool, error) {
	// A repository without a commit has moved nothing.
	if _, err := output("git", "rev-parse", "-q", "--verify", "HEAD"); err != nil {
		return nil, nil
	}
	if _, err := output("git", "cat-file", "-e", commit+"^{commit}"); err != nil {
		return nil, fmt.Errorf("base commit %s is not in this clone, fetch it first: %w", commit, err)
	}
	diff, err := output("git", "diff", "--name-status", "-M", "-z", commit, "--")
	if err != nil {
		return nil, err
	}
	return folderMoves(renames(diff)), nil
}

func report(w io.Writer, added []finding, stale, grown []entry) {
	if len(added) > 0 {
		fmt.Fprintf(w, "%d new staticcheck findings:\n", len(added))
		for _, f := range added {
			fmt.Fprintf(w, "  %s:%d:%d: %s (%s)\n", f.file, f.line, f.column, cmp.Or(f.detail, f.message), f.check)
		}
		fmt.Fprintf(w, "Fix each one. If the check is wrong here, put this on the line above and say why:\n"+
			"  //lint:ignore <check> <reason>\n"+
			"Do not add it to the baseline.\n")
	}
	if len(stale) > 0 {
		fmt.Fprintf(w, "%d baseline entries no longer match:\n", len(stale))
		for _, e := range stale {
			fmt.Fprintf(w, "  %s: %s (%s)\n", e.dir, e.message, e.check)
		}
		fmt.Fprintf(w, "If you fixed them, run `make test-static-update` and commit %s. "+
			"If you moved the folder, stage or commit the move first.\n", baselinePath)
	}
	if len(grown) > 0 {
		fmt.Fprintf(w, "%d entries were added to %s:\n", len(grown), baselinePath)
		for _, e := range grown {
			fmt.Fprintf(w, "  %s: %s (%s)\n", e.dir, e.message, e.check)
		}
		fmt.Fprintf(w, "A change may only remove entries. Fix the finding and remove the line.\n")
	}
}

// growth returns the entries that the base commit's baseline does not allow.
func growth(w io.Writer, base string, current []entry, found []finding, moves map[[2]string]bool) ([]entry, error) {
	if _, err := output("git", "cat-file", "-e", base+"^{commit}"); err != nil {
		return nil, fmt.Errorf("base commit %s is not in this clone, fetch it first: %w", base, err)
	}
	listed, err := output("git", "ls-tree", "--name-only", base, "--", baselinePath)
	if err != nil {
		return nil, err
	}
	if len(listed) == 0 {
		fmt.Fprintf(w, "staticgate: %s has no baseline, nothing to compare with\n", base)
		return nil, nil
	}
	data, err := output("git", "show", base+":"+baselinePath)
	if err != nil {
		return nil, err
	}
	before, err := parseBaseline(data)
	if err != nil {
		return nil, fmt.Errorf("baseline at %s: %w", base, err)
	}
	// The first form of the list named files and kept whole messages.
	for i, e := range before.entries {
		if strings.HasSuffix(e.dir, ".go") {
			before.entries[i] = entryFor(e.dir, e.check, e.message)
		}
	}
	grown := grew(current, before.entries, moves)
	if before.version == version {
		return grown, nil
	}
	fmt.Fprintf(w, "staticgate: staticcheck changed from %s to %s, so the baseline may grow, "+
		"but not by findings in files this change adds or edits. %d entries are new:\n", before.version, version, len(grown))
	for _, e := range grown {
		fmt.Fprintf(w, "  %s: %s (%s)\n", e.dir, e.message, e.check)
	}
	edited, err := editedSince(base)
	if err != nil {
		return nil, err
	}
	return fromEdits(grown, current, before.entries, found, edited), nil
}

// editedSince returns the files that were added or changed since the commit. A
// file that was only renamed is not one of them.
func editedSince(commit string) (map[string]bool, error) {
	changed, err := output("git", "diff", "--numstat", "--no-renames", "-z", commit, "--")
	if err != nil {
		return nil, err
	}
	renamed, err := output("git", "diff", "--name-status", "-M100%", "-z", commit, "--")
	if err != nil {
		return nil, err
	}
	untracked, err := output("git", "ls-files", "-z", "--others", "--exclude-standard")
	if err != nil {
		return nil, err
	}
	edited := map[string]bool{}
	for _, line := range strings.Split(string(changed), "\x00") {
		if fields := strings.SplitN(line, "\t", 3); len(fields) == 3 {
			edited[fields[2]] = true
		}
	}
	for _, name := range strings.Split(string(untracked), "\x00") {
		edited[name] = true
	}
	// renames pairs old with new only for identical contents here.
	for _, to := range renames(renamed) {
		delete(edited, to)
	}
	return edited, nil
}

// analyze returns the merged findings of every target in every module.
func analyze(root string) ([]finding, error) {
	tmp, err := os.MkdirTemp("", "staticgate-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)

	install := exec.Command("go", "install", "honnef.co/go/tools/cmd/staticcheck@"+version)
	install.Env = append(os.Environ(), "GOBIN="+tmp, "GOWORK=off", "GOOS=", "GOARCH=")
	install.Stdout, install.Stderr = os.Stderr, os.Stderr
	if err := install.Run(); err != nil {
		return nil, fmt.Errorf("install staticcheck %s: %w", version, err)
	}
	tool := filepath.Join(tmp, "staticcheck")

	modules, err := findModules(root)
	if err != nil {
		return nil, err
	}
	var runs []analysis
	// built holds the files that the standard compiler builds in any target.
	built := map[string]bool{}
	for i, dir := range modules {
		var covered map[string]bool
		seen := map[string]bool{}
		for _, t := range targets {
			files, err := list(dir, t)
			if err != nil {
				return nil, err
			}
			tinygo := strings.HasPrefix(t.tags, "tinygo")
			known := covered
			if tinygo {
				known = seen
			}
			pkgs := uncovered(files, known)
			if t.runtime {
				if pkgs, err = browserRuntime(dir, t, pkgs); err != nil {
					return nil, err
				}
			}
			groups := map[bool][]string{true: pkgs}
			if tinygo {
				groups = byNewTests(pkgs, files, known)
			}
			// A file counts as seen only when its package is analyzed here.
			for _, pkg := range pkgs {
				for _, name := range files[pkg] {
					seen[name] = true
					built[name] = built[name] || !tinygo
				}
			}
			if covered == nil {
				covered = maps.Clone(seen)
			}
			for tests, group := range groups {
				if len(group) == 0 {
					continue
				}
				runs = append(runs, analysis{
					module: i, dir: dir, target: t,
					args:   append([]string{"-f", "binary", "-checks", checks, "-tags", t.tags, "-tests=" + strconv.FormatBool(tests)}, group...),
					result: filepath.Join(tmp, fmt.Sprintf("%d-%s-%t.bin", i, t.name, tests)),
				})
			}
		}
	}
	if err := sideBySide(root, tool, runs); err != nil {
		return nil, err
	}

	var all []finding
	for i, dir := range modules {
		var results []string
		for _, r := range runs {
			if r.module == i {
				results = append(results, r.result)
			}
		}
		if len(results) == 0 {
			continue
		}
		// Merging drops an unused symbol that any other target uses.
		data, err := command(dir, targets[0], tool, append([]string{"-merge", "-f", "json", "-checks", checks}, results...)...)
		// Exit status 1 means there are findings.
		var exit *exec.ExitError
		if err != nil && !(errors.As(err, &exit) && exit.ExitCode() == 1 && len(data) > 0) {
			return nil, err
		}
		found, err := parseFindings(root, dir, data)
		if err != nil {
			return nil, err
		}
		all = append(all, found...)
	}
	return slices.DeleteFunc(all, func(f finding) bool {
		path := filepath.Join(root, f.file)
		return f.check == "U1000" && exported(path, f.line, built[path])
	}), nil
}

// analysis is one run of staticcheck.
type analysis struct {
	module      int
	dir, result string
	target      target
	args        []string
}

// sideBySide runs the analyses two at a time. One takes under 2 GB, so the pair
// stays well inside a 4-core runner.
func sideBySide(root, tool string, runs []analysis) error {
	const atOnce = 2
	errs := make([]error, len(runs))
	slots := make(chan struct{}, atOnce)
	var wg sync.WaitGroup
	for i, r := range runs {
		slots <- struct{}{}
		wg.Add(1)
		go func() {
			defer func() { <-slots; wg.Done() }()
			start := time.Now()
			data, err := command(r.dir, r.target, tool, r.args...)
			if err == nil {
				err = os.WriteFile(r.result, data, 0o600)
			}
			errs[i] = err
			fmt.Fprintf(os.Stderr, "staticgate: %s: %s in %s\n",
				relative(root, r.dir), r.target.name, time.Since(start).Round(time.Second))
		}()
	}
	wg.Wait()
	return errors.Join(errs...)
}

func findModules(root string) ([]string, error) {
	var modules []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if d.IsDir() && path != root && (strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") ||
			name == "node_modules" || name == "dist" || name == "testdata" || name == "vendor") {
			return filepath.SkipDir
		}
		if name == "go.mod" {
			modules = append(modules, filepath.Dir(path))
		}
		return nil
	})
	return modules, err
}

// list returns the Go files of each package that the target compiles.
func list(dir string, t target) (map[string][]string, error) {
	data, err := command(dir, t, "go", "list", "-e", "-tags", t.tags,
		"-json=ImportPath,Dir,GoFiles,CgoFiles,TestGoFiles,XTestGoFiles", "./...")
	if err != nil {
		return nil, err
	}
	files := map[string][]string{}
	for dec := json.NewDecoder(bytes.NewReader(data)); ; {
		var p struct {
			ImportPath, Dir                              string
			GoFiles, CgoFiles, TestGoFiles, XTestGoFiles []string
		}
		if err := dec.Decode(&p); err == io.EOF {
			return files, nil
		} else if err != nil {
			return nil, err
		}
		for _, name := range slices.Concat(p.GoFiles, p.CgoFiles, p.TestGoFiles, p.XTestGoFiles) {
			files[p.ImportPath] = append(files[p.ImportPath], filepath.Join(p.Dir, name))
		}
	}
}

// uncovered returns the packages with a file outside covered.
func uncovered(files map[string][]string, covered map[string]bool) []string {
	var pkgs []string
	for pkg, names := range files {
		if slices.ContainsFunc(names, func(name string) bool { return !covered[name] }) {
			pkgs = append(pkgs, pkg)
		}
	}
	slices.Sort(pkgs)
	return pkgs
}

// browserRuntime keeps the packages that ./client/wasm is built from. A module
// without that command keeps them all.
func browserRuntime(dir string, t target, pkgs []string) ([]string, error) {
	if _, err := os.Stat(filepath.Join(dir, "client", "wasm")); errors.Is(err, fs.ErrNotExist) {
		return pkgs, nil
	}
	data, err := command(dir, t, "go", "list", "-e", "-deps", "-tags", t.tags, "./client/wasm")
	if err != nil {
		return nil, err
	}
	built := strings.Fields(string(data))
	return slices.DeleteFunc(pkgs, func(pkg string) bool { return !slices.Contains(built, pkg) }), nil
}

// byNewTests splits the packages by whether a test file of theirs is outside
// covered.
func byNewTests(pkgs []string, files map[string][]string, covered map[string]bool) map[bool][]string {
	groups := map[bool][]string{}
	for _, pkg := range pkgs {
		tests := slices.ContainsFunc(files[pkg], func(name string) bool {
			return !covered[name] && strings.HasSuffix(name, "_test.go")
		})
		groups[tests] = append(groups[tests], pkg)
	}
	return groups
}

func command(dir string, t target, name string, args ...string) ([]byte, error) {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	// CGO_ENABLED=0 makes a developer's machine and the runner see the same files.
	// PWD makes `go list` name files by dir, which has no symbolic links.
	cmd.Env = append(os.Environ(), "PWD="+dir, "GOWORK=off", "CGO_ENABLED=0", "GOOS="+t.goos, "GOARCH="+t.goarch)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	data, err := cmd.Output()
	if err != nil {
		return data, fmt.Errorf("%s in %s (%s): %w\n%s", filepath.Base(name), dir, t.name, err, stderr.String())
	}
	return data, nil
}

func output(name string, args ...string) ([]byte, error) {
	cmd := exec.Command(name, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	data, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("%s %s: %w %s", name, strings.Join(args, " "), err, stderr.String())
	}
	return data, nil
}

func relative(root, path string) string {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return filepath.ToSlash(path)
	}
	return filepath.ToSlash(rel)
}
