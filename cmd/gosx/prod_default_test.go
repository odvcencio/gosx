package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBuildArgsProductionDefaultAndDevOptIn(t *testing.T) {
	for _, tc := range []struct {
		args []string
		dev  bool
	}{
		{[]string{"."}, false},
		{[]string{"--prod", "."}, false},
		{[]string{"--dev", "."}, true},
		{[]string{"--dev", "--prod", "."}, true},
		{[]string{"--prod", "--dev", "."}, true},
	} {
		dir, opts, err := parseBuildArgs(tc.args)
		if err != nil || dir != "." || opts.Dev != tc.dev {
			t.Fatalf("%v: dir=%q Dev=%t err=%v", tc.args, dir, opts.Dev, err)
		}
	}
}

func TestRunScriptDefaultsToProductionAndPreservesOverrides(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "app")
	mustWriteFile(t, binary, "#!/bin/sh\nprintf '%s' \"$GOSX_ENV\"\n")
	if err := os.Chmod(binary, 0755); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "run.sh")
	if err := writeRunScript(script, binary); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ env, want string }{
		{"", "production"},
		{"GOSX_ENV=development", "development"},
		{"GOSX_ENV=staging", "staging"},
		{"GOSX_ENV=", ""},
	} {
		cmd := exec.Command("sh", script)
		cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
		if tc.env != "" {
			cmd.Env = append(cmd.Env, tc.env)
		}
		out, err := cmd.CombinedOutput()
		if err != nil || string(out) != tc.want {
			t.Fatalf("%q: output=%q want=%q err=%v", tc.env, out, tc.want, err)
		}
	}
}

func TestPlatformServerEntryUsesProductionRunScript(t *testing.T) {
	dist := t.TempDir()
	if err := writeEdgeBundle(dist, exportManifest{}, true); err != nil {
		t.Fatal(err)
	}
	var descriptor deploymentDescriptor
	if err := json.Unmarshal([]byte(readFile(t, filepath.Join(dist, "platform", "deployment.json"))), &descriptor); err != nil {
		t.Fatal(err)
	}
	if descriptor.ServerEntry != "run.sh" {
		t.Fatalf("platform entry %q bypasses the production environment default", descriptor.ServerEntry)
	}
}

// Exercise the generated starter binary through its launch script with no
// caller-supplied GOSX_ENV, then fetch the URL actually rendered in its page.
func checkStarterRunScriptStylesheet(t *testing.T, dist, stylesheet string) {
	t.Helper()
	port, err := pickFreePort()
	if err != nil {
		t.Fatal(err)
	}
	log, err := os.Create(filepath.Join(t.TempDir(), "starter.log"))
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	cmd := exec.Command(filepath.Join(dist, "run.sh"))
	cmd.Dir = t.TempDir()
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "PORT=" + port,
		"SESSION_SECRET=starter-production-test-secret", "PUBLIC_URL=https://example.test"}
	cmd.Stdout, cmd.Stderr = log, log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	base := "http://127.0.0.1:" + port
	if err := waitForAppReady(base, 20*time.Second); err != nil {
		t.Fatalf("starter failed: %v; log: %s", err, readFile(t, log.Name()))
	}
	client := &http.Client{Timeout: 5 * time.Second}
	page, err := client.Get(base + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(page.Body)
	page.Body.Close()
	// The server sends the prerendered page, whose links are relative so the
	// bundle works under any base path; the source attribute stays absolute.
	if err != nil || page.StatusCode != 200 || !strings.Contains(string(body), `href="`+stylesheet+`"`) ||
		!strings.Contains(string(body), `data-gosx-css-source="/`+stylesheet+`"`) {
		t.Fatalf("starter stylesheet missing: status=%d err=%v body=%s", page.StatusCode, err, body)
	}
	for _, method := range []string{"GET", "HEAD"} {
		req, _ := http.NewRequest(method, base+"/"+stylesheet, nil)
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil || res.StatusCode != 200 || res.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
			t.Fatalf("%s stylesheet: status=%d headers=%v err=%v", method, res.StatusCode, res.Header, err)
		}
		if method == "GET" && string(data) != stylesTemplate() {
			t.Fatal("hashed stylesheet does not contain the starter CSS")
		}
	}
}
