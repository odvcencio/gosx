package dev

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/server"
)

func TestCSSOnlyChangeHotSwapsWithoutReloadOrRestart(t *testing.T) {
	dir := t.TempDir()
	buildDir := t.TempDir()
	cssPath := filepath.Join(dir, "public", "styles.css")
	writeTestFile(t, cssPath, []byte("body { color: red; }\n"))

	restarts := 0
	s := &Server{
		Dir:      dir,
		BuildDir: buildDir,
		OnChange: func() error {
			restarts++
			return nil
		},
		PreflightChange: func([]string) error {
			t.Fatal("CSS-only change must not run Go/GSX preflight")
			return nil
		},
	}

	events := captureEvents(t, s)
	s.emitChange([]string{cssPath})
	got := drainEvents(events)

	if restarts != 0 {
		t.Fatalf("CSS-only change restarted app %d times", restarts)
	}
	if _, ok := got["reload"]; ok {
		t.Fatalf("CSS-only change must not trigger reload; got %v", keys(got))
	}
	ev, ok := got["css"]
	if !ok || !strings.Contains(ev.Data, "public/styles.css") {
		t.Fatalf("expected css SSE event with public/styles.css; got %+v", got)
	}
	staged, err := os.ReadFile(filepath.Join(buildDir, "css", "public", "styles.css"))
	if err != nil || string(staged) != "body { color: red; }\n" {
		t.Fatalf("expected restaged CSS in BuildDir/css, got %q, %v", string(staged), err)
	}
}

func TestProxyAutoInjectsInspectorUnlessOptedOut(t *testing.T) {
	page := "<!doctype html><html><head></head><body>ok</body></html>"
	withInspector := (&Server{}).injectDevScripts(page)
	if !strings.Contains(withInspector, server.DevtoolsInspectorPath) {
		t.Fatalf("expected Inspector script tag auto-injected by default, got %q", withInspector)
	}
	withoutInspector := (&Server{DisableInspector: true}).injectDevScripts(page)
	if strings.Contains(withoutInspector, server.DevtoolsInspectorPath) {
		t.Fatalf("expected DisableInspector to opt out of Inspector auto-injection, got %q", withoutInspector)
	}
}

func TestProxyServesCompileErrorOverlayAndPreservesHealthyFallback(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, "<!doctype html><html><head></head><body><main>healthy app</main></body></html>")
	}))
	srv := &Server{
		Dir:         t.TempDir(),
		BuildDir:    t.TempDir(),
		ProxyTarget: upstream.URL,
	}
	srv.SetProxyTarget(upstream.URL)

	// Record healthy response first.
	req := httptest.NewRequest(http.MethodGet, "http://gosx.test/", nil)
	req.Header.Set("Sec-Fetch-Dest", "document")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "healthy app") {
		t.Fatalf("initial healthy response failed: %d %q", rec.Code, rec.Body.String())
	}

	// Shut down upstream to simulate stopped process while healthy (no build error).
	upstream.Close()
	recFallback := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recFallback, req)
	if recFallback.Code != http.StatusOK || !strings.Contains(recFallback.Body.String(), "healthy app") {
		t.Fatalf("expected preserved healthy fallback instead of 502, got %d %q", recFallback.Code, recFallback.Body.String())
	}

	// Now record a compile/preflight error: proxy should render the compile-error overlay page (not 502).
	srv.recordBuildError(errors.New("app/page.gsx:12:4: undefined: missingSymbol"))
	recErr := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recErr, req)
	if recErr.Code == http.StatusBadGateway {
		t.Fatalf("expected informative compile-error overlay instead of 502 Bad Gateway")
	}
	body := recErr.Body.String()
	for _, want := range []string{
		"data-gosx-dev-error-page",
		"undefined: missingSymbol",
		"data-gosx-dev-reload",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("compile error page missing %q: %q", want, body)
		}
	}
}

func TestSelenaSwapScriptSupportsModelsInstancedPointsAndPostEffects(t *testing.T) {
	page := "<html><head></head><body></body></html>"
	out := (&Server{SelenaChange: func([]string) ([]SelenaUpdate, error) { return nil, nil }}).injectDevScripts(page)
	for _, want := range []string{
		"kind:3",
		"kind:6",
		"kind:7",
		"kind:8",
		"kind:9",
		"kind:10",
		"kind:11",
		"patchEntryMaterial",
		"patchComputeParticleMaterial",
		"postFXMaxPixels",
		"computeParticles:nextCp",
		"instancedGLBMeshes:nextGLB",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("selenaSwapScript missing %q", want)
		}
	}
	if strings.Contains(out, "window.location.reload()") && strings.Contains(out[strings.Index(out, "data-gosx-dev-selena"):], "window.location.reload()") {
		t.Fatal("selenaSwapScript must not call window.location.reload()")
	}
}

func TestShutdownClosesActiveSSEClients(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	s := &Server{
		Dir:          t.TempDir(),
		PollInterval: 50 * time.Millisecond,
		Logf:         func(string, ...any) {},
	}
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- s.ListenAndServe(addr)
	}()

	baseURL := "http://" + addr
	client := &http.Client{}
	ready := false
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
		resp, reqErr := client.Get(baseURL + "/gosx/dev/info")
		if reqErr == nil {
			_ = resp.Body.Close()
			ready = true
			break
		}
	}
	if !ready {
		t.Fatal("dev server did not become ready")
	}

	sseResp, err := client.Get(baseURL + "/gosx/dev/events")
	if err != nil {
		t.Fatalf("connect SSE: %v", err)
	}
	defer sseResp.Body.Close()

	reader := bufio.NewReader(sseResp.Body)
	connected := false
	for !connected {
		line, readErr := reader.ReadString('\n')
		if readErr != nil {
			t.Fatalf("read initial SSE event: %v", readErr)
		}
		if strings.TrimSpace(line) == "event: connected" {
			connected = true
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := s.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown with open SSE client: %v", err)
	}

	eofCh := make(chan error, 1)
	go func() {
		_, copyErr := io.Copy(io.Discard, reader)
		eofCh <- copyErr
	}()
	select {
	case copyErr := <-eofCh:
		if copyErr != nil {
			t.Fatalf("SSE body read after Shutdown: %v", copyErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("SSE client did not reach EOF after Shutdown")
	}

	select {
	case serveErr := <-serveDone:
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			t.Fatalf("ListenAndServe: %v", serveErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("ListenAndServe did not return after Shutdown")
	}
}
