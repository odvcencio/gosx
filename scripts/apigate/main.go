// Command apigate compares the exported Go API of this module with the latest
// stable release tag and fails on changes that nobody has explained.
//
// Tiers come from scripts/pkgmap/layers.txt. In a stable package, every
// incompatible change needs a line in .github/api-breaks.txt and a mention in
// the unreleased part of CHANGELOG.md, and every new exported symbol needs a doc
// comment. Incompatible changes in experimental packages are printed for the
// pull request and do not fail. internal-use packages are ignored.
//
//	go run ./scripts/apigate                  # check the working tree
//	go run ./scripts/apigate -new <folder>    # check another copy of the tree
//
// The baseline needs full git history and tags.
package main

import (
	"bytes"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// apidiffVersion is pinned so that a new release of the tool cannot change the
// result of an unrelated pull request.
const apidiffVersion = "v0.0.0-20260811152304-ee035b5b010f"

// platforms are compared separately: each sees only its own build-tagged files.
// Both are fixed, so the result does not depend on the machine that runs this.
var platforms = [][]string{
	{"GOOS=linux", "GOARCH=amd64"},
	{"GOOS=js", "GOARCH=wasm"},
}

func main() {
	root := flag.String("root", ".", "git checkout that holds the release tags")
	tree := flag.String("new", "", "tree to check (default: -root)")
	flag.Parse()
	if *tree == "" {
		*tree = *root
	}
	res, err := run(*root, *tree, os.Stderr)
	if err != nil {
		fmt.Fprintln(os.Stderr, "apigate:", err)
		os.Exit(1)
	}
	report := res.String()
	fmt.Print(report)
	if summary := os.Getenv("GITHUB_STEP_SUMMARY"); summary != "" {
		if f, err := os.OpenFile(summary, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); err == nil {
			fmt.Fprintf(f, "### Exported API\n\n%s", report)
			f.Close()
		}
	}
	if len(res.Failures) > 0 {
		os.Exit(1)
	}
}

func run(root, tree string, log io.Writer) (result, error) {
	var none result
	root, err := filepath.Abs(root)
	if err != nil {
		return none, err
	}
	tree, err = filepath.Abs(tree)
	if err != nil {
		return none, err
	}
	tag, err := latestTag(root)
	if err != nil {
		return none, err
	}
	tmp, err := os.MkdirTemp("", "apigate-")
	if err != nil {
		return none, err
	}
	defer os.RemoveAll(tmp)

	old := filepath.Join(tmp, "old")
	if err := os.Mkdir(old, 0o755); err != nil {
		return none, err
	}
	archive := filepath.Join(tmp, "old.tar")
	if _, err := command(root, nil, "git", "archive", "--output="+archive, tag); err != nil {
		return none, err
	}
	if _, err := command(old, nil, "tar", "-xf", archive); err != nil {
		return none, err
	}

	fmt.Fprintf(log, "apigate: comparing %s with %s\n", tag, tree)
	lines, err := incompatibleChanges(tmp, old, tree)
	if err != nil {
		return none, err
	}

	in := input{Tag: tag, Lines: lines}
	if in.Module, err = modulePath(tree); err != nil {
		return none, err
	}
	if in.Rules, err = readTiers(filepath.Join(tree, "scripts", "pkgmap", "layers.txt")); err != nil {
		return none, err
	}
	if in.Old, err = scan(old); err != nil {
		return none, err
	}
	if in.New, err = scan(tree); err != nil {
		return none, err
	}
	if in.Accepted, err = os.ReadFile(filepath.Join(tree, acceptedFile)); err != nil {
		return none, err
	}
	if in.Changelog, err = os.ReadFile(filepath.Join(tree, "CHANGELOG.md")); err != nil {
		return none, err
	}
	return evaluate(in), nil
}

var stableTag = regexp.MustCompile(`^v(\d+)\.(\d+)\.(\d+)$`)

// latestTag returns the newest release tag that HEAD contains. A tag made after
// a branch forked is not its baseline, or the branch would seem to remove
// everything added since.
func latestTag(root string) (string, error) {
	out, err := command(root, nil, "git", "tag", "--merged", "HEAD")
	if err != nil {
		return "", err
	}
	best := newestTag(strings.Fields(string(out)))
	if best == "" {
		return "", fmt.Errorf("no vX.Y.Z tag in the history of HEAD; fetch full history and tags (in CI: actions/checkout with fetch-depth: 0)")
	}
	return best, nil
}

func newestTag(tags []string) string {
	best, bestN := "", [3]int{}
	for _, t := range tags {
		m := stableTag.FindStringSubmatch(t)
		if m == nil {
			continue
		}
		var n [3]int
		for i := range n {
			n[i], _ = strconv.Atoi(m[i+1])
		}
		if best == "" || less(bestN, n) {
			best, bestN = t, n
		}
	}
	return best
}

func less(a, b [3]int) bool {
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

// incompatibleChanges returns the lines `apidiff -m -incompatible` prints for
// any platform, without repeats.
func incompatibleChanges(tmp, old, tree string) ([]string, error) {
	// The tool must be built with the toolchain that the tree asks for, or it
	// cannot load the tree. Outside the module, Go would pick an older one.
	toolchain, err := command(tree, nil, "go", "env", "GOVERSION")
	if err != nil {
		return nil, err
	}
	// Build the tool for this machine first: GOOS below is for the packages it
	// loads, not for the tool.
	bin := filepath.Join(tmp, "bin")
	if _, err := command(tmp, []string{"GOBIN=" + bin, "GOOS=", "GOARCH=", "GOTOOLCHAIN=" + strings.TrimSpace(string(toolchain))}, "go", "install", "golang.org/x/exp/cmd/apidiff@"+apidiffVersion); err != nil {
		return nil, err
	}
	apidiff := filepath.Join(bin, "apidiff")
	var lines []string
	seen := map[string]bool{}
	for i, platform := range platforms {
		env := append([]string{"CGO_ENABLED=0"}, platform...)
		var exports []string
		for j, dir := range []string{old, tree} {
			module, err := modulePath(dir)
			if err != nil {
				return nil, err
			}
			export := filepath.Join(tmp, fmt.Sprintf("%d-%d.export", i, j))
			if _, err := command(dir, env, apidiff, "-m", "-w", export, module); err != nil {
				side := "the release tag"
				if dir == tree {
					side = "the tree under check"
				}
				return nil, fmt.Errorf("cannot load %s for %s; fix the build errors first: %w", side, strings.Join(platform, " "), err)
			}
			exports = append(exports, export)
		}
		out, err := command(tmp, env, apidiff, "-m", "-incompatible", exports[0], exports[1])
		if err != nil {
			return nil, err
		}
		for _, line := range strings.Split(string(out), "\n") {
			if strings.HasPrefix(line, "- ") && !seen[line] {
				seen[line] = true
				lines = append(lines, line)
			}
		}
	}
	return lines, nil
}

func modulePath(dir string) (string, error) {
	data, err := os.ReadFile(filepath.Join(dir, "go.mod"))
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(data), "\n") {
		if f := strings.Fields(line); len(f) == 2 && f[0] == "module" {
			return f[1], nil
		}
	}
	return "", fmt.Errorf("no module line in %s/go.mod", dir)
}

// command runs a Go or git command with GOWORK off and returns its output.
func command(dir string, env []string, name string, args ...string) ([]byte, error) {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), append([]string{"GOWORK=off", "GOFLAGS="}, env...)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		var msg []string
		for _, line := range strings.Split(stderr.String(), "\n") {
			if line != "" && !strings.HasPrefix(line, "Ignoring internal package") {
				msg = append(msg, line)
			}
		}
		return nil, fmt.Errorf("%s %s: %w\n%s", filepath.Base(name), strings.Join(args, " "), err, strings.Join(msg, "\n"))
	}
	return stdout.Bytes(), nil
}
