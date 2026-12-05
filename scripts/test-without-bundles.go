//go:build ignore

// test-without-bundles proves that Go tests read built runtime output and that
// no bundle is committed. It copies the working tree (tracked files plus new
// files that git does not ignore) to a scratch directory and fails if the copy
// holds any file under client/js that bundle.lock.json lists, or any
// client/js/bootstrap*.js file with its .gz, .br and .map sidecars. Then it
// runs `go test` on the given packages there. The scratch directory is always
// removed, and the source checkout is never changed. The copy is a fresh git
// repository, so tests that read file history see the same tree they run in.
// The tests see GOSX_TEST_WITHOUT_BUNDLES=1.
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
	found, err := findBundles(scratch)
	if err != nil {
		return err
	}
	if len(found) > 0 {
		return fmt.Errorf("bundle files are present, but the CLI compiles them and none may be committed: %s", strings.Join(found, ", "))
	}
	fmt.Println("No bundle, source map or compressed sidecar is present under client/js")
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

// findBundles lists bundle files the lock names, and bootstrap*.js files with
// their sidecars, that exist under client/js.
func findBundles(scratch string) ([]string, error) {
	data, err := os.ReadFile(filepath.Join(scratch, "client/runtime/bundle.lock.json"))
	if err != nil {
		return nil, err
	}
	var lock struct {
		Outputs []struct {
			Path string `json:"path"`
		} `json:"outputs"`
	}
	if err := json.Unmarshal(data, &lock); err != nil {
		return nil, err
	}
	var found []string
	for _, output := range lock.Outputs {
		// Only served bundles under client/js count. chunks.json is bundler
		// input, and client/runtime/host/*.js are go:embed sources of the
		// client/runtime/host package: without them nothing compiles.
		if !strings.HasPrefix(output.Path, "client/js/") || strings.HasPrefix(output.Path, "client/js/bootstrap-src/") {
			continue
		}
		if _, err := os.Lstat(filepath.Join(scratch, filepath.FromSlash(output.Path))); err == nil {
			found = append(found, output.Path)
		}
	}
	entries, err := os.ReadDir(filepath.Join(scratch, "client/js"))
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if !entry.IsDir() && sidecar.MatchString(entry.Name()) {
			found = append(found, "client/js/"+entry.Name())
		}
	}
	return found, nil
}
