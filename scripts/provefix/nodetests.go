package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// nodeRunnable matches the folders `make test-js-node` runs.
func nodeRunnable(p string) bool {
	dir := path.Dir(p)
	return dir == "client/js" || dir == "scripts" || path.Dir(dir) == "client/runtime"
}

var (
	nodeDecl   = regexp.MustCompile(`(?m)^[ \t]*(?:test|it)(?:\.\w+)?\(\s*`)
	nodeName   = regexp.MustCompile("^(?:\"((?:[^\"\\\\\n]|\\\\.)*)\"|'((?:[^'\\\\\n]|\\\\.)*)'|`([^`$]*)`)")
	tapResult  = regexp.MustCompile(`^(ok|not ok) \d+ - (.*?)(?: # (SKIP|TODO)\b.*)?$`)
	tapUnquote = strings.NewReplacer(`\#`, "#", `\\`, `\`)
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

func parseTAP(data []byte, file string) (results map[string]result, loaded bool) {
	results, loaded = map[string]result{}, true
	seen := map[string]int{}
	for _, line := range strings.Split(string(data), "\n") {
		m := tapResult.FindStringSubmatch(strings.TrimRight(line, "\r"))
		if m == nil {
			continue // subtests are indented
		}
		name := tapUnquote.Replace(m[2])
		if strings.HasSuffix(name, path.Base(file)) {
			if m[1] == "not ok" {
				loaded = false // node reports the file itself when it cannot load
			}
			continue
		}
		if seen[name]++; seen[name] > 1 {
			name = fmt.Sprintf("%s (%d)", name, seen[name])
		}
		switch {
		case m[3] != "":
			results[name] = skipped
		case m[1] == "ok":
			results[name] = passed
		default:
			results[name] = failed
		}
	}
	return results, loaded
}

// nodeRows keeps the tests the change adds or edits, plus any test whose result
// says something: it differs between the sides or fails with the change.
func nodeRows(file string, old, current []byte, before, after map[string]result, baseLoaded, changeLoaded bool) []row {
	if !changeLoaded {
		return []row{{test: file, base: map[bool]result{true: notRun, false: noBuild}[baseLoaded], change: failed}}
	}
	oldBlocks, newBlocks := nodeBlocks(old), nodeBlocks(current)
	names := make([]string, 0, len(after))
	for name := range after {
		names = append(names, name)
	}
	for name := range before { // a test that only the base reports means it crashed with the change
		if _, ok := after[name]; !ok {
			if _, stillThere := newBlocks[name]; stillThere {
				names = append(names, name)
			}
		}
	}
	sort.Strings(names)
	var rows []row
	for _, name := range names {
		item := row{test: file + ": " + name, base: before[name], change: after[name]}
		if !baseLoaded {
			item.base = noBuild
		}
		if item.base == "" {
			item.base = notRun
		}
		if item.change == "" {
			item.change = notRun
		}
		block, literal := newBlocks[name]
		edited := literal && block != oldBlocks[name]
		if edited || item.change == failed || item.change == notRun || (item.base == failed && item.change == passed) {
			rows = append(rows, item)
		}
	}
	return rows
}

func proveNode(opts options, c change, s sides, files []string, r *report) error {
	modules := filepath.Join(c.repo, "client", "runtime", "node_modules")
	if _, err := os.Stat(modules); err != nil {
		return fmt.Errorf("Node tests changed but %s is missing; run: cd client/runtime && npm ci", modules)
	}
	roots := map[string]string{}
	for _, dir := range []string{s.baseDir, s.changeDir} {
		if err := os.Symlink(modules, filepath.Join(dir, "client", "runtime", "node_modules")); err != nil && !os.IsExist(err) {
			return err
		}
		// Each side builds its own bundles from its own sources.
		cmd := exec.Command("go", "run", "./runtimetest/cmd/root")
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "GOWORK=off")
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if err != nil {
			return fmt.Errorf("build the browser bundles for the %s side: %w\n%s", filepath.Base(dir), err, stderr.String())
		}
		roots[dir] = strings.TrimSpace(string(out))
	}
	test := func(dir, file string) (map[string]result, bool, error) {
		ctx, cancel := context.WithTimeout(context.Background(), opts.timeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, "node", "--test", "--test-reporter=tap", file)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "GOWORK=off", "GOSX_BUILT_RUNTIME_ROOT="+roots[dir])
		// Node's reporter would answer to a test runner above us.
		cmd.Env = slices.DeleteFunc(cmd.Env, func(e string) bool { return strings.HasPrefix(e, "NODE_TEST_CONTEXT=") })
		out, err := cmd.Output()
		if ctx.Err() != nil {
			return nil, false, fmt.Errorf("node --test %s: no result within %s", file, opts.timeout)
		}
		results, loaded := parseTAP(out, file)
		if err != nil && len(results) == 0 {
			loaded = false
		}
		return results, loaded, nil
	}
	sort.Strings(files)
	for _, file := range files {
		after, changeLoaded, err := test(s.changeDir, file)
		if err != nil {
			return err
		}
		before, baseLoaded, err := test(s.baseDir, file)
		if err != nil {
			return err
		}
		if !baseLoaded {
			r.notes = append(r.notes, fmt.Sprintf("`%s` does not load on the base.", file))
		}
		old, _ := c.before(file)
		current, _ := c.after(file)
		r.rows = append(r.rows, nodeRows(file, old, current, before, after, baseLoaded, changeLoaded)...)
	}
	return nil
}
