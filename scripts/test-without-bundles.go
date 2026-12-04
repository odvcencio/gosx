//go:build ignore

// test-without-bundles proves that Go tests read built runtime output, not
// committed bundles. It copies the working tree (tracked files plus new files
// that git does not ignore) to a scratch directory, deletes every committed
// bundle under client/js listed in client/runtime/bundle.lock.json and every
// client/js/bootstrap*.js file with its .gz, .br and .map sidecars, then runs
// `go test` on the given packages there. The scratch directory is always
// removed, and the source checkout is never changed. The copy is a fresh git
// repository, and the tests see GOSX_TEST_WITHOUT_BUNDLES=1; the one test that
// compares built output with the committed bundles skips itself then.
//
//	GOWORK=off go run scripts/test-without-bundles.go [-p N] [-timeout D] [-run RE] [-keep] pkg...
//
// Package arguments are directories relative to the repository root, such as
// ./server or ./cmd/gosx/... . A package directory that holds its own go.mod
// is tested as that module.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

var sidecar = regexp.MustCompile(`^bootstrap.*\.js(\.gz|\.br|\.map)?$`)

func main() {
	parallel := flag.Int("p", 4, "go test -p value")
	timeout := flag.String("timeout", "40m", "go test -timeout value")
	run := flag.String("run", "", "go test -run value")
	keep := flag.Bool("keep", false, "keep the scratch directory and print its path")
	flag.Parse()
	if flag.NArg() == 0 {
		fatal("usage: test-without-bundles [-p N] [-timeout D] [-run RE] [-keep] package...")
	}
	if err := execute(*parallel, *timeout, *run, *keep, flag.Args()); err != nil {
		fatal(err.Error())
	}
}

func fatal(msg string) {
	fmt.Fprintln(os.Stderr, "test-without-bundles:", msg)
	os.Exit(1)
}

func execute(parallel int, timeout, run string, keep bool, packages []string) error {
	root, err := os.Getwd()
	if err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(root, "client/runtime/bundle.lock.json")); err != nil {
		return fmt.Errorf("run from the repository root: %w", err)
	}
	scratch, err := os.MkdirTemp(os.Getenv("TMPDIR"), "gosx-no-bundles-")
	if err != nil {
		return err
	}
	if keep {
		fmt.Println("scratch directory:", scratch)
	} else {
		defer os.RemoveAll(scratch)
	}
	if err := copyTree(root, scratch); err != nil {
		return err
	}
	// Tests locate the repository root and read file history through git.
	if err := initRepo(scratch); err != nil {
		return err
	}
	removed, err := deleteOutputs(scratch)
	if err != nil {
		return err
	}
	if removed == 0 {
		return fmt.Errorf("removed no committed runtime output; check the source tree")
	}
	fmt.Printf("Deleted %d committed runtime output files in the scratch copy only\n", removed)
	failed := false
	for _, pkg := range packages {
		args := []string{"test", "-count=1", "-p", fmt.Sprint(parallel), "-timeout", timeout}
		if run != "" {
			args = append(args, "-run", run)
		}
		dir, target := scratch, pkg
		clean := strings.TrimSuffix(strings.TrimPrefix(pkg, "./"), "/...")
		if _, err := os.Stat(filepath.Join(scratch, clean, "go.mod")); err == nil {
			dir, target = filepath.Join(scratch, clean), "./..."
		}
		cmd := exec.Command("go", append(args, target)...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "GOWORK=off", "GOSX_TEST_WITHOUT_BUNDLES=1")
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		fmt.Printf("Runtime tests without committed bundles: %s\n", pkg)
		if err := cmd.Run(); err != nil {
			fmt.Fprintf(os.Stderr, "FAIL: %s: %v\n", pkg, err)
			failed = true
		}
	}
	if failed {
		return fmt.Errorf("tests failed with committed runtime output absent")
	}
	fmt.Println("PASS: tests use built runtime output with committed bundles absent")
	return nil
}

func copyTree(root, dst string) error {
	cmd := exec.Command("git", "ls-files", "-cz", "--others", "--exclude-standard")
	cmd.Dir = root
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("git ls-files: %w", err)
	}
	for _, name := range strings.Split(string(out), "\x00") {
		if name == "" {
			continue
		}
		info, err := os.Lstat(filepath.Join(root, name))
		if err != nil || info.IsDir() {
			continue // deleted in the working tree, or a submodule
		}
		target := filepath.Join(dst, name)
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			link, err := os.Readlink(filepath.Join(root, name))
			if err != nil {
				return err
			}
			if err := os.Symlink(link, target); err != nil {
				return err
			}
			continue
		}
		if err := copyFile(filepath.Join(root, name), target, info.Mode()); err != nil {
			return err
		}
	}
	return nil
}

// initRepo makes the scratch copy a git repository whose index and first
// commit hold the files as copied, before any bundle is deleted.
func initRepo(dir string) error {
	for _, args := range [][]string{
		{"init", "-q"},
		{"add", "-A"},
		{"-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
			"commit", "-q", "--no-verify", "-m", "scratch copy"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("git %s: %w\n%s", args[0], err, out)
		}
	}
	return nil
}

func copyFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode.Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func deleteOutputs(scratch string) (int, error) {
	data, err := os.ReadFile(filepath.Join(scratch, "client/runtime/bundle.lock.json"))
	if err != nil {
		return 0, err
	}
	var lock struct {
		Outputs []struct {
			Path string `json:"path"`
		} `json:"outputs"`
	}
	if err := json.Unmarshal(data, &lock); err != nil {
		return 0, err
	}
	removed := 0
	remove := func(path string) error {
		err := os.Remove(path)
		if err == nil {
			removed++
		} else if !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	for _, output := range lock.Outputs {
		// Delete only served bundles under client/js. chunks.json is bundler
		// input, and client/runtime/host/*.js are go:embed sources of the
		// client/runtime/host package: without them nothing compiles.
		if !strings.HasPrefix(output.Path, "client/js/") || strings.HasPrefix(output.Path, "client/js/bootstrap-src/") {
			continue
		}
		if err := remove(filepath.Join(scratch, filepath.FromSlash(output.Path))); err != nil {
			return removed, err
		}
	}
	entries, err := os.ReadDir(filepath.Join(scratch, "client/js"))
	if err != nil {
		return removed, err
	}
	for _, entry := range entries {
		if !entry.IsDir() && sidecar.MatchString(entry.Name()) {
			if err := remove(filepath.Join(scratch, "client/js", entry.Name())); err != nil {
				return removed, err
			}
		}
	}
	return removed, nil
}
