package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

//go:embed reporter.mts
var reporter []byte

// nodeRunnable matches the folders CI runs Node tests in.
func nodeRunnable(p string) bool {
	switch dir := path.Dir(p); dir {
	case "client/js", "scripts", "dev", "dev/studio_ui", "perf/memory":
		return true
	default:
		return path.Dir(dir) == "client/runtime"
	}
}

// aloneNodeTests measure elapsed time, so they get the machine to themselves,
// as in the Makefile.
var aloneNodeTests = []string{"client/js/scene3d-meshopt.test.mts", "client/js/w1-gpu-wireup.test.mts"}

var (
	nodeDecl = regexp.MustCompile(`(?m)^[ \t]*(?:test|it)(?:\.\w+)?\(\s*`)
	nodeName = regexp.MustCompile("^(?:\"((?:[^\"\\\\\n]|\\\\.)*)\"|'((?:[^'\\\\\n]|\\\\.)*)'|`([^`$]*)`)")
)

// nodeBlocks maps each literal test name to its source, up to the next test.
func nodeBlocks(src []byte) map[string]string {
	blocks := map[string]string{}
	starts := nodeDecl.FindAllIndex(src, -1)
	for i, at := range starts {
		end := len(src)
		if i+1 < len(starts) {
			end = starts[i+1][0]
		}
		m := nodeName.FindSubmatch(src[at[1]:end])
		if m == nil {
			continue
		}
		name := string(m[1]) + string(m[2]) + string(m[3])
		name = strings.NewReplacer(`\"`, `"`, `\'`, `'`, `\\`, `\`).Replace(name)
		blocks[name] = strings.TrimSpace(string(src[at[0]:end]))
	}
	return blocks
}

type nodeFile struct {
	results map[string]result
	output  map[string]string
	loaded  bool
	cut     bool   // it did not finish within the limit
	text    string // what the file printed, for one that did not load
}

// parseNode reads the reporter's lines into one entry for each file.
func parseNode(data []byte, dir string, files []string) map[string]*nodeFile {
	found := map[string]*nodeFile{}
	for _, file := range files {
		found[file] = &nodeFile{results: map[string]result{}, output: map[string]string{}, loaded: true}
	}
	seen := map[string]int{}
	failedWhole := map[string]bool{}
	for _, line := range strings.Split(string(data), "\n") {
		var ev struct {
			Kind, File, Name, Text string
			Nesting                int
		}
		if json.Unmarshal([]byte(line), &ev) != nil {
			continue
		}
		file := filepath.ToSlash(ev.File)
		file = strings.TrimPrefix(file, filepath.ToSlash(dir)+"/")
		f := found[file]
		if f == nil {
			continue
		}
		switch {
		case ev.Kind == "output":
			f.text += ev.Text
		case ev.Nesting != 0:
		case strings.HasSuffix(filepath.ToSlash(ev.Name), path.Base(file)): // node reports the file itself
			if ev.Kind == "fail" {
				failedWhole[file] = true
				f.text += ev.Text
			}
		default:
			name := ev.Name
			if seen[file+"\x00"+name]++; seen[file+"\x00"+name] > 1 {
				name = fmt.Sprintf("%s (%d)", name, seen[file+"\x00"+name])
			}
			switch ev.Kind {
			case "skip":
				f.results[name] = skipped
			case "pass":
				f.results[name] = passed
			default:
				f.results[name], f.output[name] = failed, tail(ev.Text)
			}
		}
	}
	for file := range failedWhole {
		f := found[file]
		f.loaded = len(f.results) > 0
	}
	return found
}

// nodeSide runs the Node tests of one checkout.
type nodeSide struct {
	dir, bundles, reporter string
	limit                  time.Duration
}

// newNodeSide links the Node tools and builds the browser bundles from the
// checkout's own sources.
func newNodeSide(repo, dir, scratch string, limit time.Duration) (nodeSide, error) {
	s := nodeSide{dir: dir, limit: limit, reporter: filepath.Join(scratch, "reporter.mjs")}
	modules := filepath.Join(repo, "client", "runtime", "node_modules")
	if _, err := os.Stat(modules); err != nil {
		return s, fmt.Errorf("Node tests changed but %s is missing; run: cd client/runtime && npm ci", modules)
	}
	if err := os.WriteFile(s.reporter, reporter, 0o644); err != nil {
		return s, err
	}
	link := filepath.Join(dir, "client", "runtime", "node_modules")
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		return s, err
	}
	if err := linkTree(modules, link); err != nil {
		return s, err
	}
	cmd := exec.Command("go", "run", "./runtimetest/cmd/root")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GOWORK=off")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return s, fmt.Errorf("build the browser bundles: %w\n%s", err, tail(stderr.String()))
	}
	s.bundles = strings.TrimSpace(string(out))
	return s, nil
}

// linkTree copies a folder with hard links. A symbolic link would lead tools
// that resolve links out of the checkout.
func linkTree(from, to string) error {
	from, err := filepath.EvalSymlinks(from)
	if err != nil {
		return err
	}
	return filepath.WalkDir(from, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(from, p)
		if err != nil {
			return err
		}
		if d.IsDir() {
			return os.MkdirAll(filepath.Join(to, rel), 0o755)
		}
		if d.Type().IsRegular() && os.Link(p, filepath.Join(to, rel)) == nil {
			return nil
		}
		return copyPath(from, to, filepath.ToSlash(rel))
	})
}

// call runs files in one node --test, and reports whether the limit stopped it.
func (s nodeSide) call(files []string) (map[string]*nodeFile, bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), s.limit)
	defer cancel()
	args := []string{"--test", "--test-reporter=" + s.reporter, "--test-reporter-destination=stdout"}
	cmd := exec.CommandContext(ctx, "node", append(args, files...)...)
	killGroup(cmd)
	cmd.Dir = s.dir
	// Node's reporter would answer to a test runner above us.
	cmd.Env = slices.DeleteFunc(os.Environ(), func(e string) bool { return strings.HasPrefix(e, "NODE_TEST_CONTEXT=") })
	cmd.Env = append(cmd.Env, "GOWORK=off", "GOSX_BUILT_RUNTIME_ROOT="+s.bundles)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	if ctx.Err() != nil {
		return nil, true, nil
	}
	found := parseNode(stdout.Bytes(), s.dir, files)
	var exit *exec.ExitError
	if err != nil && (stdout.Len() == 0 || !errors.As(err, &exit) || exit.ExitCode() != 1) { // 1: a test failed
		return nil, false, fmt.Errorf("node --test did not run: %w\n%s", err, tail(stderr.String()))
	}
	return found, false, nil
}

// run gives a result for every file. When the files together reach the limit,
// each runs alone, and one that does not end counts as a failure.
func (s nodeSide) run(files []string) (map[string]*nodeFile, error) {
	results := map[string]*nodeFile{}
	var groups [][]string
	var together []string
	for _, file := range files {
		if _, err := os.Stat(filepath.Join(s.dir, filepath.FromSlash(file))); err != nil {
			continue
		}
		if slices.Contains(aloneNodeTests, file) {
			groups = append(groups, []string{file})
		} else {
			together = append(together, file)
		}
	}
	if len(together) > 0 {
		groups = append(groups, together)
	}
	for i := 0; i < len(groups); i++ {
		group := groups[i]
		found, cut, err := s.call(group)
		if err != nil {
			return nil, err
		}
		switch {
		case !cut:
			for file, f := range found {
				results[file] = f
			}
		case len(group) > 1:
			for _, file := range group {
				groups = append(groups, []string{file})
			}
		default:
			src, err := os.ReadFile(filepath.Join(s.dir, filepath.FromSlash(group[0])))
			if err != nil {
				return nil, err
			}
			f := &nodeFile{results: map[string]result{}, output: map[string]string{}, loaded: true, cut: true}
			for name := range nodeBlocks(src) {
				f.results[name], f.output[name] = failed, fmt.Sprintf("the file did not finish within %s", s.limit)
			}
			f.loaded = len(f.results) > 0
			f.text = fmt.Sprintf("the file did not finish within %s", s.limit)
			results[group[0]] = f
		}
	}
	return results, nil
}

// nodeRows keeps the tests the change adds or edits, plus any test whose result
// says something: it differs between the sides or fails with the change.
func nodeRows(file string, old, current []byte, before, after *nodeFile) []row {
	if !after.loaded {
		item := row{test: file, base: noBuild, change: failed, edited: true, output: tail(after.text)}
		if before.loaded {
			item.base = notRun
		}
		return []row{item}
	}
	oldBlocks, newBlocks := nodeBlocks(old), nodeBlocks(current)
	names := make([]string, 0, len(after.results))
	for name := range after.results {
		names = append(names, name)
	}
	for name := range before.results { // a test that only the base reports means it crashed with the change
		if _, ok := after.results[name]; !ok {
			if _, stillThere := newBlocks[name]; stillThere {
				names = append(names, name)
			}
		}
	}
	sort.Strings(names)
	var rows []row
	for _, name := range names {
		item := row{test: file + ": " + name, base: before.results[name], change: after.results[name],
			output: after.output[name], baseOutput: before.output[name]}
		if !before.loaded {
			item.base, item.baseOutput = noBuild, tail(before.text)
		}
		if item.base == "" {
			item.base = notRun
		}
		if item.change == "" {
			item.change = notRun
		}
		block, literal := newBlocks[name]
		item.edited = literal && block != oldBlocks[name]
		if item.edited || item.change == failed || item.change == notRun || (item.base == failed && item.change == passed) {
			rows = append(rows, item)
		}
	}
	return rows
}
