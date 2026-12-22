package main

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
)

// change is what differs between the base commit and the change.
type change struct {
	repo, base, head string // head is "" for the working tree
	paths            []string
}

func git(repo string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", append([]string{"-C", repo, "-c", "core.quotePath=false"}, args...)...)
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
	"internal/citest/", "internal/perfbrowserpin/"}

// product reports whether a change to the file can change what a user gets.
// go.mod and go.sum are left to the dependency gate.
func product(p string) bool {
	switch path.Base(p) {
	case "go.mod", "go.sum", "Makefile", "LICENSE", ".gitignore", ".gitattributes", ".editorconfig":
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
	if out, err := exec.Command("git", "init", "--quiet", dir).CombinedOutput(); err != nil {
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
	if errors.Is(err, fs.ErrNotExist) {
		return os.RemoveAll(dest)
	}
	if err != nil || info.IsDir() { // a nested repository stays as it is
		return err
	}
	if err := os.RemoveAll(dest); err != nil {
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
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dest, data, mode)
}
