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
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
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

	module, err := modulePath(tree)
	if err != nil {
		return none, err
	}
	in := input{Tag: tag, Module: module}
	if in.Rules, err = readTiers(filepath.Join(tree, "scripts", "pkgmap", "layers.txt")); err != nil {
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
	apidiff, err := buildAPIDiff(tmp, tree)
	if err != nil {
		return none, err
	}

	fmt.Fprintf(log, "apigate: comparing %s with %s\n", tag, tree)
	if err := compare(&in, root, tmp, tag, tree, apidiff); err != nil {
		return none, err
	}
	// A list that is behind a release still names changes since its own
	// baseline, and only those excuse an entry.
	if _, base, _ := parseAccepted(in.Accepted); base != "" && base != tag && newestTag([]string{base, tag}) == tag {
		before := in
		fmt.Fprintf(log, "apigate: %s is behind, comparing %s as well\n", acceptedFile, base)
		if err := compare(&before, root, tmp, base, tree, apidiff); err != nil {
			return none, fmt.Errorf("cannot compare with %s, the baseline of %s; fetch tags or correct that line: %w", base, acceptedFile, err)
		}
		in.Earlier = map[string]bool{}
		for _, line := range before.Lines {
			in.Earlier[line] = true
		}
	}
	return evaluate(in), nil
}

// compare fills in what changed between the release ref and tree.
func compare(in *input, root, tmp, ref, tree, apidiff string) error {
	dir, err := os.MkdirTemp(tmp, "release-")
	if err != nil {
		return err
	}
	old := filepath.Join(dir, "old")
	if err := os.Mkdir(old, 0o755); err != nil {
		return err
	}
	archive := filepath.Join(dir, "old.tar")
	if _, err := command(root, nil, "git", "archive", "--output="+archive, ref); err != nil {
		return err
	}
	if _, err := command(old, nil, "tar", "-xf", archive); err != nil {
		return err
	}
	if in.Old, err = scan(old); err != nil {
		return err
	}
	in.OldRules = nil
	if rules := filepath.Join(old, "scripts", "pkgmap", "layers.txt"); exists(rules) {
		if in.OldRules, err = readTiers(rules); err != nil {
			return err
		}
	}

	builds := map[string]int{}
	if err := incompatibleChanges(dir, apidiff, old, tree, "", builds); err != nil {
		return err
	}
	// A nested module is a module of its own to Go, so apidiff needs one run
	// for each that holds a stable package.
	nested := map[string]bool{}
	for pkg, p := range in.Old {
		if p.module != "" && !p.ignored && in.tier(pkg) == "stable" {
			nested[p.module] = true
		}
	}
	for m := range nested {
		// Without its go.mod, the folder is gone or part of the root module now.
		// Either way there is nothing to compare the old module with.
		if !exists(filepath.Join(tree, m, "go.mod")) {
			builds["- package "+in.Module+"/"+m+": module removed"] = 3
			continue
		}
		sub, err := os.MkdirTemp(dir, "nested-")
		if err != nil {
			return err
		}
		if err := incompatibleChanges(sub, apidiff, filepath.Join(old, m), filepath.Join(tree, m), m, builds); err != nil {
			return err
		}
	}

	var lines []string
	in.Builds = map[string]string{}
	for line, seen := range builds {
		lines = append(lines, line)
		if seen != 3 {
			in.Builds[line] = []string{"Linux", "js/wasm"}[seen-1]
		}
	}
	lines = append(lines, shapeChanges(in.Module, in.Old, in.New, lines)...)
	lines = append(lines, demotions(*in)...)
	// The lines come from maps, so their order has to be fixed here.
	sort.Strings(lines)
	in.Lines = lines
	return nil
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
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

// apidiff pairs the types it meets first, and it walks two maps to meet them, so
// its lines differ from run to run. In the copy built here both loops are
// sorted, with what did not change first, so that a type pairs with itself.
var sortedLoops = strings.NewReplacer(
	"for name, oldo := range old {", "for _, name := range inOrder(old, new) {\n\t\toldo := old[name]",
	"for name, oldMethod := range oldMethodSet {", "for _, name := range inOrder(oldMethodSet, newMethodSet) {\n\t\toldMethod := oldMethodSet[name]",
)

const inOrder = `package apidiff

import (
	"go/types"
	"sort"
)

func inOrder(old, new map[string]types.Object) []string {
	changed := map[string]bool{}
	var names []string
	for name, o := range old {
		n := new[name]
		changed[name] = n == nil || types.TypeString(o.Type(), nil) != types.TypeString(n.Type(), nil)
		names = append(names, name)
	}
	sort.Slice(names, func(i, j int) bool {
		if a, b := changed[names[i]], changed[names[j]]; a != b {
			return b
		}
		return names[i] < names[j]
	})
	return names
}
`

// buildAPIDiff builds the pinned apidiff in tmp.
func buildAPIDiff(tmp, tree string) (string, error) {
	// The tool must be built with the toolchain that the tree asks for, or it
	// cannot load the tree. Outside the module, Go would pick an older one.
	toolchain, err := command(tree, nil, "go", "env", "GOVERSION")
	if err != nil {
		return "", err
	}
	// Build the tool for this machine first: GOOS below is for the packages it
	// loads, not for the tool.
	env := []string{"GOOS=", "GOARCH=", "GOTOOLCHAIN=" + strings.TrimSpace(string(toolchain))}
	const module = "golang.org/x/exp@" + apidiffVersion
	if _, err := command(tmp, env, "go", "mod", "download", module); err != nil {
		return "", err
	}
	cache, err := command(tmp, env, "go", "env", "GOMODCACHE")
	if err != nil {
		return "", err
	}
	src := filepath.Join(tmp, "exp")
	if err := os.CopyFS(src, os.DirFS(filepath.Join(strings.TrimSpace(string(cache)), module))); err != nil {
		return "", err
	}
	name := filepath.Join(src, "apidiff", "compatibility.go")
	code, err := os.ReadFile(name)
	if err != nil {
		return "", err
	}
	sorted := sortedLoops.Replace(string(code))
	if strings.Count(sorted, "range inOrder(") != 2 {
		return "", errors.New("apidiff has changed: correct sortedLoops for " + apidiffVersion)
	}
	if err := errors.Join(os.WriteFile(name, []byte(sorted), 0o644), os.WriteFile(filepath.Join(src, "apidiff", "inorder.go"), []byte(inOrder), 0o644)); err != nil {
		return "", err
	}
	bin := filepath.Join(tmp, "apidiff")
	_, err = command(src, env, "go", "build", "-trimpath", "-o", bin, "./cmd/apidiff")
	return bin, err
}

// apidiff names one of the interfaces that a type lost, and not the same one on
// every run.
var lostInterface = regexp.MustCompile(`(: no longer implements ).*`)

// incompatibleChanges adds the lines `apidiff -m -incompatible` prints for one
// module, with a bit for each platform that prints them. nested is the folder of
// a nested module; its lines are rewritten to name packages from the root.
func incompatibleChanges(tmp, apidiff, old, tree, nested string, lines map[string]int) error {
	for i, platform := range platforms {
		env := append([]string{"CGO_ENABLED=0"}, platform...)
		var exports []string
		for j, dir := range []string{old, tree} {
			module, err := modulePath(dir)
			if err != nil {
				return err
			}
			export := filepath.Join(tmp, fmt.Sprintf("%d-%d.export", i, j))
			if _, err := command(dir, env, apidiff, "-m", "-w", export, module); err != nil {
				side := "the release tag"
				if j == 1 {
					side = "the tree under check"
				}
				return fmt.Errorf("cannot load %s of %s for %s; fix the build errors first: %w", module, side, strings.Join(platform, " "), err)
			}
			exports = append(exports, export)
		}
		found, err := diff(tmp, env, apidiff, exports)
		if err != nil {
			return err
		}
		for _, line := range found {
			rest := strings.TrimPrefix(line, "- ")
			if nested != "" && !strings.HasPrefix(rest, "package ") {
				if sub, ok := strings.CutPrefix(rest, "./"); ok {
					line = "- ./" + nested + "/" + sub
				} else {
					line = "- ./" + nested + "." + rest
				}
			}
			lines[line] |= 1 << i
		}
	}
	return nil
}

// diff returns the incompatible changes between two exports.
func diff(tmp string, env []string, apidiff string, exports []string) ([]string, error) {
	out, err := command(tmp, env, apidiff, "-m", "-incompatible", "-allow-internal", exports[0], exports[1])
	var lines []string
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "- ") {
			lines = append(lines, lostInterface.ReplaceAllString(line, "${1}some interfaces"))
		}
	}
	slices.Sort(lines)
	return lines, err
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
