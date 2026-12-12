package dev

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func dialDevTestWS(t *testing.T, ts *httptest.Server) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/gosx/dev/ws"
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("WebSocket dial failed: %v", err)
	}
	if resp != nil {
		_ = resp.Body.Close()
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func readWSFrameWithEvent(t *testing.T, conn *websocket.Conn, wantEvent string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_ = conn.SetReadDeadline(deadline)
		_, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("ReadMessage waiting for %q: %v", wantEvent, err)
		}
		var frame map[string]any
		if err := json.Unmarshal(data, &frame); err != nil {
			t.Fatalf("Unmarshal WS frame %q: %v", string(data), err)
		}
		ev, _ := frame["event"].(string)
		if ev == "connected" && wantEvent != "connected" {
			continue
		}
		if ev == wantEvent {
			return frame
		}
		t.Fatalf("unexpected WS event %q while waiting for %q (frame=%v)", ev, wantEvent, frame)
	}
	t.Fatalf("timed out waiting for WS event %q", wantEvent)
	return nil
}

func TestHotSwapSyntaxErrorPushesStructuredWSOverlayAndRecoversOnCleanSave(t *testing.T) {
	dir := t.TempDir()
	buildDir := t.TempDir()
	islandPath := filepath.Join(dir, "counter.gsx")
	validSrc := []byte(`package app

import "m31labs.dev/gosx"
import "m31labs.dev/gosx/signal"

//gosx:island
func Counter() gosx.Node {
	count := signal.New(1)
	inc := func() { count.Set(count.Get() + 1) }
	return <button onClick={inc}>{"Count: "}{count.Get()}</button>
}
`)
	if err := os.WriteFile(islandPath, validSrc, 0644); err != nil {
		t.Fatal(err)
	}

	restarts := 0
	s := &Server{
		Dir:      dir,
		BuildDir: buildDir,
		OnChange: func() error {
			restarts++
			return nil
		},
	}
	s.RecordBaselineGSX(islandPath)

	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	conn := dialDevTestWS(t, ts)
	_ = readWSFrameWithEvent(t, conn, "connected")

	// Break syntax and save: must deliver structured build-error over WS without triggering reload.
	brokenSrc := []byte(`package app

import "m31labs.dev/gosx"

//gosx:island
func Counter() gosx.Node {
	return <div>{unclosed(</div>
}
`)
	if err := os.WriteFile(islandPath, brokenSrc, 0644); err != nil {
		t.Fatal(err)
	}
	s.emitChange([]string{islandPath})

	errFrame := readWSFrameWithEvent(t, conn, "build-error")
	errData, _ := errFrame["data"].(map[string]any)
	if errData == nil {
		t.Fatalf("missing build-error payload: %+v", errFrame)
	}
	if sub, _ := errData["subsystem"].(string); sub != "gsx" {
		t.Fatalf("build-error subsystem = %q, want gsx", sub)
	}
	if msg, _ := errData["error"].(string); !strings.Contains(msg, "compile") {
		t.Fatalf("build-error error = %q, want compile error details", msg)
	}
	diags, _ := errData["diagnostics"].([]any)
	if len(diags) == 0 {
		t.Fatalf("expected non-empty structured diagnostics on build-error, got %+v", errData)
	}
	if restarts != 0 {
		t.Fatalf("syntax error triggered %d full restarts; dev server must stay alive", restarts)
	}

	// Opening a fresh WS client while errored must immediately receive the structured error state without reload.
	conn2 := dialDevTestWS(t, ts)
	reconnFrame := readWSFrameWithEvent(t, conn2, "connected")
	reconnData, _ := reconnFrame["data"].(map[string]any)
	if reconnErr, _ := reconnData["error"].(string); !strings.Contains(reconnErr, "compile") {
		t.Fatalf("connected payload missing build error on errored server: %+v", reconnData)
	}

	// Save a clean edit: must recover automatically via hot-swap "program" (no spurious "reload" before it)
	// and clear lastError/diagnostics.
	recoveredSrc := []byte(`package app

import "m31labs.dev/gosx"
import "m31labs.dev/gosx/signal"

//gosx:island
func Counter() gosx.Node {
	count := signal.New(5)
	inc := func() { count.Set(count.Get() + 1) }
	return <button onClick={inc}>{"Updated: "}{count.Get()}</button>
}
`)
	if err := os.WriteFile(islandPath, recoveredSrc, 0644); err != nil {
		t.Fatal(err)
	}
	s.emitChange([]string{islandPath})

	progFrame := readWSFrameWithEvent(t, conn, "program")
	progData, _ := progFrame["data"].(map[string]any)
	if comp, _ := progData["component"].(string); comp != "Counter" {
		t.Fatalf("recovered program component = %q, want Counter", comp)
	}

	s.mu.RLock()
	lastErr := s.lastError
	lastDiags := len(s.lastDiagnostics)
	s.mu.RUnlock()
	if lastErr != "" || lastDiags != 0 {
		t.Fatalf("expected build error cleared after recovery, got lastError=%q diags=%d", lastErr, lastDiags)
	}
	if restarts != 0 {
		t.Fatalf("island recovery triggered %d restarts, want 0", restarts)
	}
}

func TestHotSwapColocatedPageIslandHotSwapsWithoutServerRestart(t *testing.T) {
	dir := t.TempDir()
	buildDir := t.TempDir()
	pagePath := filepath.Join(dir, "app", "page.gsx")
	if err := os.MkdirAll(filepath.Dir(pagePath), 0755); err != nil {
		t.Fatal(err)
	}

	basePage := func(islandLabel, serverHeading string) []byte {
		return []byte(`package page

import "m31labs.dev/gosx"
import "m31labs.dev/gosx/signal"

func Page() gosx.Node {
	return <main><h1>` + serverHeading + `</h1><Counter/></main>
}

//gosx:island
func Counter() gosx.Node {
	count := signal.New(1)
	inc := func() { count.Set(count.Get() + 1) }
	return <button onClick={inc}>` + islandLabel + `{count.Get()}</button>
}
`)
	}

	if err := os.WriteFile(pagePath, basePage("Tap: ", "Home"), 0644); err != nil {
		t.Fatal(err)
	}

	restarts := 0
	s := &Server{
		Dir:      dir,
		BuildDir: buildDir,
		OnChange: func() error {
			restarts++
			return nil
		},
	}
	s.RecordBaselineGSX()

	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	conn := dialDevTestWS(t, ts)
	_ = readWSFrameWithEvent(t, conn, "connected")

	// Edit ONLY the co-located island body inside page.gsx: must hot-swap without restarting the server!
	if err := os.WriteFile(pagePath, basePage("Click: ", "Home"), 0644); err != nil {
		t.Fatal(err)
	}
	s.emitChange([]string{pagePath})

	progFrame := readWSFrameWithEvent(t, conn, "program")
	progData, _ := progFrame["data"].(map[string]any)
	if comp, _ := progData["component"].(string); comp != "Counter" {
		t.Fatalf("expected co-located Counter hot-swap, got %+v", progData)
	}
	if restarts != 0 {
		t.Fatalf("co-located island edit restarted app %d times; want 0", restarts)
	}

	// Now edit the server Page() markup inside the same page.gsx: must trigger OnChange restart + reload.
	if err := os.WriteFile(pagePath, basePage("Click: ", "Dashboard"), 0644); err != nil {
		t.Fatal(err)
	}
	s.emitChange([]string{pagePath})

	reloadFrame := readWSFrameWithEvent(t, conn, "reload")
	if reloadFrame == nil {
		t.Fatal("expected reload frame when server Page() markup changed")
	}
	if restarts != 1 {
		t.Fatalf("server markup change restarts = %d, want 1", restarts)
	}
}

func TestCSSSaveWhileBuildErroredPreservesOverlayAndLastError(t *testing.T) {
	dir := t.TempDir()
	buildDir := t.TempDir()
	cssPath := filepath.Join(dir, "public", "app.css")
	if err := os.MkdirAll(filepath.Dir(cssPath), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cssPath, []byte("body{color:#111;}\n"), 0644); err != nil {
		t.Fatal(err)
	}

	s := &Server{Dir: dir, BuildDir: buildDir}
	s.ReportBuildError("build", os.ErrInvalid)

	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	conn := dialDevTestWS(t, ts)
	_ = readWSFrameWithEvent(t, conn, "connected")

	s.emitChange([]string{cssPath})
	cssFrame := readWSFrameWithEvent(t, conn, "css")
	cssData, _ := cssFrame["data"].(map[string]any)
	if preserve, _ := cssData["preserveError"].(bool); !preserve {
		t.Fatalf("expected preserveError=true on css event while build errored, got %+v", cssData)
	}
	s.mu.RLock()
	stillErrored := s.lastError != "" && len(s.lastDiagnostics) > 0
	s.mu.RUnlock()
	if !stillErrored {
		t.Fatal("CSS-only save cleared pending build/startup error while server was still errored")
	}
}

func TestRemovingLastServerComponentTriggersReload(t *testing.T) {
	dir := t.TempDir()
	pagePath := filepath.Join(dir, "page.gsx")
	mixed := []byte("package page\n\nimport \"m31labs.dev/gosx\"\nimport \"m31labs.dev/gosx/signal\"\n\nfunc Page() gosx.Node {\n\treturn <main><h1>Home</h1><Counter/></main>\n}\n\n//gosx:island\nfunc Counter() gosx.Node {\n\tcount := signal.New(1)\n\tinc := func() { count.Set(count.Get() + 1) }\n\treturn <button onClick={inc}>Count: {count.Get()}</button>\n}\n")
	if err := os.WriteFile(pagePath, mixed, 0o644); err != nil {
		t.Fatal(err)
	}
	restarts := 0
	s := &Server{Dir: dir, OnChange: func() error { restarts++; return nil }}
	s.RecordBaselineGSX(pagePath)
	events := captureEvents(t, s)

	islandOnly := []byte("package page\n\nimport \"m31labs.dev/gosx\"\nimport \"m31labs.dev/gosx/signal\"\n\n//gosx:island\nfunc Counter() gosx.Node {\n\tcount := signal.New(1)\n\tinc := func() { count.Set(count.Get() + 1) }\n\treturn <button onClick={inc}>Count: {count.Get()}</button>\n}\n")
	if err := os.WriteFile(pagePath, islandOnly, 0o644); err != nil {
		t.Fatal(err)
	}
	s.emitChange([]string{pagePath})
	if restarts != 1 {
		t.Fatalf("removing last server component restarts = %d, want 1 (full reload)", restarts)
	}
	if _, ok := drainEvents(events)["reload"]; !ok {
		t.Fatalf("expected reload event after server component removal, got %v", keys(drainEvents(events)))
	}
}

func TestClassifyChangeCompanionBackedServerPageRequestsFullReload(t *testing.T) {
	dir := t.TempDir()
	pagePath := filepath.Join(dir, "page.gsx")
	writeTestFile(t, filepath.Join(dir, "props.go"), []byte(`package app

type PageProps struct { Title string }
`))
	writeTestFile(t, pagePath, []byte(`package app

component Page(props: PageProps) {
	return <main>Edited {props.Title}</main>
}
`))
	s := &Server{Dir: dir}
	_, fullReload, err := s.classifyChange([]string{pagePath})
	if err != nil {
		t.Fatalf("classifyChange with companion-backed page: %v", err)
	}
	if !fullReload {
		t.Fatal("server-only companion-backed page must request a full reload")
	}
}
