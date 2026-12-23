package main

import (
	"bytes"
	"encoding/json"
	"io"
	"m31labs.dev/gosx/internal/bundlepolicy"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/route"
)

func writeCompileFixture(t *testing.T, path, contents string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(contents), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestProjectConfigCompilePages(t *testing.T) {
	dir := t.TempDir()
	cfg, err := loadProjectConfig(dir)
	if err != nil || cfg.Build.Pages.Compile {
		t.Fatalf("default: compile=%t err=%v, want off", cfg.Build.Pages.Compile, err)
	}
	writeCompileFixture(t, filepath.Join(dir, "gosx.config.json"), `{"build":{"pages":{"compile":true}}}`)
	cfg, err = loadProjectConfig(dir)
	if err != nil || !cfg.Build.Pages.Compile {
		t.Fatalf("compile=%t err=%v, want on", cfg.Build.Pages.Compile, err)
	}
	args := goServerBuildArgsWithOptions("out", projectBuildServer{overlay: "overlay.json"})
	if !strings.Contains(strings.Join(args, " "), "-overlay=overlay.json") {
		t.Fatalf("server build args lack the overlay: %v", args)
	}
}

// The generated package is added through an overlay, so the project tree is
// left alone and a plain build keeps interpreting.
func TestPrepareCompiledPagesOverlaysTheProject(t *testing.T) {
	dir := t.TempDir()
	writeCompileFixture(t, filepath.Join(dir, "go.mod"), "module example.com/site\n\ngo 1.26\n")
	writeCompileFixture(t, filepath.Join(dir, "main.go"), "package main\n\nfunc main() {}\n")
	writeCompileFixture(t, filepath.Join(dir, "app", "blog", "[slug]", "page.gsx"), "package blog\n\nfunc Page() Node {\n\treturn <p>{params.slug}</p>\n}\n")
	writeCompileFixture(t, filepath.Join(dir, "app", "scene", "page.gsx"), "package scene\n\nfunc Page() Node {\n\treturn <Scene3D />\n}\n")

	var report bytes.Buffer
	overlay, err := prepareCompiledPages(dir, t.TempDir(), bundlepolicy.Config{}, &report)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(overlay)
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct{ Replace map[string]string }
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatal(err)
	}
	// The generated page, the import into package main and the check command.
	if len(parsed.Replace) != 3 {
		t.Fatalf("overlay = %v", parsed.Replace)
	}
	for virtual := range parsed.Replace {
		if _, err := os.Stat(virtual); !os.IsNotExist(err) {
			t.Errorf("%s was written into the project", virtual)
		}
	}
	for _, want := range []string{"1 of 2 files", "app/scene/page.gsx: the generator compiles nothing in it; it renders <Scene3D>"} {
		if !strings.Contains(report.String(), want) {
			t.Errorf("report lacks %q:\n%s", want, report.String())
		}
	}
}

// TestCompiledPagesCorpus builds the docs example and the docs template app
// with compiled pages and compares every route with the path on and off.
func TestCompiledPagesCorpus(t *testing.T) {
	if testing.Short() {
		t.Skip("builds two server binaries")
	}
	t.Run("gosx-docs", func(t *testing.T) {
		dir, err := filepath.Abs(filepath.Join("..", "..", "examples", "gosx-docs"))
		if err != nil {
			t.Fatal(err)
		}
		// Serve from a copy, so a page that fails can be added beside the
		// real ones and reach app/error.gsx.
		root := t.TempDir()
		for _, part := range []string{"app", "public"} {
			if err := os.CopyFS(filepath.Join(root, part), os.DirFS(filepath.Join(dir, part))); err != nil {
				t.Fatal(err)
			}
		}
		compareCompiledProject(t, dir, root,
			[]string{"/docs/routing/examples/intro", "/docs/guides/smoke", "/docs/guides/terrain", "/no-such-page", "/docs/no-such-page"},
			"app/error.gsx", "app/docs/guides/[slug]/page.gsx")
	})
	t.Run("docs-template", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "site")
		if err := RunInit(dir, "example.com/site", "docs"); err != nil {
			t.Fatal(err)
		}
		// Written before the build, so these fail inside generated code and
		// reach a generated error page below the root one.
		writeCompileFixture(t, filepath.Join(dir, "app", "docs", "error.gsx"), "package docs\n\nfunc ErrorPage() Node {\n\treturn <p>docs failed</p>\n}\n")
		writeCompileFixture(t, filepath.Join(dir, "app", "docs", "zz-broken", "page.gsx"), brokenPage)
		compareCompiledProject(t, dir, dir, []string{"/docs/zz-broken", "/no-such-page", "/docs/no-such-page"},
			"app/error.gsx", "app/docs/error.gsx", "app/docs/zz-broken/page.gsx")
	})
}

// A strict page with props and no loader fails to render, which the file router
// answers with error.gsx.
const failingPage = "package boom\n\ntype PageProps struct{ Title string }\n\ncomponent Page(props: PageProps) {\n\treturn <p>{props.Title}</p>\n}\n"

// brokenPage fails while it renders, in production too.
const brokenPage = "package broken\n\nfunc Page() Node {\n\treturn <main><Image src=\"/x.png\" alt=\"x\" format=\"bogus\" /></main>\n}\n"

// renderErrors is the sorted render errors a server logged, without times.
func renderErrors(log string) string {
	var out []string
	for _, line := range strings.Split(log, "\n") {
		if at := strings.Index(line, "render error"); at >= 0 {
			out = append(out, line[at:])
		}
	}
	sort.Strings(out)
	return strings.Join(out, "\n")
}

// compareCompiledProject builds dir with compiled pages and serves the files
// under root, which holds the same app.
func compareCompiledProject(t *testing.T, dir, root string, extraPaths []string, mustServe ...string) {
	var report bytes.Buffer
	overlay, err := prepareCompiledPages(dir, t.TempDir(), bundlepolicy.Config{}, &report)
	if err != nil {
		t.Fatal(err)
	}
	t.Log("\n" + report.String())
	binary := filepath.Join(t.TempDir(), "app"+targetExecutableExt())
	if built, err := buildServerBinaryWithOptions(dir, binary, projectBuildServer{overlay: overlay}); err != nil || !built {
		t.Fatalf("build: built=%t err=%v", built, err)
	}
	routes, err := route.ScanDir(filepath.Join(dir, "app"))
	if err != nil {
		t.Fatal(err)
	}
	paths := append([]string{"/zz-failing-page"}, extraPaths...)
	for _, page := range routes.Pages {
		if len(page.Params) == 0 {
			paths = append(paths, page.RoutePath)
		}
	}
	sort.Strings(paths)

	// The check that gosx build runs: silent for the app as built, and loud
	// for a file that changed afterwards.
	var warnings bytes.Buffer
	verifyCompiledPages(dir, root, overlay, &warnings)
	if warnings.Len() != 0 {
		t.Errorf("unchanged app: %s", warnings.String())
	}
	writeCompileFixture(t, filepath.Join(root, "app", "zz-failing-page", "page.gsx"), failingPage)

	off, offLog := serveAndFetch(t, root, binary, "off", paths)
	again, _ := serveAndFetch(t, root, binary, "off", paths)
	on, log := serveAndFetch(t, root, binary, "log", paths)

	compared, unstable := 0, []string(nil)
	for _, path := range paths {
		if off[path] != again[path] {
			// Two interpreted runs differ, so bytes cannot be compared.
			unstable = append(unstable, path)
			continue
		}
		compared++
		if on[path] != off[path] {
			t.Errorf("%s: compiled and interpreted responses differ: %s", path, firstDifference(on[path], off[path]))
		}
	}
	served := map[string]bool{}
	for _, match := range regexp.MustCompile(`serving compiled page (\S+)`).FindAllStringSubmatch(log, -1) {
		served[match[1]] = true
	}
	t.Logf("%d routes compared byte for byte, %d differ between two interpreted runs %v, %d generated files served", compared, len(unstable), unstable, len(served))
	if got, want := renderErrors(log), renderErrors(offLog); got != want {
		t.Errorf("logged errors differ\ncompiled:\n%s\ninterpreted:\n%s", got, want)
	}
	if slices.Contains(mustServe, "app/docs/zz-broken/page.gsx") {
		if !strings.Contains(renderErrors(offLog), "bogus") {
			t.Errorf("the broken page logged no error:\n%s", offLog)
		}
	}
	for _, name := range mustServe {
		if !served[name] {
			t.Errorf("%s was never served compiled", name)
		}
	}
	if status, _, _ := strings.Cut(off["/zz-failing-page"], "\n"); !strings.HasPrefix(status, "500") {
		t.Errorf("failing page: status %s, want 500", status)
	}
	layout := filepath.Join(root, "app", "layout.gsx")
	source, err := os.ReadFile(layout)
	if err != nil {
		t.Fatal(err)
	}
	writeCompileFixture(t, layout, string(source)+"\n// edited after the build\n")
	defer writeCompileFixture(t, layout, string(source))
	// Also when the server is built for another system.
	other := "linux"
	if runtime.GOOS == "linux" {
		other = "windows"
	}
	t.Setenv("GOOS", other)
	warnings.Reset()
	verifyCompiledPages(dir, root, overlay, &warnings)
	t.Setenv("GOOS", runtime.GOOS)
	if want := "app/layout.gsx: the source file differs"; !strings.Contains(warnings.String(), want) {
		t.Errorf("edited layout: warnings %q lack %q", warnings.String(), want)
	}
	_, log = serveAndFetch(t, root, binary, "", []string{"/"})
	if want := "compiled page app/layout.gsx is not used"; strings.Count(log, want) != 1 {
		t.Errorf("edited layout: want one %q at startup, log:\n%s", want, log)
	}
	if compared == 0 || len(served) == 0 {
		t.Fatalf("nothing proven; server log:\n%s", log)
	}
}

// Values that differ between any two processes.
var compiledCorpusNoise = regexp.MustCompile(`nonce="[^"]*"|data-gosx-request-id="[^"]*"|"requestID":"[^"]*"`)

// maskPort hides the server's port, which differs between two runs. It changes
// addresses only, because a coordinate in a page can contain the same digits.
func maskPort(body, port string) string {
	address := regexp.MustCompile(`((?:localhost|127\.0\.0\.1)(?::|%3A))` + port + `\b`)
	return address.ReplaceAllString(body, "${1}PORT")
}

func TestMaskPortChangesAddressesOnly(t *testing.T) {
	body := `{"z":10.799673443357765,"url":"http://localhost:43357/a","src":"http%3A%2F%2F127.0.0.1%3A43357%2Fb"}`
	want := `{"z":10.799673443357765,"url":"http://localhost:PORT/a","src":"http%3A%2F%2F127.0.0.1%3APORT%2Fb"}`
	if got := maskPort(body, "43357"); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
}

func serveAndFetch(t *testing.T, dir, binary, mode string, paths []string) (map[string]string, string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	listener.Close()
	var log bytes.Buffer
	cmd := exec.Command(binary)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"PORT="+port, "GOSX_APP_ROOT="+dir, "GOSX_ENV=production",
		"SESSION_SECRET=compiled-pages-corpus-secret", "PUBLIC_URL=http://localhost:"+port,
		"GOSX_COMPILED_PAGES="+mode)
	cmd.Stdout, cmd.Stderr = &log, &log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()
	base := "http://127.0.0.1:" + port
	client := &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		if response, err := client.Get(base + "/no-such-page"); err == nil {
			response.Body.Close()
			break
		}
		if time.Now().After(deadline) {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			t.Fatalf("server did not start:\n%s", log.String())
		}
	}
	bodies := make(map[string]string, len(paths))
	for _, path := range paths {
		response, err := client.Get(base + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		bodies[path] = response.Status + "\n" + compiledCorpusNoise.ReplaceAllString(maskPort(string(body), port), "NOISE")
	}
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	return bodies, log.String()
}

func firstDifference(a, b string) string {
	i := 0
	for i < len(a) && i < len(b) && a[i] == b[i] {
		i++
	}
	from := max(i-80, 0)
	return "compiled " + a[from:min(i+80, len(a))] + " | interpreted " + b[from:min(i+80, len(b))]
}
