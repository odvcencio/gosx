package dev

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/server"
)

func TestInspectorMotionIsolation(t *testing.T) {
	s := &Server{Dir: t.TempDir()}
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("GET", inspectorMotionPath, nil)
	s.StudioHandler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || rr.Body.String() != string(inspectorMotionJS) || !strings.Contains(rr.Body.String(), "registerProgramFeature") {
		t.Fatalf("motion asset: status %d, %d bytes", rr.Code, rr.Body.Len())
	}
	const legacy = `<script defer src="/gosx/devtools-inspector.js"></script>`
	for _, body := range []string{"<html><head></head><body></body></html>", "<html><body>" + legacy + "</body></html>"} {
		s.DisableInspector = false
		out := s.injectDevScripts(body)
		if strings.Count(out, inspectorMotionPath) != 1 || strings.Count(out, server.DevtoolsInspectorPath) != 1 || !strings.Contains(out, server.DevtoolsInspectorPath+`"></script><script defer src="`+inspectorMotionPath) {
			t.Fatal("dev scripts absent, duplicated or out of order")
		}
		if again := s.injectDevScripts(out); again != out {
			t.Fatal("injection not idempotent")
		}
		s.DisableInspector = true
		if strings.Contains(s.injectDevScripts(body), inspectorMotionPath) {
			t.Fatal("disabled proxy injected Motion Studio")
		}
	}
	rr = httptest.NewRecorder()
	server.ServeDevtoolsInspector(rr, httptest.NewRequest("GET", server.DevtoolsInspectorPath, nil))
	// The generated inspector may change size when its TypeScript is minified.
	// The proxy must still serve that canonical asset without the motion extension.
	want, err := os.ReadFile("../server/devtools_inspector.js")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(rr.Body.Bytes(), want) ||
		strings.Contains(rr.Body.String(), inspectorMotionPath) || strings.Contains(server.DevtoolsInspectorScriptTag(), "inspector-motion") {
		t.Fatalf("ordinary Inspector differs from its generated asset or includes the motion extension: %d bytes", rr.Body.Len())
	}
}

func TestInspectorMotionRecipeAndRevision(t *testing.T) {
	source := []byte(`package app
import m "m31labs.dev/gosx/motion"
func build() {
	p:=m.NewProgram("test")
	tracks:=m.ExpandStagger(m.Track{},[]int{9,3},m.StaggerSpec{From:m.FromLast, Delay:0.25, Grid:[2]int{2,1}})
	p.SampleTrack("shift","time",tracks[1])
}
`)
	s := &Server{Dir: t.TempDir()}
	file := "app.go"
	if err := os.WriteFile(filepath.Join(s.Dir, file), source, 0600); err != nil {
		t.Fatal(err)
	}
	q := url.Values{"file": {file}, "program": {"test"}, "revision": {studioSHA(source)}}
	get := func() *httptest.ResponseRecorder {
		rr := httptest.NewRecorder()
		s.Handler().ServeHTTP(rr, httptest.NewRequest("GET", "/gosx/dev/studio/origins?"+q.Encode(), nil))
		return rr
	}
	rr := get()
	var sites []struct {
		Line, Column int
		TrackIndex   *int
		Fields       map[string]any
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &sites); err != nil {
		t.Fatal(rr.Body.String(), err)
	}
	var edit StudioEdit
	for _, site := range sites {
		if site.TrackIndex == nil {
			continue
		}
		if *site.TrackIndex != 1 || site.Fields["stagger.from"] != float64(1) || fmt.Sprint(site.Fields["stagger.grid"]) != "[2 1]" || fmt.Sprint(site.Fields["stagger.fromIdx"]) != "map[missing:true]" {
			t.Fatalf("wrong recipe: %+v", site)
		}
		edit = StudioEdit{File: file, Line: site.Line, Column: site.Column, Field: "stagger.delay", Expected: site.Fields["stagger.delay"], Value: 0.5, BaseSHA256: studioSHA(source), Motion: &StudioMotionTarget{"test", "shift"}, Op: "set"}
	}
	body, err := json.Marshal(StudioBatchRequest{Edits: []StudioEdit{edit}})
	if err != nil {
		t.Fatal(err)
	}
	rr = httptest.NewRecorder()
	s.StudioHandler().ServeHTTP(rr, httptest.NewRequest("POST", StudioCommitPath, strings.NewReader(string(body))))
	updated, err := os.ReadFile(filepath.Join(s.Dir, file))
	if err != nil {
		t.Fatal(err)
	}
	var revisions map[string]string
	if rr.Code != 200 || json.Unmarshal([]byte(rr.Header().Get("X-GoSX-Studio-Revisions")), &revisions) != nil || revisions[file] != studioSHA(updated) ||
		!strings.Contains(string(updated), "Delay:0.5") {
		t.Fatal(rr.Body.String(), revisions, string(updated))
	}
	if rr = get(); rr.Code != 409 {
		t.Fatalf("stale lookup returned %d", rr.Code)
	}
}
