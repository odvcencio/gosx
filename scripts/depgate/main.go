// Command depgate checks the dependencies of every Go module in the repository.
//
//	go run ./scripts/depgate -base origin/main   # pull request
//	go run ./scripts/depgate -scheduled          # scheduled run
//
// It checks that each go.mod is tidy, verified, on the same toolchain, and that
// each direct dependency has a reason in scripts/depgate/dependencies.txt. It
// then runs a pinned govulncheck. A pull request fails only for vulnerabilities
// it adds to what the base commit already reaches, so a newly published one
// cannot block unrelated work. The scheduled run fails for every reachable
// vulnerability that has a fix.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

const (
	govulncheck = "golang.org/x/vuln/cmd/govulncheck@v1.11.0"
	listPath    = "scripts/depgate/dependencies.txt"
)

// module is what `go mod edit -json` says about one go.mod.
type module struct {
	Module    struct{ Path string }
	Toolchain string
	Require   []struct {
		Path     string
		Indirect bool
	}
}

// finding is one vulnerability that the code of one module can reach.
type finding struct {
	Dir, ID, Module, Version, Fixed, Summary, Call string
}

func (f finding) stdlib() bool { return f.Module == "stdlib" || f.Module == "toolchain" }

// key ignores versions and call sites, so a change that moves a call or bumps a
// still-vulnerable version does not count as adding the vulnerability.
func (f finding) key() string { return f.Dir + " " + f.ID + " " + f.Module }

func main() {
	base := flag.String("base", "origin/main", "commit a change is compared with")
	scheduled := flag.Bool("scheduled", false, "fail for every reachable vulnerability that has a fix")
	flag.Parse()
	problems, err := run(".", *base, *scheduled, os.Stdout)
	if err != nil {
		fmt.Fprintln(os.Stderr, "depgate:", err)
		os.Exit(2)
	}
	for _, problem := range problems {
		fmt.Fprintln(os.Stderr, "depgate:", problem)
	}
	if len(problems) > 0 {
		os.Exit(1)
	}
	fmt.Println("depgate: passed")
}

func run(root, base string, scheduled bool, out io.Writer) ([]string, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	dirs, err := moduleDirs(root)
	if err != nil {
		return nil, err
	}
	var problems []string
	modules := make(map[string]module)
	for _, dir := range dirs {
		at := filepath.Join(root, dir)
		if text, err := goCommand(at, "mod", "tidy", "-diff"); err != nil {
			problems = append(problems, fmt.Sprintf("%s: go.mod or go.sum is not tidy; run `cd %s && GOWORK=off go mod tidy` and commit the result\n%s", dir, dir, text))
		}
		if text, err := goCommand(at, "mod", "verify"); err != nil {
			problems = append(problems, fmt.Sprintf("%s: go mod verify failed; a downloaded module differs from go.sum\n%s", dir, text))
		}
		text, err := goCommand(at, "mod", "edit", "-json")
		if err != nil {
			return nil, fmt.Errorf("%s: read go.mod: %s", dir, text)
		}
		var m module
		if err := json.Unmarshal([]byte(text), &m); err != nil {
			return nil, fmt.Errorf("%s: read go.mod: %w", dir, err)
		}
		modules[dir] = m
	}
	list, err := os.ReadFile(filepath.Join(root, listPath))
	if err != nil {
		return nil, err
	}
	problems = append(problems, dependencyProblems(string(list), modules)...)
	problems = append(problems, toolchainProblems(modules)...)

	scanner, remove, err := installScanner()
	if err != nil {
		return nil, err
	}
	defer remove()
	var head []finding
	for _, dir := range dirs {
		found, err := scanner(root, dir)
		if err != nil {
			return nil, err
		}
		head = append(head, found...)
	}
	var baseline []finding
	if !scheduled && slices.ContainsFunc(head, func(f finding) bool { return !f.stdlib() }) {
		if baseline, err = scanBase(root, base, head, scanner); err != nil {
			return nil, err
		}
	}
	fail, note := judge(head, baseline, scheduled)
	for _, f := range note {
		fmt.Fprintln(out, "depgate: note:", describe(f))
	}
	for _, f := range fail {
		problems = append(problems, describe(f))
	}
	return problems, nil
}

// moduleDirs lists the folders with a go.mod that git does not ignore.
func moduleDirs(root string) ([]string, error) {
	cmd := exec.Command("git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "go.mod", "*/go.mod")
	cmd.Dir = root
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("list go.mod files: %w", err)
	}
	var dirs []string
	for _, name := range strings.Split(string(out), "\x00") {
		if name == "" || strings.Contains("/"+name, "/testdata/") {
			continue
		}
		if _, err := os.Stat(filepath.Join(root, name)); err == nil {
			dirs = append(dirs, path.Dir(name))
		}
	}
	sort.Strings(dirs)
	return dirs, nil
}

func goCommand(dir string, args ...string) (string, error) {
	cmd := exec.Command("go", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GOWORK=off", "GOFLAGS=")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return stdout.String() + stderr.String(), err
	}
	return stdout.String(), nil
}

// dependencyProblems compares the direct requirements of every module with the
// checked list. Each list line is a module path and the reason it is needed.
func dependencyProblems(list string, modules map[string]module) []string {
	var problems []string
	reason := make(map[string]bool)
	for _, line := range strings.Split(list, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || strings.HasPrefix(fields[0], "#") {
			continue
		}
		if len(fields) < 3 {
			problems = append(problems, fmt.Sprintf("%s: say why %s is needed, after its path", listPath, fields[0]))
		}
		reason[fields[0]] = true
	}
	own := make(map[string]bool)
	for _, m := range modules {
		own[m.Module.Path] = true
	}
	used := make(map[string]bool)
	for dir, m := range modules {
		for _, require := range m.Require {
			if require.Indirect || own[require.Path] {
				continue
			}
			used[require.Path] = true
			if !reason[require.Path] {
				problems = append(problems, fmt.Sprintf("%s: new direct dependency %s; GoSX keeps its dependencies few, so remove it or add a line to %s that says why it is needed", dir, require.Path, listPath))
			}
		}
	}
	for name := range reason {
		if !used[name] {
			problems = append(problems, fmt.Sprintf("%s lists %s, which no module requires directly; delete that line", listPath, name))
		}
	}
	sort.Strings(problems)
	return problems
}

// toolchainProblems keeps every module on the root's toolchain line, which is
// the Go release that CI and release builds install.
func toolchainProblems(modules map[string]module) []string {
	want := modules["."].Toolchain
	if want == "" {
		return []string{"go.mod has no toolchain line; add one with `go mod edit -toolchain=go1.N.P`, naming the newest patch release"}
	}
	var problems []string
	for dir, m := range modules {
		if m.Toolchain != want {
			problems = append(problems, fmt.Sprintf("%s: go.mod has toolchain %q and the root has %q; run `cd %s && go mod edit -toolchain=%s`", dir, m.Toolchain, want, dir, want))
		}
	}
	sort.Strings(problems)
	return problems
}

// scanFunc returns what the module in root/dir reaches.
type scanFunc func(root, dir string) ([]finding, error)

func installScanner() (scanFunc, func(), error) {
	bin, err := os.MkdirTemp("", "depgate-bin-")
	if err != nil {
		return nil, nil, err
	}
	remove := func() { os.RemoveAll(bin) }
	cmd := exec.Command("go", "install", govulncheck)
	cmd.Env = append(os.Environ(), "GOWORK=off", "GOFLAGS=", "GOBIN="+bin)
	if out, err := cmd.CombinedOutput(); err != nil {
		remove()
		return nil, nil, fmt.Errorf("install %s: %w: %s", govulncheck, err, out)
	}
	return func(root, dir string) ([]finding, error) {
		at := filepath.Join(root, dir)
		packages, err := goCommand(at, "list", "-e", "./...")
		if err != nil {
			return nil, fmt.Errorf("%s: go list: %s", dir, packages)
		}
		if strings.TrimSpace(packages) == "" || strings.HasPrefix(packages, "go: warning:") {
			return nil, nil
		}
		cmd := exec.Command(filepath.Join(bin, "govulncheck"), "-format", "json", "./...")
		cmd.Dir = at
		cmd.Env = append(os.Environ(), "GOWORK=off", "GOFLAGS=")
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			return nil, fmt.Errorf("%s: govulncheck: %w: %s", dir, err, stderr.String())
		}
		return parseScan(dir, &stdout)
	}, remove, nil
}

// parseScan keeps the findings that name a called function. govulncheck also
// reports modules that are only required or imported.
func parseScan(dir string, stream io.Reader) ([]finding, error) {
	type frame struct {
		Module, Version, Package, Function, Receiver string
		Position                                     *struct {
			Filename string
			Line     int
		}
	}
	var message struct {
		Config *struct {
			Version string `json:"scanner_version"`
		}
		OSV     *struct{ ID, Summary string }
		Finding *struct {
			OSV   string
			Fixed string `json:"fixed_version"`
			Trace []frame
		}
	}
	summaries := make(map[string]string)
	found := make(map[string]finding)
	configured := false
	decoder := json.NewDecoder(stream)
	for {
		message.Config, message.OSV, message.Finding = nil, nil, nil
		if err := decoder.Decode(&message); errors.Is(err, io.EOF) {
			break
		} else if err != nil {
			return nil, fmt.Errorf("%s: read govulncheck output: %w", dir, err)
		}
		configured = configured || message.Config != nil
		if message.OSV != nil {
			summaries[message.OSV.ID] = message.OSV.Summary
		}
		raw := message.Finding
		if raw == nil || len(raw.Trace) == 0 || raw.Trace[0].Function == "" {
			continue
		}
		bad, caller := raw.Trace[0], raw.Trace[len(raw.Trace)-1]
		f := finding{Dir: dir, ID: raw.OSV, Module: bad.Module, Version: bad.Version, Fixed: raw.Fixed}
		f.Call = bad.Package + "." + bad.Function
		if caller.Position != nil {
			f.Call = fmt.Sprintf("%s:%d reaches %s", caller.Position.Filename, caller.Position.Line, f.Call)
		}
		if _, seen := found[f.key()]; !seen {
			found[f.key()] = f
		}
	}
	// Empty output must not read as "no vulnerabilities".
	if !configured {
		return nil, fmt.Errorf("%s: govulncheck printed no result", dir)
	}
	findings := make([]finding, 0, len(found))
	for _, f := range found {
		f.Summary = summaries[f.ID]
		findings = append(findings, f)
	}
	sort.Slice(findings, func(i, j int) bool { return findings[i].key() < findings[j].key() })
	return findings, nil
}

// scanBase scans the base commit's copy of each module that has a finding.
func scanBase(root, base string, head []finding, scanner scanFunc) ([]finding, error) {
	tree, err := os.MkdirTemp("", "depgate-base-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tree)
	if err := exportCommit(root, base, tree); err != nil {
		return nil, err
	}
	var found []finding
	done := make(map[string]bool)
	for _, f := range head {
		if done[f.Dir] || f.stdlib() {
			continue
		}
		done[f.Dir] = true
		if _, err := os.Stat(filepath.Join(tree, f.Dir, "go.mod")); errors.Is(err, os.ErrNotExist) {
			continue // the change adds this module
		}
		more, err := scanner(tree, f.Dir)
		if err != nil {
			return nil, fmt.Errorf("base %s: %w", base, err)
		}
		found = append(found, more...)
	}
	return found, nil
}

// exportCommit writes the files of a commit into dir without touching the
// checkout or its git state.
func exportCommit(root, commit, dir string) error {
	archive := exec.Command("git", "archive", "--format=tar", commit)
	archive.Dir = root
	extract := exec.Command("tar", "-x", "-C", dir)
	pipe, err := archive.StdoutPipe()
	if err != nil {
		return err
	}
	var archiveErr bytes.Buffer
	archive.Stderr = &archiveErr
	extract.Stdin = pipe
	if err := extract.Start(); err != nil {
		return err
	}
	runErr := archive.Run()
	extractErr := extract.Wait()
	if runErr != nil {
		return fmt.Errorf("read base commit %q (fetch it, or pass -base): %w: %s", commit, runErr, archiveErr.String())
	}
	return extractErr
}

// judge splits findings into those that fail the run and those only reported.
func judge(head, base []finding, scheduled bool) (fail, note []finding) {
	before := make(map[string]bool)
	for _, f := range base {
		before[f.key()] = true
	}
	for _, f := range head {
		var failed bool
		switch {
		case scheduled:
			failed = f.Fixed != ""
		case !f.stdlib():
			failed = !before[f.key()]
		}
		if failed {
			fail = append(fail, f)
		} else {
			note = append(note, f)
		}
	}
	return fail, note
}

func describe(f finding) string {
	what := fmt.Sprintf("%s: %s in %s@%s (%s); %s", f.Dir, f.ID, f.Module, f.Version, f.Summary, f.Call)
	switch {
	case f.Fixed == "":
		return what + "; no fixed version yet, so stop calling it or wait"
	case f.stdlib():
		return what + "; fixed in Go " + strings.TrimLeft(f.Fixed, "vgo") + ", so raise the toolchain line in every go.mod"
	default:
		return what + fmt.Sprintf("; run `cd %s && GOWORK=off go get %s@%s && GOWORK=off go mod tidy`", f.Dir, f.Module, f.Fixed)
	}
}
