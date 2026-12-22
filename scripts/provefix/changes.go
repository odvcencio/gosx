package main

import (
	"archive/tar"
	"bytes"
	"errors"
	"fmt"
	"io"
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

// after returns a file as the change has it.
func (c change) after(p string) ([]byte, bool) {
	if c.head == "" {
		data, err := os.ReadFile(filepath.Join(c.repo, filepath.FromSlash(p)))
		return data, err == nil
	}
	data, err := git(c.repo, "show", c.head+":"+p)
	return data, err == nil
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

// goOnly reports whether go test -overlay can put every non-test change back.
// Tests that read other files at run time would still see the new ones.
func (c change) goOnly() bool {
	for _, p := range c.paths {
		if testSide(p) || strings.HasSuffix(p, ".md") || strings.HasPrefix(p, ".github/") {
			continue
		}
		switch {
		case strings.HasSuffix(p, ".go"), path.Base(p) == "go.mod", path.Base(p) == "go.sum":
		default:
			return false
		}
	}
	return true
}

// writeTree copies the files of a commit, or of the working tree, into dir.
func writeTree(repo, ref, dir string) error {
	if ref == "" {
		list, err := git(repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
		if err != nil {
			return err
		}
		for _, p := range nulList(list) {
			source := filepath.Join(repo, filepath.FromSlash(p))
			info, err := os.Lstat(source)
			if errors.Is(err, fs.ErrNotExist) || (err == nil && info.IsDir()) {
				continue // deleted in the working tree, or a nested repository
			}
			if err != nil {
				return err
			}
			if info.Mode()&fs.ModeSymlink != 0 {
				target, err := os.Readlink(source)
				if err != nil {
					return err
				}
				if err := symlink(target, filepath.Join(dir, filepath.FromSlash(p))); err != nil {
					return err
				}
				continue
			}
			data, err := os.ReadFile(source)
			if err != nil {
				return err
			}
			if err := writeFile(filepath.Join(dir, filepath.FromSlash(p)), data, info.Mode().Perm()); err != nil {
				return err
			}
		}
		return nil
	}
	archive, err := git(repo, "archive", "--format=tar", ref)
	if err != nil {
		return err
	}
	reader := tar.NewReader(bytes.NewReader(archive))
	for {
		header, err := reader.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if !filepath.IsLocal(header.Name) {
			continue
		}
		dest := filepath.Join(dir, filepath.FromSlash(header.Name))
		switch header.Typeflag {
		case tar.TypeSymlink:
			if err := symlink(header.Linkname, dest); err != nil {
				return err
			}
		case tar.TypeReg:
			data, err := io.ReadAll(reader)
			if err != nil {
				return err
			}
			if err := writeFile(dest, data, fs.FileMode(header.Mode).Perm()); err != nil {
				return err
			}
		}
	}
}

func symlink(target, dest string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	return os.Symlink(target, dest)
}

func writeFile(dest string, data []byte, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dest, data, mode)
}
