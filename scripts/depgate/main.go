// Command depgate checks the dependencies of every Go module in the repository.
//
//	go run ./scripts/depgate -base origin/main   # pull request
//	go run ./scripts/depgate -scheduled          # scheduled run
//
// It checks that each go.mod is tidy, verified, on the same toolchain, replaces
// nothing but modules of this repository and ignores no folder, and that each
// direct or tool dependency has a reason in scripts/depgate/dependencies.txt. It
// then runs a pinned govulncheck for each target below. A pull request fails only for
// vulnerabilities it adds to what the common ancestor with the base already
// reaches, so a newly published one cannot block unrelated work. The scheduled
// run fails for every reachable vulnerability that has a fix. A scan that fails
// for any reason but packages that do not load ends the run with exit code 2.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"go/version"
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

	"golang.org/x/mod/semver"
)

const (
	govulncheck = "golang.org/x/vuln/cmd/govulncheck@v1.11.0"
	listPath    = "scripts/depgate/dependencies.txt"
)

// targets are the platforms every module is scanned for. Code behind a build
// constraint is only scanned on a target that compiles it.
var targets = []string{"linux/amd64", "js/wasm", "windows/amd64", "darwin/arm64"}

// tagFlag splits a target into its platform and its build tags.
const tagFlag = " -tags="

// browserTargets are the tag sets of the browser runtimes that cmd/gosx builds
// from ./client/wasm of the root module.
var browserTargets = []string{
	"js/wasm" + tagFlag + "gosx_tiny_runtime,gosx_runtime_core",
	"js/wasm" + tagFlag + "gosx_tiny_runtime,gosx_runtime_engine",
	"js/wasm" + tagFlag + "gosx_runtime_collab",
	"js/wasm" + tagFlag + "gosx_tiny_runtime,gosx_tiny_islands_only",
}

func targetsFor(root, dir string) []string {
	if _, err := os.Stat(filepath.Join(root, "client", "wasm")); dir != "." || err != nil {
		return targets
	}
	return slices.Concat(targets, browserTargets)
}

// goEnv is the environment and, for a tag set, the go vet arguments of a target.
func goEnv(target string) (env []string, vet string) {
	platform, tags, tagged := strings.Cut(target, tagFlag)
	env = []string{"GOOS=" + path.Dir(platform), "GOARCH=" + path.Base(platform)}
	if tagged {
		return env, tagFlag[1:] + tags + " ./client/wasm"
	}
	return env, "./..."
}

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
	Tool   []struct{ Path string }
	Ignore []struct{ Path string }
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
	for _, dir := range dirs {
		text, err := goCommand(filepath.Join(root, dir), nil, "mod", "edit", "-json")
		if err != nil {
			return nil, fmt.Errorf("%s: read go.mod: %s", dir, text)
		}
		var m module
		if err := json.Unmarshal([]byte(text), &m); err != nil {
			return nil, fmt.Errorf("%s: read go.mod: %w", dir, err)
		}
		modules[dir] = m
	}
	// Every other check would only repeat this one in words that do not help.
	if problems := newerGoProblems(modules); len(problems) > 0 {
		return problems, nil
	}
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
	}
	list, err := os.ReadFile(filepath.Join(root, listPath))
	if err != nil {
		return problems, err
	}
	problems = append(problems, replaceProblems(modules)...)
	problems = append(problems, dependencyProblems(string(list), modules)...)
	problems = append(problems, toolchainProblems(modules)...)

	scanner, remove, err := installScanner(root)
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
		for _, target := range targetsFor(root, dir) {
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
			env, vet := goEnv(u.target)
			problems = append(problems, fmt.Sprintf("%s: cannot be scanned for %s, and the base commit can; fix what this change broke (`cd %s && %s go vet %s`)\n%v",
				u.dir, u.target, u.dir, strings.Join(env, " "), vet, u.err))
		case u.target == targets[0] && !before.has[u.dir]:
			problems = append(problems, fmt.Sprintf("%s: cannot be scanned for %s\n%v", u.dir, u.target, u.err))
		default:
			fmt.Fprintf(out, "depgate: note: %s: NOT scanned for %s, because it does not load there: %v\n", u.dir, u.target, u.err)
		}
	}
	fail, note := judge(head, before.findings, scheduled)
	highestFix(note)
	for _, f := range note {
		fmt.Fprintln(out, "depgate: note:", describe(f))
	}
	highestFix(fail)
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

// A bare "unexpected EOF" is also a syntax error, so EOF counts only after a URL.
var networkFailure = regexp.MustCompile(`https?://[^\n]*: (unexpected )?EOF|stream error|http2:|connection timed out|dial (tcp|udp)|proxyconnect|i/o timeout|TLS handshake timeout|connection (refused|reset by peer)|network is unreachable|no such host|context deadline exceeded|429 Too Many Requests|50[0234] (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)`)

var mistypedHost = regexp.MustCompile(`unrecognized import path[^\n]*no such host`)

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
		// An import host that does not exist is a typing mistake in the change.
		case !networkFailure.MatchString(stderr.String()) || mistypedHost.MatchString(stderr.String()):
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

// replaceProblems refuses what hides code from the other checks: an ignore line,
// and every replacement but those a nested module needs to build against this
// repository. A replaced module hides the vulnerabilities and the name of what it
// stands for.
func replaceProblems(modules map[string]module) []string {
	var problems []string
	for dir, m := range modules {
		for _, ignored := range m.Ignore {
			problems = append(problems, fmt.Sprintf("%s: go.mod ignores %s, which takes it out of this check; run `cd %s && go mod edit -dropignore=%s`", dir, ignored.Path, dir, ignored.Path))
		}
		for _, r := range m.Replace {
			// The folder the replacement names must hold the module of this
			// repository that it stands for, under the name its folder gives it.
			to := path.Join(dir, filepath.ToSlash(r.New.Path))
			if there, ok := modules[to]; ok && dir != "." && r.New.Version == "" && !filepath.IsAbs(r.New.Path) &&
				r.Old.Path == there.Module.Path && r.Old.Path == path.Join(modules["."].Module.Path, to) {
				continue
			}
			problems = append(problems, fmt.Sprintf("%s: go.mod replaces %s with %s; only a nested module may replace, and only a module of this repository with its own folder, so run `cd %s && go mod edit -dropreplace=%s` and require the release you need",
				dir, r.Old.Path, strings.TrimSpace(r.New.Path+" "+r.New.Version), dir, r.Old.Path))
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
func needed(m module, own string) []string {
	var out []string
	for _, require := range m.Require {
		if !require.Indirect && require.Path != own {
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
		if from != "" && from != own && !slices.Contains(out, from) {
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
		if len(fields) < 4 {
			problems = append(problems, fmt.Sprintf("%s: after %s, name the modules that require it and say why it is needed, in two words or more", listPath, fields[0]))
		}
		var names []string
		if len(fields) > 1 {
			names = strings.Split(fields[1], ",")
		}
		if slices.Contains(names, "") {
			problems = append(problems, fmt.Sprintf("%s: after %s, write the module names with commas and no spaces", listPath, fields[0]))
			names = slices.DeleteFunc(names, func(name string) bool { return name == "" })
		}
		allowed[fields[0]] = append(allowed[fields[0]], names...)
	}
	// Only the root's own code needs no reason. A nested module of this
	// repository brings its dependencies with it, like any other.
	own := ""
	if root, ok := modules["."]; ok {
		own = root.Module.Path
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

// rootToolchain is the Go release the root module names, or "".
func rootToolchain(modules map[string]module) string {
	root := modules["."]
	if root.Toolchain == "" && strings.Count(root.Go, ".") == 2 && !strings.HasSuffix(root.Go, ".0") {
		return "go" + root.Go
	}
	return root.Toolchain
}

// newerGoProblems finds a module that the root's release cannot build.
func newerGoProblems(modules map[string]module) []string {
	want := rootToolchain(modules)
	var problems []string
	for dir, m := range modules {
		if want != "" && version.Compare("go"+m.Go, want) > 0 {
			problems = append(problems, fmt.Sprintf("%s needs Go %s; raise the toolchain line in every go.mod to go%s", dir, m.Go, m.Go))
		}
	}
	sort.Strings(problems)
	return problems
}

// toolchainProblems keeps every module on the root's toolchain line, which is
// the Go release that CI and release builds install. A `go` line that names that
// same release says it too, and `go mod tidy` then drops the toolchain line.
func toolchainProblems(modules map[string]module) []string {
	want := rootToolchain(modules)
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

// loadFailure starts the one scanner error that is about the code: its packages
// do not load.
const loadFailure = "govulncheck: loading packages:"

func installScanner(root string) (scanFunc, func(), error) {
	bin, remove := scannerPath, func() {}
	if bin == "" {
		dir, err := os.MkdirTemp("", "depgate-bin-")
		if err != nil {
			return nil, nil, err
		}
		remove = func() { os.RemoveAll(dir) }
		env := []string{"GOBIN=" + dir}
		// Built with an older release, the scanner cannot read the root's
		// standard library.
		if release, err := goCommand(root, nil, "env", "GOVERSION"); err == nil {
			env = append(env, "GOTOOLCHAIN="+strings.TrimSpace(release))
		}
		if out, err := goCommand(".", env, "install", govulncheck); err != nil {
			remove()
			return nil, nil, fmt.Errorf("install %s: %w: %s", govulncheck, err, out)
		}
		bin = filepath.Join(dir, "govulncheck")
	}
	// The scanner asks the first go in PATH which release it is and does not look
	// at go.mod. `go run` puts the root's release there; a built gate must too.
	first := os.Getenv("PATH")
	if goroot, err := goCommand(root, nil, "env", "GOROOT"); err == nil {
		first = filepath.Join(strings.TrimSpace(goroot), "bin") + string(os.PathListSeparator) + first
	}
	return func(root, dir, target string) ([]finding, error) {
		at := filepath.Join(root, dir)
		env, _ := goEnv(target)
		args, pattern := []string{"-format", "json"}, "./..."
		list := []string{"list", "-e"}
		if _, tags, tagged := strings.Cut(target, tagFlag); tagged {
			args, pattern = append(args, "-tags", tags), "./client/wasm"
			list = append(list, "-tags", tags)
		}
		if vulnDB != "" {
			args = append(args, "-db", vulnDB)
		}
		// A failed list says nothing here; govulncheck then says why.
		packages, err := goCommand(at, env, append(list, pattern)...)
		if errors.As(err, new(hostError)) {
			return nil, err
		}
		if err == nil && strings.TrimSpace(packages) == "" {
			return nil, errNoPackages
		}
		for try := 0; ; try++ {
			out, err := command(at, append(env, "PATH="+first), bin, append(args, pattern)...)
			if errors.As(err, new(hostError)) {
				return nil, err
			}
			if err == nil {
				var found []finding
				if found, err = parseScan(dir, strings.NewReader(out)); err == nil {
					for i := range found {
						found[i].Target = target
					}
					return found, nil
				}
			} else {
				// The JSON comes first; what went wrong follows the tool's name.
				if i := strings.Index(out, "govulncheck: "); i >= 0 {
					out = out[i:]
				}
				err = fmt.Errorf("govulncheck: %w: %s", err, out[:min(len(out), 2000)])
				if strings.Contains(out, loadFailure) {
					return nil, err
				}
			}
			if try == 3 {
				return nil, hostError{"the vulnerability scanner failed", err.Error()}
			}
			fmt.Fprintf(os.Stderr, "depgate: scanner error, trying again in %s\n", retryPause)
			time.Sleep(retryPause)
		}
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
	// What the base branch gained since this one started is not this change's
	// doing. Without a common ancestor, exportCommit reports what is missing.
	if ancestor, err := command(root, nil, "git", "merge-base", "HEAD", base); err == nil {
		base = strings.TrimSpace(ancestor)
	}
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
		for _, target := range targetsFor(tree, dir) {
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

// highestFix makes every finding of one dependency in one module name the same
// version, so that the printed commands do not undo each other.
func highestFix(findings []finding) {
	highest := make(map[string]string)
	for _, f := range findings {
		if at := f.Dir + " " + f.Module; semver.Compare(f.Fixed, highest[at]) > 0 {
			highest[at] = f.Fixed
		}
	}
	for i, f := range findings {
		if f.Fixed != "" {
			findings[i].Fixed = highest[f.Dir+" "+f.Module]
		}
	}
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
