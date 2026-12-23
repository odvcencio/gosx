package main

import (
	"bytes"
	"errors"
	"fmt"
	"go/scanner"
	"go/token"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// change is what differs between the base commit and the change.
type change struct {
	repo, base, head string // head is "" for the working tree
	paths            []string
}

func git(repo string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", append([]string{"-C", repo, "-c", "core.quotePath=false", "-c", "core.hooksPath=" + os.DevNull}, args...)...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return out, nil
}

func nulList(data []byte) []string {
	var list []string
	for _, s := range strings.Split(string(data), "\x00") {
		if s != "" {
			list = append(list, s)
		}
	}
	return list
}

func loadChange(opts options) (change, error) {
	root, err := git(opts.repo, "rev-parse", "--show-toplevel")
	if err != nil {
		return change{}, err
	}
	c := change{repo: strings.TrimSpace(string(root)), head: opts.head}
	head := opts.head
	if head == "" {
		head = "HEAD"
	}
	base, err := git(c.repo, "merge-base", opts.base, head)
	if err != nil {
		return c, fmt.Errorf("find the merge base (is %s fetched?): %w", opts.base, err)
	}
	c.base = strings.TrimSpace(string(base))
	args := []string{"diff", "--name-only", "-z", "--no-renames", c.base}
	if opts.head != "" {
		args = append(args, opts.head)
	}
	diff, err := git(c.repo, append(args, "--")...)
	if err != nil {
		return c, err
	}
	c.paths = nulList(diff)
	if opts.head == "" {
		untracked, err := git(c.repo, "ls-files", "-z", "--others", "--exclude-standard")
		if err != nil {
			return c, err
		}
		c.paths = append(c.paths, nulList(untracked)...)
	}
	return c, nil
}

// onlyComments reports whether a Go file differs from the base in comments and
// layout alone. Lines such as //go:build are code.
func (c change) onlyComments(p string) bool {
	if !strings.HasSuffix(p, ".go") {
		return false
	}
	old, ok := c.before(p)
	if !ok {
		return false
	}
	var current []byte
	var err error
	if c.head == "" {
		current, err = os.ReadFile(filepath.Join(c.repo, filepath.FromSlash(p)))
	} else {
		current, err = git(c.repo, "show", c.head+":"+p)
	}
	return err == nil && slices.Equal(tokens(old), tokens(current))
}

func tokens(src []byte) []string {
	var s scanner.Scanner
	fset := token.NewFileSet()
	s.Init(fset.AddFile("", fset.Base(), len(src)), src, nil, scanner.ScanComments)
	var list []string
	for {
		_, tok, text := s.Scan()
		switch {
		case tok == token.EOF:
			return list
		case tok == token.COMMENT && !strings.HasPrefix(text, "//go:") && !strings.HasPrefix(text, "//export ") && !strings.HasPrefix(text, "// +build"):
		case tok == token.SEMICOLON: // the scanner adds them at line ends
		default:
			list = append(list, tok.String()+text)
		}
	}
}

// changesProduct reports whether any changed file can change what a user gets.
// A change of comments alone does not, unless it comes with tests to judge.
func (c change) changesProduct() bool {
	tests := slices.ContainsFunc(c.paths, testSide)
	return slices.ContainsFunc(c.paths, func(p string) bool { return product(p) && (tests || !c.onlyComments(p)) })
}

// before returns a file as the base has it.
func (c change) before(p string) ([]byte, bool) {
	data, err := git(c.repo, "show", c.base+":"+p)
	return data, err == nil
}

// testSide reports whether a file belongs to the tests. The base run keeps the
// change's version of these files and the base version of everything else.
func testSide(p string) bool {
	name := path.Base(p)
	switch {
	case strings.HasSuffix(name, "_test.go"), strings.Contains("/"+p, "/testdata/"), isNodeTest(p):
		return true
	case path.Dir(p) == "client/js": // harnesses and fakes; product sources are in subfolders
		return isScript(name)
	}
	return false
}

var toolFolders = []string{".github/", "docs/", "scripts/", "e2e/", "internal/repohygiene/", "internal/ciscope/",
	"internal/citest/", "internal/perfbrowserpin/", "perf/budgets/", "examples/gosx-docs/app/docs/"}

// product reports whether a change to the file can change what a user gets.
// Module and package files are left to the dependency gate.
func product(p string) bool {
	switch name := path.Base(p); {
	case name == "go.mod", name == "go.sum", name == "package.json", name == "package-lock.json", name == "pnpm-lock.yaml",
		name == "Makefile", name == "LICENSE", name == ".gitignore", name == ".gitattributes", name == ".editorconfig",
		strings.HasPrefix(name, "tsconfig") && strings.HasSuffix(name, ".json"):
		return false
	}
	for _, folder := range toolFolders {
		if strings.HasPrefix(p, folder) {
			return false
		}
	}
	return !testSide(p) && !strings.HasSuffix(p, ".md")
}

func isScript(name string) bool {
	switch path.Ext(name) {
	case ".ts", ".mts", ".js", ".mjs":
		return true
	}
	return false
}

func isNodeTest(p string) bool {
	name := path.Base(p)
	return isScript(name) && strings.HasSuffix(strings.TrimSuffix(name, path.Ext(name)), ".test")
}

// checkouts are two real repositories in a temporary folder that share the
// objects of the repository, so that tests can run git and the go command and
// read any file, and see only their own side.
type checkouts struct{ base, change string }

func (c change) checkout(scratch string) (checkouts, error) {
	co := checkouts{base: filepath.Join(scratch, "base"), change: filepath.Join(scratch, "change")}
	head := c.head
	if head == "" {
		head = "HEAD"
	}
	sha, err := git(c.repo, "rev-parse", head+"^{commit}")
	if err != nil {
		return co, err
	}
	for dir, commit := range map[string]string{co.base: c.base, co.change: strings.TrimSpace(string(sha))} {
		if err := c.share(dir, commit); err != nil {
			return co, err
		}
	}
	if c.head != "" {
		return co, nil
	}
	for _, p := range c.paths {
		if err := copyPath(c.repo, co.change, p); err != nil {
			return co, err
		}
	}
	return co, commitAll(co.change, "the working tree")
}

// share makes dir a repository that reads the objects of c.repo, with commit
// checked out. git clone would copy every object of a shallow repository, so
// it sets the link up itself.
func (c change) share(dir, commit string) error {
	out, err := git(c.repo, "rev-parse", "--git-common-dir")
	if err != nil {
		return err
	}
	common := strings.TrimSpace(string(out))
	if !filepath.IsAbs(common) {
		common = filepath.Join(c.repo, common)
	}
	refs, err := git(c.repo, "for-each-ref", "--format=%(objectname) %(refname)", "refs/tags")
	if err != nil {
		return err
	}
	format, err := git(c.repo, "rev-parse", "--show-object-format")
	if err != nil {
		return err
	}
	init := exec.Command("git", "-c", "core.hooksPath="+os.DevNull, "init", "--quiet", dir)
	init.Env = append(os.Environ(), "GIT_DEFAULT_REF_FORMAT=files", "GIT_DEFAULT_HASH="+strings.TrimSpace(string(format)))
	if out, err := init.CombinedOutput(); err != nil {
		return fmt.Errorf("git init: %w: %s", err, out)
	}
	files := map[string]string{
		"objects/info/alternates": filepath.Join(common, "objects") + "\n",
		"packed-refs":             string(refs),
		// The link to the Node tools is not part of either side.
		"info/exclude": "node_modules\n",
	}
	if shallow, err := os.ReadFile(filepath.Join(common, "shallow")); err == nil {
		files["shallow"] = string(shallow)
	}
	for name, text := range files {
		if err := writeFile(filepath.Join(dir, ".git", filepath.FromSlash(name)), []byte(text), 0o644); err != nil {
			return err
		}
	}
	if _, err := git(dir, "checkout", "--quiet", "--detach", commit); err != nil {
		return err
	}
	missing, err := git(dir, "status", "--porcelain")
	if err != nil {
		return err
	}
	if len(missing) > 0 {
		return fmt.Errorf("files are missing from a checkout of %s, as in a partial clone; run this in a full clone", short(commit))
	}
	_, err = git(dir, "update-ref", "refs/remotes/origin/main", c.base)
	return err
}

// addTests gives the base checkout the change's version of the test files, as a
// commit on top of the base commit.
func (c change) addTests(co checkouts) error {
	for _, p := range c.paths {
		if testSide(p) {
			if err := copyPath(co.change, co.base, p); err != nil {
				return err
			}
		}
	}
	return commitAll(co.base, "the tests of the change")
}

func commitAll(dir, message string) error {
	if _, err := git(dir, "add", "-A"); err != nil {
		return err
	}
	_, err := git(dir, "-c", "user.name=provefix", "-c", "user.email=provefix@example.invalid", "-c", "commit.gpgsign=false",
		"-c", "core.hooksPath="+os.DevNull, "commit", "--quiet", "--no-verify", "--allow-empty", "-m", message)
	return err
}

// copyPath makes a file in one folder the same as in another: content, mode,
// link, or absence.
func copyPath(from, to, p string) error {
	source, dest := filepath.Join(from, filepath.FromSlash(p)), filepath.Join(to, filepath.FromSlash(p))
	info, err := os.Lstat(source)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		if err := os.RemoveAll(dest); !errors.Is(err, syscall.ENOTDIR) { // a file stands where the folder was
			return err
		}
		return nil
	}
	if err != nil || info.IsDir() { // a nested repository stays as it is
		return err
	}
	if err := os.RemoveAll(dest); err != nil && !errors.Is(err, syscall.ENOTDIR) { // writeFile clears the way
		return err
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		target, err := os.Readlink(source)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return err
		}
		return os.Symlink(target, dest)
	}
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	return writeFile(dest, data, info.Mode().Perm())
}

func writeFile(dest string, data []byte, mode fs.FileMode) error {
	// A file may stand where a folder has to be.
	for dir := filepath.Dir(dest); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		if info, err := os.Lstat(dir); err == nil && info.Mode().IsRegular() {
			if err := os.Remove(dir); err != nil {
				return err
			}
		}
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dest, data, mode)
}
