package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// sides holds where each side runs. For a change to Go code only, both sides run
// in the repository and the base uses go test -overlay. Otherwise each side is
// a copy in a temporary folder, so that files tests read at run time, and the
// browser bundles built from source, match that side.
type sides struct {
	baseDir, changeDir string
	overlay            map[string]string // real path -> replacement ("" removes it); nil in copies
	scratch            string
}

func prove(opts options) (report, error) {
	c, err := loadChange(opts)
	if err != nil {
		return report{}, err
	}
	r := report{base: c.base, head: c.head}
	scratch, err := os.MkdirTemp("", "provefix-")
	if err != nil {
		return r, err
	}
	defer os.RemoveAll(scratch)

	var goFiles, nodeFiles []string
	for _, p := range c.paths {
		_, present := c.after(p)
		switch {
		case strings.HasSuffix(p, "_test.go") && present:
			goFiles = append(goFiles, p)
		case isNodeTest(p) && present:
			if nodeRunnable(p) {
				nodeFiles = append(nodeFiles, p)
			} else {
				r.notes = append(r.notes, fmt.Sprintf("Not run: `%s` is outside the folders `make test-js-node` runs.", p))
			}
		}
	}
	goFiles = append(goFiles, c.testsForData()...)
	if len(goFiles) == 0 && len(nodeFiles) == 0 {
		return r, nil
	}

	var s sides
	if len(nodeFiles) == 0 && c.head == "" && c.goOnly() {
		s, err = overlaySides(c, scratch)
	} else {
		s, err = copiedSides(c, scratch)
	}
	if err != nil {
		return r, err
	}
	if len(goFiles) > 0 {
		if err := proveGo(opts, c, s, goFiles, &r); err != nil {
			return r, err
		}
	}
	if len(nodeFiles) > 0 {
		if err := proveNode(opts, c, s, nodeFiles, &r); err != nil {
			return r, err
		}
	}
	return r, nil
}

func overlaySides(c change, scratch string) (sides, error) {
	s := sides{baseDir: c.repo, changeDir: c.repo, overlay: map[string]string{}, scratch: scratch}
	for i, p := range c.paths {
		if testSide(p) {
			continue
		}
		real := filepath.Join(c.repo, filepath.FromSlash(p))
		data, ok := c.before(p)
		if !ok {
			s.overlay[real] = "" // added by the change
			continue
		}
		old := filepath.Join(scratch, "base", fmt.Sprint(i), filepath.Base(real))
		if err := writeFile(old, data, 0o644); err != nil {
			return s, err
		}
		s.overlay[real] = old
	}
	return s, nil
}

func copiedSides(c change, scratch string) (sides, error) {
	s := sides{baseDir: filepath.Join(scratch, "base"), changeDir: filepath.Join(scratch, "change"), scratch: scratch}
	if err := writeTree(c.repo, c.head, s.changeDir); err != nil {
		return s, err
	}
	if err := writeTree(c.repo, c.base, s.baseDir); err != nil {
		return s, err
	}
	for _, p := range c.paths {
		if !testSide(p) {
			continue
		}
		dest := filepath.Join(s.baseDir, filepath.FromSlash(p))
		if data, ok := c.after(p); ok {
			if err := writeFile(dest, data, 0o644); err != nil {
				return s, err
			}
		} else if err := os.RemoveAll(dest); err != nil {
			return s, err
		}
	}
	// Some tests ask git for the tracked files, so give each copy an index.
	for _, dir := range []string{s.baseDir, s.changeDir} {
		for _, args := range [][]string{{"init", "-q"}, {"add", "-A"}} {
			if out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
				return s, fmt.Errorf("git %v in the copy: %w: %s", args, err, out)
			}
		}
	}
	return s, nil
}

// overlayFile writes the -overlay file for the base run, or "" for copies.
func (s sides) overlayFile() (string, error) {
	if s.overlay == nil {
		return "", nil
	}
	data, err := json.Marshal(map[string]any{"Replace": s.overlay})
	if err != nil {
		return "", err
	}
	name := filepath.Join(s.scratch, "overlay.json")
	return name, os.WriteFile(name, data, 0o644)
}
