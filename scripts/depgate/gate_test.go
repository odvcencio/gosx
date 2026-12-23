package main

import (
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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

// fixtures installs the scanner and points the gate at the local proxy and
// database, and returns their folders.
func fixtures(t *testing.T) (database, modules string) {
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
	return db, proxy
}

// serve answers with the files of dir, gzipped when the name ends in .gz, after
// bad has had its turn. bad returns true when it answered itself.
func serve(t *testing.T, dir string, bad func(http.ResponseWriter, *http.Request) bool) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if bad(w, r) {
			return
		}
		name, packed := strings.CutSuffix(r.URL.Path, ".gz")
		body, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name)))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		if !packed {
			w.Write(body)
			return
		}
		z := gzip.NewWriter(w)
		z.Write(body)
		z.Close()
	}))
	t.Cleanup(server.Close)
	return server.URL
}

// drop closes the connection without an answer.
func drop(w http.ResponseWriter, _ *http.Request) bool {
	conn, _, err := w.(http.Hijacker).Hijack()
	if err == nil {
		conn.Close()
	}
	return true
}

// cut promises more bytes than it sends.
func cut(w http.ResponseWriter, _ *http.Request) bool {
	w.Header().Set("Content-Length", "1000")
	w.Write([]byte{0x1f, 0x8b, 8, 0})
	return true
}

func once(bad func(http.ResponseWriter, *http.Request) bool) func(http.ResponseWriter, *http.Request) bool {
	var done atomic.Bool
	return func(w http.ResponseWriter, r *http.Request) bool {
		return !done.Swap(true) && bad(w, r)
	}
}

// A database that answers badly must never let a change pass unscanned.
func TestBadDatabase(t *testing.T) {
	db, _ := fixtures(t)
	defer func(d time.Duration) { retryPause = d }(retryPause)
	retryPause = 0
	root := repo(t)
	write(t, root, "b.go", "package a\n\nimport \"example.com/vuln\"\n\nfunc B() { vuln.Parse() }\n")

	status := func(code int) func(http.ResponseWriter, *http.Request) bool {
		return func(w http.ResponseWriter, _ *http.Request) bool {
			w.WriteHeader(code)
			return true
		}
	}
	page := func(w http.ResponseWriter, _ *http.Request) bool {
		w.Write([]byte("<html>sign in to continue</html>"))
		return true
	}
	// getOnly lets the first request through, which asks if the database exists.
	getOnly := func(bad func(http.ResponseWriter, *http.Request) bool) func(http.ResponseWriter, *http.Request) bool {
		return func(w http.ResponseWriter, r *http.Request) bool { return r.Method == http.MethodGet && bad(w, r) }
	}
	for name, bad := range map[string]func(http.ResponseWriter, *http.Request) bool{
		"every connection dropped": drop,
		"reads dropped":            getOnly(drop),
		"403":                      getOnly(status(http.StatusForbidden)),
		"404":                      getOnly(status(http.StatusNotFound)),
		"a web page":               getOnly(page),
		"a body cut off":           getOnly(cut),
	} {
		t.Run(name, func(t *testing.T) {
			vulnDB = serve(t, db, bad)
			problems, err := run(root, "HEAD", false, io.Discard)
			if !errors.As(err, new(hostError)) || !strings.Contains(err.Error(), "not at fault") {
				t.Errorf("err = %v, problems = %q; want a failure that is not the change's", err, problems)
			}
		})
	}
	t.Run("only the first answer fails", func(t *testing.T) {
		vulnDB = serve(t, db, getOnly(once(drop)))
		problems, _ := gate(t, root)
		wants(t, problems, "GO-2000-0001")
	})
}

func TestBadProxy(t *testing.T) {
	_, proxy := fixtures(t)
	defer func(d time.Duration) { retryPause = d }(retryPause)
	retryPause = 0
	for name, bad := range map[string]func(http.ResponseWriter, *http.Request) bool{"dropped": drop, "cut off": cut} {
		t.Run(name, func(t *testing.T) {
			root := repo(t)
			t.Setenv("GOPROXY", serve(t, proxy, once(bad)))
			t.Setenv("GOMODCACHE", t.TempDir())
			t.Cleanup(func() { sh(t, ".", "go", "clean", "-modcache") })
			if problems, _ := gate(t, root); problems != "" {
				t.Errorf("problems = %s", problems)
			}
		})
	}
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

	for _, tags := range []string{"gosx_tiny_runtime && gosx_runtime_core", "gosx_tiny_runtime && gosx_runtime_engine",
		"gosx_runtime_collab", "gosx_tiny_runtime && gosx_tiny_islands_only"} {
		t.Run("a vulnerable call only in a browser runtime with "+tags, func(t *testing.T) {
			root := repo(t)
			write(t, root, "client/wasm/w.go", "package main\n\nfunc main() {}\n")
			write(t, root, "client/wasm/tagged.go", "//go:build js && wasm && "+tags+"\n\npackage main\n\nimport \"example.com/vuln\"\n\nfunc init() { vuln.Parse() }\n")
			problems, _ := gate(t, root)
			wants(t, problems, "GO-2000-0001", "tagged.go", "-tags=")
		})
	}

	t.Run("a go line newer than the root's release", func(t *testing.T) {
		root := repo(t)
		nested(t, root, "nested")
		sh(t, filepath.Join(root, "nested"), "go", "mod", "edit", "-go=1.99.0")
		problems, _ := gate(t, root)
		if want := "nested needs Go 1.99.0; raise the toolchain line in every go.mod to go1.99.0"; problems != want {
			t.Errorf("problems = %q, want only %q", problems, want)
		}
	})

	t.Run("an ignored folder", func(t *testing.T) {
		root := repo(t)
		sh(t, root, "go", "mod", "edit", "-go=1.25", "-ignore=./sub")
		problems, _ := gate(t, root)
		wants(t, problems, ".: go.mod ignores ./sub")
	})

	t.Run("a nested module may build against another one here", func(t *testing.T) {
		root := repo(t)
		nested(t, root, "lib")
		nested(t, root, "app")
		allow(t, root, "root,lib,app")
		sh(t, filepath.Join(root, "app"), "go", "mod", "edit", "-replace=example.com/root/lib=../lib")
		if problems, _ := gate(t, root); strings.Contains(problems, "replaces") {
			t.Errorf("problems = %s", problems)
		}
	})

	t.Run("a branch behind its base", func(t *testing.T) {
		root := repo(t)
		write(t, root, "b.go", vulnerable)
		commit(t, root)
		sh(t, root, "git", "branch", "main-line")
		write(t, root, "c.go", "package a\n")
		commit(t, root)
		sh(t, root, "git", "checkout", "--quiet", "main-line")
		sh(t, root, "git", "rm", "--quiet", "b.go")
		commit(t, root)
		sh(t, root, "git", "checkout", "--quiet", "-")
		found, err := run(root, "main-line", false, io.Discard)
		if err != nil || len(found) != 0 {
			t.Errorf("the base branch fixed it after this one started: %q, %v", found, err)
		}
	})
}
