package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

func TestNewHandlerServesShellAndManifest(t *testing.T) {
	handler := NewHandler()

	shell := httptest.NewRecorder()
	handler.ServeHTTP(shell, httptest.NewRequest(http.MethodGet, "/", nil))
	if shell.Code != http.StatusOK {
		t.Fatalf("shell status = %d, want %d", shell.Code, http.StatusOK)
	}
	if got := shell.Header().Get("Content-Type"); got != "text/html; charset=utf-8" {
		t.Fatalf("shell content type = %q", got)
	}
	if !bytes.Contains(shell.Body.Bytes(), []byte("<h1>Scene 3D showcase</h1>")) {
		t.Fatalf("shell body missing rendered heading: %s", shell.Body.String())
	}

	manifestResponse := httptest.NewRecorder()
	handler.ServeHTTP(manifestResponse, httptest.NewRequest(http.MethodGet, "/manifest.json", nil))
	if manifestResponse.Code != http.StatusOK {
		t.Fatalf("manifest status = %d, want %d", manifestResponse.Code, http.StatusOK)
	}
	var manifest scene.IR
	if err := json.Unmarshal(manifestResponse.Body.Bytes(), &manifest); err != nil {
		t.Fatalf("decode manifest: %v", err)
	}
	if manifest.Version != scene.IRVersion || len(manifest.Nodes) != 2 {
		t.Fatalf("manifest = version %d with %d nodes", manifest.Version, len(manifest.Nodes))
	}
	if manifest.Nodes[0].ID != "primary" || manifest.Nodes[0].Mesh == nil {
		t.Fatalf("first manifest node = %#v", manifest.Nodes[0])
	}

	missing := httptest.NewRecorder()
	handler.ServeHTTP(missing, httptest.NewRequest(http.MethodGet, "/missing", nil))
	if missing.Code != http.StatusNotFound {
		t.Fatalf("unknown path status = %d, want %d", missing.Code, http.StatusNotFound)
	}
}

func TestPhysicsReplayRestoresIdenticalState(t *testing.T) {
	expected, replayed := PhysicsReplay()
	if len(expected) == 0 || len(replayed) == 0 {
		t.Fatal("physics replay returned an empty state")
	}
	if !bytes.Equal(expected, replayed) {
		t.Fatalf("post-restore state differs\nexpected: %s\nreplayed: %s", expected, replayed)
	}
}

func TestLoopbackSnapshotRoundTrip(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	payload := []byte(`{"tick":7,"value":"snapshot"}`)
	got, err := LoopbackSnapshot(ctx, payload)
	if err != nil {
		t.Fatalf("loopback snapshot: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("loopback payload = %q, want %q", got, payload)
	}
}
