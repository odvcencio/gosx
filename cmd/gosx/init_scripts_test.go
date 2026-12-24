package main

import (
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/html"
	"m31labs.dev/gosx/internal/localapp"
)

// The docs starter's browser script is built from TypeScript during init, so
// the scaffold gets plain JavaScript that a browser can load.
func TestDocsTemplateScriptIsBuiltFromTypeScript(t *testing.T) {
	files, err := docsTemplateFiles("example.com/app")
	if err != nil {
		t.Fatal(err)
	}
	var script string
	for _, file := range files {
		if strings.HasSuffix(file.Path, ".ts") {
			t.Errorf("scaffold ships TypeScript source %s", file.Path)
		}
		if file.Path == "public/runtime/watch-transport.js" {
			script = file.Contents
		}
	}
	if !strings.Contains(script, "__gosx_runtime_watch_transport") || strings.Contains(script, "interface ") {
		t.Fatalf("watch-transport.js = %q", script)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	cmd := exec.Command(node, "--check", "-")
	cmd.Stdin = strings.NewReader(script)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("parse watch-transport.js: %v\n%s", err, out)
	}
}

// The built docs starter must serve the script its runtime page asks for.
func TestDocsTemplateServesWatchTransport(t *testing.T) {
	if raceDetectorEnabled {
		t.Skip("builds and serves a scaffold subprocess; covered by test-cli")
	}
	dir := filepath.Join(t.TempDir(), "watch-script")
	if err := RunInit(dir, "example.test/watch-script", initTemplateDocs); err != nil {
		t.Fatal(err)
	}
	addLocalGoSXReplace(t, dir)
	tidyModule(t, dir)
	if err := RunBuild(dir, true); err != nil {
		t.Fatal(err)
	}
	port, err := pickFreePort()
	if err != nil {
		t.Fatal(err)
	}
	base := "http://127.0.0.1:" + port
	cmd := exec.Command(filepath.Join(dir, "dist", "server", "app"+targetExecutableExt()))
	cmd.Dir = dir
	env, err := localapp.Environment(os.Environ(), port)
	if err != nil {
		t.Fatal(err)
	}
	cmd.Env = append(env, "PUBLIC_URL="+base, "GOSX_APP_ROOT="+dir, "GOWORK=off")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if err := waitForAppReady(base, 20*time.Second); err != nil {
		t.Fatal(err)
	}
	get := func(path string) (int, string) {
		response, err := (&http.Client{Timeout: 10 * time.Second}).Get(base + path)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, string(body)
	}
	status, page := get("/docs/runtime")
	source := regexp.MustCompile(`src="(/[^"]*watch-transport[^"]*)"`).FindStringSubmatch(page)
	if status != http.StatusOK || source == nil {
		t.Fatalf("GET /docs/runtime = %d without a watch-transport script", status)
	}
	if status, script := get(html.UnescapeString(source[1])); status != http.StatusOK || !strings.Contains(script, "__gosx_runtime_watch_transport") {
		t.Fatalf("GET %s = %d %q", source[1], status, script)
	}
}
