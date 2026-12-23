// Command depgate checks the dependencies of every Go module in the repository.
//
//	go run ./scripts/depgate -base origin/main   # pull request
//	go run ./scripts/depgate -scheduled          # scheduled run
//
// It checks that each go.mod is tidy, verified, on the same toolchain, replaces
// nothing but this repository's root module, and that each direct or tool
// dependency has a reason in scripts/depgate/dependencies.txt. It then runs a
// pinned govulncheck for every shipped target. A pull request fails only for
// vulnerabilities it adds to what the base commit already reaches, so a newly
// published one cannot block unrelated work. The scheduled run fails for every
// reachable vulnerability that has a fix.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

const (
	govulncheck = "golang.org/x/vuln/cmd/govulncheck@v1.11.0"
	listPath    = "scripts/depgate/dependencies.txt"
)

// targets are the platforms GoSX ships. Code behind a build constraint is only
// scanned on a target that compiles it.
var targets = []string{"linux/amd64", "js/wasm", "windows/amd64", "darwin/arm64"}

// Tests point these at an installed scanner and a local database.
var (
	scannerPath string
	vulnDB      string
)

// module is what `go mod edit -json` says about one go.mod.
type module struct {
	Module        struct{ Path string }
	Go, Toolchain string
	Require       []struct {
		Path     string
		Indirect bool
	}
	Replace []struct {
		Old, New struct{ Path, Version string }
	}
	Tool []struct{ Path string }
}

// finding is one vulnerability that the code of one module can reach.
type finding struct {
	Dir, ID, Module, Version, Fixed, Summary, Call, Target string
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
	for _, problem := range problems {
		fmt.Fprintln(os.Stderr, "depgate:", problem)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "depgate:", err)
		os.Exit(2)
	}
	if len(problems) > 0 {
		os.Exit(1)
	}
	fmt.Println("depgate: passed")
}

// run returns the problems it found, also when an error stops it early.
func run(root, base string, scheduled bool, out io.Writer) (problems []string, err error) {
	root, err = filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	dirs, err := moduleDirs(root)
	if err != nil {
		return nil, err
	}
	modules := make(map[string]module)
	untidy := make(map[string]bool)
	for _, dir := range dirs {
		at := filepath.Join(root, dir)
		for _, check := range []struct {
			args []string
			say  string
		}{
			{[]string{"mod", "tidy", "-diff"}, fmt.Sprintf("%s: go.mod or go.sum is not tidy; run `cd %s && GOWORK=off go mod tidy` and commit the result", dir, dir)},
			{[]string{"mod", "verify"}, dir + ": go mod verify failed; a downloaded module differs from go.sum"},
		} {
			text, err := goCommand(at, nil, check.args...)
			if errors.As(err, new(hostError)) {
				return problems, err
			}
			if err != nil {
				problems = append(problems, check.say+"\n"+text)
				untidy[dir] = untidy[dir] || check.args[1] == "tidy"
			}
		}
		text, err := goCommand(at, nil, "mod", "edit", "-json")
		if err != nil {
			return problems, fmt.Errorf("%s: read go.mod: %s", dir, text)
		}
		var m module
		if err := json.Unmarshal([]byte(text), &m); err != nil {
			return problems, fmt.Errorf("%s: read go.mod: %w", dir, err)
		}
		modules[dir] = m
	}
	list, err := os.ReadFile(filepath.Join(root, listPath))
	if err != nil {
		return problems, err
	}
	problems = append(problems, replaceProblems(modules)...)
	problems = append(problems, dependencyProblems(string(list), modules)...)
	problems = append(problems, toolchainProblems(modules)...)

	scanner, remove, err := installScanner()
	if err != nil {
		return problems, err
	}
	defer remove()
	var head []finding
	var broken []unloaded
	for _, dir := range dirs {
		if untidy[dir] {
			fmt.Fprintf(out, "depgate: note: %s: not scanned for vulnerabilities until go.mod is tidy\n", dir)
			continue
		}
		var empty []string
		for _, target := range targets {
			found, err := scanner(root, dir, target)
			switch {
			case errors.Is(err, errNoPackages):
				empty = append(empty, target)
			case errors.As(err, new(hostError)):
				return problems, err
			case err != nil:
				broken = append(broken, unloaded{dir, target, err})
			}
			head = append(head, found...)
		}
		if len(empty) > 0 {
			fmt.Fprintf(out, "depgate: note: %s: no packages to scan for %s\n", dir, strings.Join(empty, ", "))
		}
	}
	head = merge(head)
	var before baseScan
	if !scheduled && (len(broken) > 0 || slices.ContainsFunc(head, func(f finding) bool { return !f.stdlib() })) {
		if before, err = scanBase(root, base, dirs, head, broken, scanner, out); err != nil {
			return problems, err
		}
	}
	shown := make(map[string]bool)
	for _, u := range broken {
		if said := u.dir + u.err.Error(); shown[said] {
			u.err = errors.New("(the same error as above)")
		} else {
			shown[said] = true
		}
		switch {
		case before.loaded[u.dir+" "+u.target]:
			problems = append(problems, fmt.Sprintf("%s: cannot be scanned for %s, and the base commit can; fix what this change broke (`cd %s && GOOS=%s GOARCH=%s go vet ./...`)\n%v",
				u.dir, u.target, u.dir, path.Dir(u.target), path.Base(u.target), u.err))
		case u.target == targets[0] && !before.has[u.dir]:
			problems = append(problems, fmt.Sprintf("%s: cannot be scanned for %s\n%v", u.dir, u.target, u.err))
		default:
			fmt.Fprintf(out, "depgate: note: %s: NOT scanned for %s, because it does not load there: %v\n", u.dir, u.target, u.err)
		}
	}
	fail, note := judge(head, before.findings, scheduled)
	for _, f := range note {
		fmt.Fprintln(out, "depgate: note:", describe(f))
	}
	for _, f := range fail {
		problems = append(problems, describe(f))
	}
	return problems, nil
}

// merge keeps one finding for each key, from the first target that has it.
func merge(findings []finding) []finding {
	seen := make(map[string]bool)
	var out []finding
	for _, f := range findings {
		if !seen[f.key()] {
			seen[f.key()] = true
			out = append(out, f)
		}
	}
	return out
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

// hostError means the machine or the network failed, whatever the change holds.
type hostError struct{ what, text string }

func (e hostError) Error() string {
	return e.what + "; this change is not at fault, so run the job again\n" + e.text
}

var machineFailure = regexp.MustCompile(`no space left on device|cannot allocate memory|signal: killed`)

var networkFailure = regexp.MustCompile(`dial (tcp|udp)|proxyconnect|i/o timeout|TLS handshake timeout|connection (refused|reset by peer)|network is unreachable|no such host|context deadline exceeded|429 Too Many Requests|50[0234] (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)`)

var retryPause = 10 * time.Second

// command runs one program, and tries again when the network failed it. On
// failure the text holds what it printed.
func command(dir string, env []string, name string, args ...string) (string, error) {
	for try := 0; ; try++ {
		cmd := exec.Command(name, args...)
		cmd.Dir = dir
		cmd.Env = append(append(os.Environ(), "GOWORK=off", "GOFLAGS="), env...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		switch {
		case err == nil:
			return stdout.String(), nil
		case machineFailure.MatchString(err.Error() + stderr.String()):
			return stderr.String(), hostError{"the machine ran out of disk or memory", err.Error() + "\n" + stderr.String()}
		case !networkFailure.MatchString(stderr.String()):
			return stdout.String() + stderr.String(), err
		case try == 3:
			return stderr.String(), hostError{"the network failed", stderr.String()}
		}
		fmt.Fprintf(os.Stderr, "depgate: network error, trying again in %s\n", retryPause)
		time.Sleep(retryPause)
	}
}

func goCommand(dir string, env []string, args ...string) (string, error) {
	return command(dir, env, "go", args...)
}

// replaceProblems refuses every replacement but the one a nested module needs to
// build against this repository. A replaced module hides the vulnerabilities and
// the name of what it stands for.
func replaceProblems(modules map[string]module) []string {
	var problems []string
	for dir, m := range modules {
		for _, r := range m.Replace {
			if r.Old.Path == modules["."].Module.Path && dir != "." && r.New.Version == "" &&
				!filepath.IsAbs(r.New.Path) && path.Join(dir, filepath.ToSlash(r.New.Path)) == "." {
				continue
			}
			problems = append(problems, fmt.Sprintf("%s: go.mod replaces %s with %s; only %s => this repository is allowed, so run `cd %s && go mod edit -dropreplace=%s` and require the release you need",
				dir, r.Old.Path, strings.TrimSpace(r.New.Path+" "+r.New.Version), modules["."].Module.Path, dir, r.Old.Path))
		}
	}
	sort.Strings(problems)
	return problems
}

// moduleName is how the list names a module folder.
func moduleName(dir string) string {
	if dir == "." {
		return "root"
	}
	return dir
}

// needed returns the outside modules that m requires directly or for a tool.
func needed(m module, own map[string]bool) []string {
	var out []string
	for _, require := range m.Require {
		if !require.Indirect && !own[require.Path] {
			out = append(out, require.Path)
		}
	}
	for _, tool := range m.Tool {
		from := ""
		for _, require := range m.Require {
			if (tool.Path == require.Path || strings.HasPrefix(tool.Path, require.Path+"/")) && len(require.Path) > len(from) {
				from = require.Path
			}
		}
		if from != "" && !own[from] && !slices.Contains(out, from) {
			out = append(out, from)
		}
	}
	return out
}

// dependencyProblems compares what every module requires with the checked list.
// Each list line is a module path, the modules that may require it, and why.
func dependencyProblems(list string, modules map[string]module) []string {
	var problems []string
	allowed := make(map[string][]string)
	for _, line := range strings.Split(list, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || strings.HasPrefix(fields[0], "#") {
			continue
		}
		if len(fields) < 3 {
			problems = append(problems, fmt.Sprintf("%s: after %s, name the modules that require it and say why it is needed", listPath, fields[0]))
		}
		var names []string
		if len(fields) > 1 {
			names = strings.Split(fields[1], ",")
		}
		allowed[fields[0]] = append(allowed[fields[0]], names...)
	}
	own := make(map[string]bool)
	for _, m := range modules {
		own[m.Module.Path] = true
	}
	used := make(map[string][]string)
	for dir, m := range modules {
		name := moduleName(dir)
		for _, require := range needed(m, own) {
			used[require] = append(used[require], name)
			if slices.Contains(allowed[require], name) {
				continue
			}
			say := fmt.Sprintf("%s: new direct dependency %s; GoSX keeps its dependencies few, so remove it or name %s on its line in %s and say why it is needed", dir, require, name, listPath)
			if dir == "." {
				say += "; a new dependency of the root module also needs a maintainer to agree (AGENTS.md)"
			}
			problems = append(problems, say)
		}
	}
	for require, names := range allowed {
		if len(used[require]) == 0 {
			problems = append(problems, fmt.Sprintf("%s lists %s, which no module requires directly; delete that line", listPath, require))
			continue
		}
		for _, name := range names {
			if !slices.Contains(used[require], name) {
				problems = append(problems, fmt.Sprintf("%s names %s for %s, which does not require it directly; delete that name", listPath, name, require))
			}
		}
	}
	sort.Strings(problems)
	return problems
}

// toolchainProblems keeps every module on the root's toolchain line, which is
// the Go release that CI and release builds install. A `go` line that names that
// same release says it too, and `go mod tidy` then drops the toolchain line.
func toolchainProblems(modules map[string]module) []string {
	root := modules["."]
	want := root.Toolchain
	if want == "" && strings.Count(root.Go, ".") == 2 && !strings.HasSuffix(root.Go, ".0") {
		want = "go" + root.Go
	}
	if want == "" {
		return []string{"go.mod has no toolchain line; add one with `go mod edit -toolchain=go1.N.P`, naming the newest patch release"}
	}
	var problems []string
	for dir, m := range modules {
		if m.Toolchain != want && (m.Toolchain != "" || "go"+m.Go != want) {
			problems = append(problems, fmt.Sprintf("%s: go.mod has toolchain %q and the root has %q; run `cd %s && go mod edit -toolchain=%s`", dir, m.Toolchain, want, dir, want))
		}
	}
	sort.Strings(problems)
	return problems
}

var errNoPackages = errors.New("no packages")

// unloaded is a module that govulncheck could not load for one target.
type unloaded struct {
	dir, target string
	err         error
}

// scanFunc returns what the module in root/dir reaches on one target.
type scanFunc func(root, dir, target string) ([]finding, error)

func installScanner() (scanFunc, func(), error) {
	bin, remove := scannerPath, func() {}
	if bin == "" {
		dir, err := os.MkdirTemp("", "depgate-bin-")
		if err != nil {
			return nil, nil, err
		}
		remove = func() { os.RemoveAll(dir) }
		if out, err := goCommand(".", []string{"GOBIN=" + dir}, "install", govulncheck); err != nil {
			remove()
			return nil, nil, fmt.Errorf("install %s: %w: %s", govulncheck, err, out)
		}
		bin = filepath.Join(dir, "govulncheck")
	}
	return func(root, dir, target string) ([]finding, error) {
		at := filepath.Join(root, dir)
		env := []string{"GOOS=" + path.Dir(target), "GOARCH=" + path.Base(target)}
		packages, err := goCommand(at, env, "list", "-e", "./...")
		if err != nil {
			return nil, fmt.Errorf("go list: %w: %s", err, packages)
		}
		if strings.TrimSpace(packages) == "" {
			return nil, errNoPackages
		}
		args := []string{"-format", "json", "./..."}
		if vulnDB != "" {
			args = append([]string{"-db", vulnDB}, args...)
		}
		out, err := command(at, env, bin, args...)
		if errors.As(err, new(hostError)) {
			return nil, err
		}
		if err != nil {
			// The JSON comes first; what went wrong follows the tool's name.
			if i := strings.Index(out, "govulncheck: "); i >= 0 {
				out = out[i:]
			}
			return nil, fmt.Errorf("govulncheck: %w: %s", err, out[:min(len(out), 2000)])
		}
		found, err := parseScan(dir, strings.NewReader(out))
		for i := range found {
			found[i].Target = target
		}
		return found, err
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

// baseScan is what the base commit reaches in the modules the head asks about.
type baseScan struct {
	findings []finding
	has      map[string]bool // module folders at the base
	loaded   map[string]bool // "folder target" pairs that loaded
}

// scanBase scans the base commit's copy of each module that has a finding or
// that did not load. A module whose folder is new may have moved, so it is also
// compared with the modules the change took away.
func scanBase(root, base string, dirs []string, head []finding, broken []unloaded, scanner scanFunc, out io.Writer) (baseScan, error) {
	scan := baseScan{has: make(map[string]bool), loaded: make(map[string]bool)}
	tree, err := os.MkdirTemp("", "depgate-base-")
	if err != nil {
		return scan, err
	}
	defer os.RemoveAll(tree)
	if err := exportCommit(root, base, tree); err != nil {
		return scan, err
	}
	baseDirs, err := treeModuleDirs(tree)
	if err != nil {
		return scan, err
	}
	for _, dir := range baseDirs {
		scan.has[dir] = true
	}
	var asked, added []string
	for _, f := range head {
		if !f.stdlib() {
			asked = append(asked, f.Dir)
		}
	}
	for _, u := range broken {
		asked = append(asked, u.dir)
	}
	slices.Sort(asked)
	var wanted []string
	for _, dir := range slices.Compact(asked) {
		if scan.has[dir] {
			wanted = append(wanted, dir)
		} else {
			added = append(added, dir)
		}
	}
	if len(added) > 0 {
		for _, dir := range baseDirs {
			if !slices.Contains(dirs, dir) {
				wanted = append(wanted, dir)
			}
		}
	}
	for _, dir := range wanted {
		for _, target := range targets {
			found, err := scanner(tree, dir, target)
			switch {
			case errors.As(err, new(hostError)):
				return scan, err
			case err != nil && !errors.Is(err, errNoPackages):
				fmt.Fprintf(out, "depgate: note: %s: the base commit does not load for %s, so nothing there counts as old: %v\n", dir, target, err)
				continue
			}
			scan.loaded[dir+" "+target] = true
			scan.findings = append(scan.findings, found...)
			if !slices.Contains(dirs, dir) {
				for _, f := range found {
					for _, to := range added {
						f.Dir = to
						scan.findings = append(scan.findings, f)
					}
				}
			}
		}
	}
	return scan, nil
}

// treeModuleDirs is moduleDirs for a folder that git does not track.
func treeModuleDirs(tree string) ([]string, error) {
	var dirs []string
	err := filepath.WalkDir(tree, func(at string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() && entry.Name() == "testdata" {
			return filepath.SkipDir
		}
		if entry.Name() == "go.mod" {
			dir, err := filepath.Rel(tree, filepath.Dir(at))
			dirs = append(dirs, filepath.ToSlash(dir))
			return err
		}
		return nil
	})
	sort.Strings(dirs)
	return dirs, err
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
	if f.Target != "" && f.Target != targets[0] {
		what += " on " + f.Target
	}
	switch {
	case f.Fixed == "":
		return what + "; no fixed version yet, so stop calling it or wait"
	case f.stdlib():
		return what + "; fixed in Go " + strings.TrimLeft(f.Fixed, "vgo") + ", so raise the toolchain line in every go.mod"
	default:
		return what + fmt.Sprintf("; run `cd %s && GOWORK=off go get %s@%s && GOWORK=off go mod tidy`", f.Dir, f.Module, f.Fixed)
	}
}
