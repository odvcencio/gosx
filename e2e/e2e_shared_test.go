//go:build e2e

// Shared harness for the browser e2e suites (ported from the retired
// playwright-based e2e/*.test.mjs files). Each suite boots the gosx-docs
// example app with `go run ./cmd/gosx dev ./examples/gosx-docs`, drives a
// locally installed Chrome/Chromium through chromedp, and tears both down.
//
// Run with: go test -tags e2e ./e2e
package e2e

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"m31labs.dev/gosx/runtimetest"

	"github.com/chromedp/cdproto/network"
	cdppage "github.com/chromedp/cdproto/page"
	cdpruntime "github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/browsertest"
	"m31labs.dev/gosx/internal/localapp"
)

// e2eChromePath resolves the browser binary: GOSX_E2E_CHROME first,
// PLAYWRIGHT_CHROMIUM_EXECUTABLE for backwards compatibility with the old
// harness, CHROME_PATH, then well-known names on PATH. Skips when absent.
func e2eChromePath(t *testing.T) string {
	t.Helper()
	for _, env := range []string{"GOSX_E2E_CHROME", "PLAYWRIGHT_CHROMIUM_EXECUTABLE", "CHROME_PATH"} {
		if path := os.Getenv(env); path != "" {
			return path
		}
	}
	return findChrome(t)
}

// e2eWindowsRelay reports whether the browser is Windows Chrome reached through the local GPU gate's shim
// (GOSX_E2E_CHROME=.../fake-chrome.sh). Such a browser cannot reach a 127.0.0.1 listener in WSL, only a
// listener on every interface at localhost:<port>.
func e2eWindowsRelay() bool {
	return filepath.Base(os.Getenv("GOSX_E2E_CHROME")) == "fake-chrome.sh"
}

// e2eExposeToWindows forwards a WSL loopback server to an all-interface listener and returns the localhost URL
// that Windows Chrome can open. The forwarder ends with the test.
func e2eExposeToWindows(t *testing.T, loopbackURL string) string {
	t.Helper()
	target := strings.TrimPrefix(loopbackURL, "http://")
	l, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatalf("listen for the Windows relay: %v", err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			in, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				out, err := net.Dial("tcp", target)
				if err != nil {
					_ = in.Close()
					return
				}
				go func() { _, _ = io.Copy(out, in); _ = out.Close() }()
				_, _ = io.Copy(in, out)
				_ = in.Close()
			}()
		}
	}()
	return fmt.Sprintf("http://localhost:%d", l.Addr().(*net.TCPAddr).Port)
}

func e2eRepoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	return root
}

// withHostCompat serves the host script for standalone pages using either bootstrap URL layout.
func withHostCompat(t *testing.T, root string, next http.HandlerFunc) http.HandlerFunc {
	path := runtimetest.File(t, "host-compat.js")
	return func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/host-compat.js", "/gosx/host-compat.js":
			w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
			http.ServeFile(w, r, path)
		default:
			next(w, r)
		}
	}
}

// docsApp is a running `gosx dev ./examples/gosx-docs` process.
type docsApp struct {
	baseURL string
	logs    *logBuffer
}

type logBuffer struct {
	mu  sync.Mutex
	buf strings.Builder
}

func (l *logBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *logBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

// startDocsApp launches the gosx-docs dev server on the given base URL and
// waits for /readyz. The process group is killed on test cleanup.
func startDocsApp(t *testing.T, baseURL string) *docsApp {
	t.Helper()
	return startDevApp(t, filepath.Join(e2eRepoRoot(t), "examples", "gosx-docs"), baseURL)
}

// devReadyTimeout is how long a cold gosx dev start may take to answer /readyz.
// A cold start builds the runtime wasm and compiles the app: 14 s on a loaded
// Apple laptop with an empty Go build cache, so a hosted two-core runner needs
// several times that. Building the gosx binary itself is a separate step with
// its own budget (see gosxDevBinary).
const devReadyTimeout = 120 * time.Second

var (
	gosxBinaryOnce sync.Once
	gosxBinaryPath string
	gosxBinaryErr  error
)

// gosxDevBinary builds ./cmd/gosx once per test run and returns its path.
// `go run ./cmd/gosx dev` compiled the CLI inside the readiness wait and printed
// nothing meanwhile, so a slow compile looked like a hung dev server (run
// 42660330228).
func gosxDevBinary(t *testing.T, root string) string {
	t.Helper()
	gosxBinaryOnce.Do(func() {
		dir, err := toolDir()
		if err != nil {
			gosxBinaryErr = err
			return
		}
		path := filepath.Join(dir, "gosx")
		started := time.Now()
		build := exec.Command("go", "build", "-o", path, "./cmd/gosx")
		build.Dir = root
		if output, err := build.CombinedOutput(); err != nil {
			gosxBinaryErr = fmt.Errorf("build gosx CLI: %v\n%s", err, output)
			return
		}
		gosxBinaryPath = path
		t.Logf("built the gosx CLI in %s", time.Since(started).Round(time.Millisecond))
	})
	if gosxBinaryErr != nil {
		t.Fatal(gosxBinaryErr)
	}
	return gosxBinaryPath
}

// toolDir is the folder of the programs that several tests share.
var toolDir = sync.OnceValues(func() (string, error) { return os.MkdirTemp("", "gosx-e2e-bin-") })

func TestMain(m *testing.M) {
	code := m.Run()
	if dir, err := toolDir(); err == nil {
		_ = os.RemoveAll(dir)
	}
	os.Exit(code)
}

// toolCacheBin installs internal/toolcache once per test run and returns the
// folder to put first on PATH. Its entries stay in GOSX_TOOL_CACHE when that is
// set, and are deleted with the other programs otherwise.
var toolCacheBin = sync.OnceValues(func() (string, error) {
	dir, err := toolDir()
	if err != nil {
		return "", err
	}
	program := filepath.Join(dir, "toolcache")
	if output, err := exec.Command("go", "build", "-o", program, "m31labs.dev/gosx/internal/toolcache").CombinedOutput(); err != nil {
		return "", fmt.Errorf("build the tool cache: %w\n%s", err, output)
	}
	cache := os.Getenv("GOSX_TOOL_CACHE")
	if cache == "" {
		cache = filepath.Join(dir, "tools")
	}
	var stderr strings.Builder
	install := exec.Command(program, "install", cache)
	install.Stderr = &stderr
	output, err := install.Output()
	if err != nil {
		return "", fmt.Errorf("install the tool cache: %w\n%s", err, stderr.String())
	}
	return strings.TrimSpace(string(output)), nil
})

// productionBuild prepares gosx build --prod with args, to run in dir. TinyGo
// and wasm-opt make the same runtime for every app here, so the first build of a
// test run compiles it and the others get the same bytes back. All other steps
// run each time.
func productionBuild(t *testing.T, dir string, args ...string) *exec.Cmd {
	t.Helper()
	tools, err := toolCacheBin()
	if err != nil {
		t.Fatal(err)
	}
	build := exec.Command(gosxDevBinary(t, e2eRepoRoot(t)), append([]string{"build", "--prod"}, args...)...)
	build.Dir = dir
	build.Env = append(os.Environ(), "GOWORK=off", "PATH="+tools+string(os.PathListSeparator)+os.Getenv("PATH"))
	return build
}

func startDevApp(t *testing.T, appDir, baseURL string) *docsApp {
	t.Helper()
	root := e2eRepoRoot(t)
	port := baseURL[strings.LastIndex(baseURL, ":")+1:]

	logs := &logBuffer{}
	cmd := exec.Command(gosxDevBinary(t, root), "dev", appDir)
	cmd.Dir = root
	localEnv, err := localapp.Environment(os.Environ(), port)
	if err != nil {
		t.Fatal(err)
	}
	cmd.Env = append(localEnv, "PUBLIC_URL="+baseURL)
	cmd.Stdout = logs
	cmd.Stderr = logs
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start gosx dev: %v", err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		}
		done := make(chan struct{})
		go func() {
			_ = cmd.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			if cmd.Process != nil {
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			}
			<-done
		}
		if t.Failed() {
			t.Logf("gosx dev log:\n%s", logs.String())
		}
	})

	app := &docsApp{baseURL: baseURL, logs: logs}
	// The gosx binary is already built, so this budget covers only what gosx dev
	// does: stage assets (a cold wasm build), compile the app, and start it. Its
	// stage log lines ("gosx dev: ...") in the failure output show which one ran long.
	started := time.Now()
	if err := waitForHealthy(baseURL+"/readyz", devReadyTimeout); err != nil {
		t.Fatalf("%v (gosx dev started %s ago)\n\nLogs:\n%s", err, time.Since(started).Round(time.Second), logs.String())
	}
	t.Logf("gosx dev answered /readyz after %s", time.Since(started).Round(time.Millisecond))
	if e2eWindowsRelay() {
		app.baseURL = e2eExposeToWindows(t, baseURL)
	}
	return app
}

// All production docs tests in a shard use the same sources. Share the
// immutable build within this process, including a failure, so a failed build
// can never fall back to stale files from an earlier run.
var productionDocsBuild struct {
	once sync.Once
	err  error
}

// startProductionDocsApp gives each test its own server and cleanup. The
// production build exercises hashed runtime URLs and immutable metadata.
func startProductionDocsApp(t *testing.T) *docsApp {
	t.Helper()
	root := e2eRepoRoot(t)
	dist := os.Getenv("GOSX_E2E_DOCS_DIST")
	if dist == "" {
		build := productionBuild(t, root, "./examples/gosx-docs")
		productionDocsBuild.once.Do(func() {
			started := time.Now()
			if output, err := build.CombinedOutput(); err != nil {
				productionDocsBuild.err = fmt.Errorf("build production docs: %w\n%s", err, output)
				return
			}
			t.Logf("built production docs in %s", time.Since(started).Round(time.Millisecond))
		})
		if productionDocsBuild.err != nil {
			t.Fatal(productionDocsBuild.err)
		}
		dist = filepath.Join(root, "examples", "gosx-docs", "dist")
	}
	if !filepath.IsAbs(dist) {
		dist = filepath.Join(root, dist)
	}

	port := freeE2EPort(t)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	logs := startBuiltFixture(t, dist, port)
	app := &docsApp{baseURL: baseURL, logs: logs}
	if err := waitForHealthy(baseURL+"/readyz", 45*time.Second); err != nil {
		t.Fatalf("%v\n\nLogs:\n%s", err, logs.String())
	}
	if e2eWindowsRelay() {
		app.baseURL = e2eExposeToWindows(t, baseURL)
	}
	return app
}

func waitForHealthy(url string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	lastError := ""
	client := &http.Client{
		Timeout: 2 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	requested, parseErr := http.NewRequest(http.MethodGet, url, nil)
	if parseErr != nil {
		return fmt.Errorf("invalid health URL %q: %w", url, parseErr)
	}
	probePath := requested.URL.Path
	for time.Now().Before(deadline) {
		resp, err := client.Get(url)
		if err == nil {
			status := resp.StatusCode
			if status >= http.StatusOK && status < http.StatusMultipleChoices {
				if strings.HasSuffix(probePath, "/healthz") || strings.HasSuffix(probePath, "/readyz") {
					var payload struct {
						OK bool `json:"ok"`
					}
					decodeErr := json.NewDecoder(resp.Body).Decode(&payload)
					resp.Body.Close()
					if decodeErr == nil && payload.OK {
						return nil
					}
					lastError = fmt.Sprintf("status %d without an ok readiness payload", status)
				} else {
					resp.Body.Close()
					return nil
				}
			} else {
				resp.Body.Close()
				lastError = fmt.Sprintf("status %d", status)
			}
		} else {
			lastError = err.Error()
		}
		time.Sleep(250 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for %s: %s", url, lastError)
}

func freeE2EPort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve free port: %v", err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	_ = l.Close()
	return port
}

// browserPage is a chromedp tab with console/pageerror/request capture.
type browserPage struct {
	ctx        context.Context
	mu         sync.Mutex
	console    strings.Builder
	pageErrors []string
	requests   []string
}

func (p *browserPage) Console() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.console.String()
}

func (p *browserPage) PageErrors() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.pageErrors...)
}

func (p *browserPage) Requests() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.requests...)
}

func (p *browserPage) anyRequest(match func(string) bool) bool {
	for _, url := range p.Requests() {
		if match(url) {
			return true
		}
	}
	return false
}

// newBrowserPage starts a fresh headless browser with the given extra flags
// and returns an event-instrumented tab. initScript, when non-empty, runs
// before every document in the tab (playwright addInitScript equivalent).
func newBrowserPage(t *testing.T, chrome string, extraFlags map[string]any, width, height int, initScript string, timeout time.Duration) *browserPage {
	t.Helper()
	args := []string{"--no-sandbox", "--mute-audio", fmt.Sprintf("--window-size=%d,%d", width, height)}
	names := make([]string, 0, len(extraFlags))
	for name := range extraFlags {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		switch value := extraFlags[name].(type) {
		case string:
			args = append(args, "--"+name+"="+value)
		case bool:
			if !value {
				t.Fatalf("unsupported disabled Chrome flag %q", name)
			}
			args = append(args, "--"+name)
		default:
			t.Fatalf("unsupported Chrome flag %q", name)
		}
	}
	browser, err := browsertest.Start(t.Context(), chrome, args...)
	if err != nil {
		t.Fatalf("start Chrome: %v", err)
	}
	ctx, timeoutCancel := context.WithTimeout(browser.Context, timeout)
	t.Cleanup(func() {
		timeoutCancel()
		browser.Close()
	})

	page := &browserPage{ctx: ctx}
	attachPageListeners(ctx, page)

	actions := []chromedp.Action{network.Enable()}
	if initScript != "" {
		actions = append(actions, chromedp.ActionFunc(func(ctx context.Context) error {
			_, err := cdppage.AddScriptToEvaluateOnNewDocument(initScript).Do(ctx)
			return err
		}))
	}
	if err := chromedp.Run(ctx, actions...); err != nil {
		if browserUnavailable(err) {
			skipOrFailChrome(t, chromeRequired(), "chrome could not start in this environment: %v", err)
		}
		t.Fatalf("initialize browser: %v", err)
	}
	return page
}

func attachPageListeners(ctx context.Context, page *browserPage) {
	chromedp.ListenTarget(ctx, func(ev any) {
		switch ev := ev.(type) {
		case *cdpruntime.EventConsoleAPICalled:
			var parts []string
			for _, arg := range ev.Args {
				if arg.Value != nil {
					parts = append(parts, string(arg.Value))
				} else if arg.Description != "" {
					parts = append(parts, arg.Description)
				}
			}
			page.mu.Lock()
			fmt.Fprintf(&page.console, "[console.%s] %s\n", ev.Type, strings.Join(parts, " "))
			page.mu.Unlock()
		case *cdpruntime.EventExceptionThrown:
			msg := ""
			if ev.ExceptionDetails != nil {
				msg = ev.ExceptionDetails.Error()
			}
			page.mu.Lock()
			page.pageErrors = append(page.pageErrors, msg)
			fmt.Fprintf(&page.console, "[pageerror] %s\n", msg)
			page.mu.Unlock()
		case *network.EventRequestWillBeSent:
			page.mu.Lock()
			page.requests = append(page.requests, ev.Request.URL)
			page.mu.Unlock()
		}
	})
}

// navigate loads a URL and returns the HTTP status of the main document.
func (p *browserPage) navigate(t *testing.T, url string) int {
	t.Helper()
	var status int64
	var statusMu sync.Mutex
	listenCtx, cancel := context.WithCancel(p.ctx)
	defer cancel()
	chromedp.ListenTarget(listenCtx, func(ev any) {
		if resp, ok := ev.(*network.EventResponseReceived); ok {
			if resp.Type == network.ResourceTypeDocument {
				statusMu.Lock()
				status = resp.Response.Status
				statusMu.Unlock()
			}
		}
	})
	err := chromedp.Run(p.ctx, chromedp.Navigate(url))
	// A new WSL port can take a moment to appear on Windows localhost: retry a refused load through the relay.
	for i := 0; err != nil && e2eWindowsRelay() && strings.Contains(err.Error(), "ERR_CONNECTION_REFUSED") && i < 20; i++ {
		time.Sleep(500 * time.Millisecond)
		err = chromedp.Run(p.ctx, chromedp.Navigate(url))
	}
	if err != nil {
		t.Fatalf("navigate %s: %v", url, err)
	}
	statusMu.Lock()
	defer statusMu.Unlock()
	return int(status)
}

// eval evaluates a JS expression, decoding the result into out (pass nil to
// ignore the result). Promise results are awaited.
func (p *browserPage) eval(t *testing.T, expr string, out any) {
	t.Helper()
	if err := p.tryEval(expr, out); err != nil {
		t.Fatalf("evaluate %q: %v", truncateForLog(expr), err)
	}
}

func (p *browserPage) tryEval(expr string, out any) error {
	opts := []chromedp.EvaluateOption{
		func(ep *cdpruntime.EvaluateParams) *cdpruntime.EvaluateParams {
			return ep.WithAwaitPromise(true)
		},
	}
	if out == nil {
		var ignored any
		return chromedp.Run(p.ctx, chromedp.Evaluate(expr, &ignored, opts...))
	}
	return chromedp.Run(p.ctx, chromedp.Evaluate(expr, out, opts...))
}

// waitFor polls a JS boolean expression until it is true or the timeout
// elapses (playwright waitForFunction / waitForSelector equivalent).
func (p *browserPage) waitFor(t *testing.T, expr string, timeout time.Duration, what string) {
	t.Helper()
	if !p.pollFor(expr, timeout) {
		t.Fatalf("timed out after %s waiting for %s\n\nConsole:\n%s", timeout, what, p.Console())
	}
}

func (p *browserPage) pollFor(expr string, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		var ok bool
		if err := p.tryEval(expr, &ok); err == nil && ok {
			return true
		}
		time.Sleep(100 * time.Millisecond)
	}
	return false
}

// screenshotElement captures a PNG of the first element matching the CSS
// selector.
func (p *browserPage) screenshotElement(t *testing.T, selector string) []byte {
	t.Helper()
	var buf []byte
	if err := chromedp.Run(p.ctx, chromedp.Screenshot(selector, &buf, chromedp.ByQuery)); err != nil {
		t.Fatalf("screenshot %s: %v", selector, err)
	}
	return buf
}

func truncateForLog(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > 120 {
		return s[:120] + "..."
	}
	return s
}

func containsString(haystack []string, needle string) bool {
	for _, s := range haystack {
		if s == needle {
			return true
		}
	}
	return false
}
