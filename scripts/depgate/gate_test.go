package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	gomod "golang.org/x/mod/module"
	"golang.org/x/mod/zip"
)

// The whole gate on tiny modules: a local module proxy serves example.com/vuln,
// and a local database says that its Parse is vulnerable.

const call = `package %s

import "example.com/vuln"

func %s() { vuln.Parse() }
`

func write(t *testing.T, root, name, body string) {
	t.Helper()
	file := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func sh(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GOWORK=off", "GOFLAGS=-modcacherw")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %v: %s", args, err, out)
	}
}

func commit(t *testing.T, root string) {
	t.Helper()
	sh(t, root, "git", "add", "-A")
	sh(t, root, "git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "c")
}

// fixtures installs the scanner and points the gate at the local proxy and database.
func fixtures(t *testing.T) {
	t.Helper()
	bin := t.TempDir()
	sh(t, ".", "env", "GOBIN="+bin, "go", "install", govulncheck)
	db, proxy, source := t.TempDir(), t.TempDir(), t.TempDir()
	const when = `"modified":"2024-01-01T00:00:00Z"`
	write(t, db, "index/db.json", `{`+when+`}`)
	write(t, db, "index/modules.json", `[{"path":"example.com/vuln","vulns":[{"id":"GO-2000-0001",`+when+`,"fixed":"1.1.0"}]}]`)
	write(t, db, "index/vulns.json", `[{"id":"GO-2000-0001",`+when+`}]`)
	write(t, db, "ID/GO-2000-0001.json", `{"schema_version":"1.3.1","id":"GO-2000-0001",`+when+`,"published":"2024-01-01T00:00:00Z","summary":"bad parse",
		"affected":[{"package":{"name":"example.com/vuln","ecosystem":"Go"},"ranges":[{"type":"SEMVER","events":[{"introduced":"0"},{"fixed":"1.1.0"}]}],
		"ecosystem_specific":{"imports":[{"path":"example.com/vuln","symbols":["Parse"]}]}}]}`)

	const at = "example.com/vuln/@v/"
	write(t, source, "go.mod", "module example.com/vuln\n\ngo 1.22\n")
	write(t, source, "cmd/x/main.go", "package main\n\nfunc main() {}\n")
	write(t, source, "vuln.go", "package vuln\n\n// Parse is the vulnerable call.\nfunc Parse() {}\n\n// Safe is not.\nfunc Safe() {}\n")
	write(t, proxy, at+"list", "v1.0.0\n")
	write(t, proxy, at+"v1.0.0.info", `{"Version":"v1.0.0","Time":"2024-01-01T00:00:00Z"}`)
	write(t, proxy, at+"v1.0.0.mod", "module example.com/vuln\n\ngo 1.22\n")
	var archive bytes.Buffer
	if err := zip.CreateFromDir(&archive, gomod.Version{Path: "example.com/vuln", Version: "v1.0.0"}, source); err != nil {
		t.Fatal(err)
	}
	write(t, proxy, at+"v1.0.0.zip", archive.String())

	scannerPath, vulnDB = filepath.Join(bin, "govulncheck"), "file://"+filepath.ToSlash(db)
	t.Cleanup(func() { scannerPath, vulnDB = "", "" })
	t.Setenv("GOPROXY", "file://"+filepath.ToSlash(proxy))
	t.Setenv("GOSUMDB", "off")
	t.Setenv("GOTOOLCHAIN", "local")
	t.Setenv("GOMODCACHE", t.TempDir())
	t.Cleanup(func() { sh(t, ".", "go", "clean", "-modcache") })
}

func goMod(path, more string) string {
	return "module " + path + "\n\ngo 1.22\n\ntoolchain " + strings.Fields(runtime.Version())[0] + "\n" + more
}

// allow lists the modules that may require the vulnerable module.
func allow(t *testing.T, root, names string) {
	t.Helper()
	write(t, root, listPath, "example.com/vuln "+names+" test fixture\n")
}

// repo commits a root module that requires the vulnerable module and calls only
// its safe function.
func repo(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	allow(t, root, "root")
	write(t, root, "go.mod", goMod("example.com/root", "\nrequire example.com/vuln v1.0.0\n"))
	write(t, root, "a.go", "package a\n\nimport \"example.com/vuln\"\n\nfunc A() { vuln.Safe() }\n")
	sh(t, root, "go", "mod", "tidy")
	sh(t, root, "git", "init", "--quiet")
	commit(t, root)
	return root
}

func nested(t *testing.T, root, dir string) {
	t.Helper()
	write(t, root, dir+"/go.mod", goMod("example.com/root/"+dir, "\nrequire example.com/vuln v1.0.0\n"))
	write(t, root, dir+"/n.go", strings.Replace(strings.Replace(call, "%s", "n", 1), "%s", "N", 1))
	sh(t, filepath.Join(root, dir), "go", "mod", "tidy")
	allow(t, root, "root,"+dir)
}

func gate(t *testing.T, root string) (problems, notes string) {
	t.Helper()
	var out bytes.Buffer
	found, err := run(root, "HEAD", false, &out)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Join(found, "\n"), out.String()
}

func wants(t *testing.T, got string, want ...string) {
	t.Helper()
	for _, w := range want {
		if !strings.Contains(got, w) {
			t.Errorf("%q lacks %q", got, w)
		}
	}
}

func TestGate(t *testing.T) {
	fixtures(t)
	windows := func(body string) string { return "//go:build windows\n\n" + body }
	vulnerable := "package a\n\nimport \"example.com/vuln\"\n\nfunc B() { vuln.Parse() }\n"

	for _, tc := range []struct{ name, file, tag, target string }{
		{"a vulnerable call only on windows", "b_windows.go", "windows", "windows/amd64"},
		{"a vulnerable call only in the browser", "b_js.go", "js", "js/wasm"},
		{"a vulnerable call only on macOS", "b_darwin.go", "darwin", "darwin/arm64"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := repo(t)
			if problems, _ := gate(t, root); problems != "" {
				t.Fatalf("clean repository: %s", problems)
			}
			write(t, root, tc.file, "//go:build "+tc.tag+"\n\n"+vulnerable)
			problems, _ := gate(t, root)
			wants(t, problems, "GO-2000-0001", "on "+tc.target, tc.file)
			commit(t, root)
			problems, notes := gate(t, root)
			if problems != "" {
				t.Errorf("the base reaches it too: %s", problems)
			}
			wants(t, notes, "GO-2000-0001")
		})
	}

	t.Run("a change that stops a target from loading", func(t *testing.T) {
		root := repo(t)
		write(t, root, "b_windows.go", windows(vulnerable+"\nvar _ int = \"\"\n"))
		problems, _ := gate(t, root)
		wants(t, problems, "cannot be scanned for windows/amd64")
		commit(t, root)
		problems, notes := gate(t, root)
		if problems != "" {
			t.Errorf("broken at the base already: %s", problems)
		}
		wants(t, notes, "NOT scanned for windows/amd64")
	})

	t.Run("an untidy module does not hide other problems", func(t *testing.T) {
		root := repo(t)
		nested(t, root, "nested")
		write(t, root, "nested/go.mod", goMod("example.com/root/nested", ""))
		write(t, root, "b.go", vulnerable)
		problems, notes := gate(t, root)
		wants(t, problems, "nested: go.mod or go.sum is not tidy", "GO-2000-0001")
		wants(t, notes, "nested: not scanned")
	})

	t.Run("a replaced module", func(t *testing.T) {
		root := repo(t)
		nested(t, root, "nested")
		write(t, root, "fork/go.mod", "module example.com/vuln\n\ngo 1.22\n")
		write(t, root, "fork/vuln.go", "package vuln\n\nfunc Parse() {}\n")
		// Pointing at this repository is how a nested module builds against it.
		sh(t, filepath.Join(root, "nested"), "go", "mod", "edit", "-replace=example.com/root=..")
		if problems, _ := gate(t, root); strings.Contains(problems, "replaces") {
			t.Errorf("the repository's own module: %s", problems)
		}
		sh(t, filepath.Join(root, "nested"), "go", "mod", "edit", "-replace=example.com/vuln=../fork")
		problems, _ := gate(t, root)
		wants(t, problems, "nested: go.mod replaces example.com/vuln with ../fork", "-dropreplace=example.com/vuln")
	})

	t.Run("a dependency listed for a nested module only", func(t *testing.T) {
		root := repo(t)
		nested(t, root, "nested")
		allow(t, root, "nested")
		problems, _ := gate(t, root)
		wants(t, problems, ".: new direct dependency example.com/vuln", "maintainer")
	})

	t.Run("a tool needs a reason", func(t *testing.T) {
		root := repo(t)
		write(t, root, listPath, "")
		write(t, root, "a.go", "package a\n")
		sh(t, root, "go", "mod", "edit", "-go=1.24", "-droprequire=example.com/vuln")
		sh(t, root, "go", "get", "-tool", "example.com/vuln/cmd/x@v1.0.0")
		sh(t, root, "go", "mod", "tidy")
		problems, _ := gate(t, root)
		wants(t, problems, "new direct dependency example.com/vuln")
	})

	t.Run("a go line that names the root's release", func(t *testing.T) {
		root := repo(t)
		nested(t, root, "nested")
		release := strings.TrimPrefix(strings.Fields(runtime.Version())[0], "go")
		sh(t, filepath.Join(root, "nested"), "go", "mod", "edit", "-go="+release, "-toolchain=none")
		sh(t, filepath.Join(root, "nested"), "go", "mod", "tidy")
		problems, _ := gate(t, root)
		if strings.Contains(problems, "toolchain") || strings.Contains(problems, "not tidy") {
			t.Errorf("no go.mod can satisfy this: %s", problems)
		}
	})

	t.Run("a moved module keeps its old findings", func(t *testing.T) {
		root := repo(t)
		nested(t, root, "nested")
		commit(t, root)
		sh(t, root, "git", "mv", "nested", "moved")
		sh(t, filepath.Join(root, "moved"), "go", "mod", "edit", "-module=example.com/root/moved")
		allow(t, root, "root,moved")
		if problems, _ := gate(t, root); problems != "" {
			t.Errorf("problems = %s", problems)
		}
	})

	t.Run("a new module adds what another module has", func(t *testing.T) {
		root := repo(t)
		nested(t, root, "nested")
		commit(t, root)
		nested(t, root, "moved")
		allow(t, root, "root,nested,moved")
		problems, _ := gate(t, root)
		wants(t, problems, "moved: GO-2000-0001")
	})
}
