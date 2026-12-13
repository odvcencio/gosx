package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"m31labs.dev/gosx/runtimetest"
)

func TestAppServesYouTubeAudioBridge(t *testing.T) {
	app := newRuntimeTestApp(t)
	handler := app.Build()

	req := httptest.NewRequest(http.MethodGet, YouTubeAudioBridgePath, nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Type"); !strings.Contains(got, "javascript") {
		t.Fatalf("expected JS content type, got %q", got)
	}

	body := w.Body.String()
	if body != string(runtimetest.ReadFile(t, "youtube_audio.js")) {
		t.Fatal("served YouTube bridge differs from built runtime")
	}
	// Pin the declarative contract: activation attribute, CSS state
	// attribute, lazy API load, and the shared hidden player host.
	for _, want := range []string{
		"data-gosx-youtube-audio",
		"data-gosx-youtube-audio-state",
		"gosx-youtube-api-script",
		"gosx-youtube-audio-host",
		"onYouTubeIframeAPIReady",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("youtube audio bridge missing %q", want)
		}
	}
}

func TestYouTubeAudioBridgeScriptTag(t *testing.T) {
	tag := YouTubeAudioBridgeScriptTag()
	if !strings.Contains(tag, YouTubeAudioBridgePath) || !strings.Contains(tag, "defer") {
		t.Fatalf("unexpected script tag %q", tag)
	}
}

func TestYouTubeAudioPauseClearsActiveButtonState(t *testing.T) {
	body, err := os.ReadFile("youtube_audio.ts")
	if err != nil {
		t.Fatal(err)
	}
	src := string(body)
	branch := "if (state === YT.PlayerState.PLAYING)"
	idx := strings.Index(src, branch)
	if idx < 0 {
		t.Fatal("same-video branch not found")
	}
	rest := src[idx:]
	elseIdx := strings.Index(rest, "} else {")
	if elseIdx < 0 {
		t.Fatal("same-video else branch not found")
	}
	if !strings.Contains(rest[:elseIdx], "clearActiveStates()") {
		t.Fatalf("pausing from a second control does not clear the active button state:\n%s", rest[:elseIdx])
	}
}
