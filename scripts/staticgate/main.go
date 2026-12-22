// Command staticgate runs a pinned staticcheck over every module in the
// repository and compares the findings with baseline.txt. A finding that is not
// in the baseline fails, and so does a baseline entry that no longer matches, so
// the list of accepted findings can only shrink.
//
// Usage, from the repository root:
//
//	go run ./scripts/staticgate [-base commit]   check
//	go run ./scripts/staticgate -update          drop entries that are fixed
//	go run ./scripts/staticgate -rewrite         accept every finding (tool upgrades)
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	version      = "v0.8.2" // staticcheck 2026.2.2
	checks       = "SA*,S1*,U1000"
	baselinePath = "scripts/staticgate/baseline.txt"
)

// target is one build configuration. Every target but the first analyzes only
// the packages that have files the first one does not compile.
type target struct {
	name, goos, goarch, tags string
}

var targets = []target{
	{name: "default", goos: "linux", goarch: "amd64"},
	{name: "e2e", goos: "linux", goarch: "amd64", tags: "e2e"},
	{name: "wasm", goos: "js", goarch: "wasm"},
	{name: "windows", goos: "windows", goarch: "amd64"},
	{name: "darwin", goos: "darwin", goarch: "arm64"},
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
	found, err := analyze(root)
	if err != nil {
		return err
	}
	var broken []string
	for _, f := range found {
		if f.check == "compile" {
			broken = append(broken, f.message)
		}
	}
	if len(broken) > 0 {
		return fmt.Errorf("the code does not type-check, fix this first:\n%s", strings.Join(broken, "\n"))
	}
	old, err := os.ReadFile(baselinePath)
	if err != nil && !(rewrite && errors.Is(err, fs.ErrNotExist)) {
		return err
	}
	known, err := parseBaseline(old)
	if err != nil {
		return err
	}
	if rewrite {
		return os.WriteFile(baselinePath, formatBaseline(accept(found), known.notes), 0o644)
	}

	added, stale, kept := compare(found, known.entries)
	if update {
		if err := os.WriteFile(baselinePath, formatBaseline(kept, known.notes), 0o644); err != nil {
			return err
		}
		fmt.Fprintf(w, "removed %d fixed entries from %s\n", len(stale), baselinePath)
		stale, known.entries = nil, kept
	}
	var grown []entry
	if base != "" {
		if grown, err = growth(w, base, known.entries); err != nil {
			return err
		}
	}
	report(w, added, stale, grown)
	if len(added)+len(stale)+len(grown) > 0 {
		return errFailed
	}
	fmt.Fprintf(w, "staticgate: ok, %d accepted findings remain in %s\n", len(known.entries), baselinePath)
	return nil
}

func report(w io.Writer, added []finding, stale, grown []entry) {
	if len(added) > 0 {
		fmt.Fprintf(w, "%d new staticcheck findings:\n", len(added))
		for _, f := range added {
			fmt.Fprintf(w, "  %s:%d:%d: %s (%s)\n", f.file, f.line, f.column, f.message, f.check)
		}
		fmt.Fprintf(w, "Fix each one. If the check is wrong here, put this on the line above and say why:\n"+
			"  //lint:ignore <check> <reason>\n"+
			"Do not add it to the baseline.\n")
	}
	if len(stale) > 0 {
		fmt.Fprintf(w, "%d baseline entries no longer match:\n", len(stale))
		for _, e := range stale {
			fmt.Fprintf(w, "  %s: %s (%s)\n", e.file, e.message, e.check)
		}
		fmt.Fprintf(w, "If you fixed them, run `make test-static-update` and commit %s.\n", baselinePath)
	}
	if len(grown) > 0 {
		fmt.Fprintf(w, "%d entries were added to %s:\n", len(grown), baselinePath)
		for _, e := range grown {
			fmt.Fprintf(w, "  %s: %s (%s)\n", e.file, e.message, e.check)
		}
		fmt.Fprintf(w, "A change may only remove entries. Fix the finding and remove the line.\n")
	}
}

// growth returns the entries that the base commit's baseline does not allow.
func growth(w io.Writer, base string, current []entry) ([]entry, error) {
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
	if before.version != version {
		fmt.Fprintf(w, "staticgate: staticcheck changed from %s to %s, so the baseline may grow\n", before.version, version)
		return nil, nil
	}
	diff, err := output("git", "diff", "--name-status", "-M", "-z", base, "--")
	if err != nil {
		return nil, err
	}
	return grew(current, before.entries, renames(diff)), nil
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
	var all []finding
	for i, dir := range modules {
		var results []string
		var covered map[string]bool
		for _, t := range targets {
			files, err := list(dir, t)
			if err != nil {
				return nil, err
			}
			pkgs := uncovered(files, covered)
			if covered == nil {
				covered = map[string]bool{}
				for _, names := range files {
					for _, name := range names {
						covered[name] = true
					}
				}
			}
			if len(pkgs) == 0 {
				continue
			}
			start := time.Now()
			args := append([]string{"-f", "binary", "-checks", checks, "-tags", t.tags}, pkgs...)
			data, err := command(dir, t, tool, args...)
			if err != nil {
				return nil, err
			}
			result := filepath.Join(tmp, fmt.Sprintf("%d-%s.bin", i, t.name))
			if err := os.WriteFile(result, data, 0o600); err != nil {
				return nil, err
			}
			results = append(results, result)
			fmt.Fprintf(os.Stderr, "staticgate: %s: %s, %d packages in %s\n",
				relative(root, dir), t.name, len(pkgs), time.Since(start).Round(time.Second))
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
	return all, nil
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

func command(dir string, t target, name string, args ...string) ([]byte, error) {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	// CGO_ENABLED=0 makes a developer's machine and the runner see the same files.
	cmd.Env = append(os.Environ(), "GOWORK=off", "CGO_ENABLED=0", "GOOS="+t.goos, "GOARCH="+t.goarch)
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
